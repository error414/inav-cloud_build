import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

// apps/api/migrations – the same relative path from both src/ and dist/.
const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));

// An arbitrary fixed number; the lock prevents multiple instances from running migrations concurrently.
const ADVISORY_LOCK_ID = 727_001;

export interface MigrationResult {
	applied: string[];
	total: number;
}

/**
 * Runs the migrations not yet applied (*.sql files in alphabetical order),
 * each in its own transaction.
 */
export async function runMigrations(pool: pg.Pool): Promise<MigrationResult> {
	const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
	const client = await pool.connect();
	const applied: string[] = [];

	try {
		await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_ID]);
		await client.query(`
			CREATE TABLE IF NOT EXISTS schema_migrations (
				name       text PRIMARY KEY,
				applied_at timestamptz NOT NULL DEFAULT now()
			)
		`);
		const done = new Set(
			(await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name),
		);

		for (const file of files) {
			if (done.has(file)) continue;
			const sql = await readFile(MIGRATIONS_DIR + file, 'utf8');
			try {
				await client.query('BEGIN');
				await client.query(sql);
				await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
				await client.query('COMMIT');
			} catch (err) {
				await client.query('ROLLBACK');
				throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
			}
			applied.push(file);
		}
	} finally {
		await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_ID]).catch(() => {});
		client.release();
	}

	return { applied, total: files.length };
}
