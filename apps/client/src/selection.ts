// Rules of a tag selection: which tags can be picked and what a group requires.
// The API (apps/api/src/services/selection.ts) checks the same rules when a job is
// requested; keep the two in step. `settle` at the end exists only here.

export type GroupSelection = 'any' | 'at_least_one' | 'only_one';
export type TagVisibility = 'always' | 'never' | 'depends';

export interface SelectionTag {
	key: string;
	default: boolean;
	visible: TagVisibility;
	/** Used when visible = 'depends': the tag is offered while at least one of these is selected. */
	dependsOn: string[];
}

export interface SelectionGroup {
	name: string;
	selection: GroupSelection;
	tags: SelectionTag[];
}

/** Can the user pick the tag, given what is selected? */
export function isOffered(tag: SelectionTag, selected: ReadonlySet<string>): boolean {
	if (tag.visible === 'always') return true;
	if (tag.visible === 'never') return false;
	return tag.dependsOn.some((key) => selected.has(key));
}

/**
 * The selection that is really compiled: hidden tags follow their default whatever was
 * picked, and a dependent tag falls out together with the tags it depends on.
 */
export function normalize(groups: SelectionGroup[], picked: Iterable<string>): Set<string> {
	const tags = groups.flatMap((g) => g.tags);
	const wanted = new Set(picked);
	const selected = new Set<string>();
	for (const tag of tags) {
		if (tag.visible === 'never' ? tag.default : wanted.has(tag.key)) selected.add(tag.key);
	}
	// A dependency can itself be dependent, so repeat until nothing more falls out.
	for (let changed = true; changed; ) {
		changed = false;
		for (const tag of tags) {
			if (tag.visible === 'depends' && selected.has(tag.key) && !isOffered(tag, selected)) {
				selected.delete(tag.key);
				changed = true;
			}
		}
	}
	return selected;
}

/**
 * Group rules the selection breaks, as messages for the user. A rule counts only the tags
 * that are offered right now; a group with nothing to offer asks for nothing.
 */
export function violations(groups: SelectionGroup[], selected: ReadonlySet<string>): string[] {
	const problems: string[] = [];
	for (const group of groups) {
		if (group.selection === 'any') continue;
		const offered = group.tags.filter((tag) => isOffered(tag, selected));
		if (offered.length === 0) continue;
		const count = offered.filter((tag) => selected.has(tag.key)).length;
		if (group.selection === 'at_least_one' && count === 0) {
			problems.push(`Select at least one option in "${group.name}".`);
		} else if (group.selection === 'only_one' && count !== 1) {
			problems.push(`Select exactly one option in "${group.name}".`);
		}
	}
	return problems;
}

/** Keys of the tags the user can pick right now. */
export function offeredKeys(groups: SelectionGroup[], selected: ReadonlySet<string>): Set<string> {
	return new Set(
		groups
			.flatMap((g) => g.tags)
			.filter((tag) => isOffered(tag, selected))
			.map((tag) => tag.key),
	);
}

/**
 * Turns what the user picked into a selection the form can show: a tag that has just
 * appeared takes its default, and a group that allows only one tag always has one.
 * `offeredBefore` is what was on screen before the change; leave it out for a first load.
 */
export function settle(
	groups: SelectionGroup[],
	picked: Iterable<string>,
	offeredBefore?: ReadonlySet<string>,
): Set<string> {
	let selected = normalize(groups, picked);
	let before = offeredBefore;
	// One change can reveal tags that reveal further tags; a few rounds settle any sane catalog.
	for (let round = 0; round < 20; round++) {
		const start = [...selected].sort().join(' ');
		const offered = offeredKeys(groups, selected);
		if (before) {
			for (const tag of groups.flatMap((g) => g.tags)) {
				if (tag.default && offered.has(tag.key) && !before.has(tag.key)) selected.add(tag.key);
			}
		}
		before = offered;
		for (const group of groups) {
			if (group.selection !== 'only_one') continue;
			const options = group.tags.filter((tag) => offered.has(tag.key));
			const chosen = options.filter((tag) => selected.has(tag.key));
			if (options.length === 0 || chosen.length === 1) continue;
			const keep = chosen[0] ?? options.find((tag) => tag.default) ?? options[0]!;
			for (const tag of options) selected.delete(tag.key);
			selected.add(keep.key);
		}
		selected = normalize(groups, selected);
		if ([...selected].sort().join(' ') === start) break;
	}
	return selected;
}
