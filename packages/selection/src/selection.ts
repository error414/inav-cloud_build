// Rules of a tag selection: which tags can be picked, which are pulled in by others and
// what a group requires. The tags are those of one target (see target.ts), so every key
// a tag refers to either exists here or can never be selected.

export type GroupSelection = 'any' | 'at_least_one' | 'only_one';
export type TagVisibility = 'always' | 'never' | 'depends';

export interface SelectionTag {
	key: string;
	default: boolean;
	visible: TagVisibility;
	/** Used when visible = 'depends': the tag is offered while at least one of these is selected. */
	dependsOn: string[];
	/** Tags that are selected, and cannot be deselected, for as long as this tag is selected. */
	requires: string[];
}

export interface SelectionGroup<T extends SelectionTag = SelectionTag> {
	name: string;
	selection: GroupSelection;
	tags: T[];
}

export interface Selection {
	/** What is compiled: the picked tags, the hidden defaults and everything they require. */
	selected: Set<string>;
	/**
	 * The user's own choice among the tags that can be picked. A required tag is in here only
	 * if the user picked it too, so it returns to that state once nothing requires it.
	 */
	picked: Set<string>;
	/** Required tag → the selected tags that require it. Such a tag cannot be deselected. */
	requiredBy: Map<string, string[]>;
}

/** Can the user pick the tag, given what is selected? */
export function isOffered(tag: SelectionTag, selected: ReadonlySet<string>): boolean {
	if (tag.visible === 'always') return true;
	if (tag.visible === 'never') return false;
	return tag.dependsOn.some((key) => selected.has(key));
}

/**
 * Works out what is really compiled from what was picked:
 *   - a hidden tag follows its default whatever was picked,
 *   - a selected tag selects everything it requires (through any number of steps),
 *   - a dependent tag falls out together with the tags it depends on, unless something requires it.
 */
export function resolve(groups: readonly SelectionGroup[], picked: Iterable<string>): Selection {
	const tags = groups.flatMap((g) => g.tags);
	const byKey = new Map(tags.map((tag) => [tag.key, tag]));
	const wanted = new Set(picked);
	const base = new Set<string>();
	for (const tag of tags) {
		if (tag.visible === 'never' ? tag.default : wanted.has(tag.key)) base.add(tag.key);
	}

	for (;;) {
		const selected = new Set(base);
		const requiredBy = new Map<string, string[]>();
		const queue = [...base];
		for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
			for (const required of byKey.get(key)!.requires) {
				if (required === key || !byKey.has(required)) continue;
				const by = requiredBy.get(required);
				if (by) by.push(key);
				else requiredBy.set(required, [key]);
				if (!selected.has(required)) {
					selected.add(required);
					queue.push(required);
				}
			}
		}
		// A dependency can itself be dependent, so repeat until nothing more falls out.
		const fallen = tags.filter(
			(tag) => tag.visible === 'depends' && base.has(tag.key) && !requiredBy.has(tag.key) && !isOffered(tag, selected),
		);
		if (fallen.length === 0) {
			const own = new Set(tags.filter((tag) => tag.visible !== 'never' && base.has(tag.key)).map((tag) => tag.key));
			return { selected, picked: own, requiredBy };
		}
		for (const tag of fallen) base.delete(tag.key);
	}
}

/**
 * What the selection breaks, as messages for the user. A group rule counts only the tags
 * that are offered right now (a required tag counts as selected); a group with nothing to
 * offer asks for nothing. `label` turns a tag key into the name shown in the messages.
 */
export function violations(
	groups: readonly SelectionGroup[],
	selected: ReadonlySet<string>,
	label: (key: string) => string = (key) => key,
): string[] {
	const problems: string[] = [];
	const byKey = new Map(groups.flatMap((g) => g.tags).map((tag) => [tag.key, tag]));
	for (const tag of byKey.values()) {
		if (!selected.has(tag.key)) continue;
		for (const key of tag.requires) {
			const required = byKey.get(key);
			if (!required || required.visible !== 'depends' || isOffered(required, selected)) continue;
			problems.push(
				`"${label(tag.key)}" requires "${label(key)}", which is available only with ${required.dependsOn.map((k) => `"${label(k)}"`).join(' or ')}.`,
			);
		}
	}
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
export function offeredKeys(groups: readonly SelectionGroup[], selected: ReadonlySet<string>): Set<string> {
	return new Set(
		groups
			.flatMap((g) => g.tags)
			.filter((tag) => isOffered(tag, selected))
			.map((tag) => tag.key),
	);
}

/**
 * Turns what the user picked into a selection a form can show: a tag that has just
 * appeared takes its default, and a group that allows only one tag always has one.
 * `offeredBefore` is what was on screen before the change; leave it out for a first load.
 */
export function settle(
	groups: readonly SelectionGroup[],
	picked: Iterable<string>,
	offeredBefore?: ReadonlySet<string>,
): Selection {
	const signature = (s: Selection) => `${[...s.picked].sort().join(' ')}|${[...s.selected].sort().join(' ')}`;
	let current = resolve(groups, picked);
	let before = offeredBefore;
	// One change can reveal tags that reveal further tags; a few rounds settle any sane catalog.
	for (let round = 0; round < 20; round++) {
		const start = signature(current);
		const next = new Set(current.picked);
		const offered = offeredKeys(groups, current.selected);
		if (before) {
			for (const tag of groups.flatMap((g) => g.tags)) {
				if (tag.default && offered.has(tag.key) && !before.has(tag.key)) next.add(tag.key);
			}
			current = resolve(groups, next);
		}
		before = offered;
		for (const group of groups) {
			if (group.selection !== 'only_one') continue;
			const options = group.tags.filter((tag) => isOffered(tag, current.selected));
			const chosen = options.filter((tag) => current.selected.has(tag.key));
			if (options.length === 0 || chosen.length === 1) continue;
			// A required tag cannot give way, so it is the one that stays.
			const required = chosen.find((tag) => current.requiredBy.has(tag.key));
			const keep = required ?? chosen[0] ?? options.find((tag) => tag.default) ?? options[0]!;
			for (const tag of options) next.delete(tag.key);
			if (!required) next.add(keep.key);
		}
		current = resolve(groups, next);
		if (signature(current) === start) break;
	}
	return current;
}
