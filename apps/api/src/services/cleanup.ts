import { statfs } from 'node:fs/promises';
import { pool, type Db } from '../db.js';
import { deleteObject, listObjects } from '../s3.js';
import { getSettings } from '../settings.js';

// Automatic deletion: expired hex files, old logs and old job history.
// The DB is the source of truth (artifacts.expires_at, jobs.finished_at); the file in S3 is
// deleted first and the record only after it, so after a storage error the deletion is retried next time.

const BATCH = 500;
const LOCK_ID = 727003;
// Orphaned files are looked for only occasionally (the whole storage is scanned) and are deleted only
// after an hour, so that a file the worker has just uploaded and not yet reported is not deleted.
const ORPHAN_SWEEP_INTERVAL_MS = 60 * 60_000;
const ORPHAN_MIN_AGE_MS = 60 * 60_000;
const ORPHAN_PREFIXES = ['hex/', 'logs/'];

export interface CleanupResult {
	/** Deleted expired hex files. */
	artifacts: number;
	/** Deleted build logs. */
	logs: number;
	/** Deleted old jobs. */
	jobs: number;
	/** Deleted storage files that nothing in the DB referenced any more. */
	orphans: number;
	/** Files that could not be deleted from storage (retried next time). */
	errors: number;
}

export interface CleanupStatus {
	at: string;
	result: CleanupResult | null;
	error: string | null;
}

let last: CleanupStatus | null = null;
let lastOrphanSweep = 0;

export function lastCleanup(): CleanupStatus | null {
	return last;
}

async function removeObject(key: string, result: CleanupResult): Promise<boolean> {
	try {
		await deleteObject(key);
		return true;
	} catch {
		result.errors += 1;
		return false;
	}
}

async function cleanArtifacts(db: Db, result: CleanupResult): Promise<void> {
	const { rows } = await db.query<{ id: string; s3_key: string; log_s3_key: string | null }>(
		'SELECT id, s3_key, log_s3_key FROM artifacts WHERE expires_at <= now() ORDER BY expires_at LIMIT $1',
		[BATCH],
	);
	for (const artifact of rows) {
		if (!(await removeObject(artifact.s3_key, result))) continue;
		if (artifact.log_s3_key) {
			if (!(await removeObject(artifact.log_s3_key, result))) continue;
			await db.query('UPDATE jobs SET log_s3_key = NULL WHERE log_s3_key = $1', [artifact.log_s3_key]);
			result.logs += 1;
		}
		// jobs.artifact_id is nulled automatically (ON DELETE SET NULL); the job then reports that the hex has expired.
		// A build that finished in the meantime has pointed the record at its own new file (completeJob):
		// the record then stays, only the old file is gone.
		const deleted = await db.query('DELETE FROM artifacts WHERE id = $1 AND s3_key = $2', [artifact.id, artifact.s3_key]);
		result.artifacts += deleted.rowCount ?? 0;
	}
}

/** Logs that do not belong to any live hex: failed builds and superseded successful ones. */
async function cleanLogs(db: Db, result: CleanupResult, okHours: number, failedHours: number): Promise<void> {
	const { rows } = await db.query<{ id: string; log_s3_key: string }>(
		`SELECT j.id, j.log_s3_key FROM jobs j
		 WHERE j.status = 'finished' AND j.log_s3_key IS NOT NULL
		   AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.log_s3_key = j.log_s3_key)
		   AND j.finished_at < now() - make_interval(hours => CASE WHEN j.result = 'ok' THEN $1::int ELSE $2::int END)
		 ORDER BY j.finished_at LIMIT $3`,
		[okHours, failedHours, BATCH],
	);
	for (const job of rows) {
		if (!(await removeObject(job.log_s3_key, result))) continue;
		await db.query('UPDATE jobs SET log_s3_key = NULL WHERE id = $1', [job.id]);
		result.logs += 1;
	}
}

/** Job history. A job that still has a log or a hex waits until the steps above delete them. */
async function cleanJobs(db: Db, result: CleanupResult, historyHours: number): Promise<void> {
	const deleted = await db.query(
		`DELETE FROM jobs WHERE id IN (
		     SELECT id FROM jobs
		     WHERE status = 'finished' AND log_s3_key IS NULL AND artifact_id IS NULL
		       AND finished_at < now() - make_interval(hours => $1::int)
		     ORDER BY finished_at LIMIT $2
		 )`,
		[historyHours, BATCH * 10],
	);
	result.jobs += deleted.rowCount ?? 0;
}

/**
 * Storage files that nothing in the DB references: the worker uploaded a hex and crashed
 * before completing the job, or the record disappeared some other way than through this cleanup.
 */
async function cleanOrphans(db: Db, result: CleanupResult): Promise<void> {
	const olderThan = Date.now() - ORPHAN_MIN_AGE_MS;
	for (const prefix of ORPHAN_PREFIXES) {
		for await (const page of listObjects(prefix)) {
			const candidates = page.filter((object) => object.lastModified.getTime() < olderThan).map((o) => o.key);
			if (candidates.length === 0) continue;
			const { rows } = await db.query<{ key: string }>(
				`SELECT k AS key FROM unnest($1::text[]) AS k
				 WHERE NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.s3_key = k)
				   AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.log_s3_key = k)
				   AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.log_s3_key = k)`,
				[candidates],
			);
			for (const { key } of rows) {
				if (await removeObject(key, result)) result.orphans += 1;
			}
		}
	}
}

/**
 * One cleanup pass. Returns null if it is currently running in another API instance.
 * Orphaned files are looked for once an hour, or immediately with `sweepOrphans`.
 */
export async function runCleanup(options: { sweepOrphans?: boolean } = {}): Promise<CleanupResult | null> {
	const client = await pool.connect();
	try {
		// Connection-level lock: the cleanup is not in a transaction because it also deletes in S3
		// and after an error it must not roll back what has already been deleted.
		const lock = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [LOCK_ID]);
		if (!lock.rows[0]?.locked) return null;
		try {
			const settings = await getSettings(client);
			const result: CleanupResult = { artifacts: 0, logs: 0, jobs: 0, orphans: 0, errors: 0 };
			await cleanArtifacts(client, result);
			await cleanLogs(client, result, settings.artifacts.retentionHours, settings.artifacts.failedLogRetentionHours);
			await cleanJobs(client, result, settings.artifacts.jobHistoryHours);
			// The sign-in log of the admin UI is kept for half a year.
			await client.query("DELETE FROM login_log WHERE at < now() - interval '180 days'");
			if (options.sweepOrphans || Date.now() - lastOrphanSweep > ORPHAN_SWEEP_INTERVAL_MS) {
				await cleanOrphans(client, result);
				lastOrphanSweep = Date.now();
			}
			last = { at: new Date().toISOString(), result, error: null };
			return result;
		} catch (err) {
			last = { at: new Date().toISOString(), result: null, error: (err as Error).message };
			throw err;
		} finally {
			await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]);
		}
	} finally {
		client.release();
	}
}

/** Marks all hex files as expired (e.g. after a toolchain change) and deletes them right away. */
export async function purgeCache(): Promise<CleanupResult | null> {
	await pool.query('UPDATE artifacts SET expires_at = now() WHERE expires_at > now()');
	return runCleanup({ sweepOrphans: true });
}

export interface StorageStats {
	artifacts: number;
	artifactBytes: number;
	logs: number;
	jobs: number;
	/** Disk of the machine the API runs on; null when it cannot be read. */
	disk: { totalBytes: number; freeBytes: number } | null;
	lastCleanup: CleanupStatus | null;
}

/**
 * Usage of the disk this process runs on. With the test S3 container on the same machine
 * that is also the disk the hex files are on; an external S3 has its own, unknown here.
 */
async function diskUsage(): Promise<StorageStats['disk']> {
	try {
		const fs = await statfs('/');
		// Counted the way `df` does: space reserved for the system is neither free nor part of the total.
		const used = fs.blocks - fs.bfree;
		return { totalBytes: (used + fs.bavail) * fs.bsize, freeBytes: fs.bavail * fs.bsize };
	} catch {
		return null;
	}
}

export async function storageStats(): Promise<StorageStats> {
	const { rows } = await pool.query<{ artifacts: number; artifact_bytes: string; logs: number; jobs: number }>(
		`SELECT (SELECT count(*)::int FROM artifacts) AS artifacts,
		        (SELECT COALESCE(sum(size_bytes), 0) FROM artifacts) AS artifact_bytes,
		        (SELECT count(*)::int FROM jobs WHERE log_s3_key IS NOT NULL) AS logs,
		        (SELECT count(*)::int FROM jobs) AS jobs`,
	);
	const row = rows[0]!;
	return {
		artifacts: row.artifacts,
		artifactBytes: Number(row.artifact_bytes),
		logs: row.logs,
		jobs: row.jobs,
		disk: await diskUsage(),
		lastCleanup: last,
	};
}
