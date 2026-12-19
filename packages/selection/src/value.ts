// A tag is a switch (compiled as -D<KEY>) or a whole number (compiled as -D<KEY>=<number>).
// A number tag is selected like any other tag; on top of that it carries a number the user
// can change within the limits of the tag. Whether a tag is selected is decided in
// selection.ts and never depends on the number.

export type TagType = 'switch' | 'int';

/** The number part of a tag. A switch has none: value, min and max are null. */
export interface ValueTag {
	type: TagType;
	/** The number the tag starts with, and is compiled with when none is given. */
	value: number | null;
	/** The smallest and the largest number allowed; null = no limit on that side. */
	min: number | null;
	max: number | null;
}

/** Numbers have to fit a 32-bit int: that is what the firmware and the database hold. */
export const VALUE_MIN = -2147483648;
export const VALUE_MAX = 2147483647;

const ITEM = /^([A-Za-z_][A-Za-z0-9_]*)(?:=(-?[0-9]{1,10}))?$/;

/**
 * One item of a tag list, as requests and jobs write it: "KEY", or "KEY=5" for a number
 * tag with its number. Returns null when the text is neither.
 */
export function parseTagItem(item: string): { key: string; value: number | null } | null {
	const match = ITEM.exec(item);
	if (!match) return null;
	return { key: match[1]!, value: match[2] === undefined ? null : Number(match[2]) };
}

/** The limits of a number tag in words, e.g. "from 1 to 20"; empty when it has none. */
export function rangeText(tag: Pick<ValueTag, 'min' | 'max'>): string {
	if (tag.min !== null && tag.max !== null) return `from ${tag.min} to ${tag.max}`;
	if (tag.min !== null) return `${tag.min} or more`;
	if (tag.max !== null) return `${tag.max} or less`;
	return '';
}

/** Why the tag cannot be given this number, or null. `label` is the name shown in the message. */
export function valueProblem(tag: { key: string } & ValueTag, value: number, label: string = tag.key): string | null {
	if (tag.type !== 'int') return `"${label}" is a switch and takes no number.`;
	const range = rangeText(tag);
	const ok =
		Number.isInteger(value) && value >= (tag.min ?? VALUE_MIN) && value <= (tag.max ?? VALUE_MAX);
	return ok ? null : `"${label}" needs a whole number${range ? ` ${range}` : ''}.`;
}

/** What is wrong with the number part of a tag of a release file, or null. */
export function valueDefinitionProblem(tag: { key: string } & ValueTag): string | null {
	if (tag.type !== 'int') return null;
	const fits = (n: number) => Number.isInteger(n) && n >= VALUE_MIN && n <= VALUE_MAX;
	for (const field of ['value', 'min', 'max'] as const) {
		const n = tag[field];
		if (n !== null && !fits(n)) return `Tag ${tag.key}: "${field}" must be a whole number that fits 32 bits.`;
	}
	if (tag.value === null) return `Tag ${tag.key}: a number tag needs a "value" to start with.`;
	if (tag.min !== null && tag.max !== null && tag.min > tag.max) return `Tag ${tag.key}: "min" is greater than "max".`;
	if ((tag.min !== null && tag.value < tag.min) || (tag.max !== null && tag.value > tag.max)) {
		return `Tag ${tag.key}: "value" ${tag.value} is outside its limits (${rangeText(tag)}).`;
	}
	return null;
}

/** A tag code has to fit 16 bits, and 0 is kept for "no tag". */
export const CODE_MIN = 1;
export const CODE_MAX = 65535;

/**
 * What is wrong with the codes of the tags of one release, or null. A code is optional
 * (null or left out = the tag has none); two tags cannot share one.
 */
export function codeProblem(tags: ReadonlyArray<{ key: string; code?: number | null }>): string | null {
	const owner = new Map<number, string>();
	for (const tag of tags) {
		const code = tag.code ?? null;
		if (code === null) continue;
		if (!Number.isInteger(code) || code < CODE_MIN || code > CODE_MAX) {
			return `Tag ${tag.key}: the code has to be a whole number from ${CODE_MIN} to ${CODE_MAX}.`;
		}
		const other = owner.get(code);
		if (other !== undefined) return `Tags ${other} and ${tag.key} have the same code ${code}.`;
		owner.set(code, tag.key);
	}
	return null;
}
