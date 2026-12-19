import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { dateTime } from '../format';
import { useLive } from '../live';
import { ErrorBox } from '../ui';

interface ImageLog {
	text: string;
	lastSeq: number;
	startedAt: string | null;
	updatedAt: string | null;
}

/** Output of the last build image preparation of a worker (it runs outside jobs), live while it lasts. */
export function WorkerLog() {
	const { id = '' } = useParams();
	const { snapshot, socket } = useLive();
	const worker = snapshot?.workers.find((w) => w.id === id);
	const [text, setText] = useState('');
	const [startedAt, setStartedAt] = useState<string | null>(null);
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
		setStartedAt(null);

		const onLog = (event: { workerId: string; seq: number; text: string }) => {
			if (event.workerId !== id) return;
			if (!ready) {
				early.push(event);
			} else if (event.seq === 1) {
				// The batch number 1 starts a new log: the worker began another preparation.
				lastSeq.current = 1;
				setStartedAt(new Date().toISOString());
				setText(event.text);
			} else if (event.seq > lastSeq.current) {
				lastSeq.current = event.seq;
				setText((current) => current + event.text);
			}
		};
		socket?.on('image-log', onLog);
		socket?.emit('image-log:subscribe', id);

		const load = (): Promise<void> =>
			api.get<ImageLog>(`/api/admin/workers/${id}/image-log`).then((log) => {
				if (!active) return;
				// A preparation began during loading and it is unclear whether this answer has it: load again.
				if (early.some((event) => event.seq === 1)) {
					early.length = 0;
					return load();
				}
				let full = log.text;
				lastSeq.current = log.lastSeq;
				for (const event of early.sort((a, b) => a.seq - b.seq)) {
					if (event.seq > lastSeq.current) {
						lastSeq.current = event.seq;
						full += event.text;
					}
				}
				ready = true;
				setStartedAt(log.startedAt);
				setText(full);
				setError(null);
			});
		load().catch((err: unknown) => active && setError(errorMessage(err)));

		return () => {
			active = false;
			socket?.off('image-log', onLog);
			socket?.emit('image-log:unsubscribe', id);
		};
	}, [id, socket]);

	useEffect(() => {
		if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
	}, [text, follow]);

	return (
		<>
			<p>
				<Link to="/workers">← Workers</Link>
			</p>
			<h1>Build image log{worker ? `: ${worker.name}` : ''}</h1>
			<p className="muted">
				A worker prepares the build image of a release outside jobs: on startup, and when a job comes for a release whose
				image it does not have yet (the job returns to the queue meanwhile). This is the output of the last preparation
				{startedAt ? `, started ${dateTime(startedAt)}` : ''}.
			</p>
			{worker?.note && <div className="alert alert-warn">{worker.note}</div>}
			<ErrorBox error={error} />
			<div className="log-tools">
				<label className="check">
					<input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
					Follow output
				</label>
				<span className="muted">{text === '' ? '' : `Lines: ${text.split('\n').length - 1}`}</span>
			</div>
			<pre className="log" ref={box}>
				{text === '' ? 'This worker has not prepared any build image yet.' : text}
			</pre>
		</>
	);
}
