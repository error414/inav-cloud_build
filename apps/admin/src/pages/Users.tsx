import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { dateTime } from '../format';
import type { AdminUser, LoginEntry, UserList } from '../types';
import { Badge, ErrorBox, Modal, Pager, useDebounced, useLoad } from '../ui';

const PAGE_SIZE = 50;
const USERNAME_PATTERN = '[A-Za-z0-9][A-Za-z0-9._@\\-]{0,63}';
const PASSWORD_MIN = 8;

const FAILURE_LABEL: Record<string, string> = {
	unknown_user: 'Unknown user',
	wrong_password: 'Wrong password',
	expired: 'Account expired',
};

/** The value of a datetime-local input for a time, in the browser's time zone. */
function toLocalInput(iso: string | null): string {
	if (!iso) return '';
	const date = new Date(iso);
	const pad = (value: number) => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalInput(value: string): string | null {
	return value ? new Date(value).toISOString() : null;
}

export function Users({ tab, currentUser }: { tab: 'users' | 'stats'; currentUser: string }) {
	const navigate = useNavigate();
	return (
		<>
			<h1>Users</h1>
			<p className="muted">
				People who can sign in to this administration. Every account has full rights, except that an account with
				an expiry cannot add, change or delete accounts; an account past its expiry cannot sign in.
			</p>
			<section className="card form-section">
				<div className="tabs" role="tablist">
					<button
						type="button"
						role="tab"
						id="tab-users"
						aria-selected={tab === 'users'}
						aria-controls="panel-users"
						className={tab === 'users' ? 'tab active' : 'tab'}
						onClick={() => navigate('/users')}
					>
						Users
					</button>
					<button
						type="button"
						role="tab"
						id="tab-stats"
						aria-selected={tab === 'stats'}
						aria-controls="panel-stats"
						className={tab === 'stats' ? 'tab active' : 'tab'}
						onClick={() => navigate('/users/stats')}
					>
						Stats
					</button>
				</div>
				{tab === 'users' ? (
					<div role="tabpanel" id="panel-users" aria-labelledby="tab-users">
						<UserList currentUser={currentUser} />
					</div>
				) : (
					<div role="tabpanel" id="panel-stats" aria-labelledby="tab-stats">
						<LoginLog />
					</div>
				)}
			</section>
		</>
	);
}

function UserList({ currentUser }: { currentUser: string }) {
	const list = useLoad(() => api.get<UserList>('/api/admin/users'));
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [editing, setEditing] = useState<AdminUser | null>(null);

	const [username, setUsername] = useState('');
	const [password, setPassword] = useState('');
	const [expires, setExpires] = useState('');

	async function act(action: () => Promise<unknown>) {
		setBusy(true);
		try {
			await action();
			setError(null);
			await list.reload();
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	function add(event: FormEvent) {
		event.preventDefault();
		void act(async () => {
			await api.post('/api/admin/users', { username: username.trim(), password, expiresAt: fromLocalInput(expires) });
			setUsername('');
			setPassword('');
			setExpires('');
		});
	}

	function remove(user: AdminUser) {
		const self = user.username === currentUser ? ' This is the account you are signed in with; you will be signed out.' : '';
		if (!window.confirm(`Delete user "${user.username}"? The account is signed out at once.${self}`)) return;
		void act(() => api.delete(`/api/admin/users/${user.id}`));
	}

	const data = list.data;

	return (
		<>
			<ErrorBox error={error ?? list.error} />
			{!data ? (
				<div className="muted">{list.loading ? 'Loading…' : ''}</div>
			) : (
				<div className="table-wrap">
					<table className="table">
						<thead>
							<tr>
								<th>User name</th>
								<th>Expires</th>
								<th>Last sign in</th>
								<th>Created</th>
								<th />
							</tr>
						</thead>
						<tbody>
							<tr>
								<td>
									{data.builtIn.username}
									<span className="muted cell-note">Built-in account from .env (ADMIN_USER); it is changed there.</span>
								</td>
								<td className="muted">Never</td>
								<td>{dateTime(data.builtIn.lastLoginAt)}</td>
								<td>–</td>
								<td />
							</tr>
							{data.users.map((user) => (
								<tr key={user.id}>
									<td>
										{user.username}
										{user.username === currentUser && <span className="muted cell-note">You</span>}
									</td>
									<td>
										{user.expiresAt === null ? (
											<span className="muted">Never</span>
										) : (
											<>
												{dateTime(user.expiresAt)} {user.expired && <Badge tone="bad">Expired</Badge>}
											</>
										)}
									</td>
									<td>{dateTime(user.lastLoginAt)}</td>
									<td>{dateTime(user.createdAt)}</td>
									<td className="actions">
										<button type="button" className="btn btn-small" disabled={busy} onClick={() => setEditing(user)}>
											Edit
										</button>
										<button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={() => remove(user)}>
											Delete
										</button>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}

			<h2 className="user-add-head">Add user</h2>
			<form className="filters" onSubmit={add}>
				<label>
					User name
					<input
						value={username}
						onChange={(e) => setUsername(e.target.value)}
						pattern={USERNAME_PATTERN}
						title="Letters, digits, dots, hyphens, underscores and @"
						autoComplete="off"
						required
					/>
				</label>
				<label>
					Password
					<input
						type="password"
						value={password}
						onChange={(e) => setPassword(e.target.value)}
						minLength={PASSWORD_MIN}
						maxLength={200}
						title={`At least ${PASSWORD_MIN} characters`}
						autoComplete="new-password"
						required
					/>
				</label>
				<label>
					Expires (empty = never)
					<input type="datetime-local" value={expires} onChange={(e) => setExpires(e.target.value)} />
				</label>
				<button className="btn btn-primary" disabled={busy}>
					Add user
				</button>
			</form>

			{editing && (
				<EditUser
					user={editing}
					self={editing.username === currentUser}
					onClose={() => setEditing(null)}
					onSaved={() => {
						setEditing(null);
						void list.reload();
					}}
				/>
			)}
		</>
	);
}

function EditUser({
	user,
	self,
	onClose,
	onSaved,
}: {
	user: AdminUser;
	self: boolean;
	onClose: () => void;
	onSaved: () => void;
}) {
	const [password, setPassword] = useState('');
	const [expires, setExpires] = useState(toLocalInput(user.expiresAt));
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	async function save(event: FormEvent) {
		event.preventDefault();
		setBusy(true);
		setError(null);
		try {
			const change: { password?: string; expiresAt?: string | null } = {};
			if (password !== '') change.password = password;
			// Sent only when changed: the field has minutes, the stored time may have seconds.
			if (expires !== toLocalInput(user.expiresAt)) change.expiresAt = fromLocalInput(expires);
			await api.patch(`/api/admin/users/${user.id}`, change);
			onSaved();
		} catch (err) {
			setError(errorMessage(err));
			setBusy(false);
		}
	}

	return (
		<Modal title={<>User {user.username}</>} onClose={onClose}>
			<form className="user-edit" onSubmit={save}>
				<label>
					New password (empty = keep the current one)
					<input
						type="password"
						value={password}
						onChange={(e) => setPassword(e.target.value)}
						minLength={PASSWORD_MIN}
						maxLength={200}
						title={`At least ${PASSWORD_MIN} characters`}
						autoComplete="new-password"
					/>
				</label>
				<label>
					Expires (empty = never)
					<input type="datetime-local" value={expires} onChange={(e) => setExpires(e.target.value)} />
				</label>
				<p className="muted">
					A new password signs the account out everywhere.
					{self && ' This is the account you are signed in with, so you will have to sign in again.'}
				</p>
				<ErrorBox error={error} />
				<div>
					<button className="btn btn-primary" disabled={busy}>
						{busy ? 'Saving…' : 'Save'}
					</button>
				</div>
			</form>
		</Modal>
	);
}

function LoginLog() {
	const [search, setSearch] = useState('');
	const [outcome, setOutcome] = useState('');
	const [page, setPage] = useState(0);
	const searchQuery = useDebounced(search);

	const query = new URLSearchParams();
	if (searchQuery.trim()) query.set('search', searchQuery.trim());
	if (outcome) query.set('outcome', outcome);
	const filterKey = query.toString();
	query.set('limit', String(PAGE_SIZE));
	query.set('offset', String(page * PAGE_SIZE));
	const url = `/api/admin/logins?${query.toString()}`;

	const log = useLoad(() => api.get<{ items: LoginEntry[]; total: number }>(url), [url]);
	useEffect(() => setPage(0), [filterKey]);

	const items = log.data?.items ?? [];
	const total = log.data?.total ?? 0;
	const filtered = filterKey !== '';

	return (
		<>
			<p className="muted">
				Attempts to sign in through the sign-in form, successful or not, newest first. Entries are kept for 180 days.
			</p>
			<div className="filters">
				<label>
					User name or IP address
					<input type="search" value={search} onChange={(e) => setSearch(e.target.value)} />
				</label>
				<label>
					Result
					<select value={outcome} onChange={(e) => setOutcome(e.target.value)}>
						<option value="">All</option>
						<option value="success">Signed in</option>
						<option value="failure">Failed</option>
					</select>
				</label>
			</div>
			<ErrorBox error={log.error} />
			{log.loading && !log.data ? (
				<div className="muted">Loading…</div>
			) : items.length === 0 ? (
				<p className="muted">{filtered ? 'No sign-ins match the filters.' : 'Nobody has signed in yet.'}</p>
			) : (
				<div className="table-wrap">
					<table className="table">
						<thead>
							<tr>
								<th>Time</th>
								<th>User name</th>
								<th>Result</th>
								<th>IP address</th>
								<th>Browser</th>
							</tr>
						</thead>
						<tbody>
							{items.map((entry) => (
								<tr key={entry.id}>
									<td>{dateTime(entry.at)}</td>
									<td>{entry.username}</td>
									<td>
										{entry.success ? (
											<Badge tone="ok">Signed in</Badge>
										) : (
											<Badge tone="bad">{FAILURE_LABEL[entry.reason ?? ''] ?? 'Failed'}</Badge>
										)}
									</td>
									<td className="mono">{entry.ip ?? '–'}</td>
									<td className="user-agent" title={entry.userAgent ?? ''}>
										{entry.userAgent ?? '–'}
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
