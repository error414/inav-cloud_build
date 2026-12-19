import { useState } from 'react';
import { api, errorMessage } from '../api';
import type { Catalog } from '../types';
import { ErrorBox } from '../ui';

type CatalogRelease = NonNullable<Catalog['releases']>[number];

interface NormalTarget {
	name: string;
	cpu: string;
	enabled: boolean;
	tags: string;
}

function normalTargets(release: CatalogRelease | undefined): Map<string, NormalTarget> {
	const result = new Map<string, NormalTarget>();
	for (const item of release?.targets ?? []) {
		const target = typeof item === 'string' ? { name: item } : item;
		const tags = (target.tags ?? [])
			.map((t) => `${t.key}:${t.allowed ?? true}:${t.default ?? null}:${t.value ?? ''}:${t.min ?? ''}:${t.max ?? ''}`)
			.sort()
			.join(' ');
		result.set(target.name, { name: target.name, cpu: (target.cpu ?? '').trim(), enabled: target.enabled ?? true, tags });
	}
	return result;
}

/** Group name → its settings as one comparable string. */
function normalGroups(release: CatalogRelease | undefined): Map<string, string> {
	return new Map(
		(release?.groups ?? []).map((g, index) => [g.name, `${index}|${g.description ?? ''}|${g.selection ?? 'any'}`]),
	);
}

/** Tag key → everything about the tag (its group included) as one comparable string. */
function normalTags(release: CatalogRelease | undefined): Map<string, string> {
	const result = new Map<string, string>();
	for (const group of release?.groups ?? []) {
		for (const [index, tag] of (group.tags ?? []).entries()) {
			const visible = tag.visible ?? 'always';
			const compileWith = (tag.compileWith ?? '')
				.split(',')
				.map((part) => part.trim())
				.filter(Boolean)
				.join(',');
			const dependsOn = visible === 'depends' ? [...(tag.dependsOn ?? [])].sort().join(',') : '';
			const requires = [...new Set(tag.requires ?? [])].sort().join(',');
			const requiresIfAllowed = [...new Set(tag.requiresIfAllowed ?? [])].sort().join(',');
			const number = tag.type === 'int' ? `int:${tag.value ?? ''}:${tag.min ?? ''}:${tag.max ?? ''}` : 'switch';
			result.set(
				tag.key,
				[group.name, index, tag.description ?? '', tag.default ?? false, compileWith, visible, dependsOn, requires, requiresIfAllowed, number, tag.code ?? ''].join('|'),
			);
		}
	}
	return result;
}

interface ReleaseDiff {
	name: string;
	isNew: boolean;
	lines: string[];
}

function list(items: string[], limit = 12): string {
	return items.length <= limit ? items.join(', ') : `${items.slice(0, limit).join(', ')} and ${items.length - limit} more`;
}

/** Added, removed and changed keys between two maps of comparable strings. */
function compare(before: Map<string, string>, after: Map<string, string>) {
	return {
		added: [...after.keys()].filter((k) => !before.has(k)),
		removed: [...before.keys()].filter((k) => !after.has(k)),
		changed: [...after.entries()].filter(([k, v]) => before.has(k) && before.get(k) !== v).map(([k]) => k),
	};
}

/** Compares the file with the current catalog and describes what the import will change. */
function computeDiff(current: Catalog, incoming: Catalog): ReleaseDiff[] {
	const currentReleases = new Map((current.releases ?? []).map((r) => [r.name, r]));
	return (incoming.releases ?? []).map((release): ReleaseDiff => {
		const existing = currentReleases.get(release.name);
		const lines: string[] = [];
		const targets = normalTargets(release);
		const groups = normalGroups(release);
		const tags = normalTags(release);

		if (!existing) {
			lines.push(`targets: ${targets.size}, groups: ${groups.size}, tags: ${tags.size}, status: ${release.status ?? 'draft'}`);
			return { name: release.name, isNew: true, lines };
		}

		if (release.gitRef !== existing.gitRef) lines.push(`Source: ${existing.gitRef} → ${release.gitRef}`);
		if (release.status !== undefined && release.status !== existing.status) lines.push(`Status: ${existing.status} → ${release.status}`);
		if (release.commit !== undefined && release.commit !== existing.commit) {
			lines.push(`Commit: ${existing.commit?.slice(0, 12) ?? '–'} → ${release.commit?.slice(0, 12) ?? 'will be resolved again'}`);
		}

		const oldTargets = normalTargets(existing);
		const added = [...targets.keys()].filter((n) => !oldTargets.has(n));
		const removed = [...oldTargets.keys()].filter((n) => !targets.has(n));
		const changed = [...targets.values()]
			.filter((t) => {
				const old = oldTargets.get(t.name);
				return old !== undefined && (old.enabled !== t.enabled || old.tags !== t.tags || old.cpu !== t.cpu);
			})
			.map((t) => t.name);
		if (added.length > 0) lines.push(`Added targets (${added.length}): ${list(added)}`);
		if (removed.length > 0) lines.push(`Removed targets (${removed.length}): ${list(removed)}`);
		if (changed.length > 0) lines.push(`Changed targets (${changed.length}): ${list(changed)}`);

		const groupDiff = compare(normalGroups(existing), groups);
		if (groupDiff.added.length > 0) lines.push(`Added groups: ${list(groupDiff.added)}`);
		if (groupDiff.removed.length > 0) lines.push(`Removed groups: ${list(groupDiff.removed)}`);
		if (groupDiff.changed.length > 0) lines.push(`Changed groups (order, description or selection): ${list(groupDiff.changed)}`);

		const tagDiff = compare(normalTags(existing), tags);
		if (tagDiff.added.length > 0) lines.push(`Added tags: ${list(tagDiff.added)}`);
		if (tagDiff.removed.length > 0) lines.push(`Removed tags: ${list(tagDiff.removed)}`);
		if (tagDiff.changed.length > 0) lines.push(`Changed tags: ${list(tagDiff.changed)}`);

		return { name: release.name, isNew: false, lines };
	});
}

export function ImportExport() {
	const [text, setText] = useState('');
	const [incoming, setIncoming] = useState<Catalog | null>(null);
	const [diff, setDiff] = useState<ReleaseDiff[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState<string | null>(null);
	const [warnings, setWarnings] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);

	async function exportCatalog() {
		try {
			const catalog = await api.get<Catalog>('/api/admin/catalog');
			const url = URL.createObjectURL(new Blob([JSON.stringify(catalog, null, 2)], { type: 'application/json' }));
			const link = document.createElement('a');
			link.href = url;
			link.download = 'inav-cloud-build-catalog.json';
			link.click();
			URL.revokeObjectURL(url);
			setError(null);
		} catch (err) {
			setError(errorMessage(err));
		}
	}

	async function preview(source: string) {
		setDone(null);
		setWarnings([]);
		setDiff(null);
		setIncoming(null);
		let parsed: Catalog;
		try {
			parsed = JSON.parse(source) as Catalog;
		} catch (err) {
			setError(`The file is not valid JSON: ${errorMessage(err)}`);
			return;
		}
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			setError('The file must be a JSON object with the key "releases".');
			return;
		}
		if (!Array.isArray(parsed.releases)) {
			setError(
				'builds' in parsed
					? 'This file uses the old format ("builds" and global "tags"). The catalog now has "releases" with their own "groups"; see docs/catalog.example.json.'
					: 'The file has no "releases" list.',
			);
			return;
		}
		setBusy(true);
		try {
			const current = await api.get<Catalog>('/api/admin/catalog');
			setIncoming(parsed);
			setDiff(computeDiff(current, parsed));
			setError(null);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	async function runImport() {
		if (!incoming) return;
		setBusy(true);
		try {
			const result = await api.post<{ releases: Array<{ name: string; action: string; warnings: string[] }> }>(
				'/api/admin/catalog/import',
				incoming,
			);
			const created = result.releases.filter((r) => r.action === 'created').length;
			setDone(
				`Import finished. Releases: ${result.releases.length} (${created} new, ${result.releases.length - created} updated).`,
			);
			setWarnings(result.releases.flatMap((r) => r.warnings.map((warning) => `${r.name}: ${warning}`)));
			setDiff(null);
			setIncoming(null);
			setText('');
			setError(null);
		} catch (err) {
			setError(errorMessage(err));
		} finally {
			setBusy(false);
		}
	}

	const nothing = diff !== null && diff.every((r) => !r.isNew && r.lines.length === 0);

	return (
		<>
			<h1>Import & export</h1>

			<section className="card form-section">
				<h2>Export</h2>
				<p className="muted">Downloads all releases with their groups, tags and targets as JSON. The file can be edited and uploaded back.</p>
				<button type="button" className="btn" onClick={exportCatalog}>
					Download catalog
				</button>
			</section>

			<section className="card form-section">
				<h2>Import</h2>
				<p className="muted">
					A release listed in the file is replaced as a whole: groups, tags and targets that are not in the file are
					removed from it. Other releases stay unchanged. The changes are shown before the import.
				</p>
				<p>
					<input
						type="file"
						accept="application/json,.json"
						onChange={(e) => {
							const file = e.target.files?.[0];
							if (!file) return;
							void file.text().then((content) => {
								setText(content);
								void preview(content);
							});
							e.target.value = '';
						}}
					/>
				</p>
				<textarea
					className="mono"
					rows={10}
					value={text}
					onChange={(e) => {
						setText(e.target.value);
						setDiff(null);
						setIncoming(null);
					}}
					placeholder="…or paste JSON here"
					spellCheck={false}
				/>
				<p>
					<button type="button" className="btn" onClick={() => preview(text)} disabled={busy || text.trim() === ''}>
						Show changes
					</button>
				</p>
				<ErrorBox error={error} />
				{done && <div className="alert alert-ok">{done}</div>}
				{warnings.length > 0 && (
					<div className="alert alert-warn">
						{warnings.map((warning) => (
							<p key={warning}>{warning}</p>
						))}
					</div>
				)}

				{diff && (
					<div className="diff">
						<h3>What the import will change</h3>
						{nothing ? (
							<p className="muted">Nothing. The catalog already matches the file.</p>
						) : (
							<ul>
								{diff.map((release) => (
									<li key={release.name}>
										<strong>{release.name}</strong> – {release.isNew ? 'new release' : release.lines.length === 0 ? 'unchanged' : 'changes'}
										{release.lines.length > 0 && (
											<ul>
												{release.lines.map((line) => (
													<li key={line}>{line}</li>
												))}
											</ul>
										)}
									</li>
								))}
							</ul>
						)}
						<button type="button" className="btn btn-primary" onClick={runImport} disabled={busy}>
							{busy ? 'Importing…' : 'Import'}
						</button>
					</div>
				)}
			</section>
		</>
	);
}
