import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { ago, bytes, workerState } from '../format';
import { useLive, useNow } from '../live';
import type { Worker } from '../types';
import { Badge, ErrorBox, Meter } from '../ui';

export function WorkerCard({ worker, now, actions }: { worker: Worker; now: number; actions?: React.ReactNode }) {
	const state = workerState(worker);
	const system = worker.system;
	const memUsed =
		system?.memTotalBytes && system.memFreeBytes !== undefined
			? ((system.memTotalBytes - system.memFreeBytes) / system.memTotalBytes) * 100
			: null;
	const diskUsed =
		system?.diskTotalBytes && system.diskFreeBytes !== null && system.diskFreeBytes !== undefined
			? ((system.diskTotalBytes - system.diskFreeBytes) / system.diskTotalBytes) * 100
			: null;
	const alive = worker.status === 'online' || worker.status === 'busy';

	return (
		<div className={`card worker ${alive ? '' : 'worker-off'}`}>
			<div className="worker-head">
				<strong>{worker.name}</strong>
				<Badge tone={state.tone}>{state.label}</Badge>
			</div>
			{worker.note && <div className="alert alert-warn">{worker.note}</div>}
			<div className="worker-meta muted">
				{worker.status === 'new' ? (
					'Has not connected yet.'
				) : (
					<>
						{worker.hostname} · {worker.runtime} · v{worker.version}
						<br />
						Last seen {ago(worker.lastSeenAt, now)}
						{worker.ip && <> · {worker.ip}</>}
					</>
				)}
			</div>
			<div className="worker-jobs">
				Builds: {worker.runningJobs.length} / {worker.capacity}
				{worker.priority !== 0 && <span className="muted"> · priority {worker.priority}</span>}
				{worker.runningJobs.map((id) => (
					<Link key={id} to={`/jobs/${id}`} className="mono chip">
						{id.slice(0, 8)}
					</Link>
				))}
			</div>
			{alive && system && (
				<div className="meters">
					<Meter label="CPU" used={system.cpuPercent ?? null} text={`${system.cpuPercent ?? 0} % of ${system.cpuCount ?? '?'} cores`} />
					<Meter label="Memory" used={memUsed} text={`${bytes(system.memFreeBytes)} free`} />
					<Meter
						label="Disk"
						used={diskUsed}
						text={system.diskFreeBytes === null || system.diskFreeBytes === undefined ? 'unknown' : `${bytes(system.diskFreeBytes)} free`}
					/>
				</div>
			)}
			{worker.status !== 'new' && (
				<div className="muted">
					<Link to={`/workers/${worker.id}/log`}>Build image log</Link>
				</div>
			)}
			{actions && <div className="worker-actions">{actions}</div>}
		</div>
	);
}

/** Saved when the field loses focus or on Enter. */
function PriorityInput({ worker, disabled, onSave }: { worker: Worker; disabled: boolean; onSave: (priority: number) => void }) {
	const [text, setText] = useState<string | null>(null);

	function commit() {
		if (text === null) return;
		const value = Number(text);
		setText(null);
		if (text.trim() !== '' && Number.isInteger(value) && value !== worker.priority) onSave(value);
	}

	return (
		<label title="A free worker with a higher priority gets builds first. Workers of the same priority share the load.">
			Priority{' '}
			<input
				type="number"
				min={-1000}
				max={1000}
				step={1}
				style={{ width: '5em' }}
				disabled={disabled}
				value={text ?? String(worker.priority)}
				onChange={(e) => setText(e.target.value)}
				onBlur={commit}
				onKeyDown={(e) => {
					if (e.key === 'Enter') commit();
				}}
			/>
		</label>
	);
}

export function Workers() {
	const { snapshot } = useLive();
	const now = useNow();
	const [name, setName] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
	const [busy, setBusy] = useState(false);

	async function act(action: () => Promise<unknown>) {
		setBusy(true);
		try {
			await action();
			setError(null);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	function add(event: FormEvent) {
		event.preventDefault();
		void act(async () => {
			const worker = await api.post<{ name: string; token: string }>('/api/admin/workers', { name: name.trim() });
			setCreated(worker);
			setName('');
		});
	}

	function remove(worker: Worker) {
		const running = worker.runningJobs.length > 0 ? ` Its running builds (${worker.runningJobs.length}) will return to the queue.` : '';
		if (!window.confirm(`Remove worker "${worker.name}"? Its token will stop working.${running}`)) return;
		void act(() => api.delete(`/api/admin/workers/${worker.id}`));
	}

	return (
		<>
			<h1>Workers</h1>
			<p className="muted">
				A worker is a process that builds firmware on its own machine. It connects by itself, so it can run behind NAT.
				The status updates live.
			</p>
			<ErrorBox error={error} />

			{created && (
				<div className="alert alert-ok">
					<p>
						Worker <strong>{created.name}</strong> has been created. Put these lines into <code>.env</code> on its machine and run{' '}
						<code>./ctl worker</code>:
					</p>
					<pre className="code">
						WORKER_API_URL={window.location.origin}
						{'\n'}WORKER_TOKEN={created.token}
					</pre>
					<p>The token will not be shown again.</p>
					<button type="button" className="btn btn-small" onClick={() => setCreated(null)}>
						Copied
					</button>
				</div>
			)}

			{!snapshot ? (
				<div className="muted">Loading…</div>
			) : snapshot.workers.length === 0 ? (
				<p className="muted">No workers yet.</p>
			) : (
				<div className="cards">
					{snapshot.workers.map((worker) => (
						<WorkerCard
							key={worker.id}
							worker={worker}
							now={now}
							actions={
								<>
									<PriorityInput
										worker={worker}
										disabled={busy}
										onSave={(priority) => void act(() => api.patch(`/api/admin/workers/${worker.id}`, { priority }))}
									/>
									<button
										type="button"
										className="btn btn-small"
										disabled={busy}
										title={worker.paused ? '' : 'The worker finishes its running builds and accepts no more'}
										onClick={() => act(() => api.patch(`/api/admin/workers/${worker.id}`, { paused: !worker.paused }))}
									>
										{worker.paused ? 'Resume' : 'Pause'}
									</button>
									<button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={() => remove(worker)}>
										Remove
									</button>
								</>
							}
						/>
					))}
				</div>
			)}

			<h2>Add worker</h2>
			<form className="inline-form" onSubmit={add}>
				<input
					value={name}
					onChange={(e) => setName(e.target.value)}
					placeholder="Name, e.g. build-01"
					pattern="[A-Za-z0-9][A-Za-z0-9._\-]{0,63}"
					title="Letters, digits, dots, hyphens and underscores"
					required
				/>
				<button className="btn btn-primary" disabled={busy}>
					Create and show token
				</button>
			</form>
		</>
	);
}
