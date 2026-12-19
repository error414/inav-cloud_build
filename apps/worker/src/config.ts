import { existsSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The worker runs directly on the host and reads its settings from the same root .env
// as the rest of the project. On a standalone machine the WORKER_* keys are enough.

/** Repository root (apps/worker/{src,dist}/config → ../../..). */
export const ROOT_DIR = fileURLToPath(new URL('../../../', import.meta.url));

// WORKER_ENV_FILE picks another file (relative to the repository root), e.g. .env.worker for a worker
// that serves a remote API from a machine whose .env belongs to a local stack.
const envFileName = process.env.WORKER_ENV_FILE || '.env';
const envFile = resolve(ROOT_DIR, envFileName);
if (envFileName !== '.env' && !existsSync(envFile)) {
	console.error(`WORKER_ENV_FILE points to ${envFile}, which does not exist.`);
	process.exit(1);
}
if (existsSync(envFile)) {
	// Variables set in the environment take precedence over the file.
	process.loadEnvFile(envFile);
}

function optional(name: string, fallback: string): string {
	const value = process.env[name];
	return value === undefined || value === '' ? fallback : value;
}

function required(name: string): string {
	const value = optional(name, '');
	if (value === '') {
		console.error(`${name} is missing in ${envFileName}. Create a worker token with ./ctl worker-add <name>.`);
		process.exit(1);
	}
	return value;
}

function int(name: string, fallback: number): number {
	const value = Number.parseInt(optional(name, String(fallback)), 10);
	if (Number.isNaN(value)) {
		console.error(`${name} in ${envFileName} is not a number`);
		process.exit(1);
	}
	return value;
}

export const config = {
	version: '0.1.0',
	apiUrl: optional('WORKER_API_URL', `http://localhost:${optional('HTTP_PORT', '8080')}`).replace(/\/+$/, ''),
	token: required('WORKER_TOKEN'),
	hostname: hostname(),
	concurrency: Math.max(1, int('WORKER_CONCURRENCY', 1)),
	/** Docker runtime for build containers; empty = Docker's default runtime. */
	runtime: optional('WORKER_RUNTIME', ''),
	buildMemory: optional('WORKER_BUILD_MEMORY', '4g'),
	buildCpus: optional('WORKER_BUILD_CPUS', ''),
	minFreeDiskBytes: int('WORKER_MIN_FREE_DISK_GB', 5) * 1024 ** 3,
	/** A build image unused for longer than this is deleted. */
	imageRetentionMs: int('WORKER_IMAGE_RETENTION_DAYS', 14) * 24 * 3600 * 1000,
	/** dev = a development machine where the sandbox is not required. */
	dev: optional('APP_ENV', 'prod') === 'dev',
	workDir: resolve(ROOT_DIR, optional('WORKER_WORK_DIR', 'var/worker')),
	buildImageDir: resolve(ROOT_DIR, 'docker/build-image'),
	/** Lock files shared by all workers on this machine (one Docker), so it is outside the work directory. */
	lockDir: resolve(optional('WORKER_LOCK_DIR', resolve(tmpdir(), 'icb-worker-locks'))),
} as const;
