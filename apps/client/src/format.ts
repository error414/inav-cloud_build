export function bytes(value: number): string {
	const units = ['B', 'kB', 'MB', 'GB'];
	let unit = 0;
	let amount = value;
	while (amount >= 1024 && unit < units.length - 1) {
		amount /= 1024;
		unit++;
	}
	return `${amount.toLocaleString(undefined,{ maximumFractionDigits: amount >= 100 || unit === 0 ? 0 : 1 })} ${units[unit]}`;
}

export function dateTime(iso: string): string {
	return new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

export const STAGE_LABEL: Record<string, string> = {
	preparing: 'Preparing the build environment',
	building: 'Compiling firmware',
	uploading: 'Saving the hex file',
};

export const FAILURE_LABEL: Record<string, string> = {
	failed: 'Build failed',
	timeout: 'Build timed out',
	worker_lost: 'The build could not be completed',
	canceled: 'Build was canceled',
	expired: 'No build machine became available in time',
};
