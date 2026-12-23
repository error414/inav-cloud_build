import { pool } from '../db.js';
import { deleteObject } from '../s3.js';

// Manual deletion of jobs and hex files from the admin UI, and the list of hex files.
// The file in S3 is deleted first and the DB record after it, the same as in the
// automatic cleanup, so a storage failure leaves the record in place for a retry.

/** Deletes a hex file with its log. Jobs that pointed to it stay and report the hex as gone. */
export async function deleteArtifact(id: string): Promise<boolean> {
	const { rows } = await pool.query<{ s3_key: string; log_s3_key: string | null }>(
		'SELECT s3_key, log_s3_key FROM artifacts WHERE id = $1',
		[id],
	);
	const artifact = rows[0];
	if (!artifact) return false;
	await deleteObject(artifact.s3_key);
	if (artifact.log_s3_key) {
		await deleteObject(artifact.log_s3_key);
		await pool.query('UPDATE jobs SET log_s3_key = NULL WHERE log_s3_key = $1', [artifact.log_s3_key]);
	}
	// Not when a build that finished in the meantime has pointed the record at its own new file.
	await pool.query('DELETE FROM artifacts WHERE id = $1 AND s3_key = $2', [id, artifact.s3_key]);
	return true;
}

export type DeleteJobOutcome = 'deleted' | 'active' | 'missing';

/**
 * Deletes a finished job together with its hex file and log. The hex is shared by
 * every job with the same release, target and tags, so those jobs lose it too.
 */
export async function deleteJob(id: string): Promise<DeleteJobOutcome> {
	const { rows } = await pool.query<{ status: string; artifact_id: string | null }>(
		'SELECT status, artifact_id FROM jobs WHERE id = $1',
		[id],
	);
	const job = rows[0];
	if (!job) return 'missing';
	if (job.status !== 'finished') return 'active';

	if (job.artifact_id !== null) await deleteArtifact(job.artifact_id);

	// The job's own log, unless another hex file still uses it.
	const own = await pool.query<{ log_s3_key: string }>(
		`SELECT j.log_s3_key FROM jobs j
		 WHERE j.id = $1 AND j.log_s3_key IS NOT NULL
		   AND NOT EXISTS (SELECT 1 FROM artifacts a WHERE a.log_s3_key = j.log_s3_key)`,
		[id],
	);
	if (own.rows[0]) await deleteObject(own.rows[0].log_s3_key);

	const deleted = await pool.query("DELETE FROM jobs WHERE id = $1 AND status = 'finished'", [id]);
	return (deleted.rowCount ?? 0) > 0 ? 'deleted' : 'active';
}

export async function deleteJobs(ids: string[]): Promise<{ deleted: number; active: number; missing: number }> {
	const result = { deleted: 0, active: 0, missing: 0 };
	for (const id of ids) {
		result[await deleteJob(id)] += 1;
	}
	return result;
}

export interface ArtifactFilter {
	/** Exact release name. */
	release?: string | undefined;
	/** Part of the target name. */
	target?: string | undefined;
	/** Part of the file name, or the start of the SHA-256. */
	search?: string | undefined;
}

export interface AdminArtifact {
	id: string;
	release: string | null;
	target: string;
	tags: string[];
	filename: string;
	sizeBytes: number;
	sha256: string;
	createdAt: string;
	expiresAt: string;
	expired: boolean;
	jobs: number;
	downloadUrl: string;
}

const ARTIFACT_WHERE = `($1::text IS NULL OR b.name = $1)
	   AND ($2::text IS NULL OR position(lower($2) in lower(a.target)) > 0)
	   AND ($3::text IS NULL OR position(lower($3) in lower(a.filename)) > 0 OR starts_with(a.sha256, lower($3)))`;

function artifactParams(filter: ArtifactFilter): unknown[] {
	return [filter.release ?? null, filter.target?.trim() || null, filter.search?.trim() || null];
}

/** Hex files in storage, newest first, with the total count and size for the filter. */
export async function listArtifacts(
	filter: ArtifactFilter & { limit: number; offset: number },
): Promise<{ items: AdminArtifact[]; total: number; totalBytes: number }> {
	const params = artifactParams(filter);
	const [list, totals] = await Promise.all([
		pool.query<{
			id: string;
			release: string | null;
			target: string;
			tags: string[];
			filename: string;
			size_bytes: string;
			sha256: string;
			created_at: Date;
			expires_at: Date;
			expired: boolean;
			jobs: number;
		}>(
			`SELECT a.id, b.name AS release, a.target, a.tags, a.filename, a.size_bytes, a.sha256,
			        a.created_at, a.expires_at, a.expires_at <= now() AS expired,
			        (SELECT count(*)::int FROM jobs j WHERE j.artifact_id = a.id) AS jobs
			 FROM artifacts a LEFT JOIN releases b ON b.id = a.release_id
			 WHERE ${ARTIFACT_WHERE}
			 ORDER BY a.created_at DESC, a.id DESC
			 LIMIT $4 OFFSET $5`,
			[...params, filter.limit, filter.offset],
		),
		pool.query<{ total: number; total_bytes: string }>(
			`SELECT count(*)::int AS total, COALESCE(sum(a.size_bytes), 0) AS total_bytes
			 FROM artifacts a LEFT JOIN releases b ON b.id = a.release_id
			 WHERE ${ARTIFACT_WHERE}`,
			params,
		),
	]);
	return {
		items: list.rows.map((row) => ({
			id: String(row.id),
			release: row.release,
			target: row.target,
			tags: row.tags,
			filename: row.filename,
			sizeBytes: Number(row.size_bytes),
			sha256: row.sha256,
			createdAt: row.created_at.toISOString(),
			expiresAt: row.expires_at.toISOString(),
			expired: row.expired,
			jobs: row.jobs,
			downloadUrl: `/api/admin/artifacts/${row.id}/download`,
		})),
		total: totals.rows[0]?.total ?? 0,
		totalBytes: Number(totals.rows[0]?.total_bytes ?? 0),
	};
}

export async function getArtifactDownload(id: string): Promise<{ s3Key: string; filename: string } | null> {
	const { rows } = await pool.query<{ s3_key: string; filename: string }>(
		'SELECT s3_key, filename FROM artifacts WHERE id = $1',
		[id],
	);
	return rows[0] ? { s3Key: rows[0].s3_key, filename: rows[0].filename } : null;
}
