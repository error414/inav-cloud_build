import { useEffect, useState, type FormEvent } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { api, errorMessage, setUnauthorizedHandler } from './api';
import { LiveProvider, useLive } from './live';
import { Dashboard } from './pages/Dashboard';
import { Hexes } from './pages/Hexes';
import { ImportExport } from './pages/ImportExport';
import { JobDetail } from './pages/JobDetail';
import { Jobs } from './pages/Jobs';
import { ReleaseEdit } from './pages/ReleaseEdit';
import { Releases } from './pages/Releases';
import { SettingsPage } from './pages/Settings';
import { Statistics } from './pages/Statistics';
import { Users } from './pages/Users';
import { WorkerLog } from './pages/WorkerLog';
import { Workers } from './pages/Workers';
import { ErrorBox } from './ui';

/**
 * Where to go after sign in: the page that sent the browser here (the client, see the Caddyfile).
 * Only a path on this site outside the admin, so that the link cannot lead anywhere else.
 */
function nextPage(): string | null {
	const next = new URLSearchParams(window.location.search).get('next');
	if (!next || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return null;
	if (next === '/admin' || next.startsWith('/admin/')) return null;
	return next;
}

export function App() {
	// undefined = not known yet, null = not signed in
	const [user, setUser] = useState<string | null | undefined>(undefined);

	// Signed in: back to the page that asked for the sign in, otherwise into the admin.
	const signedIn = (name: string) => {
		const next = nextPage();
		if (next) window.location.replace(next);
		else setUser(name);
	};

	useEffect(() => {
		setUnauthorizedHandler(() => setUser(null));
		api.get<{ user: string }>('/api/admin/me')
			.then((me) => signedIn(me.user))
			.catch(() => setUser(null));
	}, []);

	if (user === undefined) return <div className="center muted">Loading…</div>;
	if (user === null) return <Login onLogin={signedIn} />;

	return (
		<LiveProvider>
			<Layout
				user={user}
				onLogout={() => {
					void api.post('/api/admin/logout').finally(() => setUser(null));
				}}
			/>
		</LiveProvider>
	);
}

function Login({ onLogin }: { onLogin: (user: string) => void }) {
	const [user, setUser] = useState('');
	const [password, setPassword] = useState('');
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	async function submit(event: FormEvent) {
		event.preventDefault();
		setBusy(true);
		setError(null);
		try {
			const result = await api.post<{ user: string }>('/api/admin/login', { user, password });
			onLogin(result.user);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="center">
			<form className="card login" onSubmit={submit}>
				<Brand />
				<label>
					User
					<input value={user} onChange={(e) => setUser(e.target.value)} autoComplete="username" autoFocus required />
				</label>
				<label>
					Password
					<input
						type="password"
						value={password}
						onChange={(e) => setPassword(e.target.value)}
						autoComplete="current-password"
						required
					/>
				</label>
				<ErrorBox error={error} />
				<button className="btn btn-primary" disabled={busy}>
					{busy ? 'Signing in…' : 'Sign in'}
				</button>
			</form>
		</div>
	);
}

const NAV = [
	{ to: '/', label: 'Dashboard', icon: 'dashboard', end: true },
	{ to: '/jobs', label: 'Jobs', icon: 'jobs' },
	{ to: '/hex', label: 'Hex files', icon: 'hex' },
	{ to: '/stats', label: 'Statistics', icon: 'stats' },
	{ to: '/releases', label: 'Releases', icon: 'releases' },
	{ to: '/import', label: 'Import & export', icon: 'transfer' },
	{ to: '/workers', label: 'Workers', icon: 'workers' },
	{ to: '/settings', label: 'Settings', icon: 'settings' },
	{ to: '/users', label: 'Users', icon: 'users' },
] as const;

// Outline icons of the menu, drawn on a 16 px grid.
const ICONS = {
	dashboard: 'M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z',
	jobs: 'M2 4h1M6 4h8M2 8h1M6 8h8M2 12h1M6 12h8',
	hex: 'M4 1.5h5l3 3v10H4zM9 1.5v3h3',
	stats: 'M2 14h12M4 14V9M8 14V4M12 14V7',
	releases: 'M2 2h6l6 6-6 6-6-6zM5.5 5.5h.01',
	transfer: 'M5 2v9M2 8l3 3 3-3M11 14V5M8 8l3-3 3 3',
	workers: 'M2 3h12v4H2zM2 9h12v4H2zM4.5 5h.01M4.5 11h.01',
	settings: 'M2 4h6M11 4h3M11 4a1.5 1.5 0 1 1-3 0a1.5 1.5 0 0 1 3 0zM2 12h3M8 12h6M8 12a1.5 1.5 0 1 1-3 0a1.5 1.5 0 0 1 3 0z',
	users: 'M8 8a3 3 0 1 0 0-6a3 3 0 0 0 0 6zM2.5 14c0-3 2.5-4.5 5.5-4.5s5.5 1.5 5.5 4.5',
	external: 'M9 2h5v5M14 2L7 9M12 9.5V14H2V4h4.5',
};

function Icon({ name }: { name: keyof typeof ICONS }) {
	return (
		<svg
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.3"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d={ICONS[name]} />
		</svg>
	);
}

function Brand() {
	return (
		<div className="brand">
			<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
				<path d="M12 2l8.66 5v10L12 22l-8.66-5V7z" />
				<path d="M8.5 12.5L12 9l3.5 3.5M12 9v7.5" strokeLinecap="round" />
			</svg>
			<span>INAV Cloud Build</span>
			<span className="brand-tag">Admin</span>
		</div>
	);
}

function Layout({ user, onLogout }: { user: string; onLogout: () => void }) {
	const { connected, snapshot } = useLive();
	const online = snapshot?.workers.filter((w) => w.status === 'online' || w.status === 'busy').length ?? 0;
	const active = snapshot ? snapshot.running.length + snapshot.queued.length : 0;

	// Adminer is an optional service: the link is shown only when it really answers
	// (it is switched on, and this address and session are allowed in).
	const [adminer, setAdminer] = useState(false);
	useEffect(() => {
		fetch('/adminer/', { method: 'HEAD', credentials: 'same-origin', redirect: 'manual' })
			.then((response) => setAdminer(response.ok))
			.catch(() => setAdminer(false));
	}, []);

	return (
		<div className="layout">
			<header className="topbar">
				<Brand />
				<div className="topbar-user">
					<span className="avatar" aria-hidden="true">
						{user.slice(0, 1)}
					</span>
					<div className="topbar-name">
						<span>{user}</span>
						<small className="muted">Signed in</small>
					</div>
					<button type="button" className="btn btn-small" onClick={onLogout}>
						Sign out
					</button>
				</div>
			</header>
			<aside className="sidebar">
				<div className="status">
					<div className="status-row status-head">
						<span className="eyebrow">System status</span>
						<span className={`live ${connected ? 'live-on' : 'live-off'}`}>{connected ? 'Live' : 'Offline'}</span>
					</div>
					<div className="status-row">
						<span>Running builds</span>
						<strong>{snapshot ? snapshot.running.length : '–'}</strong>
					</div>
					<div className="status-row">
						<span>Queued</span>
						<strong>{snapshot ? snapshot.queued.length : '–'}</strong>
					</div>
					<div className="status-row">
						<span>Workers online</span>
						<strong>{snapshot ? `${online} / ${snapshot.workers.length}` : '–'}</strong>
					</div>
				</div>
				<nav>
					<div className="eyebrow">Menu</div>
					{NAV.map((item) => (
						<NavLink key={item.to} to={item.to} end={'end' in item}>
							<Icon name={item.icon} />
							<span>{item.label}</span>
							{item.to === '/workers' && snapshot && <span className="nav-count">{online}</span>}
							{item.to === '/' && active > 0 && <span className="nav-count">{active}</span>}
						</NavLink>
					))}
					<div className="eyebrow">Additional</div>
					<a href="/" target="_blank" rel="noreferrer">
						<Icon name="external" />
						<span>Build client</span>
					</a>
					<a href="/api/docs" target="_blank" rel="noreferrer">
						<Icon name="external" />
						<span>API docs</span>
					</a>
					{adminer && (
						<a href="/adminer/?pgsql=postgres" target="_blank" rel="noreferrer">
							<Icon name="external" />
							<span>Adminer (database)</span>
						</a>
					)}
				</nav>
			</aside>
			<div className="main">
				<main className="content">
					<Routes>
						<Route path="/" element={<Dashboard />} />
						<Route path="/jobs" element={<Jobs />} />
						<Route path="/jobs/:id" element={<JobDetail />} />
						<Route path="/hex" element={<Hexes />} />
						<Route path="/stats" element={<Statistics />} />
						<Route path="/releases" element={<Releases />} />
						<Route path="/releases/:id" element={<ReleaseEdit />} />
						<Route path="/import" element={<ImportExport />} />
						<Route path="/workers" element={<Workers />} />
						<Route path="/workers/:id/log" element={<WorkerLog />} />
						<Route path="/settings" element={<SettingsPage />} />
						<Route path="/users" element={<Users tab="users" currentUser={user} />} />
						<Route path="/users/stats" element={<Users tab="stats" currentUser={user} />} />
						<Route path="*" element={<Navigate to="/" replace />} />
					</Routes>
				</main>
				<footer className="footer">
					<span>INAV Cloud Build · administration</span>
					<span className={connected ? undefined : 'text-bad'}>
						{connected ? 'Live connection to the server' : 'No live connection to the server'}
					</span>
				</footer>
			</div>
		</div>
	);
}
