import { config } from './config.js';

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = 'ApiError';
	}
}

/** Calls the worker API. Returns the response body, or null on 204. */
export async function api<T>(path: string, body: unknown = {}, timeoutMs = 30_000): Promise<T | null> {
	const response = await fetch(`${config.apiUrl}${path}`, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${config.token}`,
			'content-type': 'application/json',
		},
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (response.status === 204) return null;
	const text = await response.text();
	if (!response.ok) {
		let message = text;
		try {
			message = (JSON.parse(text) as { message?: string }).message ?? text;
		} catch {
			// the response is not JSON (e.g. a proxy error page)
		}
		throw new ApiError(response.status, message.slice(0, 500));
	}
	return JSON.parse(text) as T;
}

/**
 * Like api(), but retries transient errors (network, 5xx).
 * 4xx errors are the server's answer and are thrown immediately.
 */
export async function apiRetry<T>(path: string, body: unknown = {}, attempts = 5): Promise<T | null> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return await api<T>(path, body);
		} catch (err) {
			if (err instanceof ApiError && err.status < 500) throw err;
			lastError = err;
			if (attempt < attempts) await sleep(Math.min(1000 * 2 ** (attempt - 1), 10_000));
		}
	}
	throw lastError;
}

/** Uploads data to a presigned URL. */
export async function upload(url: string, data: Buffer, contentType: string): Promise<void> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			const response = await fetch(url, {
				method: 'PUT',
				headers: { 'content-type': contentType },
				body: new Uint8Array(data),
				signal: AbortSignal.timeout(120_000),
			});
			if (response.ok) return;
			lastError = new Error(`Storage returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
		} catch (err) {
			lastError = err;
		}
		if (attempt < 3) await sleep(2000);
	}
	throw lastError;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
