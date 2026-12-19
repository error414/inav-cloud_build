import { useState } from 'react';
import { api, errorMessage } from '../api';
import { ago, bytes } from '../format';
import type { Settings } from '../types';
import { ErrorBox, SaveBar, useDraft, useLoad, useSaver } from '../ui';

interface Field {
	group: keyof Settings;
	key: string;
	label: string;
	hint: string;
	unit: string;
	min: number;
	/** The value in the DB uses different units than the form (e.g. bytes × MB). */
	scale?: number;
}

const SECTIONS: Array<{ title: string; fields: Field[] }> = [
	{
		title: 'Limits per IP address',
		fields: [
			{ group: 'limits', key: 'maxActiveJobsPerIp', label: 'Concurrent builds', hint: 'How many builds from one IP may be queued or running at once.', unit: 'builds', min: 1 },
			{ group: 'limits', key: 'maxJobsPerHourPerIp', label: 'Builds per hour', hint: 'Responses served from the cache are not counted.', unit: 'per hour', min: 1 },
		],
	},
	{
		title: 'File retention',
		fields: [
			{ group: 'artifacts', key: 'retentionHours', label: 'Hex files', hint: 'After this time the hex is deleted and the next request builds it again.', unit: 'hours', min: 1 },
			{ group: 'artifacts', key: 'failedLogRetentionHours', label: 'Logs of failed builds', hint: 'Kept longer so that failures can be investigated later.', unit: 'hours', min: 1 },
			{ group: 'artifacts', key: 'jobHistoryHours', label: 'Job history', hint: 'After this time a finished job disappears from the overviews.', unit: 'hours', min: 1 },
		],
	},
	{
		title: 'Builds',
		fields: [
			{ group: 'jobs', key: 'buildTimeoutSeconds', label: 'Build timeout', hint: 'When exceeded, the worker kills the build.', unit: 's', min: 30 },
			{ group: 'jobs', key: 'silenceTimeoutSeconds', label: 'Silence timeout', hint: 'The build is killed when it prints nothing for this long. 0 = disabled.', unit: 's', min: 0 },
			{ group: 'jobs', key: 'prepareTimeoutSeconds', label: 'Environment preparation timeout', hint: 'Building the build image, once per commit.', unit: 's', min: 60 },
			{ group: 'jobs', key: 'queueTimeoutSeconds', label: 'Maximum time in queue', hint: 'A job that no worker picks up in time expires.', unit: 's', min: 30 },
			{ group: 'jobs', key: 'maxAttempts', label: 'Attempts', hint: 'How many times a job is tried when the worker stops responding.', unit: '×', min: 1 },
			{ group: 'jobs', key: 'maxLogBytes', label: 'Maximum log size', hint: 'Longer output is truncated.', unit: 'MB', min: 1, scale: 1024 * 1024 },
		],
	},
	{
		title: 'Workers',
		fields: [
			{ group: 'workers', key: 'heartbeatSeconds', label: 'Heartbeat interval', hint: 'How often a worker reports in.', unit: 's', min: 1 },
			{ group: 'workers', key: 'offlineAfterSeconds', label: 'Lost after', hint: 'After this much silence the worker is considered lost and its builds return to the queue.', unit: 's', min: 5 },
			{ group: 'workers', key: 'preferWaitSeconds', label: 'Wait for the preferred worker', hint: 'A job goes first to a free worker with a higher priority, then to the one with fewer running builds. After this time any worker may take it. 0 = no preference.', unit: 's', min: 0 },
		],
	},
];

export function SettingsPage() {
	const { data, setData, error, loading } = useLoad(() => api.get<Settings>('/api/admin/settings'));
	const { draft, setDraft, dirty, reset } = useDraft(data);
	const saver = useSaver();

	if (loading && !draft) return <div className="muted">Loading…</div>;
	if (!draft) return <ErrorBox error={error} />;

	const value = (field: Field): number => {
		const raw = (draft[field.group] as Record<string, number>)[field.key] ?? 0;
		return field.scale ? Math.round((raw / field.scale) * 100) / 100 : raw;
	};
	const change = (field: Field, input: string) => {
		const parsed = Number(input);
		if (Number.isNaN(parsed)) return;
		const stored = field.scale ? Math.round(parsed * field.scale) : Math.round(parsed);
		setDraft({ ...draft, [field.group]: { ...draft[field.group], [field.key]: stored } });
	};

	return (
		<>
			<h1>Settings</h1>
			<p className="muted">Changes take effect after saving and apply to newly requested builds.</p>
			{SECTIONS.map((section) => (
				<section key={section.title} className="card form-section">
					<h2>{section.title}</h2>
					{section.fields.map((field) => (
						<label key={field.key} className="field">
							<span className="field-label">{field.label}</span>
							<span className="field-input">
								<input
									type="number"
									min={field.min}
									step={field.scale ? 'any' : 1}
									value={value(field)}
									onChange={(e) => change(field, e.target.value)}
								/>
								<span className="muted">{field.unit}</span>
							</span>
							<span className="field-hint muted">{field.hint}</span>
						</label>
					))}
				</section>
			))}
			<Maintenance />
			<SaveBar
				dirty={dirty}
				saving={saver.saving}
				error={saver.error}
				saved={saver.saved}
				onReset={() => {
					reset();
					saver.clearError();
				}}
				onSave={() => saver.run(async () => setData(await api.put<Settings>('/api/admin/settings', draft)))}
			/>
		</>
	);
}

interface Stats {
	artifacts: number;
	artifactBytes: number;
	logs: number;
	jobs: number;
	lastCleanup: {
		at: string;
		result: { artifacts: number; logs: number; jobs: number; orphans: number; errors: number } | null;
		error: string | null;
	} | null;
}

/** Storage status and manual cleanup. The actions run immediately and are not part of the form. */
function Maintenance() {
	const stats = useLoad(() => api.get<Stats>('/api/admin/maintenance'));
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	async function run(path: string) {
		setBusy(true);
		setMessage(null);
		try {
			const result = await api.post<NonNullable<NonNullable<Stats['lastCleanup']>['result']>>(path);
			setMessage(
				`Deleted: hex files ${result.artifacts}, logs ${result.logs}, jobs ${result.jobs}, orphaned files ${result.orphans}.` +
					(result.errors > 0 ? ` Files that could not be deleted: ${result.errors}; they will be retried next time.` : ''),
			);
			setError(null);
			await stats.reload();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	const data = stats.data;
	return (
		<section className="card form-section">
			<h2>Storage maintenance</h2>
			<p className="muted">
				Expired files are deleted automatically every five minutes. The buttons below act immediately, independently
				of the form above.
			</p>
			{data && (
				<dl className="details">
					<dt>Hex files</dt>
					<dd>
						{data.artifacts} ({bytes(data.artifactBytes)})
					</dd>
					<dt>Stored logs</dt>
					<dd>{data.logs}</dd>
					<dt>Jobs in history</dt>
					<dd>{data.jobs}</dd>
					<dt>Last cleanup</dt>
					<dd>
						{data.lastCleanup === null
							? 'not run since the API started'
							: data.lastCleanup.error
								? `${ago(data.lastCleanup.at)}, failed: ${data.lastCleanup.error}`
								: `${ago(data.lastCleanup.at)}, deleted: hex files ${data.lastCleanup.result?.artifacts ?? 0}, logs ${data.lastCleanup.result?.logs ?? 0}, jobs ${data.lastCleanup.result?.jobs ?? 0}`}
					</dd>
				</dl>
			)}
			<ErrorBox error={error ?? stats.error} />
			{message && <div className="alert alert-ok">{message}</div>}
			<div className="inline-form">
				<button type="button" className="btn" disabled={busy} onClick={() => run('/api/admin/maintenance/cleanup')}>
					Run cleanup now
				</button>
				<button
					type="button"
					className="btn btn-danger"
					disabled={busy}
					onClick={() => {
						if (window.confirm('Delete all finished hex files? Subsequent requests will be built again.')) {
							void run('/api/admin/maintenance/purge-cache');
						}
					}}
				>
					Purge hex cache
				</button>
			</div>
		</section>
	);
}
