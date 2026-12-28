/**
 * Offline tests for orderAdmin.ts: request parsing, line validation, the
 * total, the email rule, authorization, and what each operation writes.
 *
 * No network. fetch is stubbed with a small in-memory web_orders, sign-in is
 * answered by the stub, and EMAIL_DRY_RUN=1 means no mail server is ever
 * contacted: nothing here can reach Supabase, Google, SMTP or a customer.
 *
 *   npx tsx --test orderAdmin.test.ts
 */

process.env.EMAIL_DRY_RUN = '1';

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAdminRequest, validateLine, totalFor, emailDue, handleOrderAdmin, ORDER_STATUSES, MAX_LINES,
} from './orderAdmin.ts';

const line = (over: Record<string, unknown> = {}, qty = 2) => ({
  product: { id: 'abc-1 kg', name: 'Apple', price: 120, unit: '1 kg', ...over }, quantity: qty,
});

describe('parseAdminRequest', () => {
  test('list and since', () => {
    assert.deepEqual(parseAdminRequest({ op: 'list' }), { op: 'list' });
    assert.deepEqual(parseAdminRequest({ op: 'list', compact: true }), { op: 'list', compact: true });
    assert.deepEqual(parseAdminRequest({ op: 'list', compact: 'yes' }), { op: 'list' });
    assert.deepEqual(parseAdminRequest({ op: 'since', after: 5 }), { op: 'since', after: 5 });
    assert.ok('errors' in parseAdminRequest({ op: 'since', after: 'yesterday' }));
  });
  test('unknown op is refused', () => {
    assert.ok('errors' in parseAdminRequest({ op: 'drop', orderId: 'abc' }));
  });
  test('order ids must be plain', () => {
    for (const bad of ['', 'a/b', 'a,b', '"x"', 'a b', 'x'.repeat(65)]) {
      assert.ok('errors' in parseAdminRequest({ op: 'delete', orderId: bad }), bad);
    }
    assert.deepEqual(parseAdminRequest({ op: 'delete', orderId: 'wzsYjbv6JBNOQHZSbKK0' }), { op: 'delete', orderId: 'wzsYjbv6JBNOQHZSbKK0' });
  });
  test('only known statuses', () => {
    for (const s of ORDER_STATUSES) assert.ok(!('errors' in parseAdminRequest({ op: 'status', orderId: 'a1', status: s })));
    assert.ok('errors' in parseAdminRequest({ op: 'status', orderId: 'a1', status: 'refunded' }));
    assert.ok('errors' in parseAdminRequest({ op: 'status', orderId: 'a1', status: 'Delivered' }));
  });
  test('cancelReason: one line, capped, only with a cancel', () => {
    const r = parseAdminRequest({ op: 'status', orderId: 'a1', status: 'cancelled', cancelReason: '  out of\nstock\t today  ' });
    assert.equal((r as any).cancelReason, 'out of stock today');
    assert.ok('errors' in parseAdminRequest({ op: 'status', orderId: 'a1', status: 'cancelled', cancelReason: 'x'.repeat(161) }));
    assert.ok('errors' in parseAdminRequest({ op: 'status', orderId: 'a1', status: 'cancelled', cancelReason: 42 }));
    assert.equal((parseAdminRequest({ op: 'status', orderId: 'a1', status: 'shipped', cancelReason: 'x' }) as any).cancelReason, undefined);
    assert.equal((parseAdminRequest({ op: 'status', orderId: 'a1', status: 'cancelled' }) as any).cancelReason, undefined);
  });
  test('pointsAwarded only when literally true', () => {
    const r = parseAdminRequest({ op: 'status', orderId: 'a1', status: 'delivered', pointsAwarded: 'yes' });
    assert.equal((r as any).pointsAwarded, false);
  });
  test('lines: empty, too many, and one bad line refuse the whole edit', () => {
    assert.ok('errors' in parseAdminRequest({ op: 'lines', orderId: 'a1', items: [] }));
    assert.ok('errors' in parseAdminRequest({ op: 'lines', orderId: 'a1', items: Array.from({ length: MAX_LINES + 1 }, () => line()) }));
    const r = parseAdminRequest({ op: 'lines', orderId: 'a1', items: [line(), line({ price: -1 })] });
    assert.ok('errors' in r);
    assert.equal((r as any).errors.length, 1);
  });
});

describe('validateLine', () => {
  test('keeps the known product fields and drops the rest', () => {
    const r = validateLine({ product: { id: 'x', name: 'Kiwi', price: 50, isAdmin: true, discountHack: 1 }, quantity: 1 }, 0);
    assert.ok('line' in r);
    assert.deepEqual(Object.keys((r as any).line.product).sort(), ['id', 'name', 'price']);
  });
  test('accepts the old flat line shape', () => {
    assert.ok('line' in validateLine({ id: 'x', name: 'Kiwi', price: 50, quantity: 3 }, 0));
  });
  test('refuses bad amounts', () => {
    assert.ok('error' in validateLine(line({ price: 'free' }), 0));
    assert.ok('error' in validateLine(line({ price: Number.NaN }), 0));
    assert.ok('error' in validateLine(line({}, 0), 0));
    assert.ok('error' in validateLine(line({}, -2), 0));
    assert.ok('error' in validateLine(line({}, 10_001), 0));
    assert.ok('error' in validateLine(line({ name: '' }), 0));
  });
});

describe('totalFor', () => {
  test('lines minus the recorded discount, never below zero, rounded', () => {
    assert.equal(totalFor([line({ price: 99.995 }, 1)], { discount: 0, points_redeemed: 0 } as any), 100);
    assert.equal(totalFor([line({ price: 120 }, 2)], { discount: 40, points_redeemed: 0 } as any), 200);
    assert.equal(totalFor([line({ price: 10 }, 1)], { discount: 40, points_redeemed: 0 } as any), 0);
  });
  test('a points redemption without a discount counts as 100, as the dashboard did', () => {
    assert.equal(totalFor([line({ price: 300 }, 1)], { discount: 0, points_redeemed: 100 } as any), 200);
  });
});

describe('emailDue', () => {
  test("the old poller's rule", () => {
    assert.equal(emailDue({ status: 'pending', shipping_email_status: null, price_updated_email_pending: false } as any), false);
    assert.equal(emailDue({ status: 'shipped', shipping_email_status: null, price_updated_email_pending: false } as any), true);
    assert.equal(emailDue({ status: 'shipped', shipping_email_status: 'shipped', price_updated_email_pending: false } as any), false);
    assert.equal(emailDue({ status: 'pending', shipping_email_status: null, price_updated_email_pending: true } as any), true);
  });
});

// --- the handler against an in-memory web_orders ------------------------------------

describe('handleOrderAdmin', () => {
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  let calls: Array<{ method: string; url: string; body: any }>;
  let order: Record<string, any>;
  let role: string | null;

  const baseOrder = () => ({
    id: 'ORD1', order_number: 'FNL-100001', user_id: 'cust1', customer_type: 'customer', is_horeca: false,
    status: 'pending', payment_method: 'COD', delivery_method: 'delivery', free_gift: null,
    total_amount: 240, discount: 0, points_earned: 4, points_redeemed: 0, points_awarded: false, points_awarded_at: null,
    ship_name: 'Test', ship_phone: '9000000000', ship_email: 'test@example.invalid', ship_address: 'Somewhere',
    created_at: '2026-11-28T07:00:00Z', updated_at: null,
    confirmation_email_sent: null, shipping_email_status: null, price_updated_email_pending: null,
    is_deleted: false,
    web_order_items: [{ sku: 'abc-1 kg', product_name: 'Apple', unit: '1 kg', pack_size: null, quantity: 2, unit_price: 120, original_price: null }],
  });

  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://stub.invalid';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub-key';
    delete process.env.ORDER_EMAILS;
    calls = [];
    order = baseOrder();
    role = 'admin';

    globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });

      if (url.includes('identitytoolkit')) {
        return body?.idToken === 'good' ? json({ users: [{ localId: 'staff1' }] }) : json({ error: 'bad' }, 400);
      }
      if (url.includes('/web_users?')) return json(role ? [{ role, is_deleted: false }] : []);
      if (url.includes('/web_products?')) return json([{ id: 'abc', image_url: 'https://img.invalid/a.jpg', category: 'Fruits' }]);
      if (url.includes('/web_orders?')) {
        const live = !order.is_deleted;
        if (method === 'GET') return json(live ? [order] : []);
        if (method === 'PATCH') {
          if (!live) return json([]);
          Object.assign(order, body);
          return json([{ id: order.id }]);
        }
      }
      if (url.includes('/web_order_items')) {
        if (method === 'POST') order.web_order_items = body.map((r: any) => ({ ...r }));
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected request in test: ${method} ${url}`);
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env = { ...env };
  });

  const writes = () => calls.filter(c => c.method !== 'GET' && !c.url.includes('identitytoolkit'));

  test('no sign-in is 401 and touches nothing', async () => {
    const r = await handleOrderAdmin({ op: 'list', idToken: 'forged' });
    assert.equal(r.status, 401);
    assert.equal(calls.filter(c => c.url.includes('/web_orders')).length, 0);
  });

  test('a customer is 403, even with a valid request', async () => {
    role = 'customer';
    const r = await handleOrderAdmin({ op: 'status', orderId: 'ORD1', status: 'delivered', idToken: 'good' });
    assert.equal(r.status, 403);
    assert.equal(writes().length, 0);
  });

  test('an unknown caller (no web_users row) is 403', async () => {
    role = null;
    assert.equal((await handleOrderAdmin({ op: 'list', idToken: 'good' })).status, 403);
  });

  test('a role in the body is ignored', async () => {
    role = 'customer';
    const r = await handleOrderAdmin({ op: 'list', idToken: 'good', role: 'admin', isAdmin: true });
    assert.equal(r.status, 403);
  });

  test('authorization comes before validation', async () => {
    role = 'customer';
    const r = await handleOrderAdmin({ op: 'nonsense', idToken: 'good' });
    assert.equal(r.status, 403);
  });

  test('list returns the dashboard shape, email flags included', async () => {
    const r = await handleOrderAdmin({ op: 'list', idToken: 'good' });
    assert.equal(r.status, 200);
    const [o] = r.body.orders;
    assert.equal(o.id, 'ORD1');
    assert.equal(o.shippingDetails.email, 'test@example.invalid');
    assert.equal(o.items[0].product.id, 'abc-1 kg');
    assert.equal(o.items[0].product.imageUrl, 'https://img.invalid/a.jpg');
    assert.equal(o.confirmationEmailSent, false);
    assert.equal(o.shippingEmailStatus, null);
    assert.ok(calls.some(c => c.url.includes('is_deleted=eq.false')));
    assert.equal(r.body.productInfo, undefined, 'the full shape is unchanged for a client that did not ask for compact');
  });

  test('compact list sends each product image once, and nothing else changes', async () => {
    const full = await handleOrderAdmin({ op: 'list', idToken: 'good' });
    const r = await handleOrderAdmin({ op: 'list', idToken: 'good', compact: true });
    assert.equal(r.status, 200);
    const line = r.body.orders[0].items[0];
    assert.equal(line.product.imageUrl, undefined);
    assert.equal(line.product.category, undefined);
    assert.deepEqual(r.body.productInfo, { 'abc-1 kg': { imageUrl: 'https://img.invalid/a.jpg', category: 'Fruits' } });
    // Putting productInfo back gives exactly the full reply.
    const rebuilt = r.body.orders.map((o: any) => ({
      ...o, items: o.items.map((l: any) => ({ ...l, product: { ...l.product, ...r.body.productInfo[l.product.id] } })),
    }));
    assert.deepEqual(rebuilt, full.body.orders);
    assert.ok(r.timing?.includes('db;dur='), 'Server-Timing carries step durations');
  });

  test('a product table too big to read whole falls back to looking up the ordered products', async () => {
    const stub = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/web_products?') && !url.includes('id=in.')) {
        calls.push({ method: 'GET', url, body: undefined });
        const many = Array.from({ length: 1000 }, (_, i) => ({ id: `p${i}`, image_url: null, category: null }));
        return new Response(JSON.stringify(many), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return stub(input, init);
    }) as typeof fetch;
    const r = await handleOrderAdmin({ op: 'list', idToken: 'good' });
    assert.equal(r.status, 200);
    assert.equal(r.body.orders[0].items[0].product.imageUrl, 'https://img.invalid/a.jpg');
    assert.ok(calls.some(c => c.url.includes('/web_products?') && c.url.includes('id=in.')));
  });

  test('status: writes the status, sends no email while ORDER_EMAILS is off', async () => {
    const r = await handleOrderAdmin({ op: 'status', orderId: 'ORD1', status: 'shipped', idToken: 'good' });
    assert.equal(r.status, 200);
    assert.equal(r.body.emailSent, false);
    assert.equal(order.status, 'shipped');
    assert.equal(order.shipping_email_status, null, 'not marked as emailed when nothing was sent');
  });

  test('status: with ORDER_EMAILS=on the due email is sent (dry run) and recorded', async () => {
    process.env.ORDER_EMAILS = 'on';
    const r = await handleOrderAdmin({ op: 'status', orderId: 'ORD1', status: 'shipped', idToken: 'good' });
    assert.equal(r.status, 200);
    assert.equal(r.body.emailSent, true);
    assert.equal(order.shipping_email_status, 'shipped');
    assert.equal(order.price_updated_email_pending, false);
  });

  test('status: pointsAwarded sets the flag with its timestamp, once', async () => {
    await handleOrderAdmin({ op: 'status', orderId: 'ORD1', status: 'delivered', pointsAwarded: true, idToken: 'good' });
    assert.equal(order.points_awarded, true);
    assert.ok(order.points_awarded_at);
    const first = order.points_awarded_at;
    calls = [];
    await handleOrderAdmin({ op: 'status', orderId: 'ORD1', status: 'delivered', pointsAwarded: true, idToken: 'good' });
    const patch = calls.find(c => c.method === 'PATCH');
    assert.equal(patch?.body.points_awarded, undefined, 'an awarded order is not re-stamped');
    assert.equal(order.points_awarded_at, first);
  });

  test('cancel with a reason: the reason is saved before the status', async () => {
    const r = await handleOrderAdmin({ op: 'status', orderId: 'ORD1', status: 'cancelled', cancelReason: 'out of stock', idToken: 'good' });
    assert.equal(r.status, 200);
    assert.equal(order.status, 'cancelled');
    assert.equal(order.cancel_reason, 'out of stock');
    const patches = calls.filter(c => c.method === 'PATCH' && c.url.includes('/web_orders?'));
    assert.equal(patches[0].body.cancel_reason, 'out of stock');
    assert.ok(patches.findIndex(p => p.body.status === 'cancelled') > 0);
    assert.ok(r.body.changed.includes('cancel_reason'));
  });

  test('cancel still works when the reason cannot be saved (column not added yet)', async () => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
      if (init.method === 'PATCH' && String(init.body).includes('cancel_reason')) {
        return new Response(JSON.stringify({ message: 'column "cancel_reason" does not exist' }), { status: 400 });
      }
      return inner(input, init);
    }) as typeof fetch;
    const r = await handleOrderAdmin({ op: 'status', orderId: 'ORD1', status: 'cancelled', cancelReason: 'out of stock', idToken: 'good' });
    assert.equal(r.status, 200);
    assert.equal(order.status, 'cancelled');
    assert.equal(order.cancel_reason, undefined);
  });

  describe('asking the ERP to send the WhatsApp message', () => {
    let nudges: number;
    let erpDown: boolean;
    beforeEach(() => {
      process.env.ERP_BASE_URL = 'https://erp.invalid';
      process.env.WEBSITE_IMPORT_SECRET = 'synthetic';
      nudges = 0;
      erpDown = false;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
        if (String(input).startsWith('https://erp.invalid')) {
          nudges++;
          if (erpDown) throw new Error('unreachable');
          return new Response('{}', { status: 202 });
        }
        return inner(input, init);
      }) as typeof fetch;
    });
    const set = (status: string) => handleOrderAdmin({ op: 'status', orderId: 'ORD1', status, idToken: 'good' });

    for (const status of ['shipped', 'delivered', 'ready', 'takeaway', 'cancelled']) {
      test(`${status}: asked once, and not again when saved again`, async () => {
        assert.equal((await set(status)).status, 200);
        assert.equal(nudges, 1);
        await set(status);
        assert.equal(nudges, 1);
      });
    }

    test('confirmed has no message, so nothing is asked', async () => {
      await set('confirmed');
      assert.equal(nudges, 0);
    });

    test('a customer cannot trigger one', async () => {
      role = 'customer';
      assert.equal((await set('shipped')).status, 403);
      assert.equal(nudges, 0);
    });

    test('the ERP being unreachable does not stop the status change', async () => {
      erpDown = true;
      assert.equal((await set('delivered')).status, 200);
      assert.equal(order.status, 'delivered');
    });
  });

  test('status on a deleted or missing order is 404 and writes nothing', async () => {
    order.is_deleted = true;
    const r = await handleOrderAdmin({ op: 'status', orderId: 'ORD1', status: 'shipped', idToken: 'good' });
    assert.equal(r.status, 404);
    assert.equal(writes().length, 0);
  });

  test('lines: the server computes the total, lines are written before the total', async () => {
    const r = await handleOrderAdmin({
      op: 'lines', orderId: 'ORD1', idToken: 'good', queueRatesEmail: true,
      items: [line({ price: 150 }, 3)], totalAmount: 1,
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.totalAmount, 450, 'a total in the request is ignored');
    assert.equal(order.total_amount, 450);
    assert.equal(order.price_updated_email_pending, true);
    assert.equal(order.shipping_email_status, null);
    const w = writes();
    const firstLines = w.findIndex(c => c.url.includes('web_order_items'));
    const totalPatch = w.findIndex(c => c.method === 'PATCH' && c.body?.total_amount !== undefined);
    assert.ok(firstLines >= 0 && totalPatch > firstLines);
    assert.equal(order.web_order_items[0].line_total, 450);
  });

  test('lines: a quantity change does not queue the rates email', async () => {
    await handleOrderAdmin({ op: 'lines', orderId: 'ORD1', idToken: 'good', items: [line({}, 5)] });
    assert.equal(order.price_updated_email_pending, null);
  });

  test('ratesEmail with emails off queues and says so', async () => {
    const r = await handleOrderAdmin({ op: 'ratesEmail', orderId: 'ORD1', idToken: 'good' });
    assert.equal(r.status, 200);
    assert.equal(r.body.emailSent, false);
    assert.equal(r.body.emailsEnabled, false);
    assert.equal(order.price_updated_email_pending, true);
  });

  test('delete is a soft delete by the caller, and sends the cancellation email', async () => {
    const r = await handleOrderAdmin({ op: 'delete', orderId: 'ORD1', idToken: 'good' });
    assert.equal(r.status, 200);
    assert.equal(order.is_deleted, true);
    assert.equal(order.deleted_by, 'staff1');
    assert.ok(order.deleted_on);
    assert.equal(r.body.emailSent, true);
    assert.ok(!calls.some(c => c.method === 'DELETE' && c.url.includes('/web_orders')), 'never a hard delete');
  });

  test('deleting twice is 404 the second time', async () => {
    await handleOrderAdmin({ op: 'delete', orderId: 'ORD1', idToken: 'good' });
    assert.equal((await handleOrderAdmin({ op: 'delete', orderId: 'ORD1', idToken: 'good' })).status, 404);
  });

  test('a database failure is a generic 500 with a code', async () => {
    const stub = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes('/web_orders?')) return new Response('boom: secret detail', { status: 500 });
      return stub(input, init);
    }) as typeof fetch;
    const r = await handleOrderAdmin({ op: 'list', idToken: 'good' });
    assert.equal(r.status, 500);
    assert.equal(r.body.code, 'DATABASE_ERROR');
    assert.ok(!JSON.stringify(r.body).includes('secret detail'));
  });

  test('unconfigured server is 503', async () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.equal((await handleOrderAdmin({ op: 'list', idToken: 'good' })).status, 503);
  });
});
