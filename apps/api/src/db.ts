import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({
	host: config.db.host,
	port: config.db.port,
	database: config.db.database,
	user: config.db.user,
	password: config.db.password,
	max: 10,
});

/** Anything a query can run on: the pool or a client inside a transaction. */
export type Db = Pick<pg.Pool | pg.PoolClient, 'query'>;

/** Runs a function in a transaction; does a ROLLBACK on an exception. */
export async function transaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
	const client = await pool.connect();
	try {
		await client.query('BEGIN');
		const result = await fn(client);
		await client.query('COMMIT');
		return result;
	} catch (err) {
		await client.query('ROLLBACK').catch(() => {});
		throw err;
	} finally {
		client.release();
	}
}
