import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError, api, apiRetry, sleep } from './api.js';
import { config } from './config.js';
import { dockerInfo, imageExists, listJobContainers, removeContainer } from './docker.js';
import { ensureImage, imageTag, pruneImages, touchImage } from './image.js';
import { ImageLog } from './log.js';
import { JobRun, formatDuration, formatTimestamp, waitForAll, type ClaimedJob } from './runner.js';
import { systemStats } from './system.js';

const CLAIM_INTERVAL_MS = 2000;
const CLEANUP_INTERVAL_MS = 60_000;
const IMAGE_PRUNE_INTERVAL_MS = 10 * 60_000;
// How often the worker asks for the active releases and builds the images it is missing.
const RELEASE_CHECK_INTERVAL_MS = 60_000;
// An image whose preparation failed is not tried again by the periodic check sooner than this.
const PREPARE_RETRY_MS = 30 * 60_000;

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

interface ActiveReleasesResponse {
	repoUrl: string;
	prepareTimeoutSeconds: number;
	releases: Array<{ name: string; commit: string }>;
}

const active = new Map<string, JobRun>();
// Non-empty while a build image is being prepared: the note for the admin UI. Jobs are taken meanwhile.
let preparing = '';
// Until the first check of the build images: the worker does not know yet which jobs it can take.
let starting = true;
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

// Image tags of the active releases, as of the last successful check; null until the first one.
let activeTags: Set<string> | null = null;

/**
 * Deletes build images that nobody has needed for a long time or that were built from an old recipe.
 * Images of running jobs, of the active releases and of commits waiting for a job are kept whatever
 * the retention period is, so a period of 0 deletes only what nothing needs any more.
 */
async function pruneOldImages(): Promise<void> {
	// Without the list of the active releases it is not known what is still needed.
	if (!activeTags) return;
	const inUse = new Set([
		...activeTags,
		...[...active.values()].map((run) => imageTag(run.job.commit)),
		...[...missing.keys(), ...awaitedCommits.keys()].map(imageTag),
	]);
	for (const tag of await pruneImages(inUse)) {
		console.log(`Cleanup: deleted unused build image ${tag}`);
	}
}

interface MissingImage {
	/** Releases (or the job) that need the image, for the notes and the log. */
	names: string[];
	repoUrl: string;
	timeoutMs: number;
	/** true = wanted by an active release; false = by a job for a commit no active release has. */
	fromRelease: boolean;
}

// Commits whose image is not on this machine and is waiting to be built, in the order they are built.
// The worker takes jobs meanwhile; it sends these commits with every claim, so the API gives it
// only jobs it can build right away.
const missing = new Map<string, MissingImage>();

// Commits no active release has, whose image was built for a job that went back to the queue, and when.
// The image is kept for a while so that the job finds it when it comes again.
const awaitedCommits = new Map<string, number>();
const AWAITED_MS = 60 * 60_000;

/**
 * Finds the active releases whose image is missing on this machine and has them built in the
 * background. Runs before the first claim and then periodically, which catches a release added
 * or moved to another commit while the worker runs. A failure is not fatal, see prepareFailed.
 */
async function checkReleases(startup: boolean): Promise<void> {
	let list: ActiveReleasesResponse | null;
	try {
		list = await apiRetry<ActiveReleasesResponse>('/api/worker/releases', {}, startup ? 5 : 1);
	} catch (err) {
		exitIfRevoked(err);
		console.error(`Failed to load the active releases: ${(err as Error).message}`);
		return;
	}
	if (!list) return;

	// Several releases may point to the same commit and share one image. Newest release first.
	const commits = new Map<string, string[]>();
	for (const release of list.releases) {
		commits.set(release.commit, [...(commits.get(release.commit) ?? []), release.name]);
	}

	activeTags = new Set([...commits.keys()].map(imageTag));
	for (const [commit, since] of awaitedCommits) {
		if (Date.now() - since > AWAITED_MS) awaitedCommits.delete(commit);
	}

	// A release that moved on or was removed before its image got built no longer needs it.
	for (const [commit, image] of missing) {
		if (image.fromRelease && !commits.has(commit)) missing.delete(commit);
	}
	for (const [commit, names] of commits) {
		if (missing.has(commit)) continue;
		const tag = imageTag(commit);
		const failedAt = prepareFailed.get(tag);
		if (failedAt !== undefined && Date.now() - failedAt < PREPARE_RETRY_MS) continue;
		if (await imageExists(tag)) {
			// An active release keeps its image even if no job comes for it for a long time;
			// the retention period runs from the moment the release stops being active.
			touchImage(tag);
		} else {
			missing.set(commit, { names, repoUrl: list.repoUrl, timeoutMs: list.prepareTimeoutSeconds * 1000, fromRelease: true });
		}
	}
	if (startup) console.log(`Build images of ${commits.size} active release commit(s) checked, ${missing.size} missing.`);
	startPreparing();
}

async function releaseCheckLoop(): Promise<void> {
	while (!shuttingDown) {
		await sleep(RELEASE_CHECK_INTERVAL_MS);
		if (shuttingDown) return;
		await checkReleases(false).catch((err: unknown) => console.error('Checking the build images failed:', err));
	}
}

let preparingRun: Promise<void> | null = null;

/** Starts building the missing images, one after another, unless that is already going on. */
function startPreparing(): void {
	if (preparingRun || missing.size === 0 || shuttingDown) return;
	preparingRun = prepareMissing()
		.catch((err: unknown) => {
			console.error('Preparing build images failed:', err);
			return false;
		})
		.then((goOn) => {
			preparing = '';
			preparingRun = null;
			// Something may have been added while the last log was being sent.
			if (goOn) startPreparing();
		});
}

/** Returns false if the rest has to wait for the next check of the releases (low disk space). */
async function prepareMissing(): Promise<boolean> {
	// One log for the whole round.
	const log = new ImageLog();
	try {
		while (missing.size > 0 && !shuttingDown) {
			const [commit, image] = missing.entries().next().value!;
			const rest = missing.size > 1 ? ` (${missing.size - 1} more waiting)` : '';
			preparing = `Preparing build image: ${image.names.join(', ')}${rest}`;

			const system = await systemStats([dockerRootDir, config.workDir]);
			if (system.diskFreeBytes !== null && system.diskFreeBytes < config.minFreeDiskBytes) {
				console.warn('Low disk space, not preparing the remaining build images.');
				return false;
			}
			await prepareImage(log, image.repoUrl, commit, image.names, image.timeoutMs);
			// Built or failed, the commit is no longer held back in claims (see prepareFailed).
			missing.delete(commit);
		}
		return true;
	} finally {
		await log.drain();
	}
}

/**
 * Builds the image of one commit if it is missing, outside any job. The output goes to the API
 * (the admin UI shows it next to the worker); the console gets only the end of a failed build.
 * Returns false if the image could not be built.
 */
async function prepareImage(log: ImageLog, repoUrl: string, commit: string, names: string[], timeoutMs: number): Promise<boolean> {
	const label = `${names.join(', ')} (${commit.slice(0, 12)})`;
	const tail: string[] = [];
	let started = 0;
	try {
		await ensureImage(repoUrl, commit, timeoutMs, (line) => {
			if (started === 0) {
				started = Date.now();
				console.log(`Build image for ${label} is missing, preparing it…`);
				log.note(`${formatTimestamp(new Date(started))}: preparing the build image for ${label}`);
			}
			log.line(line);
			tail.push(line);
			if (tail.length > 30) tail.shift();
		});
		if (started) {
			const message = `Build image for ${label} is ready (${formatDuration(Date.now() - started)}).`;
			console.log(message);
			log.note(message);
		}
		prepareFailed.delete(imageTag(commit));
		return true;
	} catch (err) {
		const message = `Preparing the build image for ${label} failed: ${(err as Error).message}`;
		console.error(message);
		for (const line of tail) console.error(`  ${line}`);
		log.note(message);
		prepareFailed.set(imageTag(commit), Date.now());
		return false;
	}
}

// Images whose preparation outside a job failed, and when. Such a commit is no longer held back
// in claims and a job for it is not given back: the job prepares the image itself, so it ends with
// the reason in its own log instead of waiting in the queue for nothing. The periodic check tries
// again after PREPARE_RETRY_MS (the failure may have been a network outage).
const prepareFailed = new Map<string, number>();

/** A claimed job cannot start right away: the image of its commit is not on this machine. */
async function needsImage(job: ClaimedJob): Promise<boolean> {
	const tag = imageTag(job.commit);
	return !prepareFailed.has(tag) && !(await imageExists(tag));
}

/**
 * A job came for a commit whose image the worker did not know to be missing (a job requested before
 * its release moved to another commit, an image deleted meanwhile, a release newer than the last
 * check). The job goes back to the queue, where a worker that has the image may take it, and the
 * image is built in the background like any other missing one.
 */
async function prepareForJob(job: ClaimedJob): Promise<void> {
	// From now on the claims hold this commit back, so the job does not come straight back.
	if (!missing.has(job.commit)) {
		missing.set(job.commit, {
			names: [job.build],
			repoUrl: job.repoUrl,
			timeoutMs: job.limits.prepareTimeoutSeconds * 1000,
			fromRelease: false,
		});
	}
	awaitedCommits.set(job.commit, Date.now());
	try {
		await apiRetry(`/api/worker/jobs/${job.id}/release`, {}, 3);
		console.log(`[${job.id}] the build image for ${job.build} is missing, job returned to the queue`);
	} catch (err) {
		exitIfRevoked(err);
		// The API takes the job back by itself once its heartbeat expires.
		console.error(`[${job.id}] failed to return the job to the queue: ${(err as Error).message}`);
	}
	startPreparing();
}

async function heartbeat(): Promise<void> {
	const system = await systemStats([dockerRootDir, config.workDir]);
	const lowDisk = system.diskFreeBytes !== null && system.diskFreeBytes < config.minFreeDiskBytes;
	accepting = !lowDisk && !shuttingDown && !starting;
	const note =
		(shuttingDown
			? 'Worker is shutting down'
			: lowDisk
				? `Low disk space (${(system.diskFreeBytes! / 1024 ** 3).toFixed(1)} GB free), not accepting new jobs`
				: starting
					? 'Starting, checking the build images'
					: [preparing, warning].filter(Boolean).join(' · ').slice(0, 500)) || undefined;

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
				const job = await api<ClaimedJob>('/api/worker/claim', { missingCommits: [...missing.keys()] });
				if (job && shuttingDown) {
					await api(`/api/worker/jobs/${job.id}/release`).catch(() => {});
				} else if (job && (await needsImage(job))) {
					claimed = true;
					await prepareForJob(job);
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
	if (active.size > 0) {
		// Returning the jobs takes a while: let the admin UI show what is going on meanwhile.
		void heartbeat().catch(() => {});
		for (const run of active.values()) run.stop('shutdown');
		await waitForAll(active.values(), 30_000);
	}
	// Without this the API would only notice after the silence limit that the worker is gone.
	await api('/api/worker/goodbye', undefined, 5000).catch(() => {});
	process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await register();
await cleanup();
setInterval(() => void cleanup().catch((err: unknown) => console.error('Cleanup failed:', err)), CLEANUP_INTERVAL_MS);
void heartbeatLoop();
// Jobs are taken right after this check; the missing images are built in the background.
// The check comes before the deleting: it marks the images of the active releases as needed.
await checkReleases(true).catch((err: unknown) => console.error('Checking the build images failed:', err));
await pruneOldImages().catch((err: unknown) => console.error('Deleting images failed:', err));
starting = false;
void heartbeat().catch(() => {});
void releaseCheckLoop();
setInterval(
	() => void pruneOldImages().catch((err: unknown) => console.error('Deleting images failed:', err)),
	IMAGE_PRUNE_INTERVAL_MS,
);
void claimLoop();
