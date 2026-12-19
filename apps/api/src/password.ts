import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

// Password hashes of the admin accounts kept in the DB: scrypt, with its parameters stored
// in the hash so that they can be raised later without breaking the old hashes.

const N = 16384;
const R = 8;
const P = 1;
const KEY_LENGTH = 32;

function derive(password: string, salt: Buffer, length: number, options: ScryptOptions): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(password, salt, length, options, (err, key) => (err ? reject(err) : resolve(key)));
	});
}

export async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(16);
	const key = await derive(password, salt, KEY_LENGTH, { N, r: R, p: P });
	return ['scrypt', N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
	const [scheme, n, r, p, salt, key] = hash.split('$');
	if (scheme !== 'scrypt' || !n || !r || !p || !salt || !key) return false;
	const expected = Buffer.from(key, 'base64url');
	if (expected.length === 0) return false;
	try {
		const actual = await derive(password, Buffer.from(salt, 'base64url'), expected.length, {
			N: Number(n),
			r: Number(r),
			p: Number(p),
		});
		return timingSafeEqual(actual, expected);
	} catch {
		return false;
	}
}
