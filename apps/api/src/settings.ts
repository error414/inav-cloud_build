import { Type, type Static } from 'typebox';
import { pool, type Db } from './db.js';

// Operational settings edited in the admin UI. In the DB each group is one row
// of the settings table; whatever is missing in the DB comes from the defaults below.

export const SettingsSchema = Type.Object({
	limits: Type.Object({
		maxActiveJobsPerIp: Type.Integer({
			minimum: 1,
			maximum: 1000,
			description: 'How many jobs from one IP may be queued or running at once',
		}),
		maxJobsPerHourPerIp: Type.Integer({
			minimum: 1,
			maximum: 100000,
			description: 'How many jobs one IP may request per hour (responses from the cache do not count)',
		}),
	}),
	artifacts: Type.Object({
		retentionHours: Type.Integer({
			minimum: 1,
			description: 'How long until a hex file is deleted',
		}),
		failedLogRetentionHours: Type.Integer({
			minimum: 1,
			description: 'How long the log of a failed build is kept',
		}),
		jobHistoryHours: Type.Integer({
			minimum: 1,
			description: 'How long a finished job stays in the history',
		}),
	}),
	jobs: Type.Object({
		buildTimeoutSeconds: Type.Integer({
			minimum: 30,
			description: 'Hard timeout of a single build',
		}),
		silenceTimeoutSeconds: Type.Integer({
			minimum: 0,
			description: 'The build is killed if it prints nothing for this long (0 = disabled)',
		}),
		prepareTimeoutSeconds: Type.Integer({
			minimum: 60,
			description: 'Timeout for preparing the build environment (once per commit)',
		}),
		queueTimeoutSeconds: Type.Integer({
			minimum: 30,
			description: 'How long a job may wait in the queue before it expires',
		}),
		maxAttempts: Type.Integer({
			minimum: 1,
			maximum: 10,
			description: 'How many times a job is attempted when the worker stops responding',
		}),
		maxLogBytes: Type.Integer({
			minimum: 10_000,
			description: 'Maximum log size of a single build; the rest is truncated',
		}),
	}),
	workers: Type.Object({
		heartbeatSeconds: Type.Integer({
			minimum: 1,
			maximum: 60,
			description: 'How often the worker reports in',
		}),
		offlineAfterSeconds: Type.Integer({
			minimum: 5,
			description: 'After how long a silence the worker is considered lost and its jobs return to the queue',
		}),
		preferWaitSeconds: Type.Integer({
			minimum: 0,
			maximum: 600,
			description:
				'How long a job waits for the preferred worker (higher priority, or fewer running builds) before any worker may take it; 0 = no preference',
		}),
	}),
});

export type Settings = Static<typeof SettingsSchema>;

export const DEFAULT_SETTINGS: Settings = {
	limits: {
		maxActiveJobsPerIp: 3,
		maxJobsPerHourPerIp: 20,
	},
	artifacts: {
		retentionHours: 7 * 24,
		failedLogRetentionHours: 30 * 24,
		jobHistoryHours: 90 * 24,
	},
	jobs: {
		buildTimeoutSeconds: 600,
		silenceTimeoutSeconds: 180,
		prepareTimeoutSeconds: 1800,
		queueTimeoutSeconds: 3600,
		maxAttempts: 2,
		maxLogBytes: 5 * 1024 * 1024,
	},
	workers: {
		heartbeatSeconds: 5,
		offlineAfterSeconds: 30,
		preferWaitSeconds: 10,
	},
};

type Group = keyof Settings;
const GROUPS = Object.keys(DEFAULT_SETTINGS) as Group[];

export async function getSettings(db: Db = pool): Promise<Settings> {
	const { rows } = await db.query<{ key: string; value: Record<string, unknown> }>(
		'SELECT key, value FROM settings WHERE key = ANY($1)',
		[GROUPS],
	);
	const stored = new Map(rows.map((r) => [r.key, r.value]));
	const merged: Record<string, unknown> = {};
	for (const group of GROUPS) {
		merged[group] = { ...DEFAULT_SETTINGS[group], ...stored.get(group) };
	}
	return merged as Settings;
}

/** Saves the whole settings (already validated by the schema). */
export async function saveSettings(db: Db, settings: Settings): Promise<void> {
	for (const group of GROUPS) {
		await db.query(
			`INSERT INTO settings (key, value) VALUES ($1, $2)
			 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
			[group, JSON.stringify(settings[group])],
		);
	}
}
