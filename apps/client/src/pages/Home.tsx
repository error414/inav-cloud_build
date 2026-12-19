import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { cloud, errorMessage, type Group, type Release, type Tag } from '../api';
import { isOffered, offeredKeys, rangeText, settle, valueProblem, violations, type Selection } from '@inav-cloud-build/selection';
import { dateTime } from '../format';
import { lastChoice, recentJobs, rememberChoice, rememberJob } from '../storage';

// A short target list needs no search box; it would only get in the way.
const SEARCH_FROM = 10;
// A few versions are offered as chips, visible at a glance; a long list goes into a drop-down.
const VERSION_CHIPS = 6;
// The summary names only the first few features; the rest is a count.
const SUMMARY_TAGS = 6;

const NOTHING: Selection = { selected: new Set(), picked: new Set(), requiredBy: new Map() };

/** Number tag → the text the user typed into its field. A tag not in here has its own number. */
type Numbers = Readonly<Record<string, string>>;

/** The number a tag is built with, or null while the typed text is not a whole number. */
function numberOf(tag: Tag, numbers: Numbers): number | null {
	const text = numbers[tag.key]?.trim();
	if (text === undefined) return tag.value;
	return /^-?[0-9]+$/.test(text) ? Number(text) : null;
}

/** A tag whose number the user can see and change. */
const hasNumber = (tag: Tag) => tag.type === 'int' && tag.visible !== 'never';

export function Home() {
	const navigate = useNavigate();
	const remembered = useMemo(lastChoice, []);

	const [releases, setReleases] = useState<Release[] | null>(null);
	const [release, setRelease] = useState('');
	const [targets, setTargets] = useState<string[] | null>(null);
	const [target, setTarget] = useState('');
	const [query, setQuery] = useState('');
	const [groups, setGroups] = useState<Group[] | null>(null);
	// What the user picked, and with it what is really built (see Selection).
	const [selection, setSelection] = useState<Selection>(NOTHING);
	const selected = selection.selected;
	// Numbers of the number tags; kept apart from the selection, which they never change.
	const [numbers, setNumbers] = useState<Numbers>({});
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	// Firmware versions
	useEffect(() => {
		let cancelled = false;
		cloud
			.releases()
			.then((list) => {
				if (cancelled) return;
				setReleases(list);
				setRelease(list.find((r) => r.name === remembered.release)?.name ?? list[0]?.name ?? '');
			})
			.catch((err: unknown) => !cancelled && setError(errorMessage(err)));
		return () => {
			cancelled = true;
		};
	}, [remembered]);

	// Targets of the selected version
	useEffect(() => {
		if (!release) return;
		let cancelled = false;
		setTargets(null);
		cloud
			.targets(release)
			.then((list) => {
				if (cancelled) return;
				setTargets(list);
				// The target stays selected if the new version supports it too.
				setTarget((current) => {
					const wanted = current || remembered.target || '';
					if (list.includes(wanted)) return wanted;
					return list.length === 1 ? list[0]! : '';
				});
				setError(null);
			})
			.catch((err: unknown) => !cancelled && setError(errorMessage(err)));
		return () => {
			cancelled = true;
		};
	}, [release, remembered]);

	// Feature groups of the selected target
	useEffect(() => {
		setGroups(null);
		if (!release || !target) return;
		let cancelled = false;
		cloud
			.target(release, target)
			.then((info) => {
				if (cancelled) return;
				setGroups(info.groups);
				setSelection(defaultSelection(info.groups));
				setNumbers({});
				setError(null);
			})
			.catch((err: unknown) => !cancelled && setError(errorMessage(err)));
		return () => {
			cancelled = true;
		};
	}, [release, target]);

	const matches = useMemo(() => {
		const needle = query.trim().toUpperCase();
		return (targets ?? []).filter((name) => name.toUpperCase().includes(needle));
	}, [targets, query]);

	// What the form shows: per group the tags the user can see. A hidden tag (visible: never)
	// is not listed at all; a dependent tag whose condition is not met is listed, but cannot
	// be picked and says what it needs.
	const shown = useMemo(
		() =>
			(groups ?? [])
				.map((group) => ({ group, tags: group.tags.filter((tag) => tag.visible !== 'never') }))
				.filter((entry) => entry.tags.length > 0),
		[groups],
	);
	const descriptions = useMemo(
		() => new Map((groups ?? []).flatMap((g) => g.tags).map((t) => [t.key, t.description || t.key])),
		[groups],
	);
	const problems = useMemo(() => {
		const label = (key: string) => descriptions.get(key) ?? key;
		// A number counts only while its tag is built; the server ignores the others too.
		const wrongNumbers = (groups ?? [])
			.flatMap((g) => g.tags)
			.filter((tag) => hasNumber(tag) && selected.has(tag.key))
			.map((tag) => valueProblem(tag, numberOf(tag, numbers) ?? Number.NaN, label(tag.key)))
			.filter((problem) => problem !== null);
		return [...violations(groups ?? [], selected, label), ...wrongNumbers];
	}, [groups, selected, descriptions, numbers]);

	const defaults = useMemo(() => defaultSelection(groups ?? []), [groups]);
	const isDefault =
		defaults.selected.size === selected.size &&
		[...defaults.selected].every((key) => selected.has(key)) &&
		(groups ?? []).flatMap((g) => g.tags).every((tag) => !hasNumber(tag) || numberOf(tag, numbers) === tag.value);
	const recent = useMemo(recentJobs, []);

	/** Applies a change of the selection; tags that appear with it take their default. */
	function change(update: (next: Set<string>) => void) {
		if (!groups) return;
		const next = new Set(selection.picked);
		update(next);
		setSelection(settle(groups, next, offeredKeys(groups, selected)));
	}

	function toggle(key: string) {
		// A tag another one requires stays selected; its own state is kept for later.
		if (selection.requiredBy.has(key)) return;
		change((next) => {
			if (!next.delete(key)) next.add(key);
		});
	}

	/** A group that allows only one tag: the chosen one replaces the others. */
	function choose(options: Tag[], key: string) {
		change((next) => {
			for (const tag of options) next.delete(tag.key);
			next.add(key);
		});
	}

	async function submit() {
		if (!release || !target || !groups || problems.length > 0) return;
		setSubmitting(true);
		setError(null);
		try {
			// A number tag goes with its number ("KEY=5"); a hidden one is built with its own anyway.
			const tags = new Map(groups.flatMap((g) => g.tags).map((tag) => [tag.key, tag]));
			const items = [...selected].map((key) => {
				const tag = tags.get(key);
				return tag && hasNumber(tag) ? `${key}=${numberOf(tag, numbers)}` : key;
			});
			const job = await cloud.createJob(release, target, items);
			rememberChoice(release, target);
			rememberJob({ id: job.id, release: job.release, target: job.target, createdAt: job.createdAt });
			navigate(`/jobs/${job.id}`);
		} catch (err) {
			setError(errorMessage(err));
			setSubmitting(false);
		}
	}

	if (releases === null) {
		return <div className="card">{error ? <div className="alert alert-bad">{error}</div> : 'Loading…'}</div>;
	}
	if (releases.length === 0) {
		return <div className="card">No firmware version is available yet.</div>;
	}

	const shownTags = shown.flatMap((entry) => entry.tags).filter((tag) => isOffered(tag, selected));
	const selectedTags = shownTags.filter((t) => selected.has(t.key));
	const ready = Boolean(target) && groups !== null;

	return (
		<>
			<div className="page-title">
				<h1>Build your firmware</h1>
				<p className="muted">Pick a version and a flight controller, choose the features you need and download the hex file.</p>
			</div>

			<div className="layout">
				<div className="layout-main">
					<section className="card">
						<div className="card-head">
							<span className="step-num done">1</span>
							<h2 id="release-label">INAV version</h2>
						</div>
						{releases.length <= VERSION_CHIPS ? (
							<div className="chips" role="radiogroup" aria-labelledby="release-label">
								{releases.map((b) => (
									<button
										type="button"
										key={b.name}
										role="radio"
										aria-checked={b.name === release}
										className={b.name === release ? 'chip selected' : 'chip'}
										onClick={() => setRelease(b.name)}
									>
										{b.name === release && <span aria-hidden="true">✓</span>}
										{b.name}
									</button>
								))}
							</div>
						) : (
							<select aria-labelledby="release-label" value={release} onChange={(e) => setRelease(e.target.value)}>
								{releases.map((b) => (
									<option key={b.name} value={b.name}>
										{b.name}
									</option>
								))}
							</select>
						)}
					</section>

					<section className="card">
						<div className="card-head">
							<span className={target ? 'step-num done' : 'step-num'}>2</span>
							<h2>
								<label htmlFor="target">Flight controller (target)</label>
							</h2>
							{!target && targets !== null && <span className="muted small">{targets.length} available</span>}
						</div>
						{targets === null ? (
							<div className="muted">Loading targets…</div>
						) : targets.length === 0 ? (
							<div className="muted">Version {release} has no targets.</div>
						) : (
							<div className="target-pick">
								{targets.length >= SEARCH_FROM && (
									<input
										type="search"
										autoComplete="off"
										aria-label="Search flight controllers"
										placeholder="Search by name, e.g. MATEKF405"
										value={query}
										onChange={(e) => setQuery(e.target.value)}
										onKeyDown={(e) => {
											if (e.key === 'Enter' && matches.length === 1) setTarget(matches[0]!);
										}}
									/>
								)}
								{/* The selected target may be filtered out; the placeholder then stands in for it. */}
								<select
									id="target"
									value={matches.includes(target) ? target : ''}
									onChange={(e) => setTarget(e.target.value)}
								>
									{!matches.includes(target) && (
										<option value="" disabled>
											{matches.length === 0
												? 'No matching flight controller'
												: query.trim()
													? `Select a flight controller (${matches.length} matching)…`
													: 'Select a flight controller…'}
										</option>
									)}
									{matches.map((name) => (
										<option key={name} value={name}>
											{name}
										</option>
									))}
								</select>
							</div>
						)}
					</section>

					<section className="card">
						<div className="card-head">
							<span className={!target ? 'step-num idle' : 'step-num done'}>3</span>
							<h2>Firmware features</h2>
							{groups !== null && shownTags.length > 0 && (
								<span className="muted small">
									{selectedTags.length} of {shownTags.length} selected
								</span>
							)}
							{groups !== null && !isDefault && (
								<button
								type="button"
								className="btn-text"
								onClick={() => {
									setSelection(defaults);
									setNumbers({});
								}}
							>
									Reset to defaults
								</button>
							)}
						</div>
						{!target ? (
							<div className="muted">Select a flight controller first; the features it supports show up here.</div>
						) : groups === null ? (
							<div className="muted">Loading features…</div>
						) : shown.length === 0 ? (
							<div className="muted">This flight controller has no optional features. The firmware is ready to build.</div>
						) : (
							<div className="groups">
								{shown.map(({ group, tags }) => (
									<GroupBox
										key={group.name}
										group={group}
										tags={tags}
										selected={selected}
										requiredBy={selection.requiredBy}
										descriptions={descriptions}
										numbers={numbers}
										onNumber={(key, text) => setNumbers((current) => ({ ...current, [key]: text }))}
										onToggle={toggle}
										onChoose={(key) => choose(tags, key)}
									/>
								))}
							</div>
						)}
					</section>
				</div>

				<aside className="layout-side">
					<section className="card">
						<div className="card-head">
							<h2>Your firmware</h2>
						</div>
						<dl className="details">
							<dt>Version</dt>
							<dd>{release}</dd>
							<dt>Target</dt>
							<dd className={target ? undefined : 'plain muted'}>{target || 'not selected'}</dd>
							<dt>Features</dt>
							<dd className="plain">
								{!ready ? (
									<span className="muted">—</span>
								) : selectedTags.length === 0 ? (
									<span className="muted">none</span>
								) : (
									<span className="chips">
										{selectedTags.slice(0, SUMMARY_TAGS).map((tag) => (
											<span key={tag.key} className="chip chip-static" title={tag.key}>
												{tag.description || tag.key}
												{hasNumber(tag) && `: ${numberOf(tag, numbers) ?? '?'}`}
											</span>
											))}
										{selectedTags.length > SUMMARY_TAGS && (
											<span className="chip chip-static">+{selectedTags.length - SUMMARY_TAGS} more</span>
										)}
									</span>
								)}
							</dd>
						</dl>

						{ready && problems.length > 0 && (
							<div className="alert alert-warn" role="status">
								{problems.map((problem) => (
									<div key={problem}>{problem}</div>
								))}
							</div>
						)}
						{error && <div className="alert alert-bad">{error}</div>}

						<button
							type="button"
							className="btn btn-primary btn-wide"
							disabled={!ready || submitting || problems.length > 0}
							onClick={() => void submit()}
						>
							{submitting ? 'Submitting…' : 'Build firmware'}
						</button>
						<p className="muted small hint">
							{target ? 'You get a page that follows the build and offers the download.' : 'Select a flight controller to continue.'}
						</p>
					</section>

					{recent.length > 0 && (
						<section className="card">
							<div className="card-head">
								<h2>Your recent builds</h2>
							</div>
							<ul className="recent">
								{recent.map((job) => (
									<li key={job.id}>
										<Link to={`/jobs/${job.id}`}>
											{job.release} / {job.target}
											<span className="muted">{dateTime(job.createdAt)}</span>
										</Link>
									</li>
								))}
							</ul>
							<p className="muted small hint">This list is stored only in this browser.</p>
						</section>
					)}
				</aside>
			</div>
		</>
	);
}

/** The selection a target starts with: its default tags, made to fit the rules of the groups. */
function defaultSelection(groups: Group[]): Selection {
	return settle(
		groups,
		groups.flatMap((g) => g.tags).filter((t) => t.default).map((t) => t.key),
	);
}

const RULE_HINT: Record<Group['selection'], string | null> = {
	any: null,
	at_least_one: 'Select at least one',
	only_one: 'Select one',
};

/** One group of features: check boxes, or a drop-down when exactly one tag has to be chosen. */
function GroupBox({
	group,
	tags,
	selected,
	requiredBy,
	descriptions,
	numbers,
	onNumber,
	onToggle,
	onChoose,
}: {
	group: Group;
	/** The tags of the group the user can see. */
	tags: Tag[];
	selected: ReadonlySet<string>;
	/** Tag → the selected tags that require it; such a tag cannot be deselected. */
	requiredBy: ReadonlyMap<string, string[]>;
	descriptions: ReadonlyMap<string, string>;
	numbers: Numbers;
	onNumber: (key: string, text: string) => void;
	onToggle: (key: string) => void;
	onChoose: (key: string) => void;
}) {
	const offered = tags.filter((tag) => isOffered(tag, selected));
	const count = offered.filter((tag) => selected.has(tag.key)).length;
	const missing = group.selection === 'at_least_one' && offered.length > 0 && count === 0;
	const hint = RULE_HINT[group.selection];
	const names = (keys: string[], word: string) => keys.map((key) => descriptions.get(key) ?? key).join(word);

	/** Why a tag is on screen, locked or out of reach: the tags it is tied to. */
	const reasons = (tag: Tag): string[] => {
		const lines: string[] = [];
		const by = requiredBy.get(tag.key);
		if (by) lines.push(`Required by ${names(by, ', ')}`);
		if (tag.visible === 'depends') {
			const met = tag.dependsOn.filter((key) => selected.has(key));
			lines.push(`Available with ${met.length > 0 ? names(met, ', ') : names(tag.dependsOn, ' or ')}`);
		}
		if (tag.requires.length > 0) lines.push(`Requires ${names(tag.requires, ', ')}`);
		if (hasNumber(tag) && rangeText(tag)) lines.push(`Whole number ${rangeText(tag)}`);
		return lines;
	};

	/**
	 * The number of a number tag. It can be changed whenever the tag is built, also while
	 * another tag requires the tag: that locks the check box, not the number.
	 */
	const numberField = (tag: Tag) => {
		if (!hasNumber(tag)) return null;
		const number = numberOf(tag, numbers);
		const active = selected.has(tag.key) && isOffered(tag, selected);
		const wrong = active && (number === null || valueProblem(tag, number) !== null);
		return (
			<input
				type="number"
				className={wrong ? 'tag-number invalid' : 'tag-number'}
				step={1}
				min={tag.min ?? undefined}
				max={tag.max ?? undefined}
				value={numbers[tag.key] ?? String(tag.value ?? '')}
				disabled={!active}
				onChange={(e) => onNumber(tag.key, e.target.value)}
				aria-label={`Value of ${tag.description || tag.key}`}
				aria-invalid={wrong}
			/>
		);
	};

	return (
		<fieldset className={missing ? 'tag-group tag-group-missing' : 'tag-group'}>
			<legend>
				{group.name}
				{hint && <span className={missing ? 'rule rule-missing' : 'rule'}>{hint}</span>}
			</legend>
			{group.description && <p className="group-description muted small">{group.description}</p>}
			{group.selection === 'only_one' ? (
				<OnlyOne
					group={group}
					tags={tags}
					selected={selected}
					requiredBy={requiredBy}
					descriptions={descriptions}
					onChoose={onChoose}
					reasons={reasons}
					numberField={numberField}
				/>
			) : (
				tags.map((tag) => {
					const available = isOffered(tag, selected);
					const locked = requiredBy.has(tag.key);
					const className = ['tag', tag.visible === 'depends' && 'tag-dependent', !available && 'tag-unavailable', locked && 'tag-locked']
						.filter(Boolean)
						.join(' ');
					return (
						<label key={tag.key} className={className}>
							<input
								type="checkbox"
								checked={selected.has(tag.key)}
								disabled={locked || !available}
								onChange={() => onToggle(tag.key)}
							/>
							<span className="tag-text">
								{tag.description || tag.key}
								{tag.description && <code>{tag.key}</code>}
								{reasons(tag).map((line) => (
									<span key={line} className="tag-reason">
										{line}
									</span>
								))}
							</span>
							{numberField(tag)}
						</label>
						);
						})
			)}
		</fieldset>
	);
}

function OnlyOne({
	group,
	tags,
	selected,
	requiredBy,
	descriptions,
	onChoose,
	reasons,
	numberField,
}: {
	group: Group;
	tags: Tag[];
	selected: ReadonlySet<string>;
	requiredBy: ReadonlyMap<string, string[]>;
	descriptions: ReadonlyMap<string, string>;
	onChoose: (key: string) => void;
	reasons: (tag: Tag) => string[];
	numberField: (tag: Tag) => ReactNode;
}) {
	const current = tags.find((tag) => selected.has(tag.key) && isOffered(tag, selected));
	return (
		<div className="tag-select">
			{/* A required choice cannot be changed here; the reason is below. */}
			<select
				aria-label={group.name}
				value={current?.key ?? ''}
				disabled={current !== undefined && requiredBy.has(current.key)}
				onChange={(e) => onChoose(e.target.value)}
			>
				{!current && (
					<option value="" disabled>
						Select…
					</option>
				)}
				{tags.map((tag) => {
					const available = isOffered(tag, selected);
					const needs = tag.dependsOn.map((key) => descriptions.get(key) ?? key).join(' or ');
					return (
						<option key={tag.key} value={tag.key} disabled={!available}>
							{tag.description || tag.key}
							{!available && ` (available with ${needs})`}
						</option>
					);
				})}
			</select>
			{current && numberField(current)}
			{current && (
				<span className="tag-text">
					<code>{current.key}</code>
					{reasons(current).map((line) => (
						<span key={line} className="tag-reason">
							{line}
						</span>
					))}
				</span>
			)}
		</div>
	);
}
