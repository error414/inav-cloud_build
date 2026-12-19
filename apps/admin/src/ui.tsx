import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { errorMessage } from './api';
import type { Tone } from './format';

export function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
	return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function ErrorBox({ error }: { error: string | null }) {
	if (!error) return null;
	return (
		<div className="alert alert-bad" role="alert">
			{error}
		</div>
	);
}

export function Progress({ value }: { value: number }) {
	return (
		<div className="progress" role="progressbar" aria-valuenow={value} aria-valuemin={0} aria-valuemax={100}>
			<div className="progress-bar" style={{ width: `${value}%` }} />
			<span className="progress-label">{value} %</span>
		</div>
	);
}

export function Meter({ label, used, text }: { label: string; used: number | null; text: string }) {
	const percent = used === null ? 0 : Math.min(100, Math.max(0, Math.round(used)));
	const tone = percent >= 90 ? 'bad' : percent >= 75 ? 'warn' : 'ok';
	return (
		<div className="meter">
			<div className="meter-head">
				<span>{label}</span>
				<span className="muted">{text}</span>
			</div>
			<div className="meter-track">
				<div className={`meter-fill meter-${tone}`} style={{ width: `${percent}%` }} />
			</div>
		</div>
	);
}

/**
 * A window over the page. What is edited inside applies straight away, like anywhere else
 * in a form; Close, Escape or a click outside only puts the window away.
 */
export function Modal({ title, onClose, children }: { title: ReactNode; onClose: () => void; children: ReactNode }) {
	const closeRef = useRef(onClose);
	closeRef.current = onClose;
	const box = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === 'Escape') closeRef.current();
		};
		window.addEventListener('keydown', onKey);
		// Keyboard users land in the window, and get back to where they were when it closes.
		const before = document.activeElement as HTMLElement | null;
		if (!box.current?.contains(document.activeElement)) box.current?.focus();
		return () => {
			window.removeEventListener('keydown', onKey);
			before?.focus?.();
		};
	}, []);

	return createPortal(
		<div
			className="modal-backdrop"
			onMouseDown={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div className="modal" role="dialog" aria-modal="true" tabIndex={-1} ref={box}>
				<div className="modal-head">
					<h3>{title}</h3>
					<button type="button" className="btn btn-small" onClick={onClose}>
						Close
					</button>
				</div>
				<div className="modal-body">{children}</div>
			</div>
		</div>,
		document.body,
	);
}

/** Loads data on mount; `reload` loads it again. */
export function useLoad<T>(loader: () => Promise<T>, deps: unknown[] = []) {
	const [data, setData] = useState<T | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const loaderRef = useRef(loader);
	loaderRef.current = loader;

	const reload = useCallback(async () => {
		setLoading(true);
		try {
			setData(await loaderRef.current());
			setError(null);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void reload();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, deps);

	return { data, setData, error, loading, reload };
}

/**
 * Working copy of the form data. Nothing is sent to the server until the user
 * clicks Save; `dirty` says the copy has unsaved changes.
 */
export function useDraft<T>(saved: T | null) {
	const [draft, setDraft] = useState<T | null>(saved);
	const savedJson = JSON.stringify(saved);

	useEffect(() => {
		setDraft(saved === null ? null : (JSON.parse(savedJson) as T));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [savedJson]);

	const dirty = draft !== null && JSON.stringify(draft) !== savedJson;
	const reset = useCallback(() => setDraft(JSON.parse(savedJson) as T), [savedJson]);

	// Warn when the page is closed with unsaved changes.
	useEffect(() => {
		if (!dirty) return;
		const warn = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener('beforeunload', warn);
		return () => window.removeEventListener('beforeunload', warn);
	}, [dirty]);

	return { draft, setDraft: setDraft as (value: T) => void, dirty, reset };
}

/** Bar with the Save and Discard buttons, visible only when there are unsaved changes. */
export function SaveBar({
	dirty,
	saving,
	error,
	onSave,
	onReset,
	saved,
}: {
	dirty: boolean;
	saving: boolean;
	error: string | null;
	onSave: () => void;
	onReset: () => void;
	saved?: boolean;
}) {
	if (!dirty && !error && !saved) return null;
	return (
		<div className={`savebar ${dirty ? 'savebar-dirty' : ''}`}>
			<div className="savebar-text">
				{error ? <span className="text-bad">{error}</span> : dirty ? 'You have unsaved changes.' : 'Saved.'}
			</div>
			{dirty && (
				<div className="savebar-actions">
					<button type="button" className="btn" onClick={onReset} disabled={saving}>
						Discard changes
					</button>
					<button type="button" className="btn btn-primary" onClick={onSave} disabled={saving}>
						{saving ? 'Saving…' : 'Save'}
					</button>
				</div>
			)}
		</div>
	);
}

/** Saving state for forms with the SaveBar. */
export function useSaver() {
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);

	const run = useCallback(async (action: () => Promise<void>) => {
		setSaving(true);
		setError(null);
		setSaved(false);
		try {
			await action();
			setSaved(true);
			setTimeout(() => setSaved(false), 3000);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setSaving(false);
		}
	}, []);

	return { saving, error, saved, run, clearError: () => setError(null) };
}

/** The value after it has stopped changing for a moment, so typing does not send a request per key. */
export function useDebounced<T>(value: T, delayMs = 300): T {
	const [settled, setSettled] = useState(value);
	useEffect(() => {
		const timer = setTimeout(() => setSettled(value), delayMs);
		return () => clearTimeout(timer);
	}, [value, delayMs]);
	return settled;
}

/** Previous / next page controls for a list; hidden when everything fits on one page. */
export function Pager({
	page,
	pageSize,
	total,
	onPage,
}: {
	page: number;
	pageSize: number;
	total: number;
	onPage: (page: number) => void;
}) {
	if (total <= pageSize && page === 0) return null;
	const first = total === 0 ? 0 : page * pageSize + 1;
	const last = Math.min(total, (page + 1) * pageSize);
	return (
		<div className="pager">
			<button type="button" className="btn btn-small" disabled={page === 0} onClick={() => onPage(page - 1)}>
				Previous
			</button>
			<span className="muted">
				{first}–{last} of {total}
			</span>
			<button type="button" className="btn btn-small" disabled={last >= total} onClick={() => onPage(page + 1)}>
				Next
			</button>
		</div>
	);
}
