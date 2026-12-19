import { ApiError, api, sleep } from './api.js';

const FLUSH_INTERVAL_MS = 500;
const FLUSH_LINES = 50;

const IMAGE_LOG_MAX_BYTES = 1024 * 1024;
const IMAGE_LOG_SEND_ATTEMPTS = 5;

/**
 * Sends the output of one build image preparation (outside any job) to the API in batches.
 *
 * The API keeps one such log per worker and the batch number 1 starts a new one, so nothing is sent
 * (and the previous log stays) until the first line. Unlike a job log it is only informative:
 * a batch the API does not take after a few attempts is dropped.
 */
export class ImageLog {
	private pending: string[] = [];
	private bytes = 0;
	private truncated = false;
	private seq = 0;
	private sending: Promise<void> = Promise.resolve();
	private timer: NodeJS.Timeout | null = null;

	/** A line from `docker build`. */
	line(text: string): void {
		this.push(text);
	}

	/** A line added by the worker itself. */
	note(text: string): void {
		this.push(`==> ${text}`);
	}

	private push(text: string): void {
		if (this.truncated) return;
		const size = Buffer.byteLength(text) + 1;
		if (this.bytes + size > IMAGE_LOG_MAX_BYTES) {
			this.truncated = true;
			text = `==> Log exceeded ${Math.round(IMAGE_LOG_MAX_BYTES / 1024)} kB, the rest of the output is not recorded.`;
		}
		this.bytes += size;
		this.pending.push(text);

		if (this.pending.length >= FLUSH_LINES) {
			this.flush();
		} else if (!this.timer) {
			this.timer = setTimeout(() => this.flush(), FLUSH_INTERVAL_MS);
		}
	}

	private flush(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.pending.length === 0) return;
		const text = `${this.pending.join('\n')}\n`;
		this.pending = [];
		const seq = ++this.seq;
		this.sending = this.sending.then(() => this.send(seq, text));
	}

	private async send(seq: number, text: string): Promise<void> {
		for (let attempt = 1; attempt <= IMAGE_LOG_SEND_ATTEMPTS; attempt++) {
			try {
				await api('/api/worker/image-log', { seq, text });
				return;
			} catch (err) {
				if (err instanceof ApiError && err.status < 500) return; // the API will never accept this batch
				if (attempt < IMAGE_LOG_SEND_ATTEMPTS) await sleep(Math.min(1000 * attempt, 5000));
			}
		}
	}

	/** Sends the rest and waits for it (at most `timeoutMs`). */
	async drain(timeoutMs = 20_000): Promise<void> {
		this.flush();
		await Promise.race([this.sending, sleep(timeoutMs)]);
	}
}

/**
 * Collects the log lines of one job and sends them to the API in batches.
 *
 * Every batch has a sequence number. An unsent batch is resent unchanged until
 * the API acknowledges it, so nothing is missing or duplicated after a connection outage.
 * The whole log is also kept in memory for the final upload to storage.
 */
export class JobLog {
	private readonly all: string[] = [];
	private pending: string[] = [];
	private bytes = 0;
	private truncated = false;
	private seq = 0;
	private sending: Promise<void> = Promise.resolve();
	private timer: NodeJS.Timeout | null = null;
	private closed = false;

	/** Time of the last line from the build (for silence detection). */
	lastOutputAt = Date.now();

	constructor(
		private readonly jobId: string,
		private readonly maxBytes: number,
		/** Current progress and stage, attached to every batch. */
		private readonly status: () => { progress: number; stage: string },
		/** The API rejected a batch because the job no longer belongs to this worker. */
		private readonly onLost: () => void,
	) {}

	/** A line from the build. */
	line(text: string): void {
		this.lastOutputAt = Date.now();
		this.push(text);
	}

	/** A line added by the worker itself. */
	note(text: string): void {
		this.push(`==> ${text}`);
	}

	private push(text: string): void {
		if (this.truncated || this.closed) return;
		const size = Buffer.byteLength(text) + 1;
		if (this.bytes + size > this.maxBytes) {
			this.truncated = true;
			text = `==> Log exceeded ${Math.round(this.maxBytes / 1024)} kB, the rest of the output is not recorded.`;
		}
		this.bytes += size;
		this.all.push(text);
		this.pending.push(text);

		if (this.pending.length >= FLUSH_LINES) {
			this.flush();
		} else if (!this.timer) {
			this.timer = setTimeout(() => this.flush(), FLUSH_INTERVAL_MS);
		}
	}

	private flush(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (this.pending.length === 0) return;
		const text = `${this.pending.join('\n')}\n`;
		this.pending = [];
		const seq = ++this.seq;
		// Batches go strictly in order; the next one waits for the previous to be acknowledged.
		this.sending = this.sending.then(() => this.send(seq, text));
	}

	private async send(seq: number, text: string): Promise<void> {
		for (let attempt = 1; ; attempt++) {
			if (this.closed) return;
			try {
				await api(`/api/worker/jobs/${this.jobId}/log`, { seq, text, ...this.status() });
				return;
			} catch (err) {
				if (err instanceof ApiError && err.status === 409) {
					this.closed = true;
					this.onLost();
					return;
				}
				if (err instanceof ApiError && err.status < 500) return; // the API will never accept this batch
				await sleep(Math.min(1000 * attempt, 5000));
			}
		}
	}

	/** Sends the rest and waits for acknowledgement (at most `timeoutMs`). */
	async drain(timeoutMs = 20_000): Promise<void> {
		this.flush();
		await Promise.race([this.sending, sleep(timeoutMs)]);
	}

	/** Stops sending (the job finished or no longer belongs to this worker). */
	close(): void {
		this.closed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	/** The whole log as text. */
	text(): string {
		return `${this.all.join('\n')}\n`;
	}
}
