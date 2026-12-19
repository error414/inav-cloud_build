// Rules of a tag selection: which tags can be picked and what a group requires.
// The client (apps/client/src/selection.ts) applies the same rules before it sends a job;
// keep the two in step.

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
