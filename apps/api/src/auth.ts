import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { HttpError } from './errors.js';

// For now the admin UI has a single account from .env (ADMIN_USER / ADMIN_PASSWORD).
// Sign in issues a signed cookie; HTTP Basic also works, for scripts.

export const SESSION_COOKIE = 'icb_session';

function safeEqual(a: string, b: string): boolean {
	// Hashes are compared so that the input length does not reveal the password length.
	const ha = createHmac('sha256', config.admin.sessionSecret).update(a).digest();
	const hb = createHmac('sha256', config.admin.sessionSecret).update(b).digest();
	return timingSafeEqual(ha, hb);
}

export function checkCredentials(user: string, password: string): boolean {
	const userOk = safeEqual(user, config.admin.user);
	const passwordOk = safeEqual(password, config.admin.password);
	return userOk && passwordOk;
}

function sign(payload: string): string {
	return createHmac('sha256', config.admin.sessionSecret).update(payload).digest('base64url');
}

export function createSessionToken(user: string, now = Date.now()): string {
	const expires = now + config.admin.sessionHours * 3600_000;
	const payload = Buffer.from(JSON.stringify({ u: user, e: expires })).toString('base64url');
	return `${payload}.${sign(payload)}`;
}

export function verifySessionToken(token: string, now = Date.now()): string | null {
	const [payload, signature] = token.split('.');
	if (!payload || !signature) return null;
	if (!safeEqual(signature, sign(payload))) return null;
	try {
		const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { u?: unknown; e?: unknown };
		if (typeof data.u !== 'string' || typeof data.e !== 'number' || data.e < now) return null;
		// After the user name in .env changes, old sessions stop being valid.
		return data.u === config.admin.user ? data.u : null;
	} catch {
		return null;
	}
}

/** Returns the name of the signed-in administrator, or null. */
export function currentAdmin(request: FastifyRequest): string | null {
	const cookie = request.cookies[SESSION_COOKIE];
	if (cookie) {
		const user = verifySessionToken(cookie);
		if (user) return user;
	}
	const header = request.headers.authorization;
	if (header?.startsWith('Basic ')) {
		const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
		const separator = decoded.indexOf(':');
		if (separator > 0) {
			const user = decoded.slice(0, separator);
			if (checkCredentials(user, decoded.slice(separator + 1))) return user;
		}
	}
	return null;
}

/** preHandler for admin routes. */
export async function requireAdmin(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
	if (!currentAdmin(request)) {
		throw new HttpError(401, 'Sign in required');
	}
}

// Brake on password guessing: after several failures from one IP, sign in is locked for a while.
const MAX_FAILURES = 10;
const LOCK_WINDOW_MS = 15 * 60_000;
const failures = new Map<string, { count: number; first: number }>();

export function loginLockedSeconds(ip: string, now = Date.now()): number {
	const entry = failures.get(ip);
	if (!entry) return 0;
	if (now - entry.first > LOCK_WINDOW_MS) {
		failures.delete(ip);
		return 0;
	}
	return entry.count >= MAX_FAILURES ? Math.ceil((entry.first + LOCK_WINDOW_MS - now) / 1000) : 0;
}

export function recordLoginFailure(ip: string, now = Date.now()): void {
	const entry = failures.get(ip);
	if (!entry || now - entry.first > LOCK_WINDOW_MS) {
		failures.set(ip, { count: 1, first: now });
	} else {
		entry.count += 1;
	}
}

export function clearLoginFailures(ip: string): void {
	failures.delete(ip);
}
