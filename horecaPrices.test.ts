/**
 * Offline tests for horecaPrices.ts: request checks, how a product reference
 * splits, the read shape end to end into the shop's price lookup, and who may
 * read or save what. fetch is stubbed with an in-memory web_horeca_prices;
 * nothing here reaches Supabase or Google.
 *
 *   npx tsx --test horecaPrices.test.ts
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSave, splitProductRef, rowToRateDoc, normUnit, handleMyHorecaPrices, handleSaveHorecaPrice,
} from './horecaPrices.ts';
import { rateDocsToLookup, resolveHorecaSubunitPrice } from './src/lib/horecaUtils.ts';

const PID = 'J2cfgvwMazmvhontPfk9';

describe('splitProductRef', () => {
  test('a cart SKU splits on the first hyphen', () => {
    assert.deepEqual(splitProductRef(`${PID}-500 g`), { pid: PID, unitLabel: '500 g' });
    assert.deepEqual(splitProductRef(`${PID}-1Pack (125g)`), { pid: PID, unitLabel: '1Pack (125g)' });
    assert.deepEqual(splitProductRef(`${PID}-1-2 kg`), { pid: PID, unitLabel: '1-2 kg' });
  });
  test('a plain id has no pack size unless one is given', () => {
    assert.deepEqual(splitProductRef(PID), { pid: PID, unitLabel: null });
    assert.deepEqual(splitProductRef(PID, '1 Kg'), { pid: PID, unitLabel: '1 Kg' });
  });
  test('an explicit unit wins over the SKU', () => {
    assert.deepEqual(splitProductRef(`${PID}-500 g`, '250 g'), { pid: PID, unitLabel: '250 g' });
  });
});

describe('normUnit', () => {
  test('matches the unique index: spaces and case ignored, null is empty', () => {
    assert.equal(normUnit('500 G'), normUnit('500g'));
    assert.equal(normUnit(null), '');
  });
});

describe('parseSave', () => {
  test('accepts a normal save', () => {
    assert.deepEqual(parseSave({ customerId: 'abc123', productId: `${PID}-500 g`, price: 80 }),
      { customerId: 'abc123', productId: `${PID}-500 g`, price: 80, unit: undefined });
  });
  test('refuses bad input', () => {
    for (const bad of [
      { customerId: '', productId: PID, price: 1 },
      { customerId: 'a/b', productId: PID, price: 1 },
      { customerId: 'abc', productId: '', price: 1 },
      { customerId: 'abc', productId: 'a,b', price: 1 },
      { customerId: 'abc', productId: PID, price: -1 },
      { customerId: 'abc', productId: PID, price: '80' },
      { customerId: 'abc', productId: PID, price: Number.NaN },
      { customerId: 'abc', productId: PID, price: 1, unit: 'x'.repeat(51) },
    ]) assert.ok('errors' in parseSave(bad), JSON.stringify(bad));
  });
});

describe('read shape, end to end into the shop lookup', () => {
  const row = (unit_label: string | null, price: number, base_price: number | null = null) => ({
    id: 'r', web_product_id: PID, unit_label, price, unit: unit_label, base_price, updated_at: '2026-11-01T00:00:00Z',
    web_products: { name: 'Cherry Tomato' },
  });
  test('productId is the lower-cased composite the Firestore docs used', () => {
    assert.equal(rowToRateDoc(row('500 g', 80)).productId, `${PID}-500 g`.toLowerCase());
    assert.equal(rowToRateDoc(row(null, 80)).productId, PID.toLowerCase());
  });
  test('an exact pack-size rate is found for the product as the shop holds it', () => {
    const lookup = rateDocsToLookup([rowToRateDoc(row('500 g', 80, 160))]);
    assert.equal(resolveHorecaSubunitPrice({ id: PID, name: 'Cherry Tomato', unit: '1 Kg' }, '500 g', lookup), 80);
  });
  test('another pack size scales from the base rate', () => {
    const lookup = rateDocsToLookup([rowToRateDoc(row('500 g', 80, 160))]);
    assert.equal(resolveHorecaSubunitPrice({ id: PID, name: 'Cherry Tomato', unit: '1 Kg' }, '250 g', lookup), 40);
  });
  test('found by name too, as before', () => {
    const lookup = rateDocsToLookup([rowToRateDoc(row('500 g', 80, 160))]);
    assert.equal(resolveHorecaSubunitPrice({ id: 'someOtherId', name: 'Cherry Tomato', unit: '1 Kg' }, '500 g', lookup), 80);
  });
});

describe('handlers', () => {
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  let rates: Array<Record<string, any>>;
  let roles: Record<string, string>;
  let calls: Array<{ method: string; url: string; body: any }>;
  let raceOnce: boolean;

  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://stub.invalid';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub-key';
    rates = [{ id: 'r1', user_id: 'cust1', web_product_id: PID, unit_label: '500 g', price: 80, unit: '500 g', base_price: 160, updated_at: null, is_deleted: false }];
    roles = { staff1: 'admin', cust1: 'horeca', cust2: 'horeca' };
    calls = [];
    raceOnce = false;
    const tokens: Record<string, string> = { staff: 'staff1', c1: 'cust1', c2: 'cust2' };

    globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
      const url = decodeURIComponent(String(input));
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
      const eq = (k: string) => url.match(new RegExp(`${k}=eq\\.([^&]+)`))?.[1];

      if (url.includes('identitytoolkit')) {
        const uid = tokens[body?.idToken];
        return uid ? json({ users: [{ localId: uid }] }) : json({}, 400);
      }
      if (url.includes('/web_users?')) {
        const id = eq('id')!;
        if (url.includes('select=role')) return json(roles[id] ? [{ role: roles[id], is_deleted: false }] : []);
        return json(roles[id] ? [{ id }] : []);
      }
      if (url.includes('/web_products?')) {
        const id = eq('id');
        if (id) return json(id === PID ? [{ id: PID }] : []);
        const loose = url.match(/id=ilike\.([^&]+)/)?.[1];
        return json(loose && loose.toLowerCase() === PID.toLowerCase() ? [{ id: PID }] : []);
      }
      if (url.includes('/web_horeca_prices')) {
        if (method === 'GET') {
          const uid = eq('user_id');
          const pid = eq('web_product_id');
          return json(rates.filter(r => !r.is_deleted && r.user_id === uid && (!pid || r.web_product_id === pid))
            .map(r => ({ ...r, web_products: { name: 'Cherry Tomato' } })));
        }
        if (method === 'PATCH') {
          const r = rates.find(x => x.id === eq('id'));
          Object.assign(r!, body);
          return json([r]);
        }
        if (method === 'POST') {
          if (raceOnce) {
            raceOnce = false;
            rates.push({ id: 'raced', user_id: body.user_id, web_product_id: body.web_product_id, unit_label: body.unit_label, price: 1, is_deleted: false });
            return new Response('duplicate key value violates unique constraint "uq_web_horeca_prices_live" 23505', { status: 409 });
          }
          rates.push({ ...body, is_deleted: false });
          return new Response(null, { status: 201 });
        }
      }
      throw new Error(`unexpected request in test: ${method} ${url}`);
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; process.env = { ...env }; });

  test('read: not signed in is 401', async () => {
    assert.equal((await handleMyHorecaPrices({ idToken: 'nope' })).status, 401);
  });

  test("read: a customer gets only their own rates, whatever they ask for", async () => {
    const mine = await handleMyHorecaPrices({ idToken: 'c2', userId: 'cust1' });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.rates.length, 0, "cust2 must not see cust1's rates");
    const theirs = await handleMyHorecaPrices({ idToken: 'c1' });
    assert.equal(theirs.body.rates.length, 1);
    assert.equal(theirs.body.rates[0].productName, 'Cherry Tomato');
    assert.ok(calls.some(c => c.url.includes('is_deleted=eq.false')));
  });

  test('save: a customer is 403 and nothing is written', async () => {
    const r = await handleSaveHorecaPrice({ idToken: 'c1', customerId: 'cust1', productId: PID, price: 1 });
    assert.equal(r.status, 403);
    assert.ok(!calls.some(c => c.method !== 'GET' && c.url.includes('web_horeca_prices')));
  });

  test('save: updates the live rate for the same pack size, however it is spelled', async () => {
    const r = await handleSaveHorecaPrice({ idToken: 'staff', customerId: 'cust1', productId: `${PID.toLowerCase()}-500G`, price: 90 });
    assert.equal(r.status, 200);
    assert.equal(rates.length, 1);
    assert.equal(rates[0].price, 90);
    assert.equal(rates[0].base_price, 180);
    assert.equal(rates[0].set_by, 'staff1');
  });

  test('save: a new pack size is a new row against the real product id', async () => {
    const r = await handleSaveHorecaPrice({ idToken: 'staff', customerId: 'cust1', productId: `${PID}-250 g`, price: 45 });
    assert.equal(r.status, 200);
    assert.equal(rates.length, 2);
    assert.equal(rates[1].web_product_id, PID);
    assert.equal(rates[1].unit_label, '250 g');
  });

  test('save: two saves at once settle on one row', async () => {
    raceOnce = true;
    const r = await handleSaveHorecaPrice({ idToken: 'staff', customerId: 'cust1', productId: `${PID}-1 Kg`, price: 150 });
    assert.equal(r.status, 200);
    const kg = rates.filter(x => normUnit(x.unit_label) === '1kg');
    assert.equal(kg.length, 1);
    assert.equal(kg[0].price, 150);
  });

  test('save: unknown product or customer is 404', async () => {
    assert.equal((await handleSaveHorecaPrice({ idToken: 'staff', customerId: 'cust1', productId: 'GoneProduct-1 kg', price: 1 })).status, 404);
    assert.equal((await handleSaveHorecaPrice({ idToken: 'staff', customerId: 'ghost', productId: PID, price: 1 })).status, 404);
  });

  test('save: authorization comes before validation', async () => {
    assert.equal((await handleSaveHorecaPrice({ idToken: 'c1', price: 'x' })).status, 403);
    assert.equal((await handleSaveHorecaPrice({ idToken: 'staff', price: 'x' })).status, 400);
  });
});
