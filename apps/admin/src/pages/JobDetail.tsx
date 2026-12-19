import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { bytes, dateTime, duration } from '../format';
import { useLive, useNow } from '../live';
import type { Job } from '../types';
import { ErrorBox, Progress } from '../ui';
import { StateBadge } from './Dashboard';

export function JobDetail() {
	const { id = '' } = useParams();
	const { snapshot, socket } = useLive();
	const now = useNow();
	const [loaded, setLoaded] = useState<Job | null>(null);
	const [error, setError] = useState<string | null>(null);

	// The live overview holds running, queued and recent jobs; an older one is loaded separately.
	const live = snapshot ? [...snapshot.running, ...snapshot.queued, ...snapshot.recent].find((j) => j.id === id) : undefined;
	const job = live ?? loaded;
	const liveStatus = live?.status;

	useEffect(() => {
		api.get<Job>(`/api/admin/jobs/${id}`)
			.then((data) => {
				setLoaded(data);
				setError(null);
			})
			.catch((err: unknown) => setError(errorMessage(err)));
		// Reload on status change so the detail stays current even after the job drops out of the overview.
	}, [id, liveStatus]);

	async function cancel() {
		if (!job || !window.confirm('Cancel this build?')) return;
		try {
			await api.post(`/api/admin/jobs/${job.id}/cancel`);
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	if (!job) {
		return (
			<>
				<p>
					<Link to="/">← Dashboard</Link>
				</p>
				{error ? <ErrorBox error={error} /> : <div className="muted">Loading…</div>}
			</>
		);
	}

	return (
		<>
			<p>
				<Link to="/">← Dashboard</Link>
			</p>
			<div className="page-head">
				<h1>
					{job.release} / {job.target}
				</h1>
				<StateBadge job={job} />
				{job.status !== 'finished' && (
					<button type="button" className="btn" onClick={cancel} disabled={job.cancelRequested}>
						Cancel build
					</button>
				)}
			</div>
			<ErrorBox error={error} />
			{job.error && <div className={`alert ${job.result === 'ok' ? 'alert-warn' : 'alert-bad'}`}>{job.error}</div>}

			{job.status === 'running' && <Progress value={job.progress} />}

			<dl className="details">
				<dt>ID</dt>
				<dd className="mono">{job.id}</dd>
				<dt>Compile tags</dt>
				<dd className="mono">{job.tags.length > 0 ? job.tags.join(' ') : '–'}</dd>
				<dt>Requested</dt>
				<dd>{dateTime(job.createdAt)}</dd>
				{job.status === 'queued' && (
					<>
						<dt>Queue position</dt>
						<dd>{job.queuePosition}</dd>
					</>
				)}
				<dt>Duration</dt>
				<dd>{job.cached ? 'served from cache' : duration(job.startedAt, job.finishedAt, now)}</dd>
				<dt>Worker</dt>
				<dd>
					{job.worker ?? '–'}
					{job.attempts > 1 && <span className="muted"> · attempt {job.attempts}</span>}
				</dd>
				<dt>Requested by</dt>
				<dd className="mono">{job.requestedBy.length > 0 ? job.requestedBy.join(', ') : '–'}</dd>
				{job.artifact && (
					<>
						<dt>Hex</dt>
						<dd>
							<a href={job.artifact.downloadUrl}>{job.artifact.filename}</a>{' '}
							<span className="muted">
								({bytes(job.artifact.sizeBytes)}, expires {dateTime(job.artifact.expiresAt)})
							</span>
						</dd>
						<dt>SHA-256</dt>
						<dd className="mono">{job.artifact.sha256}</dd>
					</>
				)}
			</dl>

			<h2>Log</h2>
			{job.cached ? (
				<p className="muted">The hex was served from the cache; no build was run.</p>
			) : (
				<LogView jobId={job.id} status={job.status} socket={socket} />
			)}
		</>
	);
}

function LogView({ jobId, status, socket }: { jobId: string; status: Job['status']; socket: ReturnType<typeof useLive>['socket'] }) {
	const [text, setText] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [follow, setFollow] = useState(true);
	const lastSeq = useRef(0);
	const box = useRef<HTMLPreElement>(null);

	useEffect(() => {
		let active = true;
		// Batches that arrive during loading are held back and appended by sequence number.
		const early: Array<{ seq: number; text: string }> = [];
		let ready = false;
		lastSeq.current = 0;
		setText('');

		const onLog = (event: { jobId: string; seq: number; text: string }) => {
			if (event.jobId !== jobId) return;
			if (!ready) {
				early.push(event);
			} else if (event.seq > lastSeq.current) {
				lastSeq.current = event.seq;
				setText((current) => current + event.text);
			}
		};
		socket?.on('log', onLog);
		socket?.emit('log:subscribe', jobId);

		api.get<{ text: string; lastSeq: number }>(`/api/admin/jobs/${jobId}/log`)
			.then((log) => {
				if (!active) return;
				let full = log.text;
				lastSeq.current = log.lastSeq;
				for (const event of early.sort((a, b) => a.seq - b.seq)) {
					if (event.seq > lastSeq.current) {
						lastSeq.current = event.seq;
						full += event.text;
					}
				}
				ready = true;
				setText(full);
				setError(null);
			})
			.catch((err: unknown) => active && setError(errorMessage(err)));

		return () => {
			active = false;
			socket?.off('log', onLog);
			socket?.emit('log:unsubscribe', jobId);
		};
		// After the job finishes the log is loaded again, this time complete from storage.
	}, [jobId, socket, status === 'finished']);

	useEffect(() => {
		if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
	}, [text, follow]);

	return (
		<>
			<ErrorBox error={error} />
			<div className="log-tools">
				<label className="check">
					<input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
					Follow output
				</label>
				<span className="muted">{text === '' ? '' : `Lines: ${text.split('\n').length - 1}`}</span>
			</div>
			<pre className="log" ref={box}>
				{text === '' ? (status === 'queued' ? 'The job is waiting in the queue.' : 'No output yet.') : text}
			</pre>
		</>
	);
}
