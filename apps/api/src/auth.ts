import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { HttpError } from './errors.js';
import { rateLimitKey } from './ip.js';
import { hashPassword, verifyPassword } from './password.js';
import { findUserByName, isExpired, type LoginFailure } from './services/users.js';

// Two kinds of admin accounts: the built-in one from .env (ADMIN_USER / ADMIN_PASSWORD; never
// expires, used by scripts) and the accounts in the DB (table users; password hash and optional
// expiry). All have full rights, except that an account with an expiry cannot manage accounts
// (otherwise it could lift its own expiry). Sign in issues a signed cookie; HTTP Basic also
// works, for scripts.

export const SESSION_COOKIE = 'icb_session';

/** A signed-in administrator. */
export interface Identity {
	user: string;
	/** The account has an expiry, so it may not manage accounts. */
	temporary: boolean;
}

function safeEqual(a: string, b: string): boolean {
	// Hashes are compared so that the input length does not reveal the password length.
	const ha = createHmac('sha256', config.admin.sessionSecret).update(a).digest();
	const hb = createHmac('sha256', config.admin.sessionSecret).update(b).digest();
	return timingSafeEqual(ha, hb);
}

function sign(payload: string): string {
	return createHmac('sha256', config.admin.sessionSecret).update(payload).digest('base64url');
}

/** Ties a session to the password it was created with: after the password changes, old sessions stop being valid. */
function passwordKey(passwordHash: string): string {
	return sign(`password:${passwordHash}`).slice(0, 16);
}

/** The same for the built-in account: changing ADMIN_PASSWORD in .env ends its sessions. */
const BUILT_IN_KEY = sign(`env-password:${config.admin.password}`).slice(0, 16);

// Checked for a name that has no account, so that the answer takes as long as for one that has.
const DUMMY_HASH = hashPassword(randomBytes(16).toString('hex'));

export type AuthResult =
	| ({ ok: true; /** Goes into the session token. */ key: string } & Identity)
	| { ok: false; reason: LoginFailure };

export async function authenticate(user: string, password: string): Promise<AuthResult> {
	const userOk = safeEqual(user, config.admin.user);
	const passwordOk = safeEqual(password, config.admin.password);
	if (userOk) {
		return passwordOk
			? { ok: true, user: config.admin.user, temporary: false, key: BUILT_IN_KEY }
			: { ok: false, reason: 'wrong_password' };
	}

	const account = await findUserByName(user);
	if (!account) {
		await verifyPassword(password, await DUMMY_HASH);
		return { ok: false, reason: 'unknown_user' };
	}
	if (!(await verifyPassword(password, account.password_hash))) return { ok: false, reason: 'wrong_password' };
	if (isExpired(account)) return { ok: false, reason: 'expired' };
	return {
		ok: true,
		user: account.username,
		temporary: account.expires_at !== null,
		key: passwordKey(account.password_hash),
	};
}

export function createSessionToken(user: string, key: string, now = Date.now()): string {
	const expires = now + config.admin.sessionHours * 3600_000;
	const payload = Buffer.from(JSON.stringify({ u: user, e: expires, k: key })).toString('base64url');
	return `${payload}.${sign(payload)}`;
}

// Tokens that were signed out before they expired: signature → expiry. Kept in memory, so a
// restart of the API forgets them; such a token then works again until its own expiry.
const revoked = new Map<string, number>();

/** The content of a token with a valid signature that has not expired, or null. */
function readToken(token: string, now: number): { u: string; e: number; k: unknown; signature: string } | null {
	const [payload, signature] = token.split('.');
	if (!payload || !signature) return null;
	if (!safeEqual(signature, sign(payload))) return null;
	let data: { u?: unknown; e?: unknown; k?: unknown };
	try {
		data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as typeof data;
	} catch {
		return null;
	}
	if (typeof data.u !== 'string' || typeof data.e !== 'number' || data.e < now) return null;
	return { u: data.u, e: data.e, k: data.k, signature };
}

/** Sign out: the token stops being valid even for someone who kept a copy of the cookie. */
export function revokeSessionToken(token: string, now = Date.now()): void {
	const data = readToken(token, now);
	if (!data) return;
	for (const [signature, expires] of revoked) {
		if (expires < now) revoked.delete(signature);
	}
	revoked.set(data.signature, data.e);
}

export async function verifySession(token: string, now = Date.now()): Promise<Identity | null> {
	const data = readToken(token, now);
	if (!data || revoked.has(data.signature)) return null;
	// After the user name or the password in .env changes, old sessions of the built-in account
	// stop being valid.
	if (data.u === config.admin.user) {
		return data.k === BUILT_IN_KEY ? { user: data.u, temporary: false } : null;
	}
	// An account in the DB is looked up every time: it may have been deleted, have expired,
	// or have a new password since the session started.
	const account = await findUserByName(data.u);
	if (!account || isExpired(account, now) || data.k !== passwordKey(account.password_hash)) return null;
	return { user: account.username, temporary: account.expires_at !== null };
}

/** Returns the name of the administrator the token belongs to, or null. */
export async function verifySessionToken(token: string, now = Date.now()): Promise<string | null> {
	return (await verifySession(token, now))?.user ?? null;
}

// One request is authenticated once, however many hooks ask.
const identities = new WeakMap<FastifyRequest, Identity | null>();

async function identify(request: FastifyRequest): Promise<Identity | null> {
	const cookie = request.cookies[SESSION_COOKIE];
	if (cookie) {
		const identity = await verifySession(cookie);
		if (identity) return identity;
	}
	const header = request.headers.authorization;
	if (header?.startsWith('Basic ')) {
		const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
		const separator = decoded.indexOf(':');
		if (separator > 0) {
			// The same brake on password guessing as for the sign-in form. A success does not clear
			// the failures here, so that a valid account cannot be used to reset the count.
			const locked = loginLockedSeconds(request.ip);
			if (locked > 0) {
				throw new HttpError(429, 'Too many failed attempts, try again later', { 'retry-after': String(locked) });
			}
			const result = await authenticate(decoded.slice(0, separator), decoded.slice(separator + 1));
			if (result.ok) return { user: result.user, temporary: result.temporary };
			recordLoginFailure(request.ip);
		}
	}
	return null;
}

/** Returns the signed-in administrator, or null. */
export async function currentIdentity(request: FastifyRequest): Promise<Identity | null> {
	if (identities.has(request)) return identities.get(request) ?? null;
	const identity = await identify(request);
	identities.set(request, identity);
	return identity;
}

/** Returns the name of the signed-in administrator, or null. */
export async function currentAdmin(request: FastifyRequest): Promise<string | null> {
	return (await currentIdentity(request))?.user ?? null;
}

/** preHandler for admin routes. */
export async function requireAdmin(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
	if (!(await currentAdmin(request))) {
		throw new HttpError(401, 'Sign in required');
	}
}

/** preHandler for routes that change admin accounts: not for an account with an expiry. */
export async function requireUserManager(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
	const identity = await currentIdentity(request);
	if (!identity) throw new HttpError(401, 'Sign in required');
	if (identity.temporary) {
		throw new HttpError(403, 'An account with an expiry cannot manage accounts');
	}
}

// Brake on password guessing: after several failures from one address, sign in is locked for a
// while. IPv6 is counted per /64, which is what one customer usually gets.
const MAX_FAILURES = 10;
const LOCK_WINDOW_MS = 15 * 60_000;
/** Above this many entries the expired ones are thrown out. */
const SWEEP_SIZE = 10_000;
const failures = new Map<string, { count: number; first: number }>();

export function loginLockedSeconds(ip: string, now = Date.now()): number {
	const key = rateLimitKey(ip);
	const entry = failures.get(key);
	if (!entry) return 0;
	if (now - entry.first > LOCK_WINDOW_MS) {
		failures.delete(key);
		return 0;
	}
	return entry.count >= MAX_FAILURES ? Math.ceil((entry.first + LOCK_WINDOW_MS - now) / 1000) : 0;
}

export function recordLoginFailure(ip: string, now = Date.now()): void {
	const key = rateLimitKey(ip);
	const entry = failures.get(key);
	if (entry && now - entry.first <= LOCK_WINDOW_MS) {
		entry.count += 1;
		return;
	}
	if (failures.size >= SWEEP_SIZE) {
		for (const [other, { first }] of failures) {
			if (now - first > LOCK_WINDOW_MS) failures.delete(other);
		}
	}
	failures.set(key, { count: 1, first: now });
}

export function clearLoginFailures(ip: string): void {
	failures.delete(rateLimitKey(ip));
}
