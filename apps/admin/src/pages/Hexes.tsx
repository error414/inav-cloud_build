import { useEffect, useState } from 'react';
import { api, errorMessage } from '../api';
import { bytes, dateTime } from '../format';
import type { ReleaseSummary, HexFile } from '../types';
import { Badge, ErrorBox, Pager, useDebounced, useLoad } from '../ui';

const PAGE_SIZE = 50;

export function Hexes() {
	const [release, setRelease] = useState('');
	const [target, setTarget] = useState('');
	const [search, setSearch] = useState('');
	const [page, setPage] = useState(0);
	const [busy, setBusy] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);

	const targetQuery = useDebounced(target);
	const searchQuery = useDebounced(search);

	const releases = useLoad(() => api.get<ReleaseSummary[]>('/api/admin/releases'));

	const query = new URLSearchParams();
	if (release) query.set('release', release);
	if (targetQuery.trim()) query.set('target', targetQuery.trim());
	if (searchQuery.trim()) query.set('search', searchQuery.trim());
	const filterKey = query.toString();
	query.set('limit', String(PAGE_SIZE));
	query.set('offset', String(page * PAGE_SIZE));
	const url = `/api/admin/artifacts?${query.toString()}`;

	const files = useLoad(() => api.get<{ items: HexFile[]; total: number; totalBytes: number }>(url), [url]);

	useEffect(() => setPage(0), [filterKey]);

	const items = files.data?.items ?? [];
	const total = files.data?.total ?? 0;
	const filtered = filterKey !== '';

	async function remove(file: HexFile) {
		const users = file.jobs === 1 ? '1 job points' : `${file.jobs} jobs point`;
		if (
			!window.confirm(
				`Delete ${file.filename}? ${users} to it; they stay in the history without the file, and the next request builds it again.`,
			)
		) {
			return;
		}
		setBusy(true);
		try {
			await api.delete(`/api/admin/artifacts/${file.id}`);
			setActionError(null);
			if (page > 0 && items.length === 1) setPage(page - 1);
			else await files.reload();
		} catch (err) {
			setActionError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<>
			<div className="page-head">
				<h1>Hex files</h1>
			</div>
			<p className="muted">
				Finished firmware files kept in storage. A request for the same release, target and tags gets the stored file
				instead of a new build. Files are deleted automatically when they expire.
			</p>

			<div className="filters">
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
					File name or SHA-256
					<input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="e.g. inav_9 or 3441eb" />
				</label>
				{filtered && (
					<button
						type="button"
						className="btn"
						onClick={() => {
							setRelease('');
							setTarget('');
							setSearch('');
						}}
					>
						Clear filters
					</button>
				)}
			</div>

			<ErrorBox error={actionError ?? files.error ?? releases.error} />

			{files.loading && !files.data ? (
				<div className="muted">Loading…</div>
			) : items.length === 0 ? (
				<p className="muted">{filtered ? 'No hex files match the filters.' : 'No hex files in storage.'}</p>
			) : (
				<>
					<p className="muted">
						Files: {total}, total size {bytes(files.data?.totalBytes)}
					</p>
					<div className="table-wrap">
						<table className="table">
							<thead>
								<tr>
									<th>Created</th>
									<th>Release</th>
									<th>Target</th>
									<th>File</th>
									<th>Size</th>
									<th>SHA-256</th>
									<th>Expires</th>
									<th>Jobs</th>
									<th />
								</tr>
							</thead>
							<tbody>
								{items.map((file) => (
									<tr key={file.id}>
										<td>{dateTime(file.createdAt)}</td>
										<td>{file.release ?? <span className="muted">deleted release</span>}</td>
										<td>
											{file.target}
											{file.tags.length > 0 && <span className="muted cell-note">{file.tags.join(' ')}</span>}
										</td>
										<td>
											<a href={file.downloadUrl}>{file.filename}</a>
										</td>
										<td>{bytes(file.sizeBytes)}</td>
										<td className="mono" title={file.sha256}>
											{file.sha256.slice(0, 12)}…
										</td>
										<td>{file.expired ? <Badge tone="warn">Expired</Badge> : dateTime(file.expiresAt)}</td>
										<td>{file.jobs}</td>
										<td className="actions">
											<button
												type="button"
												className="btn btn-small btn-danger"
												disabled={busy}
												onClick={() => void remove(file)}
											>
												Delete
											</button>
										</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</>
			)}

			<Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} />
		</>
	);
}
