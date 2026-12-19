import { codeProblem, validateLinks, valueDefinitionProblem, type ValidationResult } from '@inav-cloud-build/selection';
import type {
	GroupSelection,
	ReleaseDoc,
	ReleaseGroup,
	ReleaseTag,
	ReleaseTarget,
	TagType,
	TagVisibility,
	TargetOverride,
} from './types';

// JSON file with the groups and targets of one release. The shapes are the same as inside
// a release of the catalog format (docs/catalog.example.json):
//
//   {
//     "groups": [{ "name": "…", "selection": "only_one", "tags": [{ "key": "…", "default": true }] }],
//     "targets": ["NAME", { "name": "…", "enabled": false, "tags": [...] }]
//   }
//
// A whole release object, or a catalog with exactly one release, is accepted too; only its
// groups and targets are used. A missing "groups" or "targets" leaves that part as it is.

export const TAG_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const TARGET_NAME = /^[A-Za-z0-9_]{1,64}$/;
export const CPU_MAX = 32;

const SELECTIONS: GroupSelection[] = ['any', 'at_least_one', 'only_one'];
const VISIBILITIES: TagVisibility[] = ['always', 'never', 'depends'];
const TYPES: TagType[] = ['switch', 'int'];

export interface ReleaseImport {
	groups?: ReleaseGroup[];
	targets?: ReleaseTarget[];
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function duplicates(values: string[]): string[] {
	return [...new Set(values.filter((v, i) => values.indexOf(v) !== i))];
}

function optionalBoolean(value: unknown, where: string): boolean | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'boolean') throw new Error(`${where} must be true or false.`);
	return value;
}

function optionalString(value: unknown, where: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== 'string') throw new Error(`${where} must be text.`);
	return value;
}

function optionalNumber(value: unknown, where: string): number | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== 'number' || !Number.isInteger(value)) throw new Error(`${where} must be a whole number.`);
	return value;
}

function oneOf<T extends string>(value: unknown, options: T[], where: string): T | undefined {
	if (value === undefined) return undefined;
	if (!options.includes(value as T)) throw new Error(`${where} must be one of: ${options.join(', ')}.`);
	return value as T;
}

/** The names of "must be compiled with"; an empty list when the text is empty. */
export function compileWithParts(text: string): string[] {
	return text
		.split(',')
		.map((part) => part.trim())
		.filter(Boolean);
}

/** The requirements between the tags, the default selection and what the targets do to them. */
function checkLinks(groups: ReleaseGroup[], targets: ReleaseTarget[]): ValidationResult {
	return validateLinks(
		groups.map((group) => ({
			...group,
			tags: group.tags.map((tag) => ({ ...tag, dependsOn: tag.visible === 'depends' ? tag.dependsOn : [] })),
		})),
		targets,
	);
}

/** Things in a release that can be saved, but probably do not work as meant. */
export function releaseWarnings(groups: ReleaseGroup[], targets: ReleaseTarget[]): string[] {
	return releaseProblem(groups, targets) === null ? checkLinks(groups, targets).warnings : [];
}

/** What stops a release from being saved, or null. Used by the editor and after loading a file. */
export function releaseProblem(groups: ReleaseGroup[], targets: ReleaseTarget[]): string | null {
	const names = groups.map((g) => g.name.trim());
	if (names.some((name) => name === '')) return 'Every group needs a name.';
	const dupGroups = duplicates(names);
	if (dupGroups.length > 0) return `Group listed more than once: ${dupGroups.join(', ')}.`;

	const tags = groups.flatMap((g) => g.tags);
	const bad = tags.find((t) => !TAG_KEY.test(t.key));
	if (bad) {
		return bad.key === ''
			? 'Every tag needs a key.'
			: `Tag "${bad.key}": the key may contain letters, digits and underscores and must not start with a digit.`;
	}
	const dupTags = duplicates(tags.map((t) => t.key));
	if (dupTags.length > 0) return `Tag listed more than once (a tag belongs to one group): ${dupTags.join(', ')}.`;

	const codes = codeProblem(tags);
	if (codes) return codes;

	const keys = new Set(tags.map((t) => t.key));
	for (const tag of tags) {
		const badDefine = compileWithParts(tag.compileWith).filter((part) => !TAG_KEY.test(part));
		if (badDefine.length > 0) return `Tag ${tag.key}: "must be compiled with" has an invalid name: ${badDefine.join(', ')}.`;
		const numberProblem = valueDefinitionProblem(tag);
		if (numberProblem) return numberProblem;
		if (tag.visible !== 'depends') continue;
		if (tag.dependsOn.length === 0) return `Tag ${tag.key}: choose the tags it depends on.`;
		if (tag.dependsOn.includes(tag.key)) return `Tag ${tag.key} cannot depend on itself.`;
		const missing = tag.dependsOn.filter((key) => !keys.has(key));
		if (missing.length > 0) return `Tag ${tag.key} depends on a tag that is not in the release: ${missing.join(', ')}.`;
	}

	for (const target of targets) {
		if (target.cpu.length > CPU_MAX) return `Target ${target.name}: the CPU name is longer than ${CPU_MAX} characters.`;
		const missing = target.tags.filter((t) => !keys.has(t.key)).map((t) => t.key);
		if (missing.length > 0) return `Target ${target.name} overrides a tag that is not in the release: ${missing.join(', ')}.`;
	}
	return checkLinks(groups, targets).errors[0] ?? null;
}

function parseTag(tag: unknown, where: string): ReleaseTag {
	if (!isObject(tag)) throw new Error(`${where} must be an object with "key".`);
	if (typeof tag.key !== 'string' || !TAG_KEY.test(tag.key)) throw new Error(`${where}: invalid tag key ${JSON.stringify(tag.key)}.`);
	const visible = oneOf(tag.visible, VISIBILITIES, `${where}.visible`) ?? 'always';
	const keys = (field: 'dependsOn' | 'requires' | 'requiresIfAllowed'): string[] => {
		const value = tag[field];
		if (value === undefined) return [];
		if (!Array.isArray(value) || value.some((k) => typeof k !== 'string')) {
			throw new Error(`${where}.${field} must be a list of tag keys.`);
		}
		return [...new Set(value as string[])];
	};
	const dependsOn = keys('dependsOn');
	const type = oneOf(tag.type, TYPES, `${where}.type`) ?? 'switch';
	const number = (field: 'value' | 'min' | 'max') => (type === 'int' ? optionalNumber(tag[field], `${where}.${field}`) : null);
	return {
		key: tag.key,
		description: optionalString(tag.description, `${where}.description`) ?? '',
		default: optionalBoolean(tag.default, `${where}.default`) ?? false,
		compileWith: compileWithParts(optionalString(tag.compileWith, `${where}.compileWith`) ?? '').join(', '),
		visible,
		dependsOn: visible === 'depends' ? dependsOn : [],
		requires: keys('requires'),
		requiresIfAllowed: keys('requiresIfAllowed'),
		type,
		value: number('value'),
		min: number('min'),
		max: number('max'),
		code: optionalNumber(tag.code, `${where}.code`),
	};
}

/** Parses the file. Throws an Error with a message for the user when it cannot be used. */
export function parseReleaseImport(text: string, current: ReleaseDoc): ReleaseImport {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (err) {
		throw new Error(`The file is not valid JSON: ${(err as Error).message}`);
	}
	if (isObject(data) && Array.isArray(data.releases)) {
		if (data.releases.length !== 1) {
			throw new Error(`The file is a catalog with ${data.releases.length} releases; a file for one release is needed here.`);
		}
		data = data.releases[0];
	}
	if (!isObject(data)) throw new Error('The file must contain an object with "groups" and "targets".');
	if (data.groups === undefined && data.targets === undefined) {
		throw new Error('The file has neither "groups" nor "targets".');
	}

	const result: ReleaseImport = {};

	if (data.groups !== undefined) {
		if (!Array.isArray(data.groups)) throw new Error('"groups" must be a list.');
		result.groups = data.groups.map((group, i): ReleaseGroup => {
			if (!isObject(group)) throw new Error(`groups[${i}] must be an object with "name".`);
			if (typeof group.name !== 'string' || group.name.trim() === '') throw new Error(`groups[${i}] needs a "name".`);
			const name = group.name.trim();
			if (group.tags !== undefined && !Array.isArray(group.tags)) throw new Error(`Group ${name}: "tags" must be a list.`);
			return {
				name,
				description: optionalString(group.description, `Group ${name}: "description"`) ?? '',
				selection: oneOf(group.selection, SELECTIONS, `Group ${name}: "selection"`) ?? 'any',
				tags: ((group.tags as unknown[] | undefined) ?? []).map((tag, j) => parseTag(tag, `Group ${name}, tags[${j}]`)),
			};
		});
	}

	if (data.targets !== undefined) {
		if (!Array.isArray(data.targets)) throw new Error('"targets" must be a list.');
		result.targets = data.targets.map((target, i): ReleaseTarget => {
			const object = typeof target === 'string' ? { name: target } : target;
			if (!isObject(object)) throw new Error(`targets[${i}] must be a name or an object with "name".`);
			const name = object.name;
			if (typeof name !== 'string' || !TARGET_NAME.test(name)) {
				throw new Error(`targets[${i}]: invalid target name ${JSON.stringify(name)}.`);
			}
			if (object.tags !== undefined && !Array.isArray(object.tags)) throw new Error(`Target ${name}: "tags" must be a list.`);
			const overrides = ((object.tags as unknown[] | undefined) ?? []).map((tag, j): TargetOverride => {
				const where = `Target ${name}, tags[${j}]`;
				if (!isObject(tag)) throw new Error(`${where} must be an object with "key".`);
				if (typeof tag.key !== 'string' || !TAG_KEY.test(tag.key)) throw new Error(`${where}: invalid tag key ${JSON.stringify(tag.key)}.`);
				const allowed = optionalBoolean(tag.allowed, `${where}.allowed`) ?? true;
				if (!allowed) return { key: tag.key, allowed, default: null, value: null, min: null, max: null };
				// An override either denies the tag or allows it with its own default.
				if (typeof tag.default !== 'boolean') {
					throw new Error(`${where}: tag ${tag.key} needs "default": true or false (or "allowed": false).`);
				}
				return {
					key: tag.key,
					allowed,
					default: tag.default,
					value: optionalNumber(tag.value, `${where}.value`),
					min: optionalNumber(tag.min, `${where}.min`),
					max: optionalNumber(tag.max, `${where}.max`),
				};
			});
			const dup = duplicates(overrides.map((t) => t.key));
			if (dup.length > 0) throw new Error(`Target ${name}: tag listed more than once: ${dup.join(', ')}`);
			return {
				name,
				cpu: (optionalString(object.cpu, `Target ${name}: "cpu"`) ?? '').trim(),
				enabled: optionalBoolean(object.enabled, `Target ${name}: "enabled"`) ?? true,
				tags: overrides.sort((a, b) => a.key.localeCompare(b.key)),
			};
		});
		const dup = duplicates(result.targets.map((t) => t.name));
		if (dup.length > 0) throw new Error(`Target listed more than once: ${dup.join(', ')}`);
		result.targets.sort((a, b) => a.name.localeCompare(b.name));
	}

	// The part taken from the file has to fit the part that stays.
	const problem = releaseProblem(result.groups ?? current.groups, result.targets ?? current.targets);
	if (problem) throw new Error(problem);
	return result;
}

/** The same format for download; defaults are left out and a target with nothing of its own is just its name. */
export function exportReleaseImport(release: ReleaseDoc): string {
	const doc = {
		groups: release.groups.map((group) => ({
			name: group.name,
			...(group.description ? { description: group.description } : {}),
			...(group.selection !== 'any' ? { selection: group.selection } : {}),
			tags: group.tags.map((tag) => ({
				key: tag.key,
				...(tag.description ? { description: tag.description } : {}),
				...(tag.default ? { default: true } : {}),
				...(tag.compileWith.trim() ? { compileWith: tag.compileWith } : {}),
				...(tag.visible !== 'always' ? { visible: tag.visible } : {}),
				...(tag.visible === 'depends' ? { dependsOn: tag.dependsOn } : {}),
				...(tag.requires.length > 0 ? { requires: tag.requires } : {}),
				...(tag.requiresIfAllowed.length > 0 ? { requiresIfAllowed: tag.requiresIfAllowed } : {}),
				...(tag.type === 'int'
					? {
							type: tag.type,
							value: tag.value,
							...(tag.min !== null ? { min: tag.min } : {}),
							...(tag.max !== null ? { max: tag.max } : {}),
						}
					: {}),
				...(tag.code !== null ? { code: tag.code } : {}),
			})),
		})),
		targets: release.targets.map((target) => {
			if (target.enabled && target.tags.length === 0 && target.cpu === '') return target.name;
			return {
				name: target.name,
				...(target.cpu !== '' ? { cpu: target.cpu } : {}),
				...(target.enabled ? {} : { enabled: false }),
				...(target.tags.length > 0
					? {
							tags: target.tags.map((t) => ({
								key: t.key,
								...(t.allowed ? {} : { allowed: false }),
								...(t.allowed && t.default !== null ? { default: t.default } : {}),
								...(t.allowed && t.value !== null ? { value: t.value } : {}),
								...(t.allowed && t.min !== null ? { min: t.min } : {}),
								...(t.allowed && t.max !== null ? { max: t.max } : {}),
							})),
						}
					: {}),
			};
		}),
	};
	return `${JSON.stringify(doc, null, 2)}\n`;
}
