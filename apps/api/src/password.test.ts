import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashPassword, verifyPassword } from './password.js';

test('a password matches its own hash only', async () => {
	const hash = await hashPassword('correct horse');
	assert.equal(await verifyPassword('correct horse', hash), true);
	assert.equal(await verifyPassword('correct horsf', hash), false);
	assert.equal(await verifyPassword('', hash), false);
});

test('the same password hashes differently each time', async () => {
	assert.notEqual(await hashPassword('correct horse'), await hashPassword('correct horse'));
});

test('a broken hash matches nothing', async () => {
	assert.equal(await verifyPassword('x', ''), false);
	assert.equal(await verifyPassword('x', 'plain'), false);
	assert.equal(await verifyPassword('x', 'scrypt$16384$8$1$$'), false);
	assert.equal(await verifyPassword('x', 'scrypt$3$8$1$c2FsdA$a2V5'), false);
});
