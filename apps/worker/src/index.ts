import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError, api, sleep } from './api.js';
import { config } from './config.js';
import { dockerInfo, listJobContainers, removeContainer } from './docker.js';
import { imageTag, pruneImages } from './image.js';
import { JobRun, waitForAll, type ClaimedJob } from './runner.js';
import { systemStats } from './system.js';

const CLAIM_INTERVAL_MS = 2000;
const CLEANUP_INTERVAL_MS = 60_000;
const IMAGE_PRUNE_INTERVAL_MS = 10 * 60_000;

interface RegisterResponse {
	workerId: string;
	name: string;
	config: { heartbeatSeconds: number };
}

interface HeartbeatResponse {
	paused: boolean;
	stop: Array<{ id: string; reason: 'canceled' | 'lost' }>;
	config: { heartbeatSeconds: number };
}

const active = new Map<string, JobRun>();
let workerId = '';
let paused = false;
let accepting = true;
let shuttingDown = false;
let heartbeatSeconds = 5;
let dockerRootDir = '';
// Persistent warning shown next to the worker in the admin UI (e.g. builds without a sandbox).
let warning = '';

function fatal(message: string): never {
	console.error(message);
	process.exit(1);
}

/** The token is no longer valid (the worker was removed in the admin UI): there is no point in continuing. */
function exitIfRevoked(err: unknown): void {
	if (err instanceof ApiError && err.status === 401) {
		for (const run of active.values()) run.stop('lost');
		fatal('The API rejected the worker token (was the worker removed?). Exiting.');
	}
}

async function register(): Promise<void> {
	const info = await dockerInfo();
	if (!info) fatal('Docker is not available. The worker needs a running Docker.');
	dockerRootDir = info.rootDir;
	const runtime = config.runtime || info.runtime;

	if (config.runtime && !info.runtimes.includes(config.runtime)) {
		fatal(
			`Docker does not know the runtime "${config.runtime}" (WORKER_RUNTIME). Available: ${info.runtimes.join(', ')}.\n` +
				'For gVisor, install runsc and register it with Docker (see docs/PLAN.md, section "Produkce").',
		);
	}
	// runc shares the host kernel; untrusted code in a build would have nothing between it and the machine.
	if (runtime === 'runc' && !config.dev) {
		warning = 'Builds run without a sandbox (runtime runc). For production set WORKER_RUNTIME=runsc.';
		console.warn(warning);
	}

	for (let attempt = 1; ; attempt++) {
		try {
			const response = await api<RegisterResponse>('/api/worker/register', {
				hostname: config.hostname,
				version: config.version,
				runtime,
				capacity: config.concurrency,
			});
			if (!response) throw new Error('empty response');
			workerId = response.workerId;
			heartbeatSeconds = response.config.heartbeatSeconds;
			console.log(
				`Worker "${response.name}" connected to ${config.apiUrl} (runtime ${runtime}, concurrent builds ${config.concurrency})`,
			);
			return;
		} catch (err) {
			exitIfRevoked(err);
			console.error(`Registration failed (${(err as Error).message}), retrying…`);
			await sleep(Math.min(2000 * attempt, 15_000));
		}
	}
}

/**
 * Cleanup after a crash or hang: removes build containers and work directories
 * for which this process has no running job.
 */
async function cleanup(): Promise<void> {
	for (const container of await listJobContainers(workerId)) {
		if (!active.has(container.jobId)) {
			console.log(`Cleanup: removing orphaned container ${container.name}`);
			await removeContainer(container.name);
		}
	}
	const jobsDir = join(config.workDir, 'jobs');
	await mkdir(jobsDir, { recursive: true });
	for (const entry of await readdir(jobsDir)) {
		if (!active.has(entry)) {
			await rm(join(jobsDir, entry), { recursive: true, force: true }).catch(() => {});
		}
	}
}

/** Deletes build images that nobody has needed for a long time or that were built from an old recipe. */
async function pruneOldImages(): Promise<void> {
	const inUse = new Set([...active.values()].map((run) => imageTag(run.job.commit)));
	for (const tag of await pruneImages(inUse)) {
		console.log(`Cleanup: deleted unused build image ${tag}`);
	}
}

async function heartbeat(): Promise<void> {
	const system = await systemStats([dockerRootDir, config.workDir]);
	const lowDisk = system.diskFreeBytes !== null && system.diskFreeBytes < config.minFreeDiskBytes;
	accepting = !lowDisk && !shuttingDown;
	const note =
		(shuttingDown
			? 'Worker is shutting down'
			: lowDisk
				? `Low disk space (${(system.diskFreeBytes! / 1024 ** 3).toFixed(1)} GB free), not accepting new jobs`
				: warning) || undefined;

	const response = await api<HeartbeatResponse>(
		'/api/worker/heartbeat',
		{
			accepting,
			note,
			system,
			jobs: [...active.values()].map((run) => ({ id: run.id, progress: run.progress, stage: run.stage })),
		},
		10_000,
	);
	if (!response) return;

	if (response.paused !== paused) {
		console.log(response.paused ? 'Worker was paused, not accepting new jobs.' : 'Worker is accepting jobs again.');
	}
	paused = response.paused;
	heartbeatSeconds = response.config.heartbeatSeconds;
	for (const stop of response.stop) active.get(stop.id)?.stop(stop.reason);
}

async function heartbeatLoop(): Promise<void> {
	while (!shuttingDown) {
		try {
			await heartbeat();
		} catch (err) {
			exitIfRevoked(err);
			console.error(`Heartbeat failed: ${(err as Error).message}`);
		}
		await sleep(heartbeatSeconds * 1000);
	}
}

async function claimLoop(): Promise<void> {
	while (!shuttingDown) {
		let claimed = false;
		if (!paused && accepting && active.size < config.concurrency) {
			try {
				const job = await api<ClaimedJob>('/api/worker/claim');
				if (job && shuttingDown) {
					await api(`/api/worker/jobs/${job.id}/release`).catch(() => {});
				} else if (job) {
					claimed = true;
					const run = new JobRun(job, workerId);
					active.set(job.id, run);
					void run.done.finally(() => active.delete(job.id));
				}
			} catch (err) {
				exitIfRevoked(err);
				console.error(`Failed to claim a job: ${(err as Error).message}`);
			}
		}
		// After a successful claim try the next one right away (free capacity), otherwise wait a moment.
		if (!claimed) await sleep(CLAIM_INTERVAL_MS);
	}
}

async function shutdown(signal: string): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	console.log(`${signal}: shutting down, returning running jobs to the queue (${active.size})`);
	for (const run of active.values()) run.stop('shutdown');
	await waitForAll(active.values(), 30_000);
	await heartbeat().catch(() => {});
	process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await register();
await cleanup();
setInterval(() => void cleanup().catch((err: unknown) => console.error('Cleanup failed:', err)), CLEANUP_INTERVAL_MS);
void pruneOldImages().catch((err: unknown) => console.error('Deleting images failed:', err));
setInterval(
	() => void pruneOldImages().catch((err: unknown) => console.error('Deleting images failed:', err)),
	IMAGE_PRUNE_INTERVAL_MS,
);
void heartbeatLoop();
void claimLoop();
