import { buildApp } from './app.js';
import { config } from './config.js';
import { pool } from './db.js';
import { runMigrations } from './migrate.js';
import { ensureBucket } from './s3.js';
import { notifyChanged } from './events.js';
import { runCleanup } from './services/cleanup.js';
import { reapJobs } from './services/workers.js';

const app = await buildApp();

try {
	const { applied } = await runMigrations(pool);
	if (applied.length > 0) {
		app.log.info({ applied }, 'migrations applied');
	}
	// The bucket is created when missing, in dev and in production alike. Without it
	// every build fails on upload, so a failure here is logged as an error.
	try {
		if (await ensureBucket()) app.log.info({ bucket: config.s3.bucket }, 'S3 bucket created');
	} catch (err) {
		app.log.error({ err, bucket: config.s3.bucket }, 'S3 bucket is missing and could not be created');
	}
	await app.listen({ host: config.host, port: config.port });
} catch (err) {
	app.log.error(err);
	await pool.end().catch(() => {});
	process.exit(1);
}

// Queue cleanup: jobs of lost workers go back to the queue, jobs waiting too long expire.
const reaper = setInterval(() => {
	reapJobs()
		.then((result) => {
			if (result && result.requeued + result.workerLost + result.expired > 0) {
				app.log.info(result, 'queue cleanup');
				notifyChanged();
			}
		})
		.catch((err: unknown) => app.log.error(err, 'queue cleanup failed'));
}, 10_000);

// Deletes expired hex files, old logs and job history.
function cleanup(): void {
	runCleanup()
		.then((result) => {
			if (result && result.artifacts + result.logs + result.jobs + result.orphans + result.errors > 0) {
				app.log.info(result, 'storage cleanup');
				notifyChanged();
			}
		})
		.catch((err: unknown) => app.log.error(err, 'storage cleanup failed'));
}
const cleanupStart = setTimeout(cleanup, 30_000);
const cleaner = setInterval(cleanup, 5 * 60_000);

async function shutdown(signal: string): Promise<void> {
	app.log.info(`${signal}: shutting down`);
	clearInterval(reaper);
	clearTimeout(cleanupStart);
	clearInterval(cleaner);
	await app.close();
	await pool.end();
	process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
