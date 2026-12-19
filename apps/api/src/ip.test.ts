import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rateLimitKey } from './ip.js';

test('IPv4 is kept whole', () => {
	assert.equal(rateLimitKey('203.0.113.7'), '203.0.113.7');
});

test('IPv4 mapped in IPv6 is unwrapped', () => {
	assert.equal(rateLimitKey('::ffff:203.0.113.7'), '203.0.113.7');
});

test('IPv6 is truncated to /64', () => {
	assert.equal(rateLimitKey('2001:db8:12:3400:aaaa:bbbb:cccc:dddd'), '2001:db8:12:3400::/64');
	assert.equal(rateLimitKey('2001:0db8:0012:3400::1'), '2001:db8:12:3400::/64');
	assert.equal(rateLimitKey('2001:db8::1'), '2001:db8:0:0::/64');
	assert.equal(rateLimitKey('::1'), '0:0:0:0::/64');
	assert.equal(rateLimitKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
});

test('two addresses from the same /64 have the same key', () => {
	assert.equal(rateLimitKey('2001:db8:1:2::1'), rateLimitKey('2001:db8:1:2:ffff:ffff:ffff:ffff'));
	assert.notEqual(rateLimitKey('2001:db8:1:2::1'), rateLimitKey('2001:db8:1:3::1'));
});
