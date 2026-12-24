/**
 * Offline tests for the Sales page's server (salesDesk.ts): who may use it,
 * what a sales person is refused elsewhere, prices worked out by the server,
 * and an order never placed twice. Runs the real handlers over an in-memory
 * stand-in; nothing reaches Supabase, the ERP or a mail server.
 *
 *   npx tsx --test salesDesk.test.ts
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FakeSupabase, fakeToken } from './scripts/lib/fakeSupabase.ts';
import { handleSales, cleanSearch, parseBasket, PICKUP_ADDRESS } from './salesDesk.ts';
import { handleOrderAdmin } from './orderAdmin.ts';
import { handleCatalogueWrite } from './catalogueWrite.ts';
import { handleCustomers, handleMe, handleSetRole } from './accountServer.ts';
import { handleSaveHorecaPrice } from './horecaPrices.ts';
import { handleImageUploadUrl } from './imageUpload.ts';
import { handleAwardPoints, handleAwardOrderPoints } from './adminPoints.ts';
import { handleMirrorRequest } from './catalogueMirror.ts';
import { handleOrderAdminSyncRequest } from './orderAdminSync.ts';
import { handleRegister } from './customerRegistration.ts';

const realFetch = globalThis.fetch;
const env = { ...process.env };
const realLog = { log: console.log, warn: console.warn, error: console.error };
let db: FakeSupabase;
let logs: string[];

beforeEach(() => {
  process.env.SUPABASE_URL = 'https://stub.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub-key';
  for (const k of ['ORDER_EMAILS', 'ERP_BASE_URL', 'WEBSITE_IMPORT_SECRET']) delete process.env[k];
  db = new FakeSupabase().seed();
  logs = [];
  const keep = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  Object.assign(console, { log: keep, warn: keep, error: keep });
  globalThis.fetch = ((input: any, init: any) => {
    // The old sync route reads roles from Firestore, which never had sales accounts.
    if (String(input).includes('firestore.googleapis.com') && String(input).includes('/users/')) return Promise.resolve(new Response('{}', { status: 404 }));
    if (!String(input).startsWith('https://stub.invalid/')) throw new Error(`test tried to reach ${input}`);
    return db.handle(String(input), init);
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; process.env = { ...env }; Object.assign(console, realLog); });

const SALES = fakeToken('auth-sal1');
const call = (body: Record<string, any>, idToken: any = SALES) => handleSales({ idToken, ...body });
const order = (over: Record<string, any> = {}) => ({
  op: 'place', requestKey: randomUUID(), phone: '9000000011', name: 'Asha Test', customerId: 'cus1', method: 'delivery',
  address: { id: 'adr1' }, items: [{ productId: 'prodMango', unit: '1 Box', quantity: 1 }], giftIds: [], expectedTotal: 1200.5, ...over,
});
const newAddress = { label: 'Home', line1: '5 New House', line2: 'New Road', landmark: 'Near Park', pincode: '395007' };
const nothingWritten = () => assert.deepEqual(db.writes, []);

describe('who may use the sales page', () => {
  for (const op of ['orders', 'customer', 'quote', 'place']) {
    test(`${op}: refused for everyone but sales and admin`, async () => {
      const body = { ...order(), op };
      for (const bad of ['', 'junk', fakeToken('nobody')]) assert.equal((await call(body, bad)).status, 401);
      for (const who of ['auth-cus1', 'auth-hot1', 'auth-hadm']) {
        const r = await call({ ...body, role: 'sales', uid: 'sal1' }, fakeToken(who));
        assert.equal(r.status, 403, who);
        assert.deepEqual(Object.keys(r.body).sort(), ['code', 'error']);
      }
      nothingWritten();
      assert.equal((await call(body)).status, 200);
      assert.equal((await call({ ...body, requestKey: randomUUID() }, fakeToken('auth-adm1'))).status, 200);
    });
  }

  test('a sign-in over 15 days old, a removed account and a changed role all stop working', async () => {
    assert.equal((await call({ op: 'orders' }, fakeToken('auth-sal1', 'otp', Math.floor(Date.now() / 1000) - 16 * 86400))).status, 401);
    const row = db.tables.web_users.find(u => u.id === 'sal1')!;
    row.is_deleted = true;
    assert.notEqual((await call({ op: 'orders' })).status, 200);
    row.is_deleted = false; row.role = 'customer';
    assert.notEqual((await call({ op: 'orders' })).status, 200);
  });

  test('a WhatsApp code signs a sales number in to its own account, and cannot register it as a customer', async () => {
    const me = await handleMe({ idToken: SALES });
    assert.equal(me.body.user.role, 'sales');
    db.authUsers['auth-sal1'] = { ...db.authUsers['auth-sal1'], phone_confirmed_at: 'x' } as any;
    assert.equal((await handleRegister({ accessToken: SALES, name: 'Someone', email: 'x@example.invalid' })).status, 409);
  });
});

describe('what a sales person is refused elsewhere', () => {
  const cases: Array<[string, () => Promise<{ status: number }>]> = [
    ...['list', 'since', 'status', 'lines', 'ratesEmail', 'delete'].map(op =>
      [`orders/admin ${op}`, () => handleOrderAdmin({ op, idToken: SALES, orderId: 'O1', status: 'cancelled', after: 1 })] as [string, () => Promise<{ status: number }>]),
    ['the full customer list', () => handleCustomers({ idToken: SALES })],
    ['changing a role', () => handleSetRole({ idToken: SALES, userId: 'cus1', role: 'admin' })],
    ['changing products', () => handleCatalogueWrite({ idToken: SALES, op: 'product.delete', ids: ['prodMango'] })],
    ['hotel rates', () => handleSaveHorecaPrice({ idToken: SALES, userId: 'hot1', productId: 'prodMango', price: 1 })],
    ['uploading images', () => handleImageUploadUrl({ idToken: SALES, folder: 'products', contentType: 'image/png', size: 10 })],
    ['giving points', () => handleAwardPoints({ idToken: SALES, userId: 'cus1', amount: 5 })],
    ['giving order points', () => handleAwardOrderPoints({ idToken: SALES, orderId: 'O1' })],
    ['the catalogue mirror', () => handleMirrorRequest({ idToken: SALES, type: 'products', ids: ['prodMango'] })],
    ['the old order sync', () => handleOrderAdminSyncRequest({ idToken: SALES, orderId: 'O1', change: 'status' })],
  ];
  for (const [name, run] of cases) test(name, async () => {
    const r = await run();
    assert.ok([401, 403].includes(r.status), `${name} answered ${r.status}`);
    nothingWritten();
  });
});

describe('making someone a sales person', () => {
  const ADMIN = fakeToken('auth-adm1');
  const make = (userId: string, idToken = ADMIN) => handleSetRole({ idToken, userId, role: 'sales' });
  const role = (id: string) => db.tables.web_users.find(u => u.id === id)!.role;

  test('an admin can, their next sign-in is sales, and it can be taken back', async () => {
    assert.equal((await make('cus1')).body.user.role, 'sales');
    assert.equal((await call({ op: 'orders' }, fakeToken('auth-cus1'))).status, 200);
    assert.equal((await handleSetRole({ idToken: ADMIN, userId: 'cus1', role: 'customer' })).status, 200);
    assert.equal((await call({ op: 'orders' }, fakeToken('auth-cus1'))).status, 403);
  });
  test('nobody else can, for themselves or for others', async () => {
    for (const who of ['auth-hadm', 'auth-sal1', 'auth-cus1', 'auth-hot1']) assert.equal((await make('cus1', fakeToken(who))).status, 403, who);
    assert.equal((await make('cus1', '')).status, 401);
    nothingWritten();
  });
  test('refused for hotels and staff, without a mobile number, and for a number staff already use', async () => {
    assert.equal((await make('hot1')).status, 409);
    const cus = db.tables.web_users.find(u => u.id === 'cus1')!;
    for (const phone of [null, '12345']) { cus.phone = phone; assert.match((await make('cus1')).body.error, /mobile number/); }
    cus.phone = '+91 ' + db.tables.web_users.find(u => u.id === 'sal1')!.phone;
    assert.match((await make('cus1')).body.error, /already on another/);
    assert.equal(role('cus1'), 'customer');
    nothingWritten();
  });
});

describe('finding a customer', () => {
  test('by a full number however it was typed, with no email or points sent', async () => {
    const r = await call({ op: 'customer', phone: '+91 90000 00011' });
    assert.equal(r.body.customers.length, 1);
    assert.deepEqual(Object.keys(r.body.customers[0]).sort(), ['addresses', 'id', 'name']);
    assert.deepEqual(r.body.customers[0].addresses.map((a: any) => [a.id, a.serviceable]), [['adr1', true], ['adrFar', false]]);
    assert.ok(!JSON.stringify(r.body).includes('example.invalid'));
  });
  test('part of a number is refused; a shared number returns both; an unknown one returns none', async () => {
    for (const phone of ['90000', '', null, { a: 1 }, '1234567890']) assert.equal((await call({ op: 'customer', phone })).status, 400);
    assert.equal((await call({ op: 'customer', phone: '9000000012' })).body.customers.length, 2);
    assert.deepEqual((await call({ op: 'customer', phone: '9000000099' })).body.customers, []);
  });
  test('hotel and staff numbers are refused', async () => {
    assert.match((await call({ op: 'customer', phone: '9000000005' })).body.error, /hotel/i);
    assert.match((await call({ op: 'customer', phone: '9000000003' })).body.error, /staff/i);
  });
  test('the log says who looked, never whom they looked up', async () => {
    await call({ op: 'customer', phone: '9000000011' });
    assert.ok(logs.some(l => l.includes('sales.customer') && l.includes('sal1')));
    assert.ok(!logs.join().includes('9000000011') && !logs.join().includes('Asha'));
  });
});

describe('the basket', () => {
  test('quantities: whole packs, half kilos, and nothing else', () => {
    const q = (unit: string, quantity: unknown) => () => parseBasket([{ productId: 'p', unit, quantity }]);
    assert.doesNotThrow(q('500 g', 2)); assert.doesNotThrow(q('Kg', 1.5));
    for (const [u, n] of [['500 g', 1.5], ['Kg', 0.5], ['Kg', 1.2], ['500 g', 0], ['500 g', -1], ['500 g', NaN], ['500 g', '2'], ['500 g', 1001]] as const) assert.throws(q(u, n));
    assert.throws(() => parseBasket([])); assert.throws(() => parseBasket('x'));
    assert.throws(() => parseBasket([{ productId: 'p),id=(x', unit: '', quantity: 1 }]));
    assert.throws(() => parseBasket([{ productId: 'p', unit: 'a', quantity: 1 }, { productId: 'p', unit: 'a ', quantity: 1 }]));
  });

  test('priced from the database, whatever price is sent', async () => {
    const r = await call({ op: 'quote', method: 'pickup', items: [
      { productId: 'prodTomato', unit: '500 g', quantity: 2, price: 1 }, { productId: 'prodTomato', unit: '1 kg', quantity: 1, price: 1 }, { productId: 'prodLoose', unit: 'Kg', quantity: 1.5 }] });
    assert.equal(r.body.total, 40 * 2 + 75 + 45);
    assert.deepEqual(r.body.items.map((i: any) => i.product.id), ['prodTomato-500 g', 'prodTomato-1 kg', 'prodLoose-Kg']);
    assert.equal(r.body.problem, null);
  });

  test('sold out, retired, unpriced, deleted sizes and unknown products are refused', async () => {
    for (const [productId, unit] of [['prodOut', '1 Pc'], ['prodOff', '1 Pc'], ['prodFree', '1 Pc'], ['prodTomato', '5 kg'], ['nope', '1 Pc']]) {
      const r = await call({ op: 'quote', method: 'pickup', items: [{ productId, unit, quantity: 1 }] });
      assert.equal(r.body.code, 'PRODUCT_UNAVAILABLE', productId);
    }
  });

  test('delivery minimum and free gift follow the shop', async () => {
    const small = await call({ op: 'quote', method: 'delivery', items: [{ productId: 'prodTomato', unit: '500 g', quantity: 1 }] });
    assert.match(small.body.problem, /1000/); assert.equal(small.body.gifts.options.length, 0);
    const items = [{ productId: 'prodMango', unit: '1 Box', quantity: 1 }];
    const big = await call({ op: 'quote', method: 'delivery', items });
    assert.equal(big.body.problem, null); assert.deepEqual(big.body.gifts.chosen, ['g1']);
    assert.deepEqual((await call({ op: 'quote', method: 'delivery', items, giftIds: ['g2', 'g1', 'evil'] })).body.gifts.chosen, ['g1']);
    assert.equal((await call({ op: 'quote', method: 'pickup', items })).body.gifts.options.length, 0);
  });
});

describe('placing an order', () => {
  test('for an existing customer: filed under the customer, recorded against the sales person', async () => {
    const r = await call(order({ giftIds: ['g2'], userId: 'sal2', discount: 500, status: 'delivered' }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [o] = db.tables.web_orders;
    assert.equal(o.user_id, 'cus1'); assert.equal(o.total_amount, 1200.5); assert.equal(o.discount, 0);
    assert.equal(o.status, 'pending'); assert.equal(o.payment_method, 'COD'); assert.equal(o.erp_party_name, 'Website Customers');
    assert.equal(o.points_earned, 24); assert.equal(o.points_redeemed, 0); assert.equal(o.is_horeca, false);
    assert.equal(o.ship_phone, '9000000011'); assert.equal(o.ship_address, '1 Test House, Test Road, Surat, Gujarat, PIN: 395001');
    assert.deepEqual(db.tables.web_order_items.map(i => [i.sku, i.unit_price]), [['prodMango-1 Box', 1200.5], ['promo-free-gift-g2', 0]]);
    const [p] = db.tables.web_order_placements;
    assert.deepEqual([p.placed_by, p.placed_by_name, p.state, p.order_number], ['sal1', 'Sales One', 'done', r.body.orderNumber]);
    assert.equal(db.tables.web_users.find(u => u.id === 'cus1')!.points, 500, 'points are not touched');

    // The sales list and the admin's list both say who placed it.
    assert.equal((await call({ op: 'orders' })).body.orders[0].placedBy, 'Sales One');
    assert.equal((await handleOrderAdmin({ op: 'list', idToken: fakeToken('auth-adm1') })).body.orders[0].placedBy, 'Sales One');
    assert.ok(!logs.join().includes('Asha') && !logs.join().includes('Test House'), 'no personal details in the log');
  });

  test('for a new customer: account, address and order are created, and they can claim it later', async () => {
    const r = await call(order({ customerId: null, phone: '9000000099', name: 'New  Person', address: newAddress }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const u = db.tables.web_users.find(x => x.phone === '9000000099')!;
    assert.deepEqual([u.role, u.display_name, u.auth_user_id ?? null, u.points], ['customer', 'New Person', null, 0]);
    assert.equal(db.tables.web_orders[0].user_id, u.id);
    const a = db.tables.web_addresses.find(x => x.user_id === u.id)!;
    assert.deepEqual([a.pincode, a.is_default], ['395007', true]);
    db.authUsers.fresh = { id: 'fresh', phone: '919000000099', phone_confirmed_at: 'x' } as any;
    const reg = await handleRegister({ accessToken: fakeToken('fresh'), name: 'New Person', email: 'new@example.invalid' });
    assert.deepEqual(reg.body, { ok: true, id: u.id, created: false });
  });

  test('store pickup needs no address and has no minimum', async () => {
    const r = await call(order({ method: 'pickup', address: null, items: [{ productId: 'prodTomato', unit: '500 g', quantity: 1 }], expectedTotal: 40 }));
    assert.equal(r.status, 200);
    assert.equal(db.tables.web_orders[0].ship_address, PICKUP_ADDRESS);
  });

  test('refusals write nothing', async () => {
    const cases: Array<[string, Record<string, any>, number]> = [
      ['below the delivery minimum', { items: [{ productId: 'prodTomato', unit: '500 g', quantity: 1 }], expectedTotal: 40 }, 409],
      ['a total that is no longer right', { expectedTotal: 1 }, 409],
      ['an address outside the area', { address: { id: 'adrFar' } }, 409],
      ['a new address outside the area', { address: { ...newAddress, pincode: '110001' } }, 409],
      ['another customer’s address', { address: { id: 'adrTwin' } }, 409],
      ['a customer id that is not on the number', { customerId: 'cus2' }, 409],
      ['a staff id as the customer', { customerId: 'adm1' }, 409],
      ['a hotel number', { phone: '9000000005', customerId: null, address: newAddress }, 409],
      ['a shared number with nobody chosen', { phone: '9000000012', customerId: null, address: newAddress }, 409],
      ['no address', { address: null }, 400], ['no name', { name: ' ' }, 400], ['a long name', { name: 'x'.repeat(51) }, 400],
      ['a bad pincode', { address: { ...newAddress, pincode: '39500' } }, 400], ['no key', { requestKey: 'abc' }, 400],
      ['no items', { items: [] }, 400], ['no total', { expectedTotal: undefined }, 400], ['a bad method', { method: 'drone' }, 400],
    ];
    for (const [name, over, status] of cases) {
      const r = await call(order(over));
      assert.equal(r.status, status, `${name}: ${JSON.stringify(r.body)}`);
      assert.ok(typeof r.body.error === 'string');
    }
    nothingWritten();
  });
});

describe('never twice', () => {
  const failOnce = (table: string, method = 'POST') => {
    let armed = true;
    db.intercept = (m, t) => { if (armed && m === method && t === table) { armed = false; return new Response('boom', { status: 500 }); } };
  };

  test('two presses at the same moment make one order', async () => {
    const o = order();
    const rs = await Promise.all([call(o), call(o), call(o)]);
    assert.equal(rs.filter(r => r.status === 200 && !r.body.repeated).length, 1, JSON.stringify(rs.map(r => r.body)));
    assert.equal(db.tables.web_orders.length, 1);
    assert.equal(db.tables.web_order_items.length, 2);
  });

  test('a repeat after the answer was lost returns the first order, even if the price has moved', async () => {
    const o = order();
    const first = await call(o);
    db.tables.web_products.find(p => p.id === 'prodMango')!.price = 2000;
    const again = await call(o);
    assert.equal(again.status, 200);
    assert.deepEqual([again.body.orderNumber, again.body.total, again.body.repeated], [first.body.orderNumber, 1200.5, true]);
    assert.equal(db.tables.web_orders.length, 1);
  });

  test('the same key with a changed order is refused and names the order already placed', async () => {
    const o = order();
    const first = await call(o);
    const r = await call({ ...o, name: 'Someone Else' });
    assert.equal(r.body.code, 'ALREADY_PLACED'); assert.ok(r.body.error.includes(first.body.orderNumber));
    assert.equal(db.tables.web_orders.length, 1);
  });

  for (const table of ['web_users', 'web_addresses', 'web_orders', 'web_order_items']) {
    test(`a failure saving ${table} is finished by pressing again`, async () => {
      const o = order({ customerId: null, phone: '9000000099', name: 'New Person', address: newAddress });
      failOnce(table);
      const bad = await call(o);
      assert.equal(bad.status, 500);
      assert.ok(!/boom|web_|Supabase/.test(bad.body.error), 'no internals shown');
      assert.equal((await call(o)).status, 200);
      assert.equal(db.tables.web_orders.length, 1); assert.equal(db.tables.web_order_items.length, 2);
      assert.equal(db.tables.web_users.filter(u => u.phone === '9000000099').length, 1);
      assert.equal(db.tables.web_addresses.filter(a => a.line1 === '5 New House').length, 1);
    });
  }

  test('someone else cannot use or read back another person’s key', async () => {
    const o = order();
    await call(o);
    const r = await call(o, fakeToken('auth-sal2'));
    assert.equal(r.status, 409); assert.equal(r.body.orderNumber, undefined);
  });

  test('a taken order number is replaced by another', async () => {
    let n = 0;
    db.intercept = (m, t) => (m === 'POST' && t === 'web_orders' && n++ < 2 ? new Response('{"code":"23505"}', { status: 409 }) : undefined);
    assert.equal((await call(order())).status, 200);
    assert.equal(db.tables.web_orders.length, 1);
  });
});

describe('the order list', () => {
  test('search is made safe', () => {
    assert.equal(cleanSearch('FNL-123'), 'FNL-123');
    assert.equal(cleanSearch('a,b.eq.(x)*%_"\\'), 'a b eq x');
    assert.equal(cleanSearch({}).includes('['), false);
  });
  test('finds by number, name or phone; hides deleted orders and emails; pages', async () => {
    for (let i = 0; i < 60; i++) db.tables.web_orders.push({
      id: `o${i}`, order_number: `FNL-${1000 + i}`, user_id: 'cus1', status: 'pending', total_amount: 1, is_deleted: i === 59,
      ship_name: i === 7 ? 'Zed Test' : 'Asha', ship_phone: '+91 90000-00011', ship_email: 'asha@example.invalid', created_at: new Date(1.79e12 + i * 1000).toISOString(),
    });
    const first = await call({ op: 'orders' });
    assert.equal(first.body.orders.length, 50); assert.equal(first.body.hasMore, true);
    assert.equal(first.body.orders[0].orderNumber, 'FNL-1058');
    assert.ok(!JSON.stringify(first.body).includes('example.invalid'));
    const next = await call({ op: 'orders', before: first.body.orders[49].createdAt });
    assert.equal(next.body.orders.length, 9); assert.equal(next.body.hasMore, false);
    assert.equal((await call({ op: 'orders', search: 'zed' })).body.orders.length, 1);
    assert.equal((await call({ op: 'orders', search: 'FNL-1003' })).body.orders.length, 1);
    assert.equal((await call({ op: 'orders', search: '9000000011' })).body.orders.length, 50);
    assert.equal((await call({ op: 'orders', before: 'x' })).status, 400);
  });
  test('filters by status, type and dates; the totals cover every match, not just the page', async () => {
    const t0 = 1.79e12, H = 3600e3;
    for (let i = 0; i < 70; i++) db.tables.web_orders.push({
      id: `f${i}`, order_number: `FNL-${2000 + i}`, user_id: 'cus1', total_amount: 1, is_deleted: i === 69, is_horeca: i < 5,
      status: i % 2 ? 'delivered' : 'pending', ship_name: 'Asha', ship_phone: '9000000011', created_at: new Date(t0 + i * H).toISOString(),
    });
    const get = async (f: Record<string, unknown> = {}) => (await call({ op: 'orders', ...f })).body;
    const all = await get();
    assert.deepEqual(all.totals, { total: 69, pending: 35, delivered: 34 });
    const older = await get({ before: all.orders[49].createdAt });
    assert.equal(older.orders.length, 19); assert.equal(older.totals, undefined);
    assert.deepEqual((await get({ status: 'pending' })).totals, { total: 35, pending: 35, delivered: 0 });
    assert.equal((await get({ type: 'hotel' })).totals.total, 5);
    assert.equal((await get({ type: 'retail' })).totals.total, 64);
    const range = await get({ from: t0 + 10 * H, to: t0 + 20 * H });
    assert.deepEqual([range.totals.total, range.orders[0].orderNumber, range.orders.at(-1).orderNumber], [10, 'FNL-2019', 'FNL-2010']);
    assert.equal((await get({ from: t0, to: t0 + 60 * H, before: t0 + 5 * H })).orders.length, 5);
    for (const bad of [{ status: 'x&role=eq.admin' }, { status: ['pending'] }, { type: 'b2b' }, { from: 'today' }, { to: -1 }, { before: 1e20 }])
      assert.equal((await call({ op: 'orders', ...bad })).status, 400, JSON.stringify(bad));
  });
  test('the admin list still works where the SQL has not been run', async () => {
    delete db.tables.web_order_placements;
    assert.equal((await handleOrderAdmin({ op: 'list', idToken: fakeToken('auth-adm1') })).status, 200);
  });
});
