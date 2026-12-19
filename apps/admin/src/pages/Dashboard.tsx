import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { ago, bytes, duration, jobState } from '../format';
import { useLive, useNow } from '../live';
import type { Job } from '../types';
import { Badge, ErrorBox, Progress } from '../ui';
import { WorkerCard } from './Workers';

export function Dashboard() {
	const { snapshot } = useLive();
	const now = useNow();
	const [error, setError] = useState<string | null>(null);
	const [storage, setStorage] = useState<Storage | null>(null);

	// Storage figures are not part of the live channel: they are read again whenever
	// a job finishes (the newest finished job changes) and once a minute.
	const lastFinished = snapshot?.recent[0]?.id;
	useEffect(() => {
		let cancelled = false;
		const load = () =>
			api
				.get<Storage>('/api/admin/maintenance')
				.then((data) => !cancelled && setStorage(data))
				.catch(() => {});
		void load();
		const timer = setInterval(() => void load(), 60_000);
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [lastFinished]);

	async function cancel(job: Job) {
		if (!window.confirm(`Cancel build ${job.release} / ${job.target}?`)) return;
		try {
			await api.post(`/api/admin/jobs/${job.id}/cancel`);
			setError(null);
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	if (!snapshot) return <div className="muted">Loading live overview…</div>;
	const { workers, running, queued, recent } = snapshot;
	const capacity = workers
		.filter((w) => (w.status === 'online' || w.status === 'busy') && !w.paused && w.accepting)
		.reduce((sum, w) => sum + w.capacity, 0);

	const diskUsed = storage?.disk ? Math.round((1 - storage.disk.freeBytes / storage.disk.totalBytes) * 100) : null;

	return (
		<>
			<h1>Dashboard</h1>
			<ErrorBox error={error} />

			<div className="stats">
				<Stat label="Running" value={running.length} hint={`capacity ${capacity}`} />
				<Stat label="Queued" value={queued.length} />
				<Stat
					label="Workers online"
					value={workers.filter((w) => w.status === 'online' || w.status === 'busy').length}
					hint={`of ${workers.length}`}
				/>
				<Stat
					label="Hex files stored"
					value={storage ? storage.artifacts : '–'}
					hint={storage ? bytes(storage.artifactBytes) : undefined}
				/>
				<Stat
					label="Server disk used"
					value={diskUsed === null ? '–' : `${diskUsed} %`}
					hint={storage?.disk ? `${bytes(storage.disk.freeBytes)} free of ${bytes(storage.disk.totalBytes)}` : undefined}
					tone={diskUsed === null ? undefined : diskUsed >= 90 ? 'bad' : diskUsed >= 75 ? 'warn' : undefined}
				/>
			</div>

			{capacity === 0 && queued.length > 0 && (
				<div className="alert alert-warn">
					Jobs are waiting in the queue, but no worker is accepting them. Start a worker with <code>./ctl worker</code>.
				</div>
			)}

			<section>
				<h2>Running builds</h2>
				{running.length === 0 ? (
					<p className="muted">Nothing is running right now.</p>
				) : (
					<table className="table">
						<thead>
							<tr>
								<th>Release</th>
								<th>Target</th>
								<th>Status</th>
								<th className="col-progress">Progress</th>
								<th>Running for</th>
								<th>Worker</th>
								<th />
							</tr>
						</thead>
						<tbody>
							{running.map((job) => (
								<tr key={job.id}>
									<td>{job.release}</td>
									<td>
										<Link to={`/jobs/${job.id}`}>{job.target}</Link>
									</td>
									<td>
										<StateBadge job={job} />
									</td>
									<td>
										<Progress value={job.progress} />
									</td>
									<td>{duration(job.startedAt, null, now)}</td>
									<td>{job.worker ?? '–'}</td>
									<td className="actions">
										<button type="button" className="btn btn-small" onClick={() => cancel(job)} disabled={job.cancelRequested}>
											Cancel
										</button>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</section>

			<section>
				<h2>Queue</h2>
				{queued.length === 0 ? (
					<p className="muted">The queue is empty.</p>
				) : (
					<table className="table">
						<thead>
							<tr>
								<th>Position</th>
								<th>Release</th>
								<th>Target</th>
								<th>Waiting</th>
								<th>Requested by</th>
								<th />
							</tr>
						</thead>
						<tbody>
							{queued.map((job) => (
								<tr key={job.id}>
									<td>{job.queuePosition}</td>
									<td>{job.release}</td>
									<td>
										<Link to={`/jobs/${job.id}`}>{job.target}</Link>
									</td>
									<td>{duration(job.createdAt, null, now)}</td>
									<td className="mono">{job.requestedBy.join(', ')}</td>
									<td className="actions">
										<button type="button" className="btn btn-small" onClick={() => cancel(job)}>
											Cancel
										</button>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</section>

			<section>
				<h2>Workers</h2>
				{workers.length === 0 ? (
					<p className="muted">
						No workers. Add one on the <Link to="/workers">Workers</Link> page.
					</p>
				) : (
					<div className="cards">
						{workers.map((worker) => (
							<WorkerCard key={worker.id} worker={worker} now={now} />
						))}
					</div>
				)}
			</section>

			<section>
				<h2>Recently finished</h2>
				<p>
					<Link to="/jobs">All jobs</Link>
				</p>
				{recent.length === 0 ? (
					<p className="muted">None yet.</p>
				) : (
					<table className="table">
						<thead>
							<tr>
								<th>Finished</th>
								<th>Release</th>
								<th>Target</th>
								<th>Result</th>
								<th>Duration</th>
								<th>Worker</th>
							</tr>
						</thead>
						<tbody>
							{recent.map((job) => (
								<tr key={job.id}>
									<td title={job.finishedAt ?? ''}>{ago(job.finishedAt, now)}</td>
									<td>{job.release}</td>
									<td>
										<Link to={`/jobs/${job.id}`}>{job.target}</Link>
									</td>
									<td>
										<StateBadge job={job} />
										{job.error && job.result !== 'ok' && <span className="muted cell-note">{job.error}</span>}
									</td>
									<td>{job.cached ? '–' : duration(job.startedAt, job.finishedAt)}</td>
									<td>{job.worker ?? '–'}</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</section>
		</>
	);
}

export function StateBadge({ job }: { job: Job }) {
	const state = jobState(job);
	return <Badge tone={state.tone}>{state.label}</Badge>;
}

interface Storage {
	artifacts: number;
	artifactBytes: number;
	disk: { totalBytes: number; freeBytes: number } | null;
}

export function Stat({
	label,
	value,
	hint,
	tone,
}: {
	label: string;
	value: number | string;
	hint?: string | undefined;
	tone?: 'warn' | 'bad' | undefined;
}) {
	return (
		<div className={tone ? `stat stat-${tone}` : 'stat'}>
			<div className="stat-value">{value}</div>
			<div className="stat-label">
				{label}
				{hint && <span className="muted"> · {hint}</span>}
			</div>
		</div>
	);
}
