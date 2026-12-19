import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError, apiRetry, sleep, upload } from './api.js';
import { config } from './config.js';
import { docker, dockerOutput, removeContainer } from './docker.js';
import { ensureImage } from './image.js';
import { JobLog } from './log.js';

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

/** Why a job is being stopped early. */
export type StopReason =
	| 'canceled' // canceled by an administrator
	| 'lost' // the API has reassigned or finished it in the meantime
	| 'shutdown' // the worker is shutting down
	| 'timeout' // exceeded the build time limit
	| 'silence'; // produced no output for a long time

type Result = 'ok' | 'failed' | 'timeout' | 'canceled';

export function containerName(jobId: string): string {
	return `icb-job-${jobId}`;
}

export function jobDir(jobId: string): string {
	return join(config.workDir, 'jobs', jobId);
}

/** Progress from ninja output: "[123/456] …" → percent. */
export function parseProgress(line: string): number | null {
	const match = /^\[(\d+)\/(\d+)\]/.exec(line);
	if (!match) return null;
	const total = Number(match[2]);
	if (total === 0) return null;
	// 100 % is set by the API only after the hex is uploaded successfully.
	return Math.min(99, Math.floor((Number(match[1]) / total) * 100));
}

/** Date and time for the build log: "2026-12-21 14:03:22 UTC". */
export function formatTimestamp(date: Date): string {
	return `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** Duration for the build log: "1 min 23 s" or "45 s". */
export function formatDuration(ms: number): string {
	const seconds = Math.round(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	return minutes > 0 ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

/** One running job: prepares the environment, builds the target, uploads the result and cleans up. */
export class JobRun {
	progress = 0;
	stage = 'preparing';
	readonly done: Promise<void>;

	private readonly startedAt = Date.now();
	private stopReason: StopReason | null = null;
	private stopListeners: Array<() => void> = [];
	private readonly log: JobLog;

	constructor(
		readonly job: ClaimedJob,
		private readonly workerId: string,
	) {
		this.log = new JobLog(
			job.id,
			job.limits.maxLogBytes,
			() => ({ progress: this.progress, stage: this.stage }),
			() => this.stop('lost'),
		);
		this.done = this.run().catch((err: unknown) => {
			console.error(`[${job.id}] unexpected error:`, err);
		});
	}

	get id(): string {
		return this.job.id;
	}

	/** Stops the job. The first reason wins. */
	stop(reason: StopReason): void {
		if (this.stopReason) return;
		this.stopReason = reason;
		for (const listener of this.stopListeners.splice(0)) listener();
	}

	private onStop(listener: () => void): void {
		if (this.stopReason) listener();
		else this.stopListeners.push(listener);
	}

	private stopped(): Promise<void> {
		return new Promise((resolve) => this.onStop(resolve));
	}

	private async run(): Promise<void> {
		const { job } = this;
		const name = containerName(job.id);
		const dir = jobDir(job.id);
		console.log(`[${job.id}] ${job.build} / ${job.target} (attempt ${job.attempt})`);

		let result: Result = 'failed';
		let error: string | undefined;
		let hex: { path: string; filename: string } | undefined;

		try {
			await mkdir(dir, { recursive: true });

			// 1) Build environment for the commit. It normally exists already (the worker prepares it outside
			//    jobs); it is built here only after that preparation failed, or if the image was deleted meanwhile.
			this.log.note(`Build started: ${formatTimestamp(new Date(this.startedAt))}`);
			this.log.note(`ID: ${job.id}`);
			this.log.note(`Commit: ${job.commit}`);
			this.log.note(`Build ${job.build}, target ${job.target}`);
			this.log.note('Preparing the build environment');
			const image = await Promise.race([
				ensureImage(job.repoUrl, job.commit, job.limits.prepareTimeoutSeconds * 1000, (line) => this.log.line(line)),
				this.stopped().then(() => null),
			]);

			// 2) The build itself.
			if (image && !this.stopReason) {
				this.stage = 'building';
				this.log.note(`Starting the build of target ${job.target}`);
				const code = await this.build(image, name);

				if (!this.stopReason) {
					if (code === 0) {
						hex = await this.collectHex(name, dir);
						if (hex) result = 'ok';
						else error = 'The build finished without errors, but no hex file was produced';
					} else if (code === 137) {
						error = `The build was killed, most likely because of memory (limit ${config.buildMemory})`;
					} else {
						error = `The build failed (exit code ${code})`;
					}
				}
			}
		} catch (err) {
			error = (err as Error).message;
		}

		// 3) An early stop overrides the build result.
		switch (this.stopReason) {
			case 'timeout':
				result = 'timeout';
				error = `The build exceeded the time limit of ${job.limits.buildTimeoutSeconds} s`;
				break;
			case 'silence':
				result = 'timeout';
				error = `The build produced no output for ${job.limits.silenceTimeoutSeconds} s and was stopped`;
				break;
			case 'canceled':
				result = 'canceled';
				error = 'Canceled by an administrator';
				break;
			default:
				break;
		}
		if (error) this.log.note(error);

		// 4) Report the result.
		try {
			if (this.stopReason === 'lost') {
				console.log(`[${job.id}] job no longer belongs to this worker, discarding`);
			} else if (this.stopReason === 'shutdown') {
				await apiRetry(`/api/worker/jobs/${job.id}/release`, {}, 2);
				console.log(`[${job.id}] returned to the queue`);
			} else {
				await this.report(result, error, hex);
				console.log(`[${job.id}] ${result}${error ? `: ${error}` : ''}`);
			}
		} catch (err) {
			// The API takes the job back by itself once the heartbeat expires.
			console.error(`[${job.id}] failed to report the result: ${(err as Error).message}`);
		} finally {
			// 5) Cleanup always runs, however the job ended.
			this.log.close();
			await removeContainer(name);
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	}

	/** Runs the build container and watches the time limit and silence. Returns the exit code. */
	private async build(image: string, name: string): Promise<number> {
		const { job } = this;
		const args = [
			'run',
			'--name',
			name,
			'--label',
			`icb.worker=${this.workerId}`,
			'--label',
			`icb.job=${job.id}`,
			// The build has no network, no extra privileges and no access to anything on the host.
			'--network=none',
			'--cap-drop=ALL',
			'--security-opt=no-new-privileges',
			'--pids-limit=1024',
			`--memory=${config.buildMemory}`,
			// The hex goes to an anonymous volume. Under gVisor (runsc) the container's own filesystem
			// stays inside the sandbox, so `docker cp` would find /out empty. Removed with the container.
			'--volume',
			'/out',
			'--env',
			`ICB_TAGS=${job.tags.join(' ')}`,
		];
		if (config.runtime) args.push(`--runtime=${config.runtime}`);
		if (config.buildCpus) args.push(`--cpus=${config.buildCpus}`);
		args.push(image, job.target);

		this.log.lastOutputAt = Date.now();
		const run = docker(args, {
			onLine: (line) => {
				this.log.line(line);
				const progress = parseProgress(line);
				if (progress !== null && progress > this.progress) this.progress = progress;
			},
		});

		const timeout = setTimeout(() => this.stop('timeout'), job.limits.buildTimeoutSeconds * 1000);
		const silenceMs = job.limits.silenceTimeoutSeconds * 1000;
		const silence = setInterval(() => {
			if (silenceMs > 0 && Date.now() - this.log.lastOutputAt > silenceMs) this.stop('silence');
		}, 1000);
		// `docker kill` stops the container; killing just the client would leave it running.
		// Repeated until the build ends: the stop request may arrive before the container exists.
		let finished = false;
		this.onStop(() => {
			void (async () => {
				while (!finished) {
					await dockerOutput(['kill', name]);
					await sleep(1000);
				}
			})();
		});

		try {
			return await run.done;
		} finally {
			finished = true;
			clearTimeout(timeout);
			clearInterval(silence);
		}
	}

	/** Copies the hex from the container into the work directory. */
	private async collectHex(name: string, dir: string): Promise<{ path: string; filename: string } | undefined> {
		const out = join(dir, 'out');
		const copy = await dockerOutput(['cp', `${name}:/out/.`, out]);
		if (copy.code !== 0) {
			this.log.note(`Failed to copy the hex file from the container: ${copy.lines.join(' ')}`);
			return undefined;
		}
		const filename = (await readdir(out)).find((file) => file.endsWith('.hex'));
		return filename ? { path: join(out, filename), filename } : undefined;
	}

	/** Uploads the hex and the log to storage and reports the result to the API. */
	private async report(result: Result, error: string | undefined, hex?: { path: string; filename: string }): Promise<void> {
		const { job } = this;
		this.stage = 'uploading';

		let urls: { hexUrl: string; logUrl: string } | null = null;
		try {
			urls = await apiRetry<{ hexUrl: string; logUrl: string }>(`/api/worker/jobs/${job.id}/uploads`);
		} catch (err) {
			if (err instanceof ApiError && err.status === 409) throw err;
			this.log.note(`Failed to get the upload links: ${(err as Error).message}`);
		}

		let hexInfo: { filename: string; sizeBytes: number; sha256: string } | undefined;
		if (result === 'ok' && hex) {
			try {
				if (!urls) throw new Error('upload link is missing');
				const data = await readFile(hex.path);
				await upload(urls.hexUrl, data, 'application/octet-stream');
				hexInfo = {
					filename: hex.filename,
					sizeBytes: data.length,
					sha256: createHash('sha256').update(data).digest('hex'),
				};
				this.log.note(`Done: ${hex.filename} (${data.length} B)`);
				this.log.note(`SHA-256: ${hexInfo.sha256}`);
			} catch (err) {
				result = 'failed';
				error = `Failed to upload the hex file to storage: ${(err as Error).message}`;
				this.log.note(error);
			}
		}

		this.log.note(`Total build time: ${formatDuration(Date.now() - this.startedAt)}`);
		await this.log.drain();
		let logUploaded = false;
		if (urls) {
			try {
				await upload(urls.logUrl, Buffer.from(this.log.text()), 'text/plain; charset=utf-8');
				logUploaded = true;
			} catch (err) {
				console.error(`[${job.id}] failed to upload the log: ${(err as Error).message}`);
			}
		}

		await apiRetry(`/api/worker/jobs/${job.id}/complete`, { result, error, hex: hexInfo, logUploaded });
	}
}

/** Waits for all jobs to finish, at most `timeoutMs`. */
export async function waitForAll(runs: Iterable<JobRun>, timeoutMs: number): Promise<void> {
	await Promise.race([Promise.all([...runs].map((run) => run.done)), sleep(timeoutMs)]);
}
