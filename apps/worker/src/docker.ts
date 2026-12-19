import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface RunOptions {
	/** Called for every line of stdout and stderr. */
	onLine?: (line: string) => void;
}

export interface RunningProcess {
	/** Exit code; -1 if the process could not be started. */
	done: Promise<number>;
	kill: () => void;
}

/** Runs `docker <args>` and reads the output line by line. */
export function docker(args: string[], options: RunOptions = {}): RunningProcess {
	const child = spawn('docker', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
	const streams = [child.stdout, child.stderr].map(
		(stream) =>
			new Promise<void>((resolve) => {
				const lines = createInterface({ input: stream });
				lines.on('line', (line) => options.onLine?.(line));
				lines.on('close', resolve);
			}),
	);
	const done = new Promise<number>((resolve) => {
		child.on('error', (err) => {
			options.onLine?.(`failed to start docker: ${err.message}`);
			resolve(-1);
		});
		// Also wait until the output is fully read, otherwise the last lines would be lost.
		child.on('close', (code) => void Promise.all(streams).then(() => resolve(code ?? -1)));
	});
	return { done, kill: () => child.kill() };
}

/** Runs a docker command and returns its output. */
export async function dockerOutput(args: string[]): Promise<{ code: number; lines: string[] }> {
	const lines: string[] = [];
	const code = await docker(args, { onLine: (line) => lines.push(line) }).done;
	return { code, lines };
}

export async function imageExists(tag: string): Promise<boolean> {
	return (await dockerOutput(['image', 'inspect', '--format', '{{.Id}}', tag])).code === 0;
}

export async function removeContainer(name: string): Promise<void> {
	await dockerOutput(['rm', '--force', '--volumes', name]);
}

/** Containers (including stopped ones) with the given label: name and value of the `icb.job` label. */
export async function listJobContainers(workerId: string): Promise<Array<{ name: string; jobId: string }>> {
	const { code, lines } = await dockerOutput([
		'ps',
		'--all',
		'--filter',
		`label=icb.worker=${workerId}`,
		'--format',
		'{{.Names}}\t{{.Label "icb.job"}}',
	]);
	if (code !== 0) return [];
	return lines
		.map((line) => line.split('\t'))
		.filter((parts): parts is [string, string] => parts.length === 2 && parts[0] !== '')
		.map(([name, jobId]) => ({ name, jobId }));
}

/** Docker's default runtime (runc, runsc, …), all installed runtimes and the data directory. */
export async function dockerInfo(): Promise<{ runtime: string; runtimes: string[]; rootDir: string } | null> {
	const { code, lines } = await dockerOutput([
		'info',
		'--format',
		'{{.DefaultRuntime}}\t{{.DockerRootDir}}\t{{json .Runtimes}}',
	]);
	const [runtime, rootDir, runtimesJson] = (lines[0] ?? '').split('\t');
	if (code !== 0 || !runtime) return null;
	let runtimes: string[] = [runtime];
	try {
		runtimes = Object.keys(JSON.parse(runtimesJson ?? '{}') as Record<string, unknown>);
	} catch {
		// older Docker without a runtime list – only the default one remains
	}
	return { runtime, runtimes, rootDir: rootDir ?? '' };
}

/** Tags of all build images on this machine. */
export async function listBuildImages(): Promise<string[]> {
	const { code, lines } = await dockerOutput(['image', 'ls', 'icb-build', '--format', '{{.Repository}}:{{.Tag}}']);
	return code === 0 ? lines.filter((line) => line.startsWith('icb-build:')) : [];
}

/** Deletes an image. Returns false if a container is still using it. */
export async function removeImage(tag: string): Promise<boolean> {
	return (await dockerOutput(['image', 'rm', tag])).code === 0;
}
