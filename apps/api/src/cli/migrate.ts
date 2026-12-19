import { pool } from '../db.js';
import { runMigrations } from '../migrate.js';

try {
	const { applied, total } = await runMigrations(pool);
	if (applied.length === 0) {
		console.log(`Database is up to date (${total} migrations).`);
	} else {
		console.log(`Applied ${applied.length} of ${total} migrations:`);
		for (const name of applied) console.log(`  ${name}`);
	}
} catch (err) {
	console.error((err as Error).message);
	process.exitCode = 1;
} finally {
	await pool.end();
}
