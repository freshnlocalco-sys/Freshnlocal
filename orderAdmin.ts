/**
 * The admin dashboard's orders, read and changed in Supabase (Stage 3 of
 * removing Firebase, STAGE3_ORDERS.md).
 *
 * Until now the dashboard listed and edited the Firestore copy of each order,
 * and orderAdminSync.ts carried each edit across to web_orders afterwards. Two
 * copies meant two truths: the dashboard never saw a status the ERP wrote, and
 * an edit that failed to cross left the customer looking at an old order. This
 * makes web_orders the only copy. POST /api/orders/admin, one operation per
 * request:
 *
 *   list        every live order, newest first, in the shape the dashboard renders
 *   since       orders created after a moment, for the new-order alert
 *   status      change an order's status
 *   lines       replace an order's lines; the server works out the new total
 *   ratesEmail  send (or queue) the "updated rates" email
 *   delete      soft-delete an order, then send the cancellation email
 *
 * WHO MAY CALL
 *
 * Staff only: a valid sign-in (Firebase for staff today, Supabase for
 * customers, both through lookupCaller) whose web_users row is live and has
 * role admin or horeca_admin. The role is read from the database, never from
 * the request. That is the same rule the catalogue writes use (catalogueWrite.ts).
 *
 * WHAT IT TRUSTS
 *
 * The order id, the new status, and for `lines` the items an admin typed,
 * because setting HoReCa prices by hand is the job. Everything else is the
 * row's own: the discount, the customer, the email address. The total is
 * recomputed here from the lines, never taken from the browser.
 *
 * EMAILS
 *
 * The status and rates emails go out only when ORDER_EMAILS=on, and then by
 * the rule the old Firestore poller used: an email is due when the status moved
 * past pending to something the customer has not been told, or when new rates
 * are waiting. Editing a price queues the rates email rather than sending one
 * per keystroke; the next status change or the Send Rates Email button sends
 * it. The cancellation email is sent on delete whatever the setting, because
 * production has always sent that one (api/emails/cancel-order.ts, which this
 * replaces).
 *
 * Environment: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, server-side only.
 */

import type { Express } from 'express';
import { lookupCaller } from './firebaseAuth.js';
import { num, patchLiveOrder, replaceOrderLines } from './erpMirror.js';
import { notifyErpOfOrderChange } from './erpNotify.js';
import { ADMIN_ORDER_SELECT, loadAllProductInfo, shapeOrders, type OrderRow } from './orderHistory.js';
import { loadPlacements } from './orderPlacements.js';
import {
  orderEmailsEnabled, sendCancellationEmailDirect, sendStatusUpdateEmailDirect,
} from './emailTriggers.js';

/**
 * `timing` is a Server-Timing header value (step names and milliseconds only,
 * never data), so the browser's network panel shows where a slow load went.
 */
type Reply = { status: number; body: Record<string, any>; timing?: string };

/** Step timer for the Server-Timing header. */
function stepTimer() {
  const parts: string[] = [];
  let last = performance.now();
  return {
    mark(name: string) {
      const now = performance.now();
      parts.push(`${name};dur=${Math.round(now - last)}`);
      last = now;
    },
    header: () => parts.join(', '),
  };
}

const SUPABASE_URL = () => (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';
export const orderAdminConfigured = (): boolean => !!SUPABASE_URL() && !!SERVICE_KEY();

const H = () => ({
  apikey: SERVICE_KEY(),
  Authorization: `Bearer ${SERVICE_KEY()}`,
  'Content-Type': 'application/json',
});

async function sbGet<T>(path: string): Promise<T> {
  const res = await fetch(`${SUPABASE_URL()}/rest/v1/${path}`, { headers: H() });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Supabase GET ${path.split('?')[0]} -> ${res.status} ${body.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

// --- the contract -------------------------------------------------------------

/** Every status the dashboard offers, delivery and pickup. Anything else is refused. */
export const ORDER_STATUSES = ['pending', 'confirmed', 'shipped', 'delivered', 'ready', 'takeaway', 'cancelled'] as const;

/** The statuses a customer gets a WhatsApp message for. 'confirmed' has none. */
const MESSAGED_STATUSES: ReadonlySet<string> = new Set(['shipped', 'delivered', 'ready', 'takeaway', 'cancelled']);

/** Same form as every order id: the 20-character ids checkout mints. */
export const ORDER_ID_RE = /^[A-Za-z0-9]{1,64}$/;

export const MAX_LIST = 2000;
export const MAX_LINES = 200;

/** The product fields an order line keeps. Anything else on a line is dropped. */
const LINE_PRODUCT_FIELDS = ['id', 'name', 'price', 'unit', 'imageUrl', 'category', 'originalPrice', 'packSize'] as const;

export type AdminOp =
  | { op: 'list'; compact?: true }
  | { op: 'since'; after: number }
  | { op: 'status'; orderId: string; status: string; pointsAwarded: boolean; cancelReason?: string }
  | { op: 'lines'; orderId: string; items: Array<{ product: Record<string, unknown>; quantity: number }>; queueRatesEmail: boolean }
  | { op: 'ratesEmail'; orderId: string }
  | { op: 'delete'; orderId: string };

/**
 * The reason the shop gives when it cancels an order. It goes into the
 * customer's WhatsApp message (fnl_order_cancelled, {{3}}), and Meta refuses a
 * variable with a new line, a tab or a run of spaces, so it is kept to one line.
 * null = not acceptable; '' = nothing given.
 */
export const CANCEL_REASON_MAX = 160;
export function cleanCancelReason(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 1000) return null;
  const s = raw.replace(/[\r\n\t\f\v]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  return s.length > CANCEL_REASON_MAX ? null : s;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

/** One order line, cleaned, or the reason it was refused. */
export function validateLine(raw: unknown, i: number): { line: { product: Record<string, unknown>; quantity: number } } | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: `items[${i}] is not an object` };
  const r = raw as Record<string, any>;
  // Old Firestore lines sometimes kept the product's fields on the line itself.
  const p = r.product && typeof r.product === 'object' ? r.product : r;

  if (!text(p.id, 200)) return { error: `items[${i}].product.id is required` };
  if (!text(p.name, 200)) return { error: `items[${i}].product.name is required` };
  if (!finite(p.price) || p.price < 0 || p.price > 1_000_000) return { error: `items[${i}].product.price must be 0 to 1,000,000` };
  if (!finite(r.quantity) || r.quantity <= 0 || r.quantity > 10_000) return { error: `items[${i}].quantity must be above 0 and at most 10,000` };
  if (p.unit != null && (typeof p.unit !== 'string' || p.unit.length > 50)) return { error: `items[${i}].product.unit is too long` };
  if (p.originalPrice != null && (!finite(p.originalPrice) || p.originalPrice < 0)) return { error: `items[${i}].product.originalPrice must be a number` };

  const product: Record<string, unknown> = {};
  for (const k of LINE_PRODUCT_FIELDS) {
    const v = p[k];
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.length > 2000) continue; // an image URL, at most
    product[k] = v;
  }
  return { line: { product, quantity: r.quantity } };
}

/** The request, checked. All-or-nothing: one bad line refuses the whole edit. */
export function parseAdminRequest(raw: Record<string, any>): AdminOp | { errors: string[] } {
  const op = String(raw.op ?? '');
  if (op === 'list') return raw.compact === true ? { op, compact: true } : { op };
  if (op === 'since') {
    if (!finite(raw.after) || raw.after < 0) return { errors: ['after must be a time in milliseconds'] };
    return { op, after: raw.after };
  }

  const orderId = String(raw.orderId ?? '').trim();
  if (!ORDER_ID_RE.test(orderId)) return { errors: ['orderId is not a valid order id'] };

  if (op === 'status') {
    const status = String(raw.status ?? '');
    if (!(ORDER_STATUSES as readonly string[]).includes(status)) {
      return { errors: [`status must be one of ${ORDER_STATUSES.join(', ')}`] };
    }
    if (status === 'cancelled' && raw.cancelReason != null && raw.cancelReason !== '') {
      const reason = cleanCancelReason(raw.cancelReason);
      if (reason === null) return { errors: [`cancelReason must be text of at most ${CANCEL_REASON_MAX} characters`] };
      return { op, orderId, status, pointsAwarded: raw.pointsAwarded === true, ...(reason ? { cancelReason: reason } : {}) };
    }
    return { op, orderId, status, pointsAwarded: raw.pointsAwarded === true };
  }
  if (op === 'lines') {
    if (!Array.isArray(raw.items) || raw.items.length === 0) {
      return { errors: ['an order needs at least one line; cancel or delete it instead'] };
    }
    if (raw.items.length > MAX_LINES) return { errors: [`at most ${MAX_LINES} lines`] };
    const errors: string[] = [];
    const items: Array<{ product: Record<string, unknown>; quantity: number }> = [];
    raw.items.forEach((it: unknown, i: number) => {
      const r = validateLine(it, i);
      if ('error' in r) errors.push(r.error); else items.push(r.line);
    });
    if (errors.length) return { errors };
    return { op, orderId, items, queueRatesEmail: raw.queueRatesEmail === true };
  }
  if (op === 'ratesEmail' || op === 'delete') return { op, orderId };

  return { errors: ["op must be 'list', 'since', 'status', 'lines', 'ratesEmail' or 'delete'"] };
}

/**
 * The order's total from its lines, by the dashboard's own rule: the discount
 * recorded at checkout, or 100 for an order that redeemed points without one.
 * Rounded to paise.
 */
export function totalFor(items: Array<{ product: Record<string, unknown>; quantity: number }>, row: Pick<OrderRow, 'discount' | 'points_redeemed'>): number {
  const subtotal = items.reduce((sum, it) => sum + num(it.product.price) * it.quantity, 0);
  const discount = num(row.discount) || (num(row.points_redeemed) ? 100 : 0);
  return Math.round(Math.max(0, subtotal - discount) * 100) / 100;
}

/**
 * Whether the customer is owed a status or rates email, by the rule the old
 * poller used: the status moved past pending to one they have not been told
 * about, or new rates are waiting.
 */
export function emailDue(row: Pick<OrderRow, 'status' | 'shipping_email_status' | 'price_updated_email_pending'>): boolean {
  const status = String(row.status ?? 'pending');
  return (status !== 'pending' && row.shipping_email_status !== status) || row.price_updated_email_pending === true;
}

// --- reading -------------------------------------------------------------------

async function loadRow(orderId: string): Promise<OrderRow | null> {
  const rows = await sbGet<OrderRow[]>(
    `web_orders?select=${encodeURIComponent(ADMIN_ORDER_SELECT)}&id=eq.${encodeURIComponent(orderId)}&is_deleted=eq.false&limit=1`);
  return rows[0] ?? null;
}

async function loadShaped(orderId: string): Promise<Record<string, any> | null> {
  const row = await loadRow(orderId);
  return row ? (await shapeOrders([row]))[0] : null;
}

// --- emails --------------------------------------------------------------------

/**
 * Send the email the order is owed, if order emails are on and one is due, and
 * record that it went. Never throws: the change it follows has already been
 * saved, and an email is not a reason to report that change as failed.
 */
async function sendDueEmail(orderId: string): Promise<boolean> {
  if (!orderEmailsEnabled()) return false;
  try {
    const row = await loadRow(orderId);
    if (!row || !emailDue(row) || !row.ship_email) return false;
    const [order] = await shapeOrders([row]);
    await sendStatusUpdateEmailDirect(order, orderId, String(row.status));
    await patchLiveOrder(orderId, {
      shipping_email_status: row.status, price_updated_email_pending: false, updated_at: new Date().toISOString(),
    });
    return true;
  } catch (err) {
    console.error(`[ORDER ADMIN] ${orderId}: status email failed:`, err instanceof Error ? err.message : err);
    return false;
  }
}

// --- operations ------------------------------------------------------------------

/**
 * Every live order, newest first.
 *
 * The product images and categories are read at the same time as the orders
 * rather than after them. With `compact`, each line's imageUrl and category
 * are sent once per product in `productInfo` instead of on every line (they
 * were about 40% of the reply); src/lib/orderAdmin.ts puts them back, so the
 * dashboard sees the same shape. Opt-in, so a tab still on an older build gets
 * the full shape it expects.
 */
async function opList(t: ReturnType<typeof stepTimer>, compact: boolean): Promise<Reply> {
  const [rows, products, placedBy] = await Promise.all([
    sbGet<OrderRow[]>(
      `web_orders?select=${encodeURIComponent(ADMIN_ORDER_SELECT)}&is_deleted=eq.false&order=created_at.desc&limit=${MAX_LIST}`),
    loadAllProductInfo(),
    loadPlacements(),
  ]);
  t.mark('db');
  // Who placed it, for an order taken by the sales team (salesDesk.ts).
  const orders = (await shapeOrders(rows, products)).map(o => (placedBy.has(o.id) ? { ...o, placedBy: placedBy.get(o.id) } : o));
  t.mark('shape');
  const truncated = rows.length >= MAX_LIST;
  if (!compact) return { status: 200, body: { ok: true, orders, truncated } };

  const productInfo: Record<string, { imageUrl: string; category: string }> = {};
  const slim = orders.map(o => ({
    ...o,
    items: (o.items as Array<{ product: Record<string, any>; quantity: number }>).map(line => {
      const { imageUrl, category, ...product } = line.product;
      productInfo[String(product.id)] = { imageUrl, category };
      return { ...line, product };
    }),
  }));
  return { status: 200, body: { ok: true, orders: slim, productInfo, truncated } };
}

async function opSince(after: number): Promise<Reply> {
  const rows = await sbGet<Array<{ id: string; order_number: string | null; total_amount: number | null; created_at: string }>>(
    `web_orders?select=id,order_number,total_amount,created_at&is_deleted=eq.false` +
    `&created_at=gt.${encodeURIComponent(new Date(after).toISOString())}&order=created_at.asc&limit=50`);
  return {
    status: 200,
    body: {
      ok: true,
      orders: rows.map(r => ({
        id: r.id, orderNumber: r.order_number ?? undefined, totalAmount: num(r.total_amount), createdAt: Date.parse(r.created_at) || 0,
      })),
    },
  };
}

async function opStatus(orderId: string, status: string, pointsAwarded: boolean, cancelReason?: string): Promise<Reply> {
  const row = await loadRow(orderId);
  if (!row) return { status: 404, body: { error: 'No such order.' } };

  // The reason first, so it is there when the "cancelled" WhatsApp message is
  // read. Its own write: until supabase_order_messages.sql adds the column this
  // fails, and cancelling must still work, just without a reason on record.
  let reasonSaved = false;
  if (status === 'cancelled' && cancelReason) {
    try {
      reasonSaved = await patchLiveOrder(orderId, { cancel_reason: cancelReason });
    } catch (err) {
      console.warn('[ORDER ADMIN] cancel reason not saved (has supabase_order_messages.sql been run?):', err instanceof Error ? err.message.slice(0, 200) : err);
    }
  }

  const now = new Date().toISOString();
  const fields: Record<string, unknown> = { status, updated_at: now };
  const changed = ['status'];

  // Only ever set, and only with its timestamp: web_orders_points_awarded_consistent
  // refuses one without the other. Points themselves are credited through
  // award-order-points, which sets this flag in the same statement; this covers
  // the orders that earn nothing (HoReCa, guests), which the dashboard marks done.
  if (pointsAwarded && row.points_awarded !== true) {
    fields.points_awarded = true;
    fields.points_awarded_at = now;
    changed.push('points_awarded');
  }

  if (!(await patchLiveOrder(orderId, fields))) return { status: 404, body: { error: 'No such order.' } };
  const emailSent = await sendDueEmail(orderId);
  if (reasonSaved) changed.push('cancel_reason');
  // These queue the customer's WhatsApp message (a database trigger decides
  // which, supabase_order_messages_website_status.sql); ask the ERP to send it now.
  if (MESSAGED_STATUSES.has(status) && row.status !== status) await notifyErpOfOrderChange(`${status} ${orderId}`);
  return { status: 200, body: { ok: true, order: await loadShaped(orderId), emailSent, changed } };
}

async function opLines(orderId: string, items: Array<{ product: Record<string, unknown>; quantity: number }>, queueRatesEmail: boolean): Promise<Reply> {
  const row = await loadRow(orderId);
  if (!row) return { status: 404, body: { error: 'No such order.' } };

  const total = totalFor(items, row);

  // Lines first: replaceOrderLines writes the new ones before removing the old,
  // so a failure part way leaves the order with lines, and the total is only
  // changed once the lines it describes are in.
  await replaceOrderLines(orderId, { items, createdAt: row.created_at });

  const fields: Record<string, unknown> = { total_amount: total, updated_at: new Date().toISOString() };
  if (queueRatesEmail) {
    fields.price_updated_email_pending = true;
    fields.shipping_email_status = null;
  }
  await patchLiveOrder(orderId, fields);
  return { status: 200, body: { ok: true, order: await loadShaped(orderId), totalAmount: total, changed: Object.keys(fields) } };
}

async function opRatesEmail(orderId: string): Promise<Reply> {
  const applied = await patchLiveOrder(orderId, {
    price_updated_email_pending: true, shipping_email_status: null, updated_at: new Date().toISOString(),
  });
  if (!applied) return { status: 404, body: { error: 'No such order.' } };
  const emailSent = await sendDueEmail(orderId);
  return { status: 200, body: { ok: true, order: await loadShaped(orderId), emailSent, emailsEnabled: orderEmailsEnabled() } };
}

async function opDelete(orderId: string, actor: string): Promise<Reply> {
  const order = await loadShaped(orderId);
  if (!order) return { status: 404, body: { error: 'No such order.' } };

  // Soft delete: hidden from the dashboard, the customer and the ERP's queue,
  // kept for the record. Firestore's delete was permanent; this is not.
  const now = new Date().toISOString();
  const applied = await patchLiveOrder(orderId, { is_deleted: true, deleted_on: now, deleted_by: actor, updated_at: now });
  if (!applied) return { status: 404, body: { error: 'No such order.' } };

  let emailSent = false;
  if (order.shippingDetails?.email) {
    try {
      await sendCancellationEmailDirect(order, orderId);
      emailSent = true;
    } catch (err) {
      console.error(`[ORDER ADMIN] ${orderId}: cancellation email failed:`, err instanceof Error ? err.message : err);
    }
  }
  return { status: 200, body: { ok: true, deleted: orderId, emailSent } };
}

// --- authorization ------------------------------------------------------------------

async function authorize(idToken: unknown): Promise<{ uid: string; role: string } | Reply> {
  const caller = await lookupCaller(String(idToken ?? ''));
  if (!caller.uid) {
    console.warn('[ORDER ADMIN] refused, not signed in:', caller.reason);
    return { status: 401, body: { error: 'Not signed in.' } };
  }
  let who: { role?: string; is_deleted?: boolean } | undefined;
  try {
    who = (await sbGet<Array<{ role: string; is_deleted: boolean }>>(
      `web_users?select=role,is_deleted&id=eq.${encodeURIComponent(caller.uid)}&limit=1`))[0];
  } catch (err) {
    console.error('[ORDER ADMIN] could not read the caller:', err instanceof Error ? err.message : err);
    return { status: 500, body: { error: 'Could not check your access. Please try again.' } };
  }
  if (!who || who.is_deleted || (who.role !== 'admin' && who.role !== 'horeca_admin')) {
    console.warn(JSON.stringify({ event: 'order_admin.denied', error_code: 'AUTHORIZATION_DENIED', actor_id: caller.uid, role: who?.role ?? null }));
    return { status: 403, body: { error: 'You do not have access to orders.' } };
  }
  return { uid: caller.uid, role: String(who.role) };
}

// --- entry point ----------------------------------------------------------------------

export async function handleOrderAdmin(rawBody: unknown): Promise<Reply> {
  if (!orderAdminConfigured()) {
    return { status: 503, body: { error: 'Orders are not configured on this server.' } };
  }
  const body = typeof rawBody === 'string'
    ? (() => { try { return JSON.parse(rawBody); } catch { return {}; } })()
    : ((rawBody ?? {}) as Record<string, any>);

  // Who first, then what: a caller who may not touch orders learns nothing
  // about what a valid request looks like.
  const t = stepTimer();
  const auth = await authorize(body.idToken);
  if ('status' in auth) return auth;
  t.mark('auth');

  const parsed = parseAdminRequest(body);
  if ('errors' in parsed) {
    return { status: 400, body: { error: 'The change was not valid.', code: 'USER_INPUT_ERROR', details: parsed.errors } };
  }

  try {
    let reply: Reply;
    switch (parsed.op) {
      case 'list': reply = { ...(await opList(t, parsed.compact === true)), timing: t.header() }; break;
      case 'since': reply = await opSince(parsed.after); break;
      case 'status': reply = await opStatus(parsed.orderId, parsed.status, parsed.pointsAwarded, parsed.cancelReason); break;
      case 'lines': reply = await opLines(parsed.orderId, parsed.items, parsed.queueRatesEmail); break;
      case 'ratesEmail': reply = await opRatesEmail(parsed.orderId); break;
      case 'delete': reply = await opDelete(parsed.orderId, auth.uid); break;
    }

    // Reads are not audited; every change is. Field names and the order id,
    // never values: no prices, addresses or emails in the log.
    if (parsed.op !== 'list' && parsed.op !== 'since') {
      console.log(JSON.stringify({
        event: `order_admin.${parsed.op}`,
        outcome: reply.status === 200 ? 'success' : 'rejected',
        actor_id: auth.uid, actor_role: auth.role,
        resource_type: 'order', resource_id: parsed.orderId,
        ...(parsed.op === 'status' ? { new_status: parsed.status } : {}),
        changed: reply.body.changed ?? undefined,
        email_sent: reply.body.emailSent ?? undefined,
      }));
    }
    return reply;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ event: `order_admin.${parsed.op}`, outcome: 'error', error_code: 'DATABASE_ERROR', actor_id: auth.uid, message: message.slice(0, 300) }));
    return { status: 500, body: { error: 'The order could not be saved. Please try again.', code: 'DATABASE_ERROR' } };
  }
}

export function registerOrderAdmin(app: Express): void {
  app.post('/api/orders/admin', async (req, res) => {
    const { status, body, timing } = await handleOrderAdmin(req.body);
    if (timing) res.setHeader('Server-Timing', timing);
    res.status(status).json(body);
  });
}
