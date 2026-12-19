import type { Job, Worker } from './types';

export function bytes(value: number | null | undefined): string {
	if (value === null || value === undefined) return '–';
	const units = ['B', 'kB', 'MB', 'GB', 'TB'];
	let unit = 0;
	let amount = value;
	while (amount >= 1024 && unit < units.length - 1) {
		amount /= 1024;
		unit++;
	}
	return `${amount.toLocaleString(undefined, { maximumFractionDigits: amount >= 100 || unit === 0 ? 0 : 1 })} ${units[unit]}`;
}

export function dateTime(iso: string | null | undefined): string {
	if (!iso) return '–';
	return new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'medium' });
}

/** "5 s ago", "3 min ago", … */
export function ago(iso: string | null | undefined, now = Date.now()): string {
	if (!iso) return 'never';
	const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
	if (seconds < 60) return `${seconds} s ago`;
	if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
	if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
	return `${Math.round(seconds / 86400)} d ago`;
}

export function duration(fromIso: string | null, toIso: string | null, now = Date.now()): string {
	if (!fromIso) return '–';
	const seconds = Math.max(0, Math.round(((toIso ? new Date(toIso).getTime() : now) - new Date(fromIso).getTime()) / 1000));
	if (seconds < 60) return `${seconds} s`;
	return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

/** A length of time given in seconds: "42 s", "3 min 5 s", "2 h 10 min". */
export function seconds(value: number | null | undefined): string {
	if (value === null || value === undefined) return '–';
	const total = Math.round(value);
	if (total < 60) return `${total} s`;
	if (total < 3600) return `${Math.floor(total / 60)} min ${total % 60} s`;
	return `${Math.floor(total / 3600)} h ${Math.floor((total % 3600) / 60)} min`;
}

export const RESULT_LABEL: Record<string, string> = {
	ok: 'Done',
	failed: 'Build failed',
	timeout: 'Timed out',
	worker_lost: 'Worker lost',
	canceled: 'Canceled',
	expired: 'Expired in queue',
};

export const STAGE_LABEL: Record<string, string> = {
	preparing: 'Preparing environment',
	building: 'Building',
	uploading: 'Uploading',
};

export type Tone = 'ok' | 'bad' | 'warn' | 'info' | 'muted';

export function jobState(job: Pick<Job, 'status' | 'result' | 'stage' | 'cached' | 'cancelRequested'>): {
	label: string;
	tone: Tone;
} {
	if (job.status === 'queued') return { label: 'Queued', tone: 'muted' };
	if (job.status === 'running') {
		if (job.cancelRequested) return { label: 'Canceling', tone: 'warn' };
		return { label: STAGE_LABEL[job.stage ?? ''] ?? 'Running', tone: 'info' };
	}
	if (job.result === 'ok') return { label: job.cached ? 'Cached' : 'Done', tone: 'ok' };
	if (job.result === 'canceled' || job.result === 'expired') {
		return { label: RESULT_LABEL[job.result] ?? job.result, tone: 'warn' };
	}
	return { label: RESULT_LABEL[job.result ?? ''] ?? 'Unknown', tone: 'bad' };
}

export function workerState(worker: Worker): { label: string; tone: Tone } {
	if (worker.status === 'new') return { label: 'Not connected', tone: 'muted' };
	if (worker.status === 'offline') return { label: 'Offline', tone: 'bad' };
	if (worker.paused) return { label: 'Paused', tone: 'warn' };
	if (!worker.accepting) return { label: 'Not accepting jobs', tone: 'warn' };
	if (worker.status === 'busy') return { label: 'Busy', tone: 'info' };
	return { label: 'Online', tone: 'ok' };
}
