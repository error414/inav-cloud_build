import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ApiError, cloud, errorMessage, type Job } from '../api';
import { bytes, dateTime, FAILURE_LABEL, STAGE_LABEL } from '../format';
import { forgetJob, rememberJob } from '../storage';

const POLL_MS = 1500;

export function JobPage() {
	const { id = '' } = useParams();
	const navigate = useNavigate();

	const [job, setJob] = useState<Job | null>(null);
	const [log, setLog] = useState('');
	const [logArchived, setLogArchived] = useState(false);
	const [missing, setMissing] = useState(false);
	const [offline, setOffline] = useState<string | null>(null);
	const [retryError, setRetryError] = useState<string | null>(null);
	const [retrying, setRetrying] = useState(false);

	// Status and log are polled until the job finishes.
	useEffect(() => {
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let after = 0;
		setJob(null);
		setLog('');
		setLogArchived(false);
		setMissing(false);

		// The server drops the live chunks when the job finishes, so the last ones (with the
		// compiler error) usually never arrive by polling. The whole log replaces what did.
		async function loadWholeLog() {
			for (let attempt = 1; attempt <= 3 && !cancelled; attempt++) {
				try {
					const { text } = await cloud.logText(id);
					if (!cancelled && text !== '') setLog(text);
					return;
				} catch {
					// The part received so far and the link to the full log stay on the page.
					await new Promise((resolve) => setTimeout(resolve, POLL_MS));
				}
			}
		}

		async function tick() {
			try {
				const current = await cloud.job(id);
				const part = await cloud.log(id, after);
				if (cancelled) return;
				after = part.lastSeq;
				setJob(current);
				setLogArchived(part.archived);
				if (part.chunks.length > 0) setLog((text) => text + part.chunks.map((c) => c.text).join(''));
				setOffline(null);
				if (current.status === 'finished') {
					await loadWholeLog();
					return;
				}
			} catch (err) {
				if (cancelled) return;
				if (err instanceof ApiError && (err.status === 404 || err.status === 400)) {
					setMissing(true);
					forgetJob(id);
					return;
				}
				setOffline(errorMessage(err));
			}
			timer = setTimeout(() => void tick(), POLL_MS);
		}
		void tick();

		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [id]);

	async function buildAgain() {
		if (!job) return;
		setRetrying(true);
		setRetryError(null);
		try {
			const next = await cloud.createJob(job.release, job.target, job.tags);
			rememberJob({ id: next.id, release: next.release, target: next.target, createdAt: next.createdAt });
			navigate(`/jobs/${next.id}`);
		} catch (err) {
			setRetryError(errorMessage(err));
		} finally {
			setRetrying(false);
		}
	}

	if (missing) {
		return (
			<div className="card status status-gone">
				<div className="status-banner">
					<span className="status-icon" aria-hidden="true">
						?
					</span>
					<div className="status-title">Build not found</div>
				</div>
				<div className="status-body">
					<p>This build no longer exists or the link is wrong.</p>
					<Link to="/" className="btn btn-primary">
						Build new firmware
					</Link>
				</div>
			</div>
		);
	}
	if (!job) {
		return <div className="card">{offline ? <div className="alert alert-bad">{offline}</div> : 'Loading…'}</div>;
	}

	const failed = job.status === 'finished' && job.result !== 'ok';
	const expired = job.status === 'finished' && job.result === 'ok' && !job.artifact;
	const building = job.status === 'running' && job.stage === 'building';

	// One colour and one symbol per state: orange waiting, blue working, green done, red failed.
	const state = job.artifact
		? { kind: 'ok', icon: '✓', title: 'Firmware is ready' }
		: failed
			? { kind: 'bad', icon: '!', title: FAILURE_LABEL[job.result ?? ''] ?? 'Build failed' }
			: expired
				? { kind: 'gone', icon: '–', title: 'The file has been deleted' }
				: job.status === 'queued'
					? { kind: 'queued', icon: '…', title: 'Waiting in queue' }
					: { kind: 'running', icon: '⚙', title: STAGE_LABEL[job.stage ?? ''] ?? 'Build is running' };

	return (
		<>
			<div className="page-title">
				<h1>
					INAV {job.release} / {job.target}
				</h1>
			</div>

			<div className="layout">
				<div className="layout-main">
					<section className={`card status status-${state.kind}`} aria-live="polite">
						<div className="status-banner">
							<span className="status-icon" aria-hidden="true">
								{state.icon}
							</span>
							<div className="status-title">{state.title}</div>
						</div>
						<div className="status-body">
							{offline && <div className="alert alert-warn">{offline} Still trying…</div>}

							{job.status === 'queued' && (
								<>
									<div className="progress indeterminate">
										<div />
									</div>
									<p className="muted">
										{job.queuePosition === null
											? 'Waiting for a free build machine.'
											: job.queuePosition <= 1
												? 'Next in line; it starts as soon as a build machine is free.'
												: `${job.queuePosition - 1} ${job.queuePosition - 1 === 1 ? 'build' : 'builds'} ahead.`}
									</p>
								</>
							)}

							{job.status === 'running' && (
								<>
									<div className={building ? 'progress' : 'progress indeterminate'}>
										<div style={building ? { width: `${job.progress}%` } : undefined} />
									</div>
									<div className="progress-row">
										<span className="muted">
											{job.stage === 'preparing'
												? 'The first build of a version takes a few extra minutes; later builds are fast.'
												: building
													? 'Compiling the source files.'
													: ''}
										</span>
										{building && <span className="percent">{job.progress} %</span>}
									</div>
								</>
							)}

							{job.artifact && (
								<>
									<div className="actions">
										<a className="btn btn-ok" href={cloud.downloadUrl(job.id)}>
											<span aria-hidden="true">⭳</span> Download {job.artifact.filename}
										</a>
									</div>
									<dl className="details">
										<dt>Size</dt>
										<dd>{bytes(job.artifact.sizeBytes)}</dd>
										<dt>Available until</dt>
										<dd>{dateTime(job.artifact.expiresAt)}</dd>
										<dt>SHA-256</dt>
										<dd>
											<code className="hash">{job.artifact.sha256}</code>
										</dd>
									</dl>
								</>
							)}

							{expired && <p className="muted">Finished files are kept only for a limited time. Just run the build again.</p>}

							{failed && job.error && <div className="alert alert-bad">{job.error}</div>}

							{(failed || expired) && (
								<div className="actions">
									<button type="button" className="btn btn-primary" disabled={retrying} onClick={() => void buildAgain()}>
										{retrying ? 'Submitting…' : 'Build again'}
									</button>
								</div>
							)}
							{retryError && <div className="alert alert-bad">{retryError}</div>}

							{job.status !== 'finished' && (
								<p className="muted small">
									You can close this page; the build keeps running and stays available at the same link.
								</p>
							)}
						</div>
					</section>

					<LogCard jobId={job.id} text={log} archived={logArchived} finished={job.status === 'finished'} open={failed} />
				</div>

				<aside className="layout-side">
					<section className="card">
						<div className="card-head">
							<h2>Build details</h2>
						</div>
						<dl className="details">
							<dt>Version</dt>
							<dd>{job.release}</dd>
							<dt>Target</dt>
							<dd>{job.target}</dd>
							<dt>Requested</dt>
							<dd className="plain">{dateTime(job.createdAt)}</dd>
							<dt>Features</dt>
							<dd className="plain">
								{job.tags.length === 0 ? (
									<span className="muted">none</span>
								) : (
									<span className="chips">
										{job.tags.map((tag) => (
											<code key={tag} className="chip chip-static">
												{tag}
											</code>
										))}
									</span>
								)}
							</dd>
						</dl>
						<Link to="/" className="btn btn-wide">
							{job.status === 'finished' ? 'Build another firmware' : 'Back to selection'}
						</Link>
					</section>
				</aside>
			</div>
		</>
	);
}

function LogCard(props: { jobId: string; text: string; archived: boolean; finished: boolean; open: boolean }) {
	const pre = useRef<HTMLPreElement>(null);
	const follow = useRef(true);

	// Keeps scrolling to the end until the user scrolls up.
	function scrollToEnd() {
		const element = pre.current;
		if (element && follow.current) element.scrollTop = element.scrollHeight;
	}
	useEffect(scrollToEnd, [props.text]);

	if (props.text === '' && !props.archived) return null;

	return (
		// A closed log has no height to scroll, so it goes to the end when it opens.
		<details className="card" open={props.open || undefined} onToggle={scrollToEnd}>
			<summary>Build log</summary>
			{props.text !== '' && (
				<pre
					ref={pre}
					className="log"
					onScroll={(e) => {
						const el = e.currentTarget;
						follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
					}}
				>
					{props.text}
				</pre>
			)}
			{props.finished && props.archived && (
				<p>
					<a href={cloud.logDownloadUrl(props.jobId)} target="_blank" rel="noreferrer">
						Open the full log
					</a>
				</p>
			)}
		</details>
	);
}
