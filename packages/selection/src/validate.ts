import { resolve, violations, type SelectionGroup } from './selection.js';
import { overriddenNumber, overridesNumber, targetView, type LinkedTag, type TagOverride } from './target.js';
import { valueDefinitionProblem } from './value.js';

// Checks of the links between the tags of a release ("requires", defaults, target
// overrides). The shape of the file itself (names, duplicates, dependsOn) is checked by
// whoever reads it.

export interface ValidationResult {
	/** Reasons the release cannot be saved. */
	errors: string[];
	/** Things that work, but probably not the way the author meant. */
	warnings: string[];
}

function list(items: string[], limit = 8): string {
	return items.length <= limit ? items.join(', ') : `${items.slice(0, limit).join(', ')} and ${items.length - limit} more`;
}

/** The first cycle among the requirements, as "A → B → A", or null. */
function findCycle(tags: readonly LinkedTag[]): string | null {
	const edges = new Map(tags.map((tag) => [tag.key, [...tag.requires, ...tag.requiresIfAllowed]]));
	const done = new Set<string>();
	const path: string[] = [];
	const visit = (key: string): string | null => {
		const at = path.indexOf(key);
		if (at >= 0) return [...path.slice(at), key].join(' → ');
		if (done.has(key)) return null;
		path.push(key);
		for (const next of edges.get(key) ?? []) {
			const cycle = visit(next);
			if (cycle) return cycle;
		}
		path.pop();
		done.add(key);
		return null;
	};
	for (const tag of tags) {
		const cycle = visit(tag.key);
		if (cycle) return cycle;
	}
	return null;
}

export function validateLinks(
	groups: readonly SelectionGroup<LinkedTag>[],
	targets: ReadonlyArray<{ name: string; tags: readonly TagOverride[] }>,
): ValidationResult {
	const errors: string[] = [];
	const warnings: string[] = [];
	const tags = groups.flatMap((g) => g.tags);
	const byKey = new Map(tags.map((tag) => [tag.key, tag]));

	for (const tag of tags) {
		const required = [...tag.requires, ...tag.requiresIfAllowed];
		if (required.includes(tag.key)) errors.push(`Tag ${tag.key} cannot require itself.`);
		const missing = required.filter((key) => !byKey.has(key));
		if (missing.length > 0) errors.push(`Tag ${tag.key} requires a tag that is not in the release: ${missing.join(', ')}.`);
		const both = tag.requires.filter((key) => tag.requiresIfAllowed.includes(key));
		if (both.length > 0) errors.push(`Tag ${tag.key} lists ${both.join(', ')} in both "requires" and "requiresIfAllowed".`);
		for (const key of required) {
			const other = byKey.get(key);
			if (other && other.key !== tag.key && other.visible === 'never' && !other.default) {
				errors.push(`Tag ${tag.key} requires ${key}, which is hidden and off, so it could never be met.`);
			}
		}
	}
	// The number a target gives a number tag has to fit the limits that apply on that target.
	for (const target of targets) {
		for (const override of target.tags) {
			const tag = byKey.get(override.key);
			if (!tag || !override.allowed || !overridesNumber(override)) continue;
			if (tag.type !== 'int') {
				errors.push(`Target ${target.name}: tag ${tag.key} is a switch, so its override cannot carry a number.`);
				continue;
			}
			const problem = valueDefinitionProblem({ key: tag.key, ...overriddenNumber(tag, override) });
			if (problem) errors.push(`Target ${target.name}: ${problem}`);
		}
	}
	if (errors.length > 0) return { errors, warnings };

	const cycle = findCycle(tags);
	if (cycle) return { errors: [`Tags require each other in a circle: ${cycle}.`], warnings };

	// The default selection, as a request without tags gets it.
	const release = targetView(groups, []).groups;
	const defaults = resolve(
		release,
		tags.filter((tag) => tag.default).map((tag) => tag.key),
	);
	for (const tag of release.flatMap((g) => g.tags)) {
		if (!tag.default || !defaults.selected.has(tag.key)) continue;
		const off = tag.requires.filter((key) => !byKey.get(key)!.default);
		if (off.length > 0) {
			errors.push(`Tag ${tag.key} is on by default and requires ${off.join(', ')}, which ${off.length === 1 ? 'is' : 'are'} off by default.`);
		}
	}
	for (const problem of violations(release, defaults.selected)) warnings.push(`The default selection breaks a rule: ${problem}`);

	// A requirement that a target override makes impossible: the requiring tag is lost there too.
	const lost = new Map<string, string[]>();
	for (const target of targets) {
		const denied = new Set(target.tags.filter((o) => !o.allowed).map((o) => o.key));
		if (denied.size === 0) continue;
		const { unavailable } = targetView(groups, target.tags);
		for (const tag of tags) {
			if (denied.has(tag.key) || !unavailable.has(tag.key)) continue;
			const missing = tag.requires.find((key) => unavailable.has(key));
			if (missing === undefined) continue;
			const pair = `${tag.key} requires ${missing}`;
			lost.set(pair, [...(lost.get(pair) ?? []), target.name]);
		}
	}
	for (const [pair, names] of lost) {
		const tag = pair.slice(0, pair.indexOf(' '));
		warnings.push(
			`${pair}, which ${names.length === 1 ? 'a target does' : `${names.length} targets do`} not have, so ${tag} is not offered there: ${list(names)}. ` +
				'Use "requiresIfAllowed" to offer it anyway.',
		);
	}

	return { errors, warnings };
}
