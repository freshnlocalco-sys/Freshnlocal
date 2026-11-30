/**
 * Offline tests for src/lib/money.ts: dashboard rupee sums without
 * floating-point leftovers.
 *
 *   npx tsx --test money.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatRupees, sumRupees, toPaise } from './src/lib/money';

test('the 30 Nov leftovers are gone', () => {
  // 0.1 + 0.2 is 0.30000000000000004 as plain numbers.
  assert.equal(formatRupees(sumRupees([0.1, 0.2])), '0.30');
  assert.equal(formatRupees(466603.85000000003), '466603.85');
  assert.equal(formatRupees(94948.80000000002), '94948.80');
});

test('whole rupees print without decimals', () => {
  assert.equal(formatRupees(1100), '1100');
  assert.equal(formatRupees(sumRupees([400, 573, 220, 56])), '1249');
});

test('a sum of many priced lines is exact to the paisa', () => {
  const lines = Array.from({ length: 1000 }, () => 99.99);
  assert.equal(sumRupees(lines), 99990);
});

test('strings and junk are handled', () => {
  assert.equal(toPaise('120.50'), 12050);
  assert.equal(toPaise(undefined), 0);
  assert.equal(toPaise('abc'), 0);
  assert.equal(sumRupees(['10', null, 5.5]), 15.5);
});
