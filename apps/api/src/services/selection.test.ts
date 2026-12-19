import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalize, violations, type SelectionGroup, type SelectionTag } from './selection.js';

const tag = (key: string, extra: Partial<SelectionTag> = {}): SelectionTag => ({
	key,
	default: false,
	visible: 'always',
	dependsOn: [],
	...extra,
});

const groups: SelectionGroup[] = [
	{ name: 'GPS', selection: 'only_one', tags: [tag('UBLOX', { default: true }), tag('MSP')] },
	{
		name: 'Sensors',
		selection: 'at_least_one',
		tags: [
			tag('MAG'),
			tag('BARO'),
			tag('MAG_QMC', { visible: 'depends', dependsOn: ['MAG', 'MSP'] }),
			tag('MAG_QMC_FAST', { visible: 'depends', dependsOn: ['MAG_QMC'] }),
			tag('HIDDEN_ON', { visible: 'never', default: true }),
			tag('HIDDEN_OFF', { visible: 'never' }),
		],
	},
];

const sorted = (set: Set<string>) => [...set].sort();

test('hidden tags follow their default whatever was picked', () => {
	assert.deepEqual(sorted(normalize(groups, ['UBLOX', 'HIDDEN_OFF'])), ['HIDDEN_ON', 'UBLOX']);
});

test('a dependent tag stays while any of its dependencies is selected', () => {
	assert.deepEqual(sorted(normalize(groups, ['MSP', 'MAG_QMC'])), ['HIDDEN_ON', 'MAG_QMC', 'MSP']);
});

test('a dependent tag falls out with its dependencies, also through a chain', () => {
	assert.deepEqual(sorted(normalize(groups, ['UBLOX', 'BARO', 'MAG_QMC', 'MAG_QMC_FAST'])), ['BARO', 'HIDDEN_ON', 'UBLOX']);
});

test('group rules count only the tags on offer', () => {
	assert.deepEqual(violations(groups, new Set(['UBLOX', 'MAG'])), []);
	assert.deepEqual(violations(groups, new Set(['UBLOX', 'MSP', 'MAG'])), ['Select exactly one option in "GPS".']);
	// A hidden tag does not satisfy "at least one".
	assert.deepEqual(violations(groups, new Set(['UBLOX', 'HIDDEN_ON'])), ['Select at least one option in "Sensors".']);
});

test('a group with nothing to offer asks for nothing', () => {
	const hidden: SelectionGroup[] = [{ name: 'X', selection: 'only_one', tags: [tag('A', { visible: 'never' })] }];
	assert.deepEqual(violations(hidden, new Set()), []);
});
