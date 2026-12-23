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
	priority: number;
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

/** Changes what the administrator sets on a worker; a field left out keeps its value. */
export async function updateWorker(id: string, change: { paused?: boolean | undefined; priority?: number | undefined }): Promise<boolean> {
	const result = await pool.query(
		'UPDATE workers SET paused = COALESCE($2, paused), priority = COALESCE($3, priority) WHERE id = $1',
		[id, change.paused ?? null, change.priority ?? null],
	);
	return (result.rowCount ?? 0) > 0;
}

export interface WorkerInfo {
	id: string;
	name: string;
	status: 'new' | 'online' | 'busy' | 'offline';
	paused: boolean;
	priority: number;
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
		priority: number;
		accepting: boolean;
		stopped: boolean;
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
		else if (w.stopped || w.silent_seconds > workerSettings.offlineAfterSeconds) status = 'offline';
		else if (w.running_jobs.length > 0) status = 'busy';
		else status = 'online';
		return {
			id: w.id,
			name: w.name,
			status,
			paused: w.paused,
			priority: w.priority,
			accepting: w.accepting,
			// What an offline worker last reported about itself no longer holds.
			note: status === 'offline' ? null : w.note,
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
		'SELECT id, name, paused, capacity, priority FROM workers WHERE token_hash = $1',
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
		     registered_at = now(), last_seen_at = now(), accepting = true, note = NULL, stopped = false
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

/**
 * The worker shut down cleanly: it is offline from now on, without waiting for the silence limit.
 * Jobs it could not return itself go back to the queue. Only a new registration brings it back.
 */
export async function goodbyeWorker(worker: WorkerRow): Promise<void> {
	await pool.query(
		`UPDATE workers SET stopped = true, accepting = false, note = NULL, last_seen_at = now() WHERE id = $1`,
		[worker.id],
	);
	await requeueOrFail(pool, 'worker_id = $1', [worker.id]);
}

export interface ActiveReleases {
	repoUrl: string;
	prepareTimeoutSeconds: number;
	releases: Array<{ name: string; commit: string }>;
}

/** Releases jobs can come for (newest first): a worker prepares their build images on startup. */
export async function activeReleases(): Promise<ActiveReleases> {
	const settings = await getSettings();
	const { rows } = await pool.query<{ name: string; commit_sha: string }>(
		`SELECT name, commit_sha FROM releases
		 WHERE status = 'ready' AND commit_sha IS NOT NULL
		 ORDER BY created_at DESC, id DESC`,
	);
	return {
		repoUrl: config.inavRepoUrl,
		prepareTimeoutSeconds: settings.jobs.prepareTimeoutSeconds,
		releases: rows.map((row) => ({ name: row.name, commit: row.commit_sha })),
	};
}

// The worker caps its own log; this only bounds what a misbehaving one can store.
const MAX_IMAGE_LOG_CHARS = 2_000_000;

/**
 * Stores a chunk of the build image preparation log. The chunk with seq 1 starts a new log,
 * any other chunk that is not newer than the last stored one is ignored. Returns false for an ignored chunk.
 */
export async function appendImageLog(worker: WorkerRow, batch: { seq: number; text: string }): Promise<boolean> {
	const result = await pool.query(
		`INSERT INTO worker_image_logs AS l (worker_id, seq, log) VALUES ($1, $2, $3)
		 ON CONFLICT (worker_id) DO UPDATE SET
		   seq = EXCLUDED.seq,
		   log = CASE WHEN EXCLUDED.seq = 1 THEN EXCLUDED.log ELSE right(l.log || EXCLUDED.log, $4) END,
		   started_at = CASE WHEN EXCLUDED.seq = 1 THEN now() ELSE l.started_at END,
		   updated_at = now()
		 WHERE EXCLUDED.seq = 1 OR EXCLUDED.seq > l.seq`,
		[worker.id, batch.seq, batch.text, MAX_IMAGE_LOG_CHARS],
	);
	return (result.rowCount ?? 0) > 0;
}

export interface ImageLog {
	text: string;
	lastSeq: number;
	startedAt: string | null;
	updatedAt: string | null;
}

/** The last build image preparation log of a worker; empty if it has not prepared anything yet. */
export async function getImageLog(workerId: string): Promise<ImageLog> {
	const { rows } = await pool.query<{ seq: number; log: string; started_at: Date; updated_at: Date }>(
		'SELECT seq, log, started_at, updated_at FROM worker_image_logs WHERE worker_id = $1',
		[workerId],
	);
	const row = rows[0];
	if (!row) return { text: '', lastSeq: 0, startedAt: null, updatedAt: null };
	return {
		text: row.log,
		lastSeq: row.seq,
		startedAt: row.started_at.toISOString(),
		updatedAt: row.updated_at.toISOString(),
	};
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

/**
 * Assigns the oldest queued job to the worker, or returns null. The worker gets everything the
 * compiler has to define in `tags`: the tags of the job, the defines they bring and CLOUD_HASH,
 * the start of the build hash. The hash is not part of the cache key: it is made from it.
 * The commit is the one the job was requested for (stored with the job), not the current commit
 * of the release: the cache key was made from it.
 *
 * Workers ask on their own, so the order among them is kept by refusing: a worker gets nothing
 * while another one that can take the job right now (`preferred`) has a higher priority, or the
 * same priority and fewer running builds. That fills the first slot of every worker before the
 * second one. A job that has waited longer than `preferWaitSeconds` goes to whoever asks, so a
 * preferred worker that does not come for it cannot hold the queue.
 *
 * `missingCommits` are the commits whose build image the worker does not have yet (it is building
 * them in the background): jobs for them are skipped, so the worker keeps taking the others.
 */
export async function claimJob(worker: WorkerRow, missingCommits: string[] = []): Promise<ClaimedJob | null> {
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
		`WITH me AS (
		     SELECT count(*) AS running FROM jobs r WHERE r.worker_id = $1 AND r.status = 'running'
		 ), preferred AS (
		     SELECT 1 FROM workers o
		     CROSS JOIN LATERAL (
		         SELECT count(*) AS running FROM jobs r WHERE r.worker_id = o.id AND r.status = 'running'
		     ) load
		     WHERE o.id <> $1 AND NOT o.paused AND o.accepting AND NOT o.stopped
		       AND o.last_seen_at > now() - make_interval(secs => $3)
		       AND load.running < o.capacity
		       AND (o.priority > $4 OR (o.priority = $4 AND load.running < (SELECT running FROM me)))
		     LIMIT 1
		 ), next AS (
		     SELECT j.id FROM jobs j JOIN releases jr ON jr.id = j.release_id
		     WHERE j.status = 'queued'
		       AND (SELECT running FROM me) < $2
		       AND NOT (COALESCE(j.commit_sha, jr.commit_sha, '') = ANY($6::text[]))
		       AND (NOT EXISTS (SELECT 1 FROM preferred) OR j.created_at <= now() - make_interval(secs => $5))
		     ORDER BY j.created_at
		     FOR UPDATE OF j SKIP LOCKED
		     LIMIT 1
		 ), claimed AS (
		     UPDATE jobs SET status = 'running', worker_id = $1, started_at = now(), heartbeat_at = now(),
		                     attempts = attempts + 1, progress = 0, stage = 'preparing', log_seq = 0
		     WHERE id = (SELECT id FROM next)
		     RETURNING id, tags, defines, cache_key, attempts, release_id, target_id, commit_sha
		 )
		 SELECT c.id, array_append(c.tags || c.defines, 'CLOUD_HASH=' || left(c.cache_key, 8)) AS tags, c.attempts, r.name AS build,
		        COALESCE(c.commit_sha, r.commit_sha) AS commit_sha, t.name AS target
		 FROM claimed c JOIN releases r ON r.id = c.release_id JOIN targets t ON t.id = c.target_id`,
		[
			worker.id,
			worker.capacity,
			settings.workers.offlineAfterSeconds,
			worker.priority,
			settings.workers.preferWaitSeconds,
			missingCommits,
		],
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

/**
 * Every job uploads its hex to its own file. A rebuild of the same cache key therefore never writes
 * over the file of the hex it replaces, and deleting that old hex cannot take the new file with it.
 * The replaced file is left to the orphan sweep of the cleanup.
 */
function hexKey(jobId: string): string {
	return `hex/${jobId}.hex`;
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
		hexUrl: await presignUpload(hexKey(jobId)),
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
			const size = await objectSize(hexKey(jobId));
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
					hexKey(jobId),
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

/**
 * The worker gives the job back (it is shutting down, or it has to prepare the build image first):
 * the job returns to the queue and the attempt does not count.
 */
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
