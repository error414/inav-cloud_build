import { Link } from 'react-router-dom';
import { api } from '../api';
import { ago } from '../format';
import type { ReleaseStatus, ReleaseSummary } from '../types';
import { Badge, ErrorBox, useLoad } from '../ui';

export const STATUS_LABEL: Record<ReleaseStatus, string> = {
	draft: 'Draft',
	ready: 'Public',
	disabled: 'Disabled',
};

export function StatusBadge({ status }: { status: ReleaseStatus }) {
	return <Badge tone={status === 'ready' ? 'ok' : status === 'draft' ? 'muted' : 'warn'}>{STATUS_LABEL[status]}</Badge>;
}

export function Releases() {
	const { data, error, loading } = useLoad(() => api.get<ReleaseSummary[]>('/api/admin/releases'));

	return (
		<>
			<div className="page-head">
				<h1>Releases</h1>
				<Link className="btn btn-primary" to="/releases/new">
					New release
				</Link>
			</div>
			<p className="muted">
				A release is one firmware version offered by the service, with its own groups of compile tags and its own
				targets. Only a release in the “Public” state is publicly visible.
			</p>
			<ErrorBox error={error} />
			{loading && !data ? (
				<div className="muted">Loading…</div>
			) : data && data.length === 0 ? (
				<p className="muted">
					No releases yet. Create one manually, or upload it on the <Link to="/import">Import & export</Link> page.
				</p>
			) : (
				<table className="table">
					<thead>
						<tr>
							<th>Name</th>
							<th>Status</th>
							<th>Source</th>
							<th>Commit</th>
							<th>Targets</th>
							<th>Groups</th>
							<th>Tags</th>
							<th>Updated</th>
						</tr>
					</thead>
					<tbody>
						{data?.map((release) => (
							<tr key={release.id}>
								<td>
									<Link to={`/releases/${release.id}`}>
										<strong>{release.name}</strong>
									</Link>
								</td>
								<td>
									<StatusBadge status={release.status} />
								</td>
								<td className="mono">{release.gitRef}</td>
								<td className="mono">{release.commit ? release.commit.slice(0, 12) : '–'}</td>
								<td>{release.targets}</td>
								<td>{release.groups}</td>
								<td>{release.tags}</td>
								<td title={release.updatedAt}>{ago(release.updatedAt)}</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
		</>
	);
}
