// What the browser remembers between visits: the last choice and recent builds.
// None of it is sent to the server.

export interface RecentJob {
	id: string;
	release: string;
	target: string;
	createdAt: string;
}

const LAST_KEY = 'icb.last';
const RECENT_KEY = 'icb.recent';
const RECENT_MAX = 8;

function read<T>(key: string, fallback: T): T {
	try {
		const raw = localStorage.getItem(key);
		return raw === null ? fallback : (JSON.parse(raw) as T);
	} catch {
		return fallback;
	}
}

function write(key: string, value: unknown): void {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// private mode or full storage – we just don't remember anything
	}
}

export function lastChoice(): { release?: string; target?: string } {
	// Entries written before releases were called releases have the version under "build".
	const last = read<{ release?: string; build?: string; target?: string }>(LAST_KEY, {});
	return { release: last.release ?? last.build, target: last.target };
}

export function rememberChoice(release: string, target: string): void {
	write(LAST_KEY, { release, target });
}

export function recentJobs(): RecentJob[] {
	const jobs = read<Array<RecentJob & { build?: string }>>(RECENT_KEY, []);
	if (!Array.isArray(jobs)) return [];
	return jobs.map(({ build, ...job }) => ({ ...job, release: job.release ?? build ?? '' }));
}

export function rememberJob(job: RecentJob): void {
	write(RECENT_KEY, [job, ...recentJobs().filter((j) => j.id !== job.id)].slice(0, RECENT_MAX));
}

export function forgetJob(id: string): void {
	write(
		RECENT_KEY,
		recentJobs().filter((j) => j.id !== id),
	);
}
