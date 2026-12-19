import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from './config.js';
import { docker, imageExists, listBuildImages, removeImage } from './docker.js';
import { withMachineLock } from './lock.js';

// Build image: one per INAV commit (toolchain, sources, cmake configure).
// The worker builds it itself, outside any job: on startup for every active release, later when a job
// comes for a commit whose image is missing (the job is given back first). Only if that fails does
// the next job for the commit build the image itself.

// A recipe change (any file the image is built from) yields a different tag, so the image is rebuilt.
const RECIPE_FILES = ['Dockerfile', 'icb-build', 'cloud-build.cmake'];
const recipeHash = createHash('sha256');
for (const file of RECIPE_FILES) recipeHash.update(readFileSync(join(config.buildImageDir, file)));
const recipe = recipeHash.digest('hex').slice(0, 8);

export function imageTag(commit: string): string {
	return `icb-build:${commit.slice(0, 12)}-${recipe}`;
}

const building = new Map<string, Promise<void>>();

// A `docker build` left running after the worker exits would go on without its lock.
const runningBuilds = new Set<() => void>();
process.on('exit', () => {
	for (const kill of runningBuilds) kill();
});

/**
 * Ensures the image for a commit exists. Concurrent jobs for the same commit wait
 * for a single shared build; the build output goes to the job that started it.
 * Other workers on the same machine (same Docker) wait for it as well.
 */
export async function ensureImage(
	repoUrl: string,
	commit: string,
	timeoutMs: number,
	onLine: (line: string) => void,
): Promise<string> {
	const tag = imageTag(commit);
	touchImage(tag);
	if (await imageExists(tag)) return tag;

	let pending = building.get(tag);
	if (pending) {
		onLine('Another job is already preparing the build environment for this commit, waiting for it…');
	} else {
		pending = withMachineLock(
			`image-${tag}`,
			() => onLine('Another worker on this machine is already preparing this build environment, waiting for it…'),
			async () => {
				// The worker we waited for has most likely just built it.
				if (await imageExists(tag)) return;
				await buildImage(tag, repoUrl, commit, timeoutMs, onLine);
			},
		).finally(() => building.delete(tag));
		building.set(tag, pending);
	}
	await pending;
	return tag;
}

async function buildImage(
	tag: string,
	repoUrl: string,
	commit: string,
	timeoutMs: number,
	onLine: (line: string) => void,
): Promise<void> {
	const build = docker(
		[
			'build',
			'--progress=plain',
			'--tag',
			tag,
			'--build-arg',
			`INAV_REPO=${repoUrl}`,
			'--build-arg',
			`INAV_COMMIT=${commit}`,
			config.buildImageDir,
		],
		{ onLine },
	);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		build.kill();
	}, timeoutMs);
	runningBuilds.add(build.kill);
	const code = await build.done;
	runningBuilds.delete(build.kill);
	clearTimeout(timer);

	if (timedOut) throw new Error(`Preparing the build environment exceeded the ${Math.round(timeoutMs / 1000)} s limit`);
	if (code !== 0) throw new Error(`Preparing the build environment failed (docker build exited with code ${code})`);
}

// --- Deleting old images ----------------------------------------------------

// When each image was last used. Docker does not track this itself.
const USAGE_FILE = join(config.workDir, 'images.json');

function loadUsage(): Record<string, number> {
	try {
		return JSON.parse(readFileSync(USAGE_FILE, 'utf8')) as Record<string, number>;
	} catch {
		return {};
	}
}

function saveUsage(usage: Record<string, number>): void {
	try {
		writeFileSync(USAGE_FILE, JSON.stringify(usage, null, 2));
	} catch {
		// without a record the image is just deleted later
	}
}

/** Records that the image is needed now: by a job, or by a release that is still active. */
export function touchImage(tag: string): void {
	const usage = loadUsage();
	usage[tag] = Date.now();
	saveUsage(usage);
}

/**
 * Deletes every build image on this machine except those in `keep`, whatever its age.
 * An image a container is still using stays. Returns the deleted tags and those that could not be deleted.
 */
export async function removeImagesExcept(keep: Set<string>): Promise<{ removed: string[]; kept: string[] }> {
	const usage = loadUsage();
	const removed: string[] = [];
	const kept: string[] = [];
	for (const tag of await listBuildImages()) {
		if (keep.has(tag)) continue;
		if (await removeImage(tag)) {
			removed.push(tag);
			delete usage[tag];
		} else {
			kept.push(tag);
		}
	}
	saveUsage(usage);
	return { removed, kept };
}

/**
 * Deletes build images that are no longer needed: those built from an old recipe
 * (they will never be used again) and those no job has needed for a long time.
 * Images in `inUse` are kept. Returns the deleted tags.
 */
export async function pruneImages(inUse: Set<string>): Promise<string[]> {
	const usage = loadUsage();
	const present = await listBuildImages();
	const removed: string[] = [];
	const now = Date.now();

	for (const tag of present) {
		if (inUse.has(tag) || building.has(tag)) continue;
		const stale = !tag.endsWith(`-${recipe}`);
		// An image without a record (e.g. after the work directory was deleted) starts counting from now.
		usage[tag] ??= now;
		if (stale || now - usage[tag] > config.imageRetentionMs) {
			if (await removeImage(tag)) {
				removed.push(tag);
				delete usage[tag];
			}
		}
	}
	for (const tag of Object.keys(usage)) {
		if (!present.includes(tag)) delete usage[tag];
	}
	saveUsage(usage);
	return removed;
}
