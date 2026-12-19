import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { sleep } from './api.js';
import { config } from './config.js';

// A lock shared by all workers on this machine (they share one Docker). It is a file holding
// the PID of its owner, so a lock left behind by a crashed worker is recognised and taken over.
// The lock only saves work: without it two workers would build the same image twice.

const POLL_MS = 1000;
/** A lock file without a readable PID is considered abandoned after this time. */
const EMPTY_LOCK_GRACE_MS = 10_000;

const held = new Set<string>();

process.on('exit', () => {
	for (const file of held) {
		try {
			unlinkSync(file);
		} catch {
			// nothing to do while exiting
		}
	}
});

function ownerGone(file: string): boolean {
	let pid: number;
	try {
		pid = Number.parseInt(readFileSync(file, 'utf8'), 10);
	} catch {
		return false; // released in the meantime; the next attempt to take it decides
	}
	if (Number.isNaN(pid)) {
		// Created but not written yet, or left empty by a crash right at that moment.
		try {
			return Date.now() - statSync(file).mtimeMs > EMPTY_LOCK_GRACE_MS;
		} catch {
			return false;
		}
	}
	try {
		process.kill(pid, 0);
		return false;
	} catch (err) {
		// EPERM = the process exists, it just belongs to another user.
		return (err as NodeJS.ErrnoException).code === 'ESRCH';
	}
}

/**
 * Runs `fn` while holding the machine-wide lock `name`. Waits as long as another worker holds it;
 * `onWait` is called once when the waiting starts. If the lock directory cannot be used, `fn` runs
 * without a lock.
 */
export async function withMachineLock<T>(name: string, onWait: () => void, fn: () => Promise<T>): Promise<T> {
	const file = join(config.lockDir, `${name.replace(/[^\w.-]/g, '_')}.lock`);
	let locked = false;
	let waiting = false;

	for (;;) {
		try {
			mkdirSync(config.lockDir, { recursive: true });
			const fd = openSync(file, 'wx');
			try {
				writeSync(fd, String(process.pid));
			} finally {
				closeSync(fd);
			}
			locked = true;
			held.add(file);
			break;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
				console.warn(`Lock ${file} cannot be used (${(err as Error).message}), continuing without it.`);
				break;
			}
		}
		if (ownerGone(file)) {
			try {
				unlinkSync(file);
			} catch {
				// someone else removed it first
			}
			continue;
		}
		if (!waiting) {
			waiting = true;
			onWait();
		}
		await sleep(POLL_MS);
	}

	try {
		return await fn();
	} finally {
		if (locked) {
			held.delete(file);
			try {
				unlinkSync(file);
			} catch {
				// already gone
			}
		}
	}
}
