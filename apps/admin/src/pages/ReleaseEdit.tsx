import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage } from '../api';
import type {
	GroupSelection,
	ReleaseDoc,
	ReleaseGroup,
	ReleaseStatus,
	ReleaseTag,
	ReleaseTarget,
	TagVisibility,
	TargetOverride,
} from '../types';
import { ErrorBox, SaveBar, useDraft, useLoad, useSaver } from '../ui';
import { STATUS_LABEL } from './Releases';
import { TAG_KEY, TARGET_NAME, exportReleaseImport, parseReleaseImport, releaseProblem } from '../releaseImport';

const EMPTY: ReleaseDoc = { name: '', gitRef: '', commit: null, status: 'draft', groups: [], targets: [] };
const NEW_TAG: ReleaseTag = { key: '', description: '', default: false, compileWith: '', visible: 'always', dependsOn: [] };

const SELECTION_LABEL: Record<GroupSelection, string> = {
	any: 'No restriction',
	at_least_one: 'Selected at least one',
	only_one: 'Only one',
};

const VISIBLE_LABEL: Record<TagVisibility, string> = {
	always: 'Always',
	never: 'Never',
	depends: 'Depends on…',
};

/** Options for a tag override on a target. */
type Mode = 'inherit' | 'on' | 'off' | 'deny';

function modeOf(override: TargetOverride | undefined): Mode {
	if (!override) return 'inherit';
	if (!override.allowed) return 'deny';
	return override.default ? 'on' : 'off';
}

function overrideOf(key: string, mode: Mode): TargetOverride | null {
	switch (mode) {
		case 'inherit':
			return null;
		case 'deny':
			return { key, allowed: false, default: null };
		case 'on':
			return { key, allowed: true, default: true };
		case 'off':
			return { key, allowed: true, default: false };
	}
}

function moved<T>(items: T[], index: number, delta: number): T[] {
	const to = index + delta;
	if (to < 0 || to >= items.length) return items;
	const next = [...items];
	[next[index], next[to]] = [next[to]!, next[index]!];
	return next;
}

export function ReleaseEdit() {
	const { id = 'new' } = useParams();
	const isNew = id === 'new';
	const navigate = useNavigate();

	const release = useLoad<ReleaseDoc>(
		() => (isNew ? Promise.resolve(EMPTY) : api.get<ReleaseDoc>(`/api/admin/releases/${id}`)),
		[id],
	);
	const { draft, setDraft, dirty, reset } = useDraft(release.data);
	const saver = useSaver();

	const [filter, setFilter] = useState('');
	const [adding, setAdding] = useState('');
	const [addError, setAddError] = useState<string | null>(null);
	const [openTarget, setOpenTarget] = useState<string | null>(null);
	const [openGroup, setOpenGroup] = useState<number | null>(null);
	const fileInput = useRef<HTMLInputElement>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [loadNote, setLoadNote] = useState<string | null>(null);

	if (release.loading && !draft) return <div className="muted">Loading…</div>;
	if (!draft) {
		return (
			<>
				<p>
					<Link to="/releases">← Releases</Link>
				</p>
				<ErrorBox error={release.error} />
			</>
		);
	}
	const set = (change: Partial<ReleaseDoc>) => setDraft({ ...draft, ...change });

	// --- Groups and their tags ---
	const setGroup = (index: number, change: Partial<ReleaseGroup>) =>
		set({ groups: draft.groups.map((g, i) => (i === index ? { ...g, ...change } : g)) });

	const setTag = (groupIndex: number, tagIndex: number, change: Partial<ReleaseTag>) =>
		setGroup(groupIndex, {
			tags: draft.groups[groupIndex]!.tags.map((t, i) => (i === tagIndex ? { ...t, ...change } : t)),
		});

	/** A tag is referenced by its key (dependencies, target overrides), so a rename follows them. */
	function renameTag(groupIndex: number, tagIndex: number, key: string) {
		const old = draft!.groups[groupIndex]!.tags[tagIndex]!.key;
		const swap = (k: string) => (old !== '' && k === old ? key : k);
		set({
			groups: draft!.groups.map((g, gi) => ({
				...g,
				tags: g.tags.map((t, ti) => ({
					...t,
					key: gi === groupIndex && ti === tagIndex ? key : t.key,
					dependsOn: t.dependsOn.map(swap),
				})),
			})),
			targets: draft!.targets.map((target) => ({
				...target,
				tags: target.tags.map((o) => ({ ...o, key: swap(o.key) })).sort((a, b) => a.key.localeCompare(b.key)),
			})),
		});
	}

	/** Removes tags together with everything that points at them. */
	function withoutTags(groups: ReleaseGroup[], removed: Set<string>): Pick<ReleaseDoc, 'groups' | 'targets'> {
		return {
			groups: groups.map((g) => ({
				...g,
				tags: g.tags.map((t) => ({ ...t, dependsOn: t.dependsOn.filter((k) => !removed.has(k)) })),
			})),
			targets: draft!.targets.map((target) => ({ ...target, tags: target.tags.filter((o) => !removed.has(o.key)) })),
		};
	}

	function removeTag(groupIndex: number, tagIndex: number) {
		const key = draft!.groups[groupIndex]!.tags[tagIndex]!.key;
		const groups = draft!.groups.map((g, gi) =>
			gi === groupIndex ? { ...g, tags: g.tags.filter((_, ti) => ti !== tagIndex) } : g,
		);
		set(key === '' ? { groups } : withoutTags(groups, new Set([key])));
	}

	function removeGroup(index: number) {
		const group = draft!.groups[index]!;
		if (group.tags.length > 0 && !window.confirm(`Remove group "${group.name}" with its ${group.tags.length} tags?`)) return;
		set(
			withoutTags(
				draft!.groups.filter((_, i) => i !== index),
				new Set(group.tags.map((t) => t.key).filter(Boolean)),
			),
		);
		setOpenGroup(null);
	}

	function addGroup() {
		set({ groups: [...draft!.groups, { name: '', description: '', selection: 'any', tags: [] }] });
		setOpenGroup(draft!.groups.length);
	}

	function moveGroup(index: number, delta: number) {
		set({ groups: moved(draft!.groups, index, delta) });
		if (openGroup === index) setOpenGroup(index + delta);
		else if (openGroup === index + delta) setOpenGroup(index);
	}

	// --- Targets ---
	const setTarget = (name: string, change: Partial<ReleaseTarget>) =>
		set({ targets: draft.targets.map((t) => (t.name === name ? { ...t, ...change } : t)) });

	function addTargets() {
		const names = adding.split(/[\s,;]+/).filter(Boolean);
		const bad = names.filter((n) => !TARGET_NAME.test(n));
		if (bad.length > 0) {
			setAddError(`Invalid name: ${bad.join(', ')}`);
			return;
		}
		const existing = new Set(draft!.targets.map((t) => t.name));
		const fresh = [...new Set(names)].filter((n) => !existing.has(n));
		set({
			targets: [...draft!.targets, ...fresh.map((name) => ({ name, enabled: true, tags: [] }))].sort((a, b) =>
				a.name.localeCompare(b.name),
			),
		});
		setAdding('');
		setAddError(null);
	}

	function setOverride(target: ReleaseTarget, key: string, mode: Mode) {
		const rest = target.tags.filter((t) => t.key !== key);
		const next = overrideOf(key, mode);
		setTarget(target.name, { tags: next ? [...rest, next].sort((a, b) => a.key.localeCompare(b.key)) : rest });
	}

	// --- Groups and targets from a JSON file: loaded into the form, saved with the usual Save ---
	async function loadFile(file: File) {
		setLoadNote(null);
		try {
			const loaded = parseReleaseImport(await file.text(), draft!);
			set({ groups: loaded.groups ?? draft!.groups, targets: loaded.targets ?? draft!.targets });
			setOpenTarget(null);
			setOpenGroup(null);
			setFilter('');
			setLoadError(null);
			const parts = [
				loaded.groups ? `${loaded.groups.length} groups with ${loaded.groups.reduce((n, g) => n + g.tags.length, 0)} tags` : null,
				loaded.targets ? `${loaded.targets.length} targets` : null,
			].filter(Boolean);
			setLoadNote(`Loaded ${parts.join(' and ')} from ${file.name}. Check them below and save.`);
		} catch (err) {
			setLoadError(`${file.name}: ${errorMessage(err)}`);
		}
	}

	function downloadFile() {
		const url = URL.createObjectURL(new Blob([exportReleaseImport(draft!)], { type: 'application/json' }));
		const link = document.createElement('a');
		link.href = url;
		link.download = `${draft!.name || 'release'}.json`;
		link.click();
		URL.revokeObjectURL(url);
	}

	const shownTargets = draft.targets.filter((t) => t.name.toLowerCase().includes(filter.trim().toLowerCase()));
	const allTags = draft.groups.flatMap((g) => g.tags);
	const nameValid = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(draft.name);
	const problem = !nameValid
		? 'The name may contain letters, digits, dots, hyphens and underscores.'
		: draft.gitRef.trim() === ''
			? 'Enter the source: a tag, a branch or a full commit SHA.'
			: releaseProblem(draft.groups, draft.targets);
	const sourceIsSha = /^[0-9a-fA-F]{40}$/.test(draft.gitRef.trim());

	function save() {
		void saver.run(async () => {
			// A SHA is the commit itself; git writes it in lower case.
			const source = draft!.gitRef.trim();
			const body = {
				...draft!,
				id: undefined,
				gitRef: sourceIsSha ? source.toLowerCase() : source,
				groups: draft!.groups.map((g) => ({
					...g,
					name: g.name.trim(),
					tags: g.tags.map((t) => ({ ...t, dependsOn: t.visible === 'depends' ? t.dependsOn : [] })),
				})),
			};
			if (isNew) {
				const created = await api.post<ReleaseDoc>('/api/admin/releases', body);
				release.setData(created);
				navigate(`/releases/${created.id}`, { replace: true });
			} else {
				release.setData(await api.put<ReleaseDoc>(`/api/admin/releases/${id}`, body));
			}
		});
	}

	async function remove() {
		if (!window.confirm(`Delete release "${draft!.name}"? Its jobs will be deleted too.`)) return;
		try {
			await api.delete(`/api/admin/releases/${id}`);
			navigate('/releases');
		} catch (err) {
			window.alert(errorMessage(err));
		}
	}

	return (
		<>
			<p>
				<Link to="/releases">← Releases</Link>
			</p>
			<div className="page-head">
				<h1>{isNew ? 'New release' : draft.name || 'Release'}</h1>
				{!isNew && (
					<button type="button" className="btn btn-danger" onClick={remove}>
						Delete release
					</button>
				)}
			</div>

			<section className="card form-section">
				<h2>Basics</h2>
				<label className="field">
					<span className="field-label">Name</span>
					<span className="field-input">
						<input value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="9.0.0" />
					</span>
					<span className="field-hint muted">API clients see the release under this name.</span>
				</label>
				<div className="field field-wide">
					<label className="field-label" htmlFor="release-source">
						Source
					</label>
					<span className="field-input">
						<input
							id="release-source"
							className="mono"
							value={draft.gitRef}
							onChange={(e) => {
								// A changed source means a different commit; going back to the saved one keeps it.
								const same = e.target.value.trim() === release.data?.gitRef;
								set({ gitRef: e.target.value, commit: same ? (release.data?.commit ?? null) : null });
							}}
							placeholder="9.0.0"
							spellCheck={false}
						/>
					</span>
					<span className="field-hint muted">
						Tag, branch or full commit SHA in the INAV repository. The release is always compiled from one exact
						commit, shown below; a tag or branch is translated to it once and then stays fixed.
					</span>
					<span className="field-hint">
						{sourceIsSha ? (
							<span className="muted">Commit: entered directly.</span>
						) : draft.commit ? (
							<>
								<span className="muted">Commit: </span>
								<code>{draft.commit}</code>{' '}
								<button type="button" className="btn btn-small" onClick={() => set({ commit: null })}>
									Resolve again
								</button>
							</>
						) : (
							<span className="muted">
								Commit: resolved from the source when the release is saved as public
								{release.data?.commit && draft.gitRef.trim() === release.data.gitRef ? ' (will be resolved again)' : ''}.
							</span>
						)}
					</span>
				</div>
				<label className="field">
					<span className="field-label">Status</span>
					<span className="field-input">
						<select value={draft.status} onChange={(e) => set({ status: e.target.value as ReleaseStatus })}>
							{(Object.keys(STATUS_LABEL) as ReleaseStatus[]).map((status) => (
								<option key={status} value={status}>
									{STATUS_LABEL[status]}
								</option>
							))}
						</select>
					</span>
					<span className="field-hint muted">Only a public release can be requested through the API.</span>
				</label>
			</section>

			<section className="card form-section">
				<h2>Groups and targets from a file</h2>
				<p className="muted">
					Load a JSON file with <code>groups</code> and <code>targets</code> to replace the groups (with their tags) and
					the targets below. Nothing is saved until you press Save. A part missing in the file stays as it is.
				</p>
				<div className="inline-form">
					<input
						ref={fileInput}
						type="file"
						accept=".json,application/json"
						hidden
						onChange={(e) => {
							const file = e.target.files?.[0];
							e.target.value = '';
							if (file) void loadFile(file);
						}}
					/>
					<button type="button" className="btn" onClick={() => fileInput.current?.click()}>
						Load JSON file…
					</button>
					<button type="button" className="btn" onClick={downloadFile}>
						Download as JSON
					</button>
				</div>
				<ErrorBox error={loadError} />
				{loadNote && <p className="muted">{loadNote}</p>}
			</section>

			<section className="card form-section">
				<div className="section-head">
					<h2>
						Groups <span className="muted">({draft.groups.length})</span>
					</h2>
					<button type="button" className="btn" onClick={addGroup}>
						Add group
					</button>
				</div>
				<p className="muted">
					Compile tags are organised in groups. Every target of the release offers all of them; exceptions for single
					targets are set below. The order here is the order the user sees.
				</p>
				{draft.groups.length === 0 && <p className="muted">The release has no groups, so it is built without any options.</p>}
				{draft.groups.map((group, groupIndex) => (
					<GroupCard
						key={groupIndex}
						group={group}
						allGroups={draft.groups}
						open={openGroup === groupIndex}
						first={groupIndex === 0}
						last={groupIndex === draft.groups.length - 1}
						onToggle={() => setOpenGroup(openGroup === groupIndex ? null : groupIndex)}
						onChange={(change) => setGroup(groupIndex, change)}
						onMove={(delta) => moveGroup(groupIndex, delta)}
						onRemove={() => removeGroup(groupIndex)}
						onTag={(tagIndex, change) => setTag(groupIndex, tagIndex, change)}
						onRenameTag={(tagIndex, key) => renameTag(groupIndex, tagIndex, key)}
						onRemoveTag={(tagIndex) => removeTag(groupIndex, tagIndex)}
					/>
				))}
			</section>

			<section className="card form-section">
				<h2>
					Targets <span className="muted">({draft.targets.length})</span>
				</h2>
				<p className="muted">
					A target inherits every tag of the release. Use Overrides to deny a tag for one target or to give it a
					different default.
				</p>
				<div className="inline-form">
					<input
						value={adding}
						onChange={(e) => setAdding(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === 'Enter') {
								e.preventDefault();
								addTargets();
							}
						}}
						placeholder="Target names separated by spaces or commas, e.g. MATEKF405 MATEKF722"
					/>
					<button type="button" className="btn" onClick={addTargets} disabled={adding.trim() === ''}>
						Add
					</button>
				</div>
				<ErrorBox error={addError} />

				{draft.targets.length > 8 && (
					<input className="filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Search targets…" />
				)}

				{draft.targets.length === 0 ? (
					<p className="muted">The release has no targets yet, so it cannot be requested.</p>
				) : (
					<table className="table">
						<thead>
							<tr>
								<th>Enabled</th>
								<th>Target</th>
								<th>Tag overrides</th>
								<th />
							</tr>
						</thead>
						<tbody>
							{shownTargets.map((target) => (
								<TargetRows
									key={target.name}
									target={target}
									open={openTarget === target.name}
									groups={draft.groups}
									hasTags={allTags.some((t) => t.key !== '')}
									onToggleOpen={() => setOpenTarget(openTarget === target.name ? null : target.name)}
									onEnabled={(enabled) => setTarget(target.name, { enabled })}
									onOverride={(key, mode) => setOverride(target, key, mode)}
									onRemove={() => set({ targets: draft.targets.filter((t) => t.name !== target.name) })}
								/>
							))}
						</tbody>
					</table>
				)}
				{shownTargets.length === 0 && draft.targets.length > 0 && <p className="muted">No targets match the search.</p>}
			</section>

			<SaveBar
				dirty={dirty || isNew}
				saving={saver.saving || problem !== null}
				error={dirty || isNew ? (problem ?? saver.error) : saver.error}
				saved={saver.saved}
				onReset={() => {
					reset();
					setOpenGroup(null);
					setLoadNote(null);
					setLoadError(null);
					saver.clearError();
				}}
				onSave={save}
			/>
		</>
	);
}

function GroupCard({
	group,
	allGroups,
	open,
	first,
	last,
	onToggle,
	onChange,
	onMove,
	onRemove,
	onTag,
	onRenameTag,
	onRemoveTag,
}: {
	group: ReleaseGroup;
	allGroups: ReleaseGroup[];
	open: boolean;
	first: boolean;
	last: boolean;
	onToggle: () => void;
	onChange: (change: Partial<ReleaseGroup>) => void;
	onMove: (delta: number) => void;
	onRemove: () => void;
	onTag: (tagIndex: number, change: Partial<ReleaseTag>) => void;
	onRenameTag: (tagIndex: number, key: string) => void;
	onRemoveTag: (tagIndex: number) => void;
}) {
	const taken = (key: string) => allGroups.some((g) => g.tags.some((t) => t.key === key));

	return (
		<div className={open ? 'group-card open' : 'group-card'}>
			<div className="group-head">
				<button type="button" className="group-toggle" onClick={onToggle} aria-expanded={open}>
					<span aria-hidden="true">{open ? '▾' : '▸'}</span>
					<strong>{group.name.trim() || 'Unnamed group'}</strong>
					<span className="muted">
						{SELECTION_LABEL[group.selection]} · {group.tags.length} {group.tags.length === 1 ? 'tag' : 'tags'}
					</span>
				</button>
				<span className="actions">
					<button type="button" className="btn btn-small" onClick={() => onMove(-1)} disabled={first} aria-label="Move group up">
						↑
					</button>
					<button type="button" className="btn btn-small" onClick={() => onMove(1)} disabled={last} aria-label="Move group down">
						↓
					</button>
					<button type="button" className="btn btn-small" onClick={onToggle}>
						{open ? 'Close' : 'Detail'}
					</button>
					<button type="button" className="btn btn-small" onClick={onRemove}>
						Remove
					</button>
				</span>
			</div>

			{open && (
				<div className="group-body">
					<label className="field">
						<span className="field-label">Name</span>
						<span className="field-input">
							<input value={group.name} onChange={(e) => onChange({ name: e.target.value })} placeholder="e.g. GPS" autoFocus={group.name === ''} />
						</span>
					</label>
					<label className="field field-wide">
						<span className="field-label">Description</span>
						<span className="field-input">
							<input value={group.description} onChange={(e) => onChange({ description: e.target.value })} />
						</span>
						<span className="field-hint muted">Shown to the user under the group name.</span>
					</label>
					<label className="field">
						<span className="field-label">Selection</span>
						<span className="field-input">
							<select value={group.selection} onChange={(e) => onChange({ selection: e.target.value as GroupSelection })}>
								{(Object.keys(SELECTION_LABEL) as GroupSelection[]).map((selection) => (
									<option key={selection} value={selection}>
										{SELECTION_LABEL[selection]}
									</option>
								))}
							</select>
						</span>
						<span className="field-hint muted">
							{group.selection === 'any'
								? 'The user may select any number of the tags, or none.'
								: group.selection === 'at_least_one'
									? 'The user has to select one or more of the tags.'
									: 'The user selects exactly one of the tags; the client shows them as a drop-down.'}{' '}
							Checked by the client and again by the API.
						</span>
					</label>

					<h3>Compile tags</h3>
					{group.tags.length === 0 ? (
						<p className="muted">No tags in this group yet.</p>
					) : (
						<table className="table tag-table">
							<thead>
								<tr>
									<th>Tag</th>
									<th>Description</th>
									<th>Must be compiled with</th>
									<th>Visible</th>
									<th>Default</th>
									<th />
								</tr>
							</thead>
							<tbody>
								{group.tags.map((tag, tagIndex) => (
									<TagRows
										key={tagIndex}
										tag={tag}
										allGroups={allGroups}
										taken={taken}
										first={tagIndex === 0}
										last={tagIndex === group.tags.length - 1}
										onChange={(change) => onTag(tagIndex, change)}
										onRename={(key) => onRenameTag(tagIndex, key)}
										onMove={(delta) => onChange({ tags: moved(group.tags, tagIndex, delta) })}
										onRemove={() => onRemoveTag(tagIndex)}
									/>
								))}
							</tbody>
						</table>
					)}
					<button type="button" className="btn" onClick={() => onChange({ tags: [...group.tags, { ...NEW_TAG }] })}>
						Add tag
					</button>
				</div>
			)}
		</div>
	);
}

function TagRows({
	tag,
	allGroups,
	taken,
	first,
	last,
	onChange,
	onRename,
	onMove,
	onRemove,
}: {
	tag: ReleaseTag;
	allGroups: ReleaseGroup[];
	taken: (key: string) => boolean;
	first: boolean;
	last: boolean;
	onChange: (change: Partial<ReleaseTag>) => void;
	onRename: (key: string) => void;
	onMove: (delta: number) => void;
	onRemove: () => void;
}) {
	const label = tag.key || 'the tag';
	// Other tags of the whole release, by group; a tag cannot depend on itself.
	const candidates = allGroups
		.map((g) => ({ name: g.name.trim() || 'Unnamed group', tags: g.tags.filter((t) => t.key !== '' && t !== tag) }))
		.filter((g) => g.tags.length > 0);

	function toggleDependency(key: string, on: boolean) {
		onChange({ dependsOn: on ? [...tag.dependsOn, key] : tag.dependsOn.filter((k) => k !== key) });
	}

	return (
		<>
			<tr>
				<td>
					<KeyInput value={tag.key} taken={taken} onCommit={onRename} />
				</td>
				<td>
					<input
						type="text"
						value={tag.description}
						onChange={(e) => onChange({ description: e.target.value })}
						aria-label={`Description of ${label}`}
					/>
				</td>
				<td>
					<input
						type="text"
						className="mono"
						value={tag.compileWith}
						onChange={(e) => onChange({ compileWith: e.target.value })}
						placeholder="TAG_A, TAG_B"
						spellCheck={false}
						aria-label={`${label} must be compiled with`}
						title="Defines added to the compilation whenever this tag is selected, separated by commas"
					/>
				</td>
				<td>
					<select
						value={tag.visible}
						onChange={(e) => onChange({ visible: e.target.value as TagVisibility })}
						aria-label={`Visibility of ${label}`}
					>
						{(Object.keys(VISIBLE_LABEL) as TagVisibility[]).map((visible) => (
							<option key={visible} value={visible}>
								{VISIBLE_LABEL[visible]}
							</option>
						))}
					</select>
				</td>
				<td>
					<input
						type="checkbox"
						checked={tag.default}
						onChange={(e) => onChange({ default: e.target.checked })}
						aria-label={`${label} selected by default`}
						title={
							tag.visible === 'never'
								? 'A hidden tag is compiled in exactly when this is checked'
								: 'Selected when the user opens the page'
						}
					/>
				</td>
				<td className="actions">
					<button type="button" className="btn btn-small" onClick={() => onMove(-1)} disabled={first} aria-label={`Move ${label} up`}>
						↑
					</button>
					<button type="button" className="btn btn-small" onClick={() => onMove(1)} disabled={last} aria-label={`Move ${label} down`}>
						↓
					</button>
					<button type="button" className="btn btn-small" onClick={onRemove}>
						Remove
					</button>
				</td>
			</tr>
			{tag.visible === 'never' && (
				<tr className="row-detail">
					<td colSpan={6} className="muted">
						Hidden from the user: {tag.default ? 'always compiled in (Default is checked).' : 'never compiled in (Default is not checked).'}
					</td>
				</tr>
			)}
			{tag.visible === 'depends' && (
				<tr className="row-detail">
					<td colSpan={6}>
						<div className="depends">
							<div>
								<strong>{label}</strong> is shown only while at least one of the checked tags is selected:
							</div>
							{candidates.length === 0 ? (
								<span className="muted">There is no other tag in the release yet.</span>
							) : (
								candidates.map((candidate) => (
									<div key={candidate.name} className="depends-group">
										<span className="muted">{candidate.name}</span>
										{candidate.tags.map((other) => (
											<label key={other.key} title={other.description}>
												<input
													type="checkbox"
													checked={tag.dependsOn.includes(other.key)}
													onChange={(e) => toggleDependency(other.key, e.target.checked)}
												/>
												<span className="mono">{other.key}</span>
											</label>
										))}
									</div>
								))
							)}
							{tag.dependsOn.length === 0 && candidates.length > 0 && <span className="text-bad">Check at least one tag.</span>}
						</div>
					</td>
				</tr>
			)}
		</>
	);
}

/**
 * Tag key. The key is applied when the field is left, not on every keystroke: other tags
 * and targets refer to a tag by its key and a half-typed one must not capture them.
 */
function KeyInput({ value, taken, onCommit }: { value: string; taken: (key: string) => boolean; onCommit: (key: string) => void }) {
	const [text, setText] = useState(value);
	useEffect(() => setText(value), [value]);

	const typed = text.trim();
	const error =
		typed === value
			? null
			: !TAG_KEY.test(typed)
				? 'Letters, digits and underscores; must not start with a digit.'
				: taken(typed)
					? 'This tag is already in the release.'
					: null;

	return (
		<>
			<input
				type="text"
				className={error ? 'mono invalid' : 'mono'}
				value={text}
				onChange={(e) => setText(e.target.value)}
				onBlur={() => {
					if (typed !== value && !error) onCommit(typed);
				}}
				onKeyDown={(e) => {
					if (e.key === 'Enter') e.currentTarget.blur();
				}}
				placeholder="USE_SOMETHING"
				spellCheck={false}
				aria-label="Tag key"
				aria-invalid={error !== null}
				autoFocus={value === ''}
			/>
			{error && <span className="field-error">{error}</span>}
		</>
	);
}

function TargetRows({
	target,
	open,
	groups,
	hasTags,
	onToggleOpen,
	onEnabled,
	onOverride,
	onRemove,
}: {
	target: ReleaseTarget;
	open: boolean;
	groups: ReleaseGroup[];
	hasTags: boolean;
	onToggleOpen: () => void;
	onEnabled: (enabled: boolean) => void;
	onOverride: (key: string, mode: Mode) => void;
	onRemove: () => void;
}) {
	const overrides = new Map(target.tags.map((t) => [t.key, t]));
	return (
		<>
			<tr className={target.enabled ? '' : 'row-off'}>
				<td>
					<input
						type="checkbox"
						checked={target.enabled}
						onChange={(e) => onEnabled(e.target.checked)}
						aria-label={`Target ${target.name} enabled`}
					/>
				</td>
				<td className="mono">{target.name}</td>
				<td>
					{target.tags.length === 0 ? (
						<span className="muted">none, everything from the release</span>
					) : (
						target.tags.map((t) => `${t.key} (${t.allowed ? (t.default ? 'on' : 'off') : 'denied'})`).join(', ')
					)}
				</td>
				<td className="actions">
					<button type="button" className="btn btn-small" onClick={onToggleOpen} disabled={!hasTags}>
						{open ? 'Close' : 'Overrides'}
					</button>
					<button type="button" className="btn btn-small" onClick={onRemove}>
						Remove
					</button>
				</td>
			</tr>
			{open && (
				<tr className="row-detail">
					<td />
					<td colSpan={3}>
						{groups
							.filter((group) => group.tags.some((t) => t.key !== ''))
							.map((group, index) => (
								<div key={index} className="override-group">
									<div className="muted">{group.name.trim() || 'Unnamed group'}</div>
									<div className="overrides">
										{group.tags
											.filter((tag) => tag.key !== '')
											.map((tag) => (
												<label key={tag.key}>
													<span className="mono">{tag.key}</span>
													<select value={modeOf(overrides.get(tag.key))} onChange={(e) => onOverride(tag.key, e.target.value as Mode)}>
														<option value="inherit">From release (default {tag.default ? 'on' : 'off'})</option>
														<option value="on">Allowed, default on</option>
														<option value="off">Allowed, default off</option>
														<option value="deny">Denied</option>
													</select>
												</label>
											))}
									</div>
								</div>
							))}
					</td>
				</tr>
			)}
		</>
	);
}
