import { createHash } from 'node:crypto';
import { pool, transaction, type Db } from '../db.js';
import { HttpError } from '../errors.js';
import { objectText } from '../s3.js';
import { getSettings } from '../settings.js';
import { effectiveGroups, findReadyRelease, findReleaseTarget, type ReleaseRow } from './catalog.js';
import { compileDefines, parseTagItem, resolve, valueProblem, violations } from '@inav-cloud-build/selection';

export interface PublicJob {
	id: string;
	status: 'queued' | 'running' | 'finished';
	result: 'ok' | 'failed' | 'timeout' | 'worker_lost' | 'canceled' | 'expired' | null;
	cached: boolean;
	progress: number;
	/** What the worker is currently doing: preparing, building, uploading. */
	stage: string | null;
	queuePosition: number | null;
	release: string;
	target: string;
	tags: string[];
	error: string | null;
	createdAt: string;
	startedAt: string | null;
	finishedAt: string | null;
	artifact: {
		filename: string;
		sizeBytes: number;
		sha256: string;
		expiresAt: string;
		downloadUrl: string;
	} | null;
}

interface JobRow {
	id: string;
	status: PublicJob['status'];
	result: PublicJob['result'];
	cached: boolean;
	progress: number;
	stage: string | null;
	queue_position: string | null;
	release: string;
	target: string;
	tags: string[];
	error: string | null;
	created_at: Date;
	started_at: Date | null;
	finished_at: Date | null;
	artifact_filename: string | null;
	artifact_size: string | null;
	artifact_sha256: string | null;
	artifact_expires_at: Date | null;
	artifact_s3_key: string | null;
}

const JOB_SELECT = `
	SELECT j.id, j.status, j.result, j.cached, j.progress, j.stage, j.tags, j.error,
	       j.created_at, j.started_at, j.finished_at,
	       r.name AS release, t.name AS target,
	       CASE WHEN j.status = 'queued' THEN (
	           SELECT count(*) + 1 FROM jobs q WHERE q.status = 'queued' AND q.created_at < j.created_at
	       ) END AS queue_position,
	       a.filename AS artifact_filename, a.size_bytes AS artifact_size, a.sha256 AS artifact_sha256,
	       a.expires_at AS artifact_expires_at, a.s3_key AS artifact_s3_key
	FROM jobs j
	JOIN releases r ON r.id = j.release_id
	JOIN targets t ON t.id = j.target_id
	LEFT JOIN artifacts a ON a.id = j.artifact_id AND a.expires_at > now()
`;

function toPublic(row: JobRow): PublicJob {
	return {
		id: row.id,
		status: row.status,
		result: row.result,
		cached: row.cached,
		progress: row.progress,
		stage: row.stage,
		queuePosition: row.queue_position === null ? null : Number(row.queue_position),
		release: row.release,
		target: row.target,
		tags: row.tags,
		error: row.error,
		createdAt: row.created_at.toISOString(),
		startedAt: row.started_at?.toISOString() ?? null,
		finishedAt: row.finished_at?.toISOString() ?? null,
		artifact:
			row.artifact_filename && row.artifact_expires_at
				? {
						filename: row.artifact_filename,
						sizeBytes: Number(row.artifact_size),
						sha256: row.artifact_sha256 ?? '',
						expiresAt: row.artifact_expires_at.toISOString(),
						downloadUrl: `/api/jobs/${row.id}/download`,
					}
				: null,
	};
}

export async function getJob(id: string, db: Db = pool): Promise<PublicJob | null> {
	const { rows } = await db.query<JobRow>(`${JOB_SELECT} WHERE j.id = $1`, [id]);
	return rows[0] ? toPublic(rows[0]) : null;
}

/** Where in S3 the hex of the given job is (null if the job has no hex or it has already expired). */
export async function getJobDownload(id: string): Promise<{ s3Key: string; filename: string } | null | undefined> {
	const { rows } = await pool.query<JobRow>(`${JOB_SELECT} WHERE j.id = $1`, [id]);
	const row = rows[0];
	if (!row) return undefined;
	if (!row.artifact_s3_key || !row.artifact_filename) return null;
	return { s3Key: row.artifact_s3_key, filename: row.artifact_filename };
}

/**
 * Build hash for the cache: the same commit, target and defines yield the same hex.
 * Its first characters are also compiled into the firmware as CLOUD_HASH (see claimJob).
 */
export function cacheKey(release: ReleaseRow, target: string, defines: string[]): string {
	const parts = [release.commit_sha, target, [...defines].sort()];
	return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export interface CreateJobInput {
	release: string;
	target: string;
	/** Omitted = the default tags of the target. */
	tags?: string[] | undefined;
	/** Key for the limits (see rateLimitKey). */
	clientIp: string;
}

export interface CreateJobResult {
	job: PublicJob;
	/** true = a new job was created; false = a response from the cache or joining a running job. */
	created: boolean;
}

/**
 * Requests a build. Order: a finished hex in the cache → joining the same queued or
 * running job → a new job in the queue. The per-IP limits apply only to the last two.
 */
export async function createJob(input: CreateJobInput): Promise<CreateJobResult> {
	return transaction(async (db) => {
		const release = await findReadyRelease(db, input.release);
		if (!release) throw new HttpError(404, `Release "${input.release}" does not exist`);

		const target = await findReleaseTarget(db, release.id, input.target);
		if (!target) throw new HttpError(404, `Release "${release.name}" does not support target "${input.target}"`);

		const catalog = await effectiveGroups(db, release.id, target.release_target_id);
		const offered = new Map(catalog.groups.flatMap((g) => g.tags).map((t) => [t.key, t]));
		// An item is "KEY", or "KEY=5" for a number tag with the number to compile it with.
		const values = new Map<string, number>();
		const picked = input.tags
			? input.tags.map((item) => {
					const parsed = parseTagItem(item);
					if (!parsed) throw new HttpError(400, `Invalid tag "${item}": write KEY, or KEY=<whole number> for a number tag`);
					if (parsed.value !== null) values.set(parsed.key, parsed.value);
					return parsed.key;
				})
			: [...offered.values()].filter((t) => t.default).map((t) => t.key);
		const unknown = picked.filter((key) => !offered.has(key));
		if (unknown.length > 0) {
			const reasons = unknown.map((key) => (catalog.unavailable.has(key) ? `${key} (${catalog.unavailable.get(key)})` : key));
			throw new HttpError(400, `Tags not available for target "${target.name}": ${reasons.join(', ')}`);
		}
		for (const [key, value] of values) {
			const problem = valueProblem(offered.get(key)!, value);
			if (problem) throw new HttpError(400, problem);
		}
		// The same rules as in the client: required tags are added, a dependent tag without
		// what it depends on is dropped, a hidden tag follows its default. What is left has
		// to satisfy the groups; that is not guessed for the caller.
		const { selected } = resolve(catalog.groups, picked);
		const problems = violations(catalog.groups, selected);
		if (problems.length > 0) throw new HttpError(400, problems.join(' '));

		const { tags, defines } = compileDefines(catalog, selected, values);
		const key = cacheKey(release, target.name, [...tags, ...defines]);

		// Concurrent requests from one IP are serialized, otherwise the limit could be exceeded.
		await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [input.clientIp]);

		// 1) A finished hex in the cache: the job is created already finished, nothing is built.
		const cached = await db.query<{ id: string }>(
			'SELECT id FROM artifacts WHERE cache_key = $1 AND expires_at > now()',
			[key],
		);
		if (cached.rows[0]) {
			const inserted = await db.query<{ id: string }>(
				`INSERT INTO jobs (release_id, target_id, tags, cache_key, status, result, cached, progress, artifact_id, finished_at, defines, commit_sha)
				 VALUES ($1, $2, $3, $4, 'finished', 'ok', true, 100, $5, now(), $6, $7)
				 RETURNING id`,
				[release.id, target.target_id, tags, key, cached.rows[0].id, defines, release.commit_sha],
			);
			return { job: await mustGet(db, inserted.rows[0]!.id), created: false };
		}

		// 2) The same build is already queued or running: join it.
		const active = await db.query<{ id: string }>(
			`SELECT id FROM jobs WHERE cache_key = $1 AND status IN ('queued', 'running')`,
			[key],
		);
		if (active.rows[0]) {
			const jobId = active.rows[0].id;
			const mine = await db.query(
				'SELECT 1 FROM job_requests WHERE job_id = $1 AND client_ip = $2',
				[jobId, input.clientIp],
			);
			if (mine.rowCount === 0) {
				await enforceLimits(db, input.clientIp);
				await db.query('INSERT INTO job_requests (job_id, client_ip) VALUES ($1, $2)', [jobId, input.clientIp]);
			}
			return { job: await mustGet(db, jobId), created: false };
		}

		// 3) A new job goes into the queue.
		await enforceLimits(db, input.clientIp);
		const inserted = await db.query<{ id: string }>(
			// The commit is stored with the job: the key was made from it, so the job is built from it
			// even if the release moves to another commit while the job waits.
			`INSERT INTO jobs (release_id, target_id, tags, cache_key, defines, commit_sha)
			 VALUES ($1, $2, $3, $4, $5, $6)
			 ON CONFLICT (cache_key) WHERE status IN ('queued', 'running') DO NOTHING
			 RETURNING id`,
			[release.id, target.target_id, tags, key, defines, release.commit_sha],
		);
		let jobId = inserted.rows[0]?.id;
		const created = jobId !== undefined;
		if (!jobId) {
			// Another IP requested the same build at the same moment.
			const raced = await db.query<{ id: string }>(
				`SELECT id FROM jobs WHERE cache_key = $1 AND status IN ('queued', 'running')`,
				[key],
			);
			jobId = raced.rows[0]?.id;
			if (!jobId) throw new HttpError(503, 'Failed to queue the job, try again');
		}
		await db.query(
			'INSERT INTO job_requests (job_id, client_ip) VALUES ($1, $2) ON CONFLICT DO NOTHING',
			[jobId, input.clientIp],
		);
		return { job: await mustGet(db, jobId), created };
	});
}

async function mustGet(db: Db, id: string): Promise<PublicJob> {
	const job = await getJob(id, db);
	if (!job) throw new Error(`Job ${id} does not exist after insert`);
	return job;
}

async function enforceLimits(db: Db, clientIp: string): Promise<void> {
	const { limits } = await getSettings(db);

	const active = await db.query<{ count: string }>(
		`SELECT count(*) FROM job_requests r JOIN jobs j ON j.id = r.job_id
		 WHERE r.client_ip = $1 AND j.status IN ('queued', 'running')`,
		[clientIp],
	);
	if (Number(active.rows[0]!.count) >= limits.maxActiveJobsPerIp) {
		throw new HttpError(
			429,
			`The limit of concurrent builds per IP address is ${limits.maxActiveJobsPerIp}. Wait until one of them finishes.`,
			{ 'retry-after': '30' },
		);
	}

	const hourly = await db.query<{ count: string; retry_after: string | null }>(
		`SELECT count(*),
		        ceil(extract(epoch FROM min(created_at) + interval '1 hour' - now())) AS retry_after
		 FROM job_requests
		 WHERE client_ip = $1 AND created_at > now() - interval '1 hour'`,
		[clientIp],
	);
	if (Number(hourly.rows[0]!.count) >= limits.maxJobsPerHourPerIp) {
		const retryAfter = Math.max(1, Number(hourly.rows[0]!.retry_after ?? 60));
		throw new HttpError(
			429,
			`The limit of builds per hour per IP address is ${limits.maxJobsPerHourPerIp}. Try again in ${Math.ceil(retryAfter / 60)} min.`,
			{ 'retry-after': String(retryAfter) },
		);
	}
}

export interface JobLog {
	chunks: Array<{ seq: number; text: string }>;
	lastSeq: number;
	/** The job has ended, no more chunks will come. */
	finished: boolean;
	/** The whole log is kept in storage; it can be downloaded via /api/jobs/{id}/log/download. */
	archived: boolean;
}

/** Live log chunks with a sequence number greater than `after`. */
export async function getJobLog(id: string, after: number): Promise<JobLog | null> {
	const job = await pool.query<{ status: string; log_s3_key: string | null }>(
		'SELECT status, log_s3_key FROM jobs WHERE id = $1',
		[id],
	);
	if (!job.rows[0]) return null;
	const { rows } = await pool.query<{ seq: number; chunk: string }>(
		'SELECT seq, chunk FROM job_logs WHERE job_id = $1 AND seq > $2 ORDER BY seq LIMIT 500',
		[id, after],
	);
	return {
		chunks: rows.map((r) => ({ seq: r.seq, text: r.chunk })),
		lastSeq: rows.at(-1)?.seq ?? after,
		finished: job.rows[0].status === 'finished',
		archived: job.rows[0].log_s3_key !== null,
	};
}

/** S3 key of the whole log: undefined = the job does not exist, null = the log is not stored (yet). */
export async function getJobLogKey(id: string): Promise<string | null | undefined> {
	const { rows } = await pool.query<{ log_s3_key: string | null }>('SELECT log_s3_key FROM jobs WHERE id = $1', [id]);
	return rows[0] === undefined ? undefined : rows[0].log_s3_key;
}

export interface AdminJob extends PublicJob {
	worker: string | null;
	attempts: number;
	cancelRequested: boolean;
	requestedBy: string[];
}

export interface JobFilter {
	status?: string | undefined;
	result?: string | undefined;
	id?: string | undefined;
	/** Exact release name. */
	release?: string | undefined;
	/** Part of the target name. */
	target?: string | undefined;
	/** Start of the job id, or part of the IP address that requested it. */
	search?: string | undefined;
}

function jobWhere(filter: JobFilter): { where: string; params: unknown[] } {
	const params = [
		filter.status ?? null,
		filter.id ?? null,
		filter.result ?? null,
		filter.release ?? null,
		filter.target?.trim() || null,
		filter.search?.trim() || null,
	];
	const where = `($1::text IS NULL OR x.status = $1)
		   AND ($2::uuid IS NULL OR x.id = $2)
		   AND ($3::text IS NULL OR x.result = $3)
		   AND ($4::text IS NULL OR x.release = $4)
		   AND ($5::text IS NULL OR position(lower($5) in lower(x.target)) > 0)
		   AND ($6::text IS NULL OR starts_with(x.id::text, lower($6)) OR EXISTS (
		       SELECT 1 FROM job_requests r WHERE r.job_id = x.id AND position($6 in r.client_ip::text) > 0
		   ))`;
	return { where, params };
}

/** List of jobs for the admin UI, newest first. */
export async function listJobs(filter: JobFilter & { limit: number; offset?: number | undefined }): Promise<AdminJob[]> {
	const { where, params } = jobWhere(filter);
	const { rows } = await pool.query<
		JobRow & { worker: string | null; attempts: number; cancel_requested: boolean; requested_by: string[] }
	>(
		`SELECT x.*, w.name AS worker, jj.attempts, jj.cancel_requested,
		        COALESCE((SELECT array_agg(r.client_ip ORDER BY r.created_at) FROM job_requests r WHERE r.job_id = x.id), '{}') AS requested_by
		 FROM (${JOB_SELECT}) x
		 JOIN jobs jj ON jj.id = x.id
		 LEFT JOIN workers w ON w.id = jj.worker_id
		 WHERE ${where}
		 ORDER BY x.created_at DESC
		 LIMIT $7 OFFSET $8`,
		[...params, filter.limit, filter.offset ?? 0],
	);
	return rows.map((row) => ({
		...toPublic(row),
		worker: row.worker,
		attempts: row.attempts,
		cancelRequested: row.cancel_requested,
		requestedBy: row.requested_by,
	}));
}

/** How many jobs match the filter. */
export async function countJobs(filter: JobFilter): Promise<number> {
	const { where, params } = jobWhere(filter);
	const { rows } = await pool.query<{ count: number }>(
		`SELECT count(*)::int AS count FROM (${JOB_SELECT}) x WHERE ${where}`,
		params,
	);
	return rows[0]?.count ?? 0;
}

/** The whole job log so far as text: from storage, or assembled from the chunks in the DB. */
export async function getJobLogText(id: string): Promise<{ text: string; lastSeq: number; finished: boolean } | null> {
	const job = await pool.query<{ status: string; log_s3_key: string | null }>(
		'SELECT status, log_s3_key FROM jobs WHERE id = $1',
		[id],
	);
	const row = job.rows[0];
	if (!row) return null;
	const finished = row.status === 'finished';
	if (row.log_s3_key) {
		return { text: (await objectText(row.log_s3_key)) ?? '', lastSeq: 0, finished };
	}
	const { rows } = await pool.query<{ seq: number; chunk: string }>(
		'SELECT seq, chunk FROM job_logs WHERE job_id = $1 ORDER BY seq',
		[id],
	);
	return { text: rows.map((r) => r.chunk).join(''), lastSeq: rows.at(-1)?.seq ?? 0, finished };
}
