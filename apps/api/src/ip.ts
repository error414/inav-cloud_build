import { isIPv4, isIPv6 } from 'node:net';

/**
 * Converts a client address into a key for the limits: IPv4 is kept whole, IPv6 is truncated
 * to a /64 prefix (one customer usually gets a whole /64, so the limit could otherwise be bypassed).
 */
export function rateLimitKey(ip: string): string {
	const zoneless = ip.split('%')[0] ?? ip;
	if (isIPv4(zoneless)) return zoneless;
	if (!isIPv6(zoneless)) return zoneless;

	// IPv4 mapped in IPv6 (::ffff:1.2.3.4)
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(zoneless);
	if (mapped?.[1]) return mapped[1];

	const [head = '', tail = ''] = zoneless.split('::');
	const headGroups = head === '' ? [] : head.split(':');
	const tailGroups = tail === '' ? [] : tail.split(':');
	const missing = zoneless.includes('::') ? 8 - headGroups.length - tailGroups.length : 0;
	const groups = [...headGroups, ...Array<string>(Math.max(missing, 0)).fill('0'), ...tailGroups];

	const prefix = groups
		.slice(0, 4)
		.map((g) => Number.parseInt(g, 16).toString(16))
		.join(':');
	return `${prefix}::/64`;
}
