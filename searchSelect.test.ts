/**
 * Offline tests for the dropdown search bar (owner, 31 Dec 2026: a list of
 * more than 5 choices has one, a shorter one does not).
 *
 *   npx tsx --test searchSelect.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { needsSearch, searchOptions, startingWith } from './src/lib/optionSearch';

const o = (value: string, label = value, disabled = false) => ({ value, label, disabled });
const list = [o('all', 'ALL HORECA PARTIES'), o('Hotel Lake View'), o('Lake Cafe'), o('Plum Kitchen'), o('__custom__', '+ Enter Custom...')];
const find = (q: string) => searchOptions(q, list).map(x => x.value);

test('nothing typed: every choice in its own order', () => assert.deepEqual(find(''), list.map(x => x.value)));
test('part of a word, names beginning with it first', () => assert.deepEqual(find('lake'), ['Lake Cafe', 'Hotel Lake View', '__custom__']));
test('several words, any case', () => assert.deepEqual(find('HOT vi'), ['Hotel Lake View', '__custom__']));
test('one spelling mistake', () => { for (const q of ['pulm', 'plim', 'kichen', 'hotell']) assert.ok(find(q).length === 2, q); });
test('nothing alike: only the action is left', () => assert.deepEqual(find('zzqq'), ['__custom__']));
test('a disabled "Select…" is not a choice', () => assert.deepEqual(searchOptions('', [o('', 'Select…', true), o('Kg')]).map(x => x.value), ['Kg']));

test('5 choices: no search bar; 6: one; a blank "Choose…" is not counted', () => {
  const five = ['Pending', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled'].map(v => o(v));
  assert.equal(needsSearch(five), false);
  assert.equal(needsSearch([o('', 'Choose…'), ...five]), false);
  assert.equal(needsSearch([...five, o('Returned')]), true);
  assert.deepEqual([startingWith('c', five, -1), startingWith('C', five, 1), startingWith('c', five, 4), startingWith('z', five, 2)], [1, 4, 1, undefined]);
});

test('no plain <select> in the site: use SearchSelect', () => {
  const files = (fs.readdirSync('src', { recursive: true }) as string[]).filter(f => f.endsWith('.tsx'));
  assert.deepEqual(files.filter(f => /<\/select>/.test(fs.readFileSync(path.join('src', f), 'utf8'))), []);
});
