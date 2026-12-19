import { config } from '../config.js';
import { pool } from '../db.js';
import { HttpError } from '../errors.js';
import { hashPassword } from '../password.js';

// Admin accounts kept in the DB and the sign-in log. Every account has full rights;
// the only thing that tells them apart is the name and when they expire.

export interface UserRow {
	id: string;
	username: string;
	password_hash: string;
	expires_at: Date | null;
	last_login_at: Date | null;
	created_at: Date;
}

export interface UserInfo {
	id: string;
	username: string;
	expiresAt: string | null;
	expired: boolean;
	lastLoginAt: string | null;
	createdAt: string;
}

export function isExpired(user: Pick<UserRow, 'expires_at'>, now = Date.now()): boolean {
	return user.expires_at !== null && user.expires_at.getTime() <= now;
}

function toInfo(row: UserRow): UserInfo {
	return {
		id: row.id,
		username: row.username,
		expiresAt: row.expires_at?.toISOString() ?? null,
		expired: isExpired(row),
		lastLoginAt: row.last_login_at?.toISOString() ?? null,
		createdAt: row.created_at.toISOString(),
	};
}

export async function findUserByName(username: string): Promise<UserRow | null> {
	const { rows } = await pool.query<UserRow>('SELECT * FROM users WHERE lower(username) = lower($1)', [username]);
	return rows[0] ?? null;
}

export async function listUsers(): Promise<{ builtIn: { username: string; lastLoginAt: string | null }; users: UserInfo[] }> {
	const [users, builtIn] = await Promise.all([
		pool.query<UserRow>('SELECT * FROM users ORDER BY lower(username)'),
		pool.query<{ at: Date | null }>('SELECT max(at) AS at FROM login_log WHERE success AND username = $1', [
			config.admin.user,
		]),
	]);
	return {
		builtIn: { username: config.admin.user, lastLoginAt: builtIn.rows[0]?.at?.toISOString() ?? null },
		users: users.rows.map(toInfo),
	};
}

export async function createUser(input: { username: string; password: string; expiresAt: string | null }): Promise<UserInfo> {
	// The account from .env wins at sign in, so a second one with its name could never be used.
	if (input.username.toLowerCase() === config.admin.user.toLowerCase()) {
		throw new HttpError(409, `"${input.username}" is the built-in account from .env`);
	}
	try {
		const { rows } = await pool.query<UserRow>(
			'INSERT INTO users (username, password_hash, expires_at) VALUES ($1, $2, $3) RETURNING *',
			[input.username, await hashPassword(input.password), input.expiresAt],
		);
		return toInfo(rows[0]!);
	} catch (err) {
		if ((err as { code?: string }).code === '23505') {
			throw new HttpError(409, `User "${input.username}" already exists`);
		}
		throw err;
	}
}

/** Changes the password, the expiry, or both; what is left out stays. Returns null when the user does not exist. */
export async function updateUser(
	id: string,
	change: { password?: string; expiresAt?: string | null },
): Promise<UserInfo | null> {
	const sets: string[] = [];
	const values: unknown[] = [id];
	if (change.password !== undefined) {
		values.push(await hashPassword(change.password));
		sets.push(`password_hash = $${values.length}`);
	}
	if (change.expiresAt !== undefined) {
		values.push(change.expiresAt);
		sets.push(`expires_at = $${values.length}`);
	}
	const { rows } = await pool.query<UserRow>(
		sets.length > 0 ? `UPDATE users SET ${sets.join(', ')} WHERE id = $1 RETURNING *` : 'SELECT * FROM users WHERE id = $1',
		values,
	);
	return rows[0] ? toInfo(rows[0]) : null;
}

export async function deleteUser(id: string): Promise<boolean> {
	const result = await pool.query('DELETE FROM users WHERE id = $1', [id]);
	return (result.rowCount ?? 0) > 0;
}

// --- Sign-in log -------------------------------------------------------------

export type LoginFailure = 'unknown_user' | 'wrong_password' | 'expired';

export async function recordLogin(entry: {
	username: string;
	ip: string;
	userAgent: string | undefined;
	failure: LoginFailure | null;
}): Promise<void> {
	// The name and the browser come from the request, so they are cut to a sane length.
	await pool.query('INSERT INTO login_log (username, ip, user_agent, success, reason) VALUES ($1, $2, $3, $4, $5)', [
		entry.username.slice(0, 64),
		entry.ip,
		entry.userAgent?.slice(0, 300) ?? null,
		entry.failure === null,
		entry.failure,
	]);
	if (entry.failure === null) {
		await pool.query('UPDATE users SET last_login_at = now() WHERE lower(username) = lower($1)', [entry.username]);
	}
}

export interface LoginEntry {
	id: string;
	at: string;
	username: string;
	ip: string | null;
	userAgent: string | null;
	success: boolean;
	reason: string | null;
}

export async function listLogins(filter: {
	search?: string;
	outcome?: 'success' | 'failure';
	limit: number;
	offset: number;
}): Promise<{ items: LoginEntry[]; total: number }> {
	const where: string[] = [];
	const values: unknown[] = [];
	if (filter.search) {
		values.push(filter.search.toLowerCase());
		where.push(`(strpos(lower(username), $${values.length}) > 0 OR strpos(lower(COALESCE(ip, '')), $${values.length}) > 0)`);
	}
	if (filter.outcome) where.push(filter.outcome === 'success' ? 'success' : 'NOT success');
	const condition = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

	const [items, total] = await Promise.all([
		pool.query<{
			id: string;
			at: Date;
			username: string;
			ip: string | null;
			user_agent: string | null;
			success: boolean;
			reason: string | null;
		}>(
			`SELECT * FROM login_log ${condition} ORDER BY at DESC, id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
			[...values, filter.limit, filter.offset],
		),
		pool.query<{ total: number }>(`SELECT count(*)::int AS total FROM login_log ${condition}`, values),
	]);
	return {
		items: items.rows.map((row) => ({
			id: row.id,
			at: row.at.toISOString(),
			username: row.username,
			ip: row.ip,
			userAgent: row.user_agent,
			success: row.success,
			reason: row.reason,
		})),
		total: total.rows[0]?.total ?? 0,
	};
}
