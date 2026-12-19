import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	codeProblem,
	compileDefines,
	resolve,
	settle,
	targetView,
	validateLinks,
	valueDefinitionProblem,
	valueProblem,
	parseTagItem,
	violations,
	type LinkedTag,
	type SelectionGroup,
	type TagOverride,
	type ValueTag,
} from './index.js';

type Tag = LinkedTag & Partial<ValueTag> & { compileWith: string[] };

const tag = (key: string, extra: Partial<Tag> = {}): Tag => ({
	key,
	default: false,
	visible: 'always',
	dependsOn: [],
	requires: [],
	requiresIfAllowed: [],
	compileWith: [],
	...extra,
});
const child = (key: string, parents: string[], extra: Partial<Tag> = {}): Tag =>
	tag(key, { visible: 'depends', dependsOn: parents, ...extra });
const deny = (...keys: string[]): TagOverride[] => keys.map((key) => ({ key, allowed: false, default: null }));
const sorted = (set: Iterable<string>) => [...set].sort();

// --- A release file without the new fields ------------------------------------

const old: SelectionGroup<Tag>[] = [
	{ name: 'GPS', selection: 'only_one', tags: [tag('UBLOX', { default: true, compileWith: ['USE_GPS', 'MAG'] }), tag('MSP')] },
	{
		name: 'Sensors',
		selection: 'at_least_one',
		tags: [
			tag('MAG'),
			tag('BARO'),
			child('MAG_QMC', ['MAG', 'MSP']),
			child('MAG_QMC_FAST', ['MAG_QMC']),
			tag('HIDDEN_ON', { visible: 'never', default: true }),
			tag('HIDDEN_OFF', { visible: 'never' }),
		],
	},
];

test('hidden tags follow their default whatever was picked', () => {
	assert.deepEqual(sorted(resolve(old, ['UBLOX', 'HIDDEN_OFF']).selected), ['HIDDEN_ON', 'UBLOX']);
});

test('a dependent tag stays while any of its dependencies is selected', () => {
	assert.deepEqual(sorted(resolve(old, ['MSP', 'MAG_QMC']).selected), ['HIDDEN_ON', 'MAG_QMC', 'MSP']);
});

test('a dependent tag falls out with its dependencies, also through a chain', () => {
	assert.deepEqual(sorted(resolve(old, ['UBLOX', 'BARO', 'MAG_QMC', 'MAG_QMC_FAST']).selected), ['BARO', 'HIDDEN_ON', 'UBLOX']);
});

test('group rules count only the tags on offer', () => {
	assert.deepEqual(violations(old, new Set(['UBLOX', 'MAG'])), []);
	assert.deepEqual(violations(old, new Set(['UBLOX', 'MSP', 'MAG'])), ['Select exactly one option in "GPS".']);
	// A hidden tag does not satisfy "at least one".
	assert.deepEqual(violations(old, new Set(['UBLOX', 'HIDDEN_ON'])), ['Select at least one option in "Sensors".']);
});

test('a group with nothing to offer asks for nothing', () => {
	const hidden: SelectionGroup[] = [{ name: 'X', selection: 'only_one', tags: [tag('A', { visible: 'never' })] }];
	assert.deepEqual(violations(hidden, new Set()), []);
});

test('8. a release file without the new fields behaves as before', () => {
	const view = targetView(old, []);
	assert.deepEqual(view.groups, old);
	assert.equal(view.unavailable.size, 0);
	const selection = resolve(view.groups, ['UBLOX', 'BARO']);
	assert.equal(selection.requiredBy.size, 0);
	assert.deepEqual(sorted(selection.picked), ['BARO', 'UBLOX']);
	// The defines of "must be compiled with", without those that are selected tags anyway.
	assert.deepEqual(compileDefines(view, selection.selected), { tags: ['BARO', 'HIDDEN_ON', 'UBLOX'], defines: ['MAG', 'USE_GPS'] });
	assert.deepEqual(validateLinks(old, [{ name: 'T', tags: deny('MAG') }]), {
		errors: [],
		warnings: ['The default selection breaks a rule: Select at least one option in "Sensors".'],
	});
});

// --- Receivers and their telemetry ----------------------------------------------

const rx: SelectionGroup<Tag>[] = [
	{
		name: 'Receiver',
		selection: 'any',
		tags: [
			tag('USE_SERIALRX_CRSF', { default: true }),
			tag('USE_SERIALRX_SBUS', { compileWith: ['USE_SBUS_HELPER', 'USE_TELEMETRY_SBUS2'] }),
			tag('USE_SERIALRX_SPEKTRUM'),
			tag('USE_SERIALRX_SRXL2'),
			tag('USE_SERIALRX_MAVLINK', { requires: ['USE_TELEMETRY_MAVLINK'] }),
			tag('USE_SERIALRX_FPORT', { requires: ['USE_TELEMETRY_SMARTPORT'] }),
			tag('USE_SERIALRX_FPORT2', { requires: ['USE_TELEMETRY_SMARTPORT'] }),
		],
	},
	{
		name: 'Telemetry',
		selection: 'any',
		tags: [
			child('USE_TELEMETRY_CRSF', ['USE_SERIALRX_CRSF'], { default: true }),
			child('USE_TELEMETRY_SBUS2', ['USE_SERIALRX_SBUS']),
			child('USE_TELEMETRY_SRXL', ['USE_SERIALRX_SPEKTRUM', 'USE_SERIALRX_SRXL2']),
			tag('USE_TELEMETRY_MAVLINK'),
			tag('USE_TELEMETRY_SMARTPORT'),
			child('USE_MSP_OVER_TELEMETRY', ['USE_TELEMETRY_CRSF', 'USE_TELEMETRY_SMARTPORT'], { default: true }),
		],
	},
];
const all = targetView(rx, []);

test('1. deselecting the CRSF receiver drops its telemetry and MSP over telemetry', () => {
	const before = resolve(all.groups, ['USE_SERIALRX_CRSF', 'USE_TELEMETRY_CRSF', 'USE_MSP_OVER_TELEMETRY']);
	assert.equal(before.selected.size, 3);
	const after = resolve(all.groups, ['USE_TELEMETRY_CRSF', 'USE_MSP_OVER_TELEMETRY']);
	assert.deepEqual(sorted(after.selected), []);
	// SmartPort keeps MSP over telemetry alive.
	const smartport = resolve(all.groups, ['USE_TELEMETRY_CRSF', 'USE_MSP_OVER_TELEMETRY', 'USE_TELEMETRY_SMARTPORT']);
	assert.deepEqual(sorted(smartport.selected), ['USE_MSP_OVER_TELEMETRY', 'USE_TELEMETRY_SMARTPORT']);
});

test('2. SRXL telemetry stays while one of its two receivers is selected', () => {
	const one = resolve(all.groups, ['USE_SERIALRX_SRXL2', 'USE_TELEMETRY_SRXL']);
	assert.deepEqual(sorted(one.selected), ['USE_SERIALRX_SRXL2', 'USE_TELEMETRY_SRXL']);
	assert.deepEqual(sorted(resolve(all.groups, ['USE_TELEMETRY_SRXL']).selected), []);
});

test('3. MAVLink RC selects and locks MAVLink telemetry; without it the telemetry returns to what it was', () => {
	for (const own of [[], ['USE_TELEMETRY_MAVLINK']]) {
		const on = settle(all.groups, [...own, 'USE_SERIALRX_MAVLINK']);
		assert.ok(on.selected.has('USE_TELEMETRY_MAVLINK'));
		assert.deepEqual(on.requiredBy.get('USE_TELEMETRY_MAVLINK'), ['USE_SERIALRX_MAVLINK']);
		const picked = new Set(on.picked);
		picked.delete('USE_SERIALRX_MAVLINK');
		const off = settle(all.groups, picked, new Set());
		assert.equal(off.requiredBy.size, 0);
		assert.equal(off.selected.has('USE_TELEMETRY_MAVLINK'), own.length > 0);
	}
});

test('4. SmartPort stays locked while F.Port or F.Port 2 is selected', () => {
	const both = resolve(all.groups, ['USE_SERIALRX_FPORT', 'USE_SERIALRX_FPORT2']);
	assert.deepEqual(sorted(both.requiredBy.get('USE_TELEMETRY_SMARTPORT')!), ['USE_SERIALRX_FPORT', 'USE_SERIALRX_FPORT2']);
	const one = resolve(all.groups, ['USE_SERIALRX_FPORT2']);
	assert.deepEqual(one.requiredBy.get('USE_TELEMETRY_SMARTPORT'), ['USE_SERIALRX_FPORT2']);
	assert.ok(one.selected.has('USE_TELEMETRY_SMARTPORT'));
	const none = resolve(all.groups, []);
	assert.equal(none.requiredBy.size, 0);
	assert.equal(none.selected.has('USE_TELEMETRY_SMARTPORT'), false);
});

test('5. a target without SBUS2 telemetry still offers SBUS and never compiles the telemetry', () => {
	const f4 = targetView(rx, deny('USE_TELEMETRY_SBUS2'));
	const keys = f4.groups.flatMap((g) => g.tags).map((t) => t.key);
	assert.ok(keys.includes('USE_SERIALRX_SBUS'));
	assert.ok(!keys.includes('USE_TELEMETRY_SBUS2'));
	const selection = resolve(f4.groups, ['USE_SERIALRX_SBUS']);
	// "must be compiled with" names the telemetry, but the target does not have it.
	assert.deepEqual(compileDefines(f4, selection.selected), { tags: ['USE_SERIALRX_SBUS'], defines: ['USE_SBUS_HELPER'] });
	assert.deepEqual(compileDefines(all, selection.selected).defines, ['USE_SBUS_HELPER', 'USE_TELEMETRY_SBUS2']);
});

test('6. a dependent tag is not offered when the target has none of the tags it depends on', () => {
	const small = targetView(rx, deny('USE_SERIALRX_SPEKTRUM', 'USE_TELEMETRY_SRXL'));
	const keys = small.groups.flatMap((g) => g.tags).map((t) => t.key);
	assert.ok(keys.includes('USE_SERIALRX_SRXL2'));
	assert.ok(!keys.includes('USE_TELEMETRY_SRXL'));
	assert.deepEqual(sorted(resolve(small.groups, ['USE_SERIALRX_SRXL2']).selected), ['USE_SERIALRX_SRXL2']);

	// Denying only the receivers is enough to lose their telemetry.
	const none = targetView(rx, deny('USE_SERIALRX_SPEKTRUM', 'USE_SERIALRX_SRXL2'));
	assert.match(none.unavailable.get('USE_TELEMETRY_SRXL')!, /available only with/);
});

test('7. a request with only MAVLink RC is built with MAVLink telemetry', () => {
	const selection = resolve(all.groups, ['USE_SERIALRX_MAVLINK']);
	assert.deepEqual(violations(all.groups, selection.selected), []);
	assert.deepEqual(compileDefines(all, selection.selected).tags, ['USE_SERIALRX_MAVLINK', 'USE_TELEMETRY_MAVLINK']);
});

// --- Requirements in general ------------------------------------------------------

test('requirements chain and required tags satisfy group rules', () => {
	const groups: SelectionGroup<Tag>[] = [
		{ name: 'A', selection: 'any', tags: [tag('A', { requires: ['B'] })] },
		{ name: 'B', selection: 'at_least_one', tags: [tag('B', { requires: ['C'] }), tag('B2')] },
		{ name: 'C', selection: 'only_one', tags: [tag('C'), tag('C2', { default: true })] },
	];
	const selection = settle(groups, ['A', 'C2']);
	assert.deepEqual(sorted(selection.selected), ['A', 'B', 'C']);
	assert.deepEqual(sorted(selection.picked), ['A']);
	assert.deepEqual(violations(groups, selection.selected), []);
	// Without settle (the API) the clash in the "only one" group is reported, not guessed away.
	assert.deepEqual(violations(groups, resolve(groups, ['A', 'C2']).selected), ['Select exactly one option in "C".']);
});

test('a required tag that depends on something else has to have it', () => {
	const groups: SelectionGroup<Tag>[] = [
		{ name: 'G', selection: 'any', tags: [tag('A', { requires: ['B'] }), child('B', ['P']), tag('P')] },
	];
	assert.deepEqual(violations(groups, resolve(groups, ['A']).selected), ['"A" requires "B", which is available only with "P".']);
	assert.deepEqual(violations(groups, resolve(groups, ['A', 'P']).selected), []);
});

test('a target that denies a required tag loses the requiring tag, unless the requirement is "if allowed"', () => {
	const groups: SelectionGroup<Tag>[] = [
		{
			name: 'G',
			selection: 'any',
			tags: [tag('HARD', { requires: ['B'] }), tag('SOFT', { requiresIfAllowed: ['B'] }), tag('B'), child('CHILD', ['HARD'])],
		},
	];
	const denied = targetView(groups, deny('B'));
	assert.deepEqual(
		denied.groups.flatMap((g) => g.tags).map((t) => t.key),
		['SOFT'],
	);
	assert.deepEqual(sorted(denied.unavailable.keys()), ['B', 'CHILD', 'HARD']);
	assert.deepEqual(sorted(resolve(denied.groups, ['SOFT']).selected), ['SOFT']);

	const allowed = targetView(groups, [{ key: 'B', allowed: true, default: true }]);
	assert.deepEqual(sorted(resolve(allowed.groups, ['SOFT']).requiredBy.keys()), ['B']);
	assert.equal(allowed.groups[0]!.tags.find((t) => t.key === 'B')!.default, true);

	const { errors, warnings } = validateLinks(groups, [
		{ name: 'F411', tags: deny('B') },
		{ name: 'F722', tags: [] },
	]);
	assert.deepEqual(errors, []);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0]!, /^HARD requires B, which a target does not have, so HARD is not offered there: F411\./);
});

test('validation of the requirements', () => {
	const check = (...tags: Tag[]) => validateLinks([{ name: 'G', selection: 'any', tags }], []).errors;
	assert.deepEqual(check(tag('A', { requires: ['A'] })), ['Tag A cannot require itself.']);
	assert.deepEqual(check(tag('A', { requires: ['X'] })), ['Tag A requires a tag that is not in the release: X.']);
	assert.deepEqual(check(tag('A', { requires: ['B'] }), tag('B', { requiresIfAllowed: ['C'] }), tag('C', { requires: ['A'] })), [
		'Tags require each other in a circle: A → B → C → A.',
	]);
	assert.deepEqual(check(tag('A', { requires: ['B'] }), tag('B', { visible: 'never' })), [
		'Tag A requires B, which is hidden and off, so it could never be met.',
	]);
	assert.deepEqual(check(tag('A', { requires: ['B'] }), tag('B', { visible: 'never', default: true })), []);
	assert.deepEqual(check(tag('A', { default: true, requires: ['B'] }), tag('B')), [
		'Tag A is on by default and requires B, which is off by default.',
	]);
	// A dependent default takes effect only once its parent is selected, and then B is required.
	assert.deepEqual(check(tag('P'), child('A', ['P'], { default: true, requires: ['B'] }), tag('B')), []);
	assert.deepEqual(validateLinks(rx, []), { errors: [], warnings: [] });
});

// --- Number tags ---------------------------------------------------------------

const terrain: SelectionGroup<Tag>[] = [
	{
		name: 'Terrain',
		selection: 'any',
		tags: [
			tag('USE_TERRAIN', { requires: ['TERRAIN_CACHE_GRID'] }),
			child('TERRAIN_CACHE_GRID', ['USE_TERRAIN'], { default: true, type: 'int', value: 5, min: 1, max: 20 }),
			tag('FIXED_NUMBER', { visible: 'never', default: true, type: 'int', value: 3, min: null, max: null }),
		],
	},
];

test('a number tag is compiled with its number: the one asked for, otherwise its own', () => {
	const view = targetView<Tag>(terrain, []);
	const { selected, requiredBy } = resolve(view.groups, ['USE_TERRAIN']);
	assert.deepEqual(requiredBy.get('TERRAIN_CACHE_GRID'), ['USE_TERRAIN']);
	assert.deepEqual(compileDefines(view, selected).tags, ['FIXED_NUMBER=3', 'TERRAIN_CACHE_GRID=5', 'USE_TERRAIN']);
	assert.deepEqual(compileDefines(view, selected, new Map([['TERRAIN_CACHE_GRID', 12]])).tags, [
		'FIXED_NUMBER=3',
		'TERRAIN_CACHE_GRID=12',
		'USE_TERRAIN',
	]);
});

test('the number of a tag that is not selected, or is hidden, is not used', () => {
	const view = targetView<Tag>(terrain, []);
	const values = new Map([
		['TERRAIN_CACHE_GRID', 12],
		['FIXED_NUMBER', 9],
	]);
	assert.deepEqual(compileDefines(view, resolve(view.groups, ['TERRAIN_CACHE_GRID']).selected, values).tags, ['FIXED_NUMBER=3']);
});

test('tag items and the limits of a number', () => {
	assert.deepEqual(parseTagItem('USE_X'), { key: 'USE_X', value: null });
	assert.deepEqual(parseTagItem('GRID=-5'), { key: 'GRID', value: -5 });
	for (const bad of ['GRID=', 'GRID=1.5', 'GRID=abc', '=5', '5X', 'A B']) assert.equal(parseTagItem(bad), null, bad);

	const grid = { key: 'GRID', type: 'int' as const, value: 5, min: 1, max: 20 };
	assert.equal(valueProblem(grid, 1), null);
	assert.equal(valueProblem(grid, 20), null);
	assert.match(valueProblem(grid, 21)!, /from 1 to 20/);
	assert.match(valueProblem(grid, 2.5)!, /whole number/);
	assert.match(valueProblem({ key: 'S', type: 'switch', value: null, min: null, max: null }, 1)!, /switch/);

	assert.equal(valueDefinitionProblem(grid), null);
	assert.match(valueDefinitionProblem({ ...grid, value: null })!, /needs a "value"/);
	assert.match(valueDefinitionProblem({ ...grid, value: 30 })!, /outside its limits/);
	assert.match(valueDefinitionProblem({ ...grid, min: 30 })!, /greater than/);
	assert.equal(valueDefinitionProblem({ ...grid, min: null, max: null, value: -7 }), null);
});

test('a target gives a number tag its own number and limits', () => {
	const f4: TagOverride[] = [{ key: 'TERRAIN_CACHE_GRID', allowed: true, default: true, value: 3, max: 8 }];
	const view = targetView<Tag>(terrain, f4);
	const grid = view.groups[0]!.tags.find((t) => t.key === 'TERRAIN_CACHE_GRID')!;
	assert.deepEqual([grid.value, grid.min, grid.max], [3, 1, 8]);
	assert.deepEqual(compileDefines(view, resolve(view.groups, ['USE_TERRAIN']).selected).tags, [
		'FIXED_NUMBER=3',
		'TERRAIN_CACHE_GRID=3',
		'USE_TERRAIN',
	]);
	assert.match(valueProblem({ ...grid, type: 'int', value: 3, min: 1, max: 8 }, 12)!, /from 1 to 8/);

	const targets = (tags: TagOverride[]) => [{ name: 'F4', tags }];
	assert.deepEqual(validateLinks(terrain, targets(f4)).errors, []);
	// 30 is above the limit of the release, which the override does not move.
	assert.match(validateLinks(terrain, targets([{ ...f4[0]!, value: 30, max: null }])).errors[0]!, /Target F4: .*outside its limits/);
	assert.match(
		validateLinks(terrain, targets([{ key: 'USE_TERRAIN', allowed: true, default: false, value: 1 }])).errors[0]!,
		/is a switch/,
	);
});

test('tag codes are optional, in range and unique', () => {
	assert.equal(codeProblem([{ key: 'A', code: 1 }, { key: 'B', code: 65535 }, { key: 'C', code: null }, { key: 'D' }]), null);
	assert.match(codeProblem([{ key: 'A', code: 0 }])!, /from 1 to 65535/);
	assert.match(codeProblem([{ key: 'A', code: 1.5 }])!, /whole number/);
	assert.match(codeProblem([{ key: 'A', code: 7 }, { key: 'B', code: 7 }])!, /A and B have the same code 7/);
});
