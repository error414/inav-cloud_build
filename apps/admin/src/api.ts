export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = 'ApiError';
	}
}

/** Called when the API responds with 401 (the session has expired). */
let onUnauthorized: () => void = () => {};
export function setUnauthorizedHandler(handler: () => void): void {
	onUnauthorized = handler;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
	const init: RequestInit = { method, credentials: 'same-origin' };
	if (body !== undefined) {
		init.headers = { 'content-type': 'application/json' };
		init.body = JSON.stringify(body);
	}
	let response: Response;
	try {
		response = await fetch(path, init);
	} catch {
		throw new ApiError(0, 'The server is not responding. Check the connection and try again.');
	}
	if (response.status === 204) return undefined as T;

	const text = await response.text();
	let data: unknown;
	try {
		data = text === '' ? undefined : JSON.parse(text);
	} catch {
		data = undefined;
	}
	if (!response.ok) {
		if (response.status === 401 && path !== '/api/admin/login') onUnauthorized();
		const message = (data as { message?: string } | undefined)?.message;
		throw new ApiError(response.status, message ?? `The server returned error ${response.status}`);
	}
	return data as T;
}

export const api = {
	get: <T>(path: string) => request<T>('GET', path),
	post: <T>(path: string, body: unknown = {}) => request<T>('POST', path, body),
	put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
	patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
	delete: <T>(path: string) => request<T>('DELETE', path),
};

export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
