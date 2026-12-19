import type { SelectionGroup, SelectionTag } from './selection.js';
import type { ValueTag } from './value.js';

// A release as one target sees it. A target inherits every tag of the release; its
// overrides deny a tag or give it another default. A denied tag takes with it whatever
// cannot exist without it, and the result is what selection.ts works with.

/** A tag as the release file describes it. */
export interface LinkedTag extends SelectionTag, Partial<ValueTag> {
	/**
	 * Like `requires`, but only on targets where the required tag exists: a target that
	 * denies it still offers this tag, just without the required one.
	 */
	requiresIfAllowed: string[];
}

/**
 * Override of one tag on one target: denied, or allowed with the target's own default.
 * An allowed override of a number tag can also give it another number and other limits;
 * null or left out = as in the release.
 */
export interface TagOverride {
	key: string;
	allowed: boolean;
	default: boolean | null;
	value?: number | null;
	min?: number | null;
	max?: number | null;
}

/** Does the override say anything about the number of the tag? */
export function overridesNumber(override: TagOverride): boolean {
	return (override.value ?? null) !== null || (override.min ?? null) !== null || (override.max ?? null) !== null;
}

/** The number part of a number tag on a target with this override. */
export function overriddenNumber(tag: Partial<ValueTag>, override: TagOverride | undefined): ValueTag {
	return {
		type: 'int',
		value: override?.value ?? tag.value ?? null,
		min: override?.min ?? tag.min ?? null,
		max: override?.max ?? tag.max ?? null,
	};
}

export interface TargetView<T extends LinkedTag, G extends SelectionGroup<T> = SelectionGroup<T>> {
	/**
	 * The tags the target has, a number tag with the number and limits of the target. `requires` holds both kinds of requirement that apply here,
	 * `requiresIfAllowed` is empty and `dependsOn` lists only tags the target has.
	 */
	groups: G[];
	/** Tags of the release the target does not have → why, as text for an error message. */
	unavailable: Map<string, string>;
}

/**
 * Applies the overrides of a target to the tags of a release. Besides the denied tags
 * the target loses:
 *   - a tag that requires a tag the target does not have,
 *   - a dependent tag when the target has none of the tags it depends on.
 * A group left without tags is not listed.
 */
export function targetView<T extends LinkedTag, G extends SelectionGroup<T> = SelectionGroup<T>>(
	groups: readonly G[],
	overrides: readonly TagOverride[],
): TargetView<T, G> {
	const tags = groups.flatMap((g) => g.tags);
	const known = new Set(tags.map((tag) => tag.key));
	const override = new Map(overrides.map((o) => [o.key, o]));
	const unavailable = new Map<string, string>();
	for (const tag of tags) {
		if (override.get(tag.key)?.allowed === false) unavailable.set(tag.key, 'denied for this target');
	}
	// Losing one tag can take others with it, so repeat until nothing more goes.
	for (let changed = true; changed; ) {
		changed = false;
		for (const tag of tags) {
			if (unavailable.has(tag.key)) continue;
			const missing = tag.requires.find((key) => key !== tag.key && unavailable.has(key));
			if (missing !== undefined) {
				unavailable.set(tag.key, `requires ${missing}, which this target does not have`);
				changed = true;
			} else if (tag.visible === 'depends' && tag.dependsOn.every((key) => unavailable.has(key) || !known.has(key))) {
				unavailable.set(tag.key, `available only with ${tag.dependsOn.join(' or ')}, which this target does not have`);
				changed = true;
			}
		}
	}

	const has = (key: string) => known.has(key) && !unavailable.has(key);
	return {
		groups: groups
			.map((group): G => ({
				...group,
				tags: group.tags
					.filter((tag) => !unavailable.has(tag.key))
					.map((tag) => ({
						...tag,
						...(tag.type === 'int' ? overriddenNumber(tag, override.get(tag.key)) : {}),
						default: override.get(tag.key)?.default ?? tag.default,
						dependsOn: tag.dependsOn.filter(has),
						requires: [...new Set([...tag.requires, ...tag.requiresIfAllowed])].filter((key) => key !== tag.key && has(key)),
						requiresIfAllowed: [],
					})),
			}))
			.filter((group) => group.tags.length > 0),
		unavailable,
	};
}

export interface CompileSet {
	/** The selected tags, sorted; a number tag is written with its number, as "KEY=5". */
	tags: string[];
	/** Defines on top of the tags ("must be compiled with" of the selected tags), sorted. */
	defines: string[];
}

/**
 * What a selection is compiled with; every item becomes one -D of the compiler. This is
 * the only place that decides it. A define that is a tag the target does not have is
 * left out: the target has no such feature, whichever tag asks for it.
 *
 * `values` holds the numbers asked for (number tag → number, already checked against the
 * limits of the tag). A number tag without one is compiled with its own number, and so is
 * a hidden tag whatever was asked.
 */
export function compileDefines<T extends LinkedTag & { compileWith: string[] }>(
	view: TargetView<T, SelectionGroup<T>>,
	selected: ReadonlySet<string>,
	values: ReadonlyMap<string, number> = new Map(),
): CompileSet {
	const chosen = view.groups.flatMap((g) => g.tags).filter((tag) => selected.has(tag.key));
	const tags = chosen
		.map((tag) => {
			if (tag.type !== 'int') return tag.key;
			const value = (tag.visible === 'never' ? undefined : values.get(tag.key)) ?? tag.value;
			return value === null || value === undefined ? tag.key : `${tag.key}=${value}`;
		})
		.sort();
	const defines = [...new Set(chosen.flatMap((tag) => tag.compileWith))]
		.filter((key) => !selected.has(key) && !view.unavailable.has(key))
		.sort();
	return { tags, defines };
}
