import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { pool, transaction, type Db } from '../db.js';
import { HttpError } from '../errors.js';
import { objectSize, presignUpload } from '../s3.js';
import { getSettings } from '../settings.js';

// Everything the API does for build workers: tokens, registration, heartbeat,
// job assignment, log intake and completion.

export interface WorkerRow {
	id: string;
	name: string;
	paused: boolean;
	capacity: number;
}

function hashToken(token: string): string {
	return createHash('sha256').update(token).digest('hex');
}

// --- Management (admin UI) -------------------------------------------------

export async function createWorker(name: string): Promise<{ id: string; name: string; token: string }> {
	const token = `icbw_${randomBytes(32).toString('hex')}`;
	try {
		const { rows } = await pool.query<{ id: string }>(
			'INSERT INTO workers (name, token_hash) VALUES ($1, $2) RETURNING id',
			[name, hashToken(token)],
		);
		return { id: rows[0]!.id, name, token };
	} catch (err) {
		if ((err as { code?: string }).code === '23505') {
			throw new HttpError(409, `Worker "${name}" already exists`);
		}
		throw err;
	}
}

export async function deleteWorker(id: string): Promise<boolean> {
	// Running jobs are left without a worker and the reaper returns them to the queue.
	const result = await pool.query('DELETE FROM workers WHERE id = $1', [id]);
	return (result.rowCount ?? 0) > 0;
}

export async function setWorkerPaused(id: string, paused: boolean): Promise<boolean> {
	const result = await pool.query('UPDATE workers SET paused = $2 WHERE id = $1', [id, paused]);
	return (result.rowCount ?? 0) > 0;
}

export interface WorkerInfo {
	id: string;
	name: string;
	status: 'new' | 'online' | 'busy' | 'offline';
	paused: boolean;
	accepting: boolean;
	note: string | null;
	hostname: string | null;
	version: string | null;
	runtime: string | null;
	capacity: number;
	runningJobs: string[];
	ip: string | null;
	system: Record<string, unknown> | null;
	registeredAt: string | null;
	lastSeenAt: string | null;
	createdAt: string;
}

export async function listWorkers(): Promise<WorkerInfo[]> {
	const { workers: workerSettings } = await getSettings();
	const { rows } = await pool.query<{
		id: string;
		name: string;
		paused: boolean;
		accepting: boolean;
		note: string | null;
		hostname: string | null;
		version: string | null;
		runtime: string | null;
		capacity: number;
		ip: string | null;
		system: Record<string, unknown> | null;
		registered_at: Date | null;
		last_seen_at: Date | null;
		created_at: Date;
		running_jobs: string[];
		silent_seconds: number | null;
	}>(
		`SELECT w.*,
		        extract(epoch FROM now() - w.last_seen_at)::float AS silent_seconds,
		        COALESCE((SELECT array_agg(j.id ORDER BY j.started_at)
		                  FROM jobs j WHERE j.worker_id = w.id AND j.status = 'running'), '{}') AS running_jobs
		 FROM workers w ORDER BY w.name`,
	);
	return rows.map((w) => {
		let status: WorkerInfo['status'];
		if (w.silent_seconds === null) status = 'new';
		else if (w.silent_seconds > workerSettings.offlineAfterSeconds) status = 'offline';
		else if (w.running_jobs.length > 0) status = 'busy';
		else status = 'online';
		return {
			id: w.id,
			name: w.name,
			status,
			paused: w.paused,
			accepting: w.accepting,
			note: w.note,
			hostname: w.hostname,
			version: w.version,
			runtime: w.runtime,
			capacity: w.capacity,
			runningJobs: w.running_jobs,
			ip: w.ip,
			system: w.system,
			registeredAt: w.registered_at?.toISOString() ?? null,
			lastSeenAt: w.last_seen_at?.toISOString() ?? null,
			createdAt: w.created_at.toISOString(),
		};
	});
}

// --- Worker protocol -------------------------------------------------------

export async function authenticateWorker(token: string): Promise<WorkerRow | null> {
	const { rows } = await pool.query<WorkerRow>(
		'SELECT id, name, paused, capacity FROM workers WHERE token_hash = $1',
		[hashToken(token)],
	);
	return rows[0] ?? null;
}

export interface WorkerRuntimeConfig {
	heartbeatSeconds: number;
}

export async function registerWorker(
	worker: WorkerRow,
	info: { hostname: string; version: string; runtime: string; capacity: number },
	ip: string,
): Promise<{ workerId: string; name: string; config: WorkerRuntimeConfig }> {
	await pool.query(
		`UPDATE workers
		 SET hostname = $2, version = $3, runtime = $4, capacity = $5, ip = $6,
		     registered_at = now(), last_seen_at = now(), accepting = true, note = NULL
		 WHERE id = $1`,
		[worker.id, info.hostname, info.version, info.runtime, info.capacity, ip],
	);
	// A worker registers on startup, so none of its earlier jobs is still running.
	await requeueOrFail(pool, 'worker_id = $1', [worker.id]);
	const { workers } = await getSettings();
	return { workerId: worker.id, name: worker.name, config: { heartbeatSeconds: workers.heartbeatSeconds } };
}

export interface HeartbeatInput {
	accepting: boolean;
	note?: string | undefined;
	system?: Record<string, unknown> | undefined;
	jobs: Array<{ id: string; progress?: number | undefined; stage?: string | undefined }>;
}

export interface HeartbeatResult {
	paused: boolean;
	/** Jobs the worker should stop: 'canceled' = canceled by an admin, 'lost' = no longer assigned to it. */
	stop: Array<{ id: string; reason: 'canceled' | 'lost' }>;
	config: WorkerRuntimeConfig;
}

export async function heartbeat(worker: WorkerRow, input: HeartbeatInput, ip: string): Promise<HeartbeatResult> {
	await pool.query(
		`UPDATE workers SET last_seen_at = now(), accepting = $2, note = $3, system = $4, ip = $5 WHERE id = $1`,
		[worker.id, input.accepting, input.note ?? null, input.system ? JSON.stringify(input.system) : null, ip],
	);

	const stop: HeartbeatResult['stop'] = [];
	for (const job of input.jobs) {
		const { rows } = await pool.query<{ cancel_requested: boolean }>(
			`UPDATE jobs
			 SET heartbeat_at = now(),
			     progress = GREATEST(progress, COALESCE($3, progress)),
			     stage = COALESCE($4, stage)
			 WHERE id = $1 AND worker_id = $2 AND status = 'running'
			 RETURNING cancel_requested`,
			[job.id, worker.id, job.progress ?? null, job.stage ?? null],
		);
		if (!rows[0]) stop.push({ id: job.id, reason: 'lost' });
		else if (rows[0].cancel_requested) stop.push({ id: job.id, reason: 'canceled' });
	}

	const { workers } = await getSettings();
	return { paused: worker.paused, stop, config: { heartbeatSeconds: workers.heartbeatSeconds } };
}

export interface ClaimedJob {
	id: string;
	build: string;
	target: string;
	tags: string[];
	repoUrl: string;
	commit: string;
	attempt: number;
	limits: {
		buildTimeoutSeconds: number;
		silenceTimeoutSeconds: number;
		prepareTimeoutSeconds: number;
		maxLogBytes: number;
	};
}

/** Assigns the oldest queued job to the worker, or returns null. */
export async function claimJob(worker: WorkerRow): Promise<ClaimedJob | null> {
	if (worker.paused) return null;
	const settings = await getSettings();

	const { rows } = await pool.query<{
		id: string;
		tags: string[];
		attempts: number;
		build: string;
		commit_sha: string;
		target: string;
	}>(
		`WITH next AS (
		     SELECT j.id FROM jobs j
		     WHERE j.status = 'queued'
		       AND (SELECT count(*) FROM jobs r WHERE r.worker_id = $1 AND r.status = 'running') < $2
		     ORDER BY j.created_at
		     FOR UPDATE OF j SKIP LOCKED
		     LIMIT 1
		 ), claimed AS (
		     UPDATE jobs SET status = 'running', worker_id = $1, started_at = now(), heartbeat_at = now(),
		                     attempts = attempts + 1, progress = 0, stage = 'preparing', log_seq = 0
		     WHERE id = (SELECT id FROM next)
		     RETURNING id, tags, defines, attempts, release_id, target_id
		 )
		 SELECT c.id, c.tags || c.defines AS tags, c.attempts, r.name AS build, r.commit_sha, t.name AS target
		 FROM claimed c JOIN releases r ON r.id = c.release_id JOIN targets t ON t.id = c.target_id`,
		[worker.id, worker.capacity],
	);
	const job = rows[0];
	if (!job) return null;

	return {
		id: job.id,
		build: job.build,
		target: job.target,
		tags: job.tags,
		repoUrl: config.inavRepoUrl,
		commit: job.commit_sha,
		attempt: job.attempts,
		limits: {
			buildTimeoutSeconds: settings.jobs.buildTimeoutSeconds,
			silenceTimeoutSeconds: settings.jobs.silenceTimeoutSeconds,
			prepareTimeoutSeconds: settings.jobs.prepareTimeoutSeconds,
			maxLogBytes: settings.jobs.maxLogBytes,
		},
	};
}

const NOT_YOURS = 'The job does not belong to this worker or is no longer running';

/** Stores a log chunk. Resending the same chunk is silently ignored. */
export async function appendLog(
	worker: WorkerRow,
	jobId: string,
	batch: { seq: number; text: string; progress?: number | undefined; stage?: string | undefined },
): Promise<void> {
	await transaction(async (db) => {
		const { rows } = await db.query<{ log_seq: number }>(
			`SELECT log_seq FROM jobs WHERE id = $1 AND worker_id = $2 AND status = 'running' FOR UPDATE`,
			[jobId, worker.id],
		);
		if (!rows[0]) throw new HttpError(409, NOT_YOURS);
		if (batch.seq > rows[0].log_seq && batch.text !== '') {
			await db.query('INSERT INTO job_logs (job_id, seq, chunk) VALUES ($1, $2, $3)', [jobId, batch.seq, batch.text]);
		}
		await db.query(
			`UPDATE jobs
			 SET log_seq = GREATEST(log_seq, $2), heartbeat_at = now(),
			     progress = GREATEST(progress, COALESCE($3, progress)),
			     stage = COALESCE($4, stage)
			 WHERE id = $1`,
			[jobId, batch.seq, batch.progress ?? null, batch.stage ?? null],
		);
	});
}

function hexKey(cacheKey: string): string {
	return `hex/${cacheKey}.hex`;
}

function logKey(jobId: string): string {
	return `logs/${jobId}.log`;
}

/** Links the worker uploads the hex and the whole log to. */
export async function uploadUrls(worker: WorkerRow, jobId: string): Promise<{ hexUrl: string; logUrl: string }> {
	const { rows } = await pool.query<{ cache_key: string }>(
		`SELECT cache_key FROM jobs WHERE id = $1 AND worker_id = $2 AND status = 'running'`,
		[jobId, worker.id],
	);
	if (!rows[0]) throw new HttpError(409, NOT_YOURS);
	return {
		hexUrl: await presignUpload(hexKey(rows[0].cache_key)),
		logUrl: await presignUpload(logKey(jobId)),
	};
}

export interface CompleteInput {
	result: 'ok' | 'failed' | 'timeout' | 'canceled';
	error?: string | undefined;
	hex?: { filename: string; sizeBytes: number; sha256: string } | undefined;
	logUploaded: boolean;
}

export async function completeJob(worker: WorkerRow, jobId: string, input: CompleteInput): Promise<void> {
	if (input.result === 'ok' && !input.hex) {
		throw new HttpError(400, 'A successful build must have a hex');
	}
	const settings = await getSettings();

	await transaction(async (db) => {
		const { rows } = await db.query<{ cache_key: string; release_id: string; tags: string[]; target: string }>(
			`SELECT j.cache_key, j.release_id, j.tags, t.name AS target
			 FROM jobs j JOIN targets t ON t.id = j.target_id
			 WHERE j.id = $1 AND j.worker_id = $2 AND j.status = 'running'
			 FOR UPDATE OF j`,
			[jobId, worker.id],
		);
		const job = rows[0];
		if (!job) throw new HttpError(409, NOT_YOURS);

		let artifactId: string | null = null;
		if (input.result === 'ok' && input.hex) {
			// We do not trust the worker blindly: the file must really be in storage.
			const size = await objectSize(hexKey(job.cache_key));
			if (size === null) throw new HttpError(400, 'The hex was not uploaded to storage');
			if (size !== input.hex.sizeBytes) {
				throw new HttpError(400, `Hex size mismatch (uploaded ${size} B, reported ${input.hex.sizeBytes} B)`);
			}
			const artifact = await db.query<{ id: string }>(
				`INSERT INTO artifacts (cache_key, release_id, target, tags, filename, s3_key, log_s3_key, size_bytes, sha256, expires_at)
				 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() + make_interval(hours => $10))
				 ON CONFLICT (cache_key) DO UPDATE SET
				   filename = EXCLUDED.filename, s3_key = EXCLUDED.s3_key, log_s3_key = EXCLUDED.log_s3_key,
				   size_bytes = EXCLUDED.size_bytes, sha256 = EXCLUDED.sha256,
				   created_at = now(), expires_at = EXCLUDED.expires_at
				 RETURNING id`,
				[
					job.cache_key,
					job.release_id,
					job.target,
					job.tags,
					input.hex.filename.replace(/[^\w.-]/g, '_'),
					hexKey(job.cache_key),
					input.logUploaded ? logKey(jobId) : null,
					input.hex.sizeBytes,
					input.hex.sha256,
					settings.artifacts.retentionHours,
				],
			);
			artifactId = artifact.rows[0]!.id;
		}

		await db.query(
			`UPDATE jobs
			 SET status = 'finished', result = $2, error = $3, artifact_id = $4, finished_at = now(),
			     progress = CASE WHEN $2 = 'ok' THEN 100 ELSE progress END,
			     stage = NULL, log_s3_key = $5
			 WHERE id = $1`,
			[jobId, input.result, input.error?.slice(0, 2000) ?? null, artifactId, input.logUploaded ? logKey(jobId) : null],
		);
		// The whole log is in S3, the chunks in the DB are no longer needed.
		if (input.logUploaded) await db.query('DELETE FROM job_logs WHERE job_id = $1', [jobId]);
	});
}

/** The worker is shutting down: the job returns to the queue and the attempt does not count. */
export async function releaseJob(worker: WorkerRow, jobId: string): Promise<void> {
	await transaction(async (db) => {
		const { rowCount } = await db.query(
			`UPDATE jobs
			 SET status = 'queued', worker_id = NULL, started_at = NULL, heartbeat_at = NULL,
			     attempts = GREATEST(attempts - 1, 0), progress = 0, stage = NULL, log_seq = 0
			 WHERE id = $1 AND worker_id = $2 AND status = 'running'`,
			[jobId, worker.id],
		);
		if (rowCount === 0) throw new HttpError(409, NOT_YOURS);
		await db.query('DELETE FROM job_logs WHERE job_id = $1', [jobId]);
	});
}

// --- Cleanup ---------------------------------------------------------------

/**
 * Returns running jobs matching the condition to the queue; those that have used up
 * their attempts are finished as worker_lost. Returns the counts.
 */
export async function requeueOrFail(
	db: Db,
	where: string,
	params: unknown[],
): Promise<{ requeued: number; failed: number }> {
	const { jobs } = await getSettings(db);
	const maxAttemptsParam = `$${params.length + 1}`;

	const failed = await db.query(
		`UPDATE jobs
		 SET status = 'finished', result = 'worker_lost', finished_at = now(), stage = NULL,
		     error = 'Worker stopped responding'
		 WHERE status = 'running' AND (${where}) AND attempts >= ${maxAttemptsParam}`,
		[...params, jobs.maxAttempts],
	);
	const requeued = await db.query<{ id: string }>(
		`UPDATE jobs
		 SET status = 'queued', worker_id = NULL, started_at = NULL, heartbeat_at = NULL,
		     progress = 0, stage = NULL, log_seq = 0
		 WHERE status = 'running' AND (${where})
		 RETURNING id`,
		params,
	);
	if (requeued.rows.length > 0) {
		await db.query('DELETE FROM job_logs WHERE job_id = ANY($1)', [requeued.rows.map((r) => r.id)]);
	}
	return { requeued: requeued.rows.length, failed: failed.rowCount ?? 0 };
}

export interface ReapResult {
	requeued: number;
	workerLost: number;
	expired: number;
}

/** Periodic cleanup: jobs of lost workers and jobs that have waited in the queue too long. */
export async function reapJobs(): Promise<ReapResult | null> {
	return transaction(async (db) => {
		// The cleanup may run in only one API instance at a time.
		const lock = await db.query<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock(727002) AS locked');
		if (!lock.rows[0]?.locked) return null;

		const settings = await getSettings(db);
		const lost = await requeueOrFail(
			db,
			'worker_id IS NULL OR heartbeat_at < now() - make_interval(secs => $1)',
			[settings.workers.offlineAfterSeconds],
		);
		const expired = await db.query(
			`UPDATE jobs
			 SET status = 'finished', result = 'expired', finished_at = now(),
			     error = 'Job waited in the queue too long'
			 WHERE status = 'queued' AND created_at < now() - make_interval(secs => $1)`,
			[settings.jobs.queueTimeoutSeconds],
		);
		return { requeued: lost.requeued, workerLost: lost.failed, expired: expired.rowCount ?? 0 };
	});
}

// --- Administrator actions on jobs ------------------------------------------

/** Cancels a job: a queued one immediately, a running one via an instruction to the worker in the next heartbeat. */
export async function cancelJob(jobId: string): Promise<'canceled' | 'requested' | 'finished' | 'missing'> {
	const queued = await pool.query(
		`UPDATE jobs SET status = 'finished', result = 'canceled', finished_at = now(), error = 'Canceled by an administrator'
		 WHERE id = $1 AND status = 'queued'`,
		[jobId],
	);
	if ((queued.rowCount ?? 0) > 0) return 'canceled';
	const running = await pool.query(
		`UPDATE jobs SET cancel_requested = true WHERE id = $1 AND status = 'running'`,
		[jobId],
	);
	if ((running.rowCount ?? 0) > 0) return 'requested';
	const exists = await pool.query('SELECT 1 FROM jobs WHERE id = $1', [jobId]);
	return (exists.rowCount ?? 0) > 0 ? 'finished' : 'missing';
}
