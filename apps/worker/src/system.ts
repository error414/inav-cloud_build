import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';

export interface SystemStats {
	cpuPercent: number;
	cpuCount: number;
	memTotalBytes: number;
	memFreeBytes: number;
	diskTotalBytes: number | null;
	diskFreeBytes: number | null;
	/** Which directory is measured (Docker's data, or else the worker's work directory). */
	diskPath: string;
}

function cpuTimes(): { idle: number; total: number } {
	let idle = 0;
	let total = 0;
	for (const cpu of cpus()) {
		idle += cpu.times.idle;
		total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.irq + cpu.times.idle;
	}
	return { idle, total };
}

let previous = cpuTimes();

/** Machine load since the previous call. */
export async function systemStats(diskPaths: string[]): Promise<SystemStats> {
	const current = cpuTimes();
	const total = current.total - previous.total;
	const idle = current.idle - previous.idle;
	previous = current;

	// Space runs out where Docker keeps images and containers. On Windows and macOS Docker
	// runs in a virtual machine, so its directory is not visible from outside and the fallback is measured.
	const diskPath = diskPaths.find((path) => path !== '' && existsSync(path)) ?? '';
	let diskTotalBytes: number | null = null;
	let diskFreeBytes: number | null = null;
	if (diskPath) {
		try {
			const fs = await statfs(diskPath);
			diskTotalBytes = fs.blocks * fs.bsize;
			diskFreeBytes = fs.bavail * fs.bsize;
		} catch {
			// the directory cannot be read – free space stays unknown
		}
	}

	return {
		cpuPercent: total > 0 ? Math.round(((total - idle) / total) * 100) : 0,
		cpuCount: cpus().length,
		memTotalBytes: totalmem(),
		memFreeBytes: freemem(),
		diskTotalBytes,
		diskFreeBytes,
		diskPath,
	};
}
