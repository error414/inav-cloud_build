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
import { Workers } from './pages/Workers';
import { ErrorBox } from './ui';

export function App() {
	// undefined = not known yet, null = not signed in
	const [user, setUser] = useState<string | null | undefined>(undefined);

	useEffect(() => {
		setUnauthorizedHandler(() => setUser(null));
		api.get<{ user: string }>('/api/admin/me')
			.then((me) => setUser(me.user))
			.catch(() => setUser(null));
	}, []);

	if (user === undefined) return <div className="center muted">Loading…</div>;
	if (user === null) return <Login onLogin={setUser} />;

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
				<h1>INAV Cloud Build</h1>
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
	{ to: '/', label: 'Dashboard', end: true },
	{ to: '/jobs', label: 'Jobs' },
	{ to: '/hex', label: 'Hex files' },
	{ to: '/stats', label: 'Statistics' },
	{ to: '/releases', label: 'Releases' },
	{ to: '/import', label: 'Import & export' },
	{ to: '/workers', label: 'Workers' },
	{ to: '/settings', label: 'Settings' },
];

function Layout({ user, onLogout }: { user: string; onLogout: () => void }) {
	const { connected, snapshot } = useLive();
	const online = snapshot?.workers.filter((w) => w.status === 'online' || w.status === 'busy').length ?? 0;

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
			<aside className="sidebar">
				<div className="brand">INAV Cloud Build</div>
				<nav>
					{NAV.map((item) => (
						<NavLink key={item.to} to={item.to} end={item.end}>
							{item.label}
							{item.to === '/workers' && snapshot && <span className="nav-count">{online}</span>}
							{item.to === '/' && snapshot && snapshot.running.length + snapshot.queued.length > 0 && (
								<span className="nav-count">{snapshot.running.length + snapshot.queued.length}</span>
							)}
						</NavLink>
					))}
				</nav>
				<div className="sidebar-foot">
					<div className={`live ${connected ? 'live-on' : 'live-off'}`}>
						{connected ? 'Live connection' : 'No live connection'}
					</div>
					<a href="/api/docs" target="_blank" rel="noreferrer">
						API docs
					</a>
					{adminer && (
						<a href="/adminer/?pgsql=postgres" target="_blank" rel="noreferrer">
							Adminer (database)
						</a>
					)}
					<div className="user">
						<span>{user}</span>
						<button type="button" className="link" onClick={onLogout}>
							Sign out
						</button>
					</div>
				</div>
			</aside>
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
					<Route path="/settings" element={<SettingsPage />} />
					<Route path="*" element={<Navigate to="/" replace />} />
				</Routes>
			</main>
		</div>
	);
}
