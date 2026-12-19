import type { GroupSelection, TagType, TagVisibility } from '@inav-cloud-build/selection';

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = 'ApiError';
	}
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
	const init: RequestInit = { method };
	if (body !== undefined) {
		init.headers = { 'content-type': 'application/json' };
		init.body = JSON.stringify(body);
	}
	let response: Response;
	try {
		response = await fetch(path, init);
	} catch {
		throw new ApiError(0, 'The server is not responding. Check your connection and try again.');
	}
	const text = await response.text();
	let data: unknown;
	try {
		data = text === '' ? undefined : JSON.parse(text);
	} catch {
		data = undefined;
	}
	if (!response.ok) {
		const message = (data as { message?: string } | undefined)?.message;
		throw new ApiError(response.status, message ?? `The server returned error ${response.status}`);
	}
	return data as T;
}

export const api = {
	get: <T>(path: string) => request<T>('GET', path),
	post: <T>(path: string, body: unknown) => request<T>('POST', path, body),
};

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// --- Public API response shapes (see /api/docs) -----------------------------

export interface Release {
	name: string;
	gitRef: string;
	commit: string;
}

export interface Tag {
	key: string;
	description: string;
	default: boolean;
	/** always = offered; never = hidden, follows its default; depends = offered with the tags of dependsOn. */
	visible: TagVisibility;
	dependsOn: string[];
	/** Tags that are selected, and cannot be deselected, while this tag is selected. */
	requires: string[];
	/** switch = on or off; int = on top of that a whole number, sent as "KEY=5". */
	type: TagType;
	/** For an int tag: the number it starts with and its limits (null = no limit). */
	value: number | null;
	min: number | null;
	max: number | null;
}

export interface Group {
	name: string;
	description: string;
	/** How many of the group's tags have to be selected. */
	selection: GroupSelection;
	tags: Tag[];
}

export interface TargetInfo {
	release: string;
	target: string;
	groups: Group[];
}

export interface Job {
	id: string;
	status: 'queued' | 'running' | 'finished';
	result: 'ok' | 'failed' | 'timeout' | 'worker_lost' | 'canceled' | 'expired' | null;
	cached: boolean;
	progress: number;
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

export interface JobLog {
	chunks: Array<{ seq: number; text: string }>;
	lastSeq: number;
	finished: boolean;
	archived: boolean;
}

const enc = encodeURIComponent;

export const cloud = {
	releases: () => api.get<Release[]>('/api/releases'),
	targets: (release: string) => api.get<string[]>(`/api/releases/${enc(release)}/targets`),
	target: (release: string, target: string) =>
		api.get<TargetInfo>(`/api/releases/${enc(release)}/targets/${enc(target)}`),
	createJob: (release: string, target: string, tags: string[]) =>
		api.post<Job>('/api/jobs', { release, target, tags }),
	job: (id: string) => api.get<Job>(`/api/jobs/${enc(id)}`),
	log: (id: string, after: number) => api.get<JobLog>(`/api/jobs/${enc(id)}/log?after=${after}`),
	/** The whole log; the live chunks are gone once the job finishes. */
	logText: (id: string) => api.get<{ text: string; finished: boolean }>(`/api/jobs/${enc(id)}/log/text`),
	downloadUrl: (id: string) => `/api/jobs/${enc(id)}/download`,
	logDownloadUrl: (id: string) => `/api/jobs/${enc(id)}/log/download`,
};
