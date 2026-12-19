import { ApiError, apiRetry } from './api.js';
import { config } from './config.js';
import { dockerInfo } from './docker.js';
import { imageTag, removeImagesExcept } from './image.js';

// ./ctl worker free-images: deletes every build image on this machine that no active release
// of the API needs, without waiting for the retention period. Run by hand; the worker itself
// may be running meanwhile.

interface ActiveReleasesResponse {
	releases: Array<{ name: string; commit: string }>;
}

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

if (!(await dockerInfo())) fail('Docker is not available.');

// Without the list nothing is deleted: it is the only thing that says what is still needed.
let list: ActiveReleasesResponse | null;
try {
	list = await apiRetry<ActiveReleasesResponse>('/api/worker/releases', {}, 2);
} catch (err) {
	if (err instanceof ApiError && err.status === 401) fail(`The API at ${config.apiUrl} rejected the worker token.`);
	fail(`Failed to load the active releases from ${config.apiUrl}, nothing was deleted: ${(err as Error).message}`);
}
if (!list) fail(`The API at ${config.apiUrl} returned no list of releases, nothing was deleted.`);

const keep = new Set(list.releases.map((release) => imageTag(release.commit)));
const { removed, kept } = await removeImagesExcept(keep);

for (const tag of removed) console.log(`Deleted ${tag}`);
for (const tag of kept) console.log(`Kept ${tag}: it is in use by a container`);
console.log(
	`Deleted ${removed.length} build image(s) without an active release; ${list.releases.length} active release(s) at ${config.apiUrl} keep theirs.`,
);
