import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { bytes, dateTime, duration } from '../format';
import { useLive } from '../live';
import type { ReleaseSummary, Job } from '../types';
import { ErrorBox, Pager, useDebounced, useLoad } from '../ui';
import { StateBadge } from './Dashboard';

const PAGE_SIZE = 50;

// One "State" filter covers both the job status and, for finished jobs, the result.
const STATES: Array<{ value: string; label: string; query: string }> = [
	{ value: '', label: 'All states', query: '' },
	{ value: 'queued', label: 'Queued', query: 'status=queued' },
	{ value: 'running', label: 'Running', query: 'status=running' },
	{ value: 'ok', label: 'Done', query: 'result=ok' },
	{ value: 'failed', label: 'Build failed', query: 'result=failed' },
	{ value: 'timeout', label: 'Timed out', query: 'result=timeout' },
	{ value: 'worker_lost', label: 'Worker lost', query: 'result=worker_lost' },
	{ value: 'canceled', label: 'Canceled', query: 'result=canceled' },
	{ value: 'expired', label: 'Expired in queue', query: 'result=expired' },
];

const DELETE_NOTE =
	'The hex file and log are deleted too. Other jobs with the same release, target and tags share that hex file and lose it as well.';

export function Jobs() {
	const { snapshot } = useLive();
	const [state, setState] = useState('');
	const [release, setRelease] = useState('');
	const [target, setTarget] = useState('');
	const [search, setSearch] = useState('');
	const [page, setPage] = useState(0);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [busy, setBusy] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [message, setMessage] = useState<string | null>(null);

	const targetQuery = useDebounced(target);
	const searchQuery = useDebounced(search);

	const releases = useLoad(() => api.get<ReleaseSummary[]>('/api/admin/releases'));

	const query = new URLSearchParams(STATES.find((s) => s.value === state)?.query ?? '');
	if (release) query.set('release', release);
	if (targetQuery.trim()) query.set('target', targetQuery.trim());
	if (searchQuery.trim()) query.set('search', searchQuery.trim());
	const filterKey = query.toString();
	query.set('limit', String(PAGE_SIZE));
	query.set('offset', String(page * PAGE_SIZE));
	const url = `/api/admin/jobs?${query.toString()}`;

	const jobs = useLoad(() => api.get<{ items: Job[]; total: number }>(url), [url]);

	// A changed filter starts from the first page with nothing selected.
	useEffect(() => {
		setPage(0);
		setSelected(new Set());
	}, [filterKey]);

	// The list follows the live channel: reload when jobs start, finish or get queued.
	const liveKey = snapshot
		? `${snapshot.running.map((j) => j.id).join()}|${snapshot.queued.length}|${snapshot.recent[0]?.id ?? ''}`
		: '';
	const reload = jobs.reload;
	useEffect(() => {
		if (liveKey !== '') void reload();
	}, [liveKey, reload]);

	const items = jobs.data?.items ?? [];
	const total = jobs.data?.total ?? 0;
	const deletable = items.filter((job) => job.status === 'finished');
	const chosen = deletable.filter((job) => selected.has(job.id));
	const filtered = filterKey !== '';

	function toggle(id: string) {
		setSelected((current) => {
			const next = new Set(current);
			if (!next.delete(id)) next.add(id);
			return next;
		});
	}

	async function remove(ids: string[]) {
		const what = ids.length === 1 ? 'this job' : `${ids.length} jobs`;
		if (!window.confirm(`Delete ${what}? ${DELETE_NOTE}`)) return;
		setBusy(true);
		setMessage(null);
		try {
			const result = await api.post<{ deleted: number; active: number; missing: number }>('/api/admin/jobs/delete', {
				ids,
			});
			setMessage(
				`Deleted jobs: ${result.deleted}.` +
					(result.active > 0 ? ` Skipped because they have not finished yet: ${result.active}.` : ''),
			);
			setActionError(null);
			setSelected(new Set());
			// Deleting the last rows of the last page would leave an empty page.
			if (page > 0 && result.deleted >= items.length) setPage(page - 1);
			else await jobs.reload();
		} catch (err) {
			setActionError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<>
			<div className="page-head">
				<h1>Jobs</h1>
				<button
					type="button"
					className="btn btn-danger"
					disabled={busy || chosen.length === 0}
					onClick={() => void remove(chosen.map((job) => job.id))}
				>
					Delete selected ({chosen.length})
				</button>
			</div>
			<p className="muted">
				Every firmware build that was requested. Deleting a job also deletes its hex file and log; a queued or running
				job has to be canceled first.
			</p>

			<div className="filters">
				<label>
					State
					<select value={state} onChange={(e) => setState(e.target.value)}>
						{STATES.map((s) => (
							<option key={s.value} value={s.value}>
								{s.label}
							</option>
						))}
					</select>
				</label>
				<label>
					Release
					<select value={release} onChange={(e) => setRelease(e.target.value)}>
						<option value="">All releases</option>
						{(releases.data ?? []).map((b) => (
							<option key={b.id} value={b.name}>
								{b.name}
							</option>
						))}
					</select>
				</label>
				<label>
					Target
					<input type="search" value={target} onChange={(e) => setTarget(e.target.value)} placeholder="e.g. MATEKF4" />
				</label>
				<label>
					Job ID or IP address
					<input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="e.g. 3ee8 or 192.168" />
				</label>
				{filtered && (
					<button
						type="button"
						className="btn"
						onClick={() => {
							setState('');
							setRelease('');
							setTarget('');
							setSearch('');
						}}
					>
						Clear filters
					</button>
				)}
			</div>

			<ErrorBox error={actionError ?? jobs.error ?? releases.error} />
			{message && <div className="alert alert-ok">{message}</div>}

			{jobs.loading && !jobs.data ? (
				<div className="muted">Loading…</div>
			) : items.length === 0 ? (
				<p className="muted">{filtered ? 'No jobs match the filters.' : 'No jobs yet.'}</p>
			) : (
				<div className="table-wrap">
					<table className="table">
						<thead>
							<tr>
								<th>
									<input
										type="checkbox"
										aria-label="Select all finished jobs on this page"
										disabled={deletable.length === 0}
										checked={deletable.length > 0 && chosen.length === deletable.length}
										onChange={(e) => setSelected(new Set(e.target.checked ? deletable.map((job) => job.id) : []))}
									/>
								</th>
								<th>Requested</th>
								<th>Release</th>
								<th>Target</th>
								<th>State</th>
								<th>Hex file</th>
								<th>Duration</th>
								<th>Worker</th>
								<th>Requested by</th>
								<th />
							</tr>
						</thead>
						<tbody>
							{items.map((job) => (
								<tr key={job.id}>
									<td>
										<input
											type="checkbox"
											aria-label={`Select job ${job.release} / ${job.target}`}
											disabled={job.status !== 'finished'}
											checked={selected.has(job.id)}
											onChange={() => toggle(job.id)}
										/>
									</td>
									<td>{dateTime(job.createdAt)}</td>
									<td>{job.release}</td>
									<td>
										<Link to={`/jobs/${job.id}`}>{job.target}</Link>
										{job.tags.length > 0 && <span className="muted cell-note">{job.tags.join(' ')}</span>}
									</td>
									<td>
										<StateBadge job={job} />
										{job.error && job.result !== 'ok' && <span className="muted cell-note">{job.error}</span>}
									</td>
									<td>
										{job.artifact ? (
											<a href={job.artifact.downloadUrl}>{bytes(job.artifact.sizeBytes)}</a>
										) : job.result === 'ok' ? (
											<span className="muted">deleted</span>
										) : (
											'–'
										)}
									</td>
									<td>{job.cached || !job.startedAt ? '–' : duration(job.startedAt, job.finishedAt)}</td>
									<td>{job.worker ?? '–'}</td>
									<td className="mono">{job.requestedBy.join(', ') || '–'}</td>
									<td className="actions">
										{job.status === 'finished' && (
											<button
												type="button"
												className="btn btn-small btn-danger"
												disabled={busy}
												onClick={() => void remove([job.id])}
											>
												Delete
											</button>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}

			<Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} />
		</>
	);
}
