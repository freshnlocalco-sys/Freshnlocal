/**
 * The Sales page's only way to see or place orders (SALES_DESK.md).
 *
 * POST /api/orders/sales, one operation per request:
 *
 *   orders    website orders, newest first, searchable; read only
 *   customer  the retail customer(s) on one full phone number
 *   quote     price a basket, without saving anything
 *   place     place that basket as an order for a customer
 *
 * WHO MAY CALL
 *
 * A live web_users row with role `sales` (or `admin`, who can do all of this
 * already). The role is read from the database, never from the request. Sales
 * people are refused everywhere else: orderAdmin.ts, catalogueWrite.ts,
 * accountServer.ts and the rest each name the roles they accept, and `sales`
 * is not among them.
 *
 * WHAT IT TRUSTS
 *
 * Which products, sizes and quantities, which customer, and which address. The
 * prices, the total, the free gift and the delivery rules are worked out here
 * from the database. This is stricter than the shop's own checkout
 * (orderCreate.ts), which still takes prices from the browser: here the person
 * typing is not the person paying. The total the sales person was shown comes
 * back as `expectedTotal`, and an order that would now cost something else is
 * refused rather than quietly changed.
 *
 * NEVER TWICE
 *
 * Each order carries a request key made by the page. The key is claimed in
 * web_order_placements, with the order id already chosen, before the order is
 * written. A repeat of a finished request gets the first order back; a repeat
 * of a failed one finishes the same order instead of starting another.
 *
 * Environment: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, server-side only.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Express } from 'express';
import { lookupCaller } from './firebaseAuth.js';
import { mirrorOrderToSupabase } from './erpMirror.js';
import { notifyErpOfNewOrder } from './erpNotify.js';
import { orderEmailsEnabled } from './emailTriggers.js';
import { isDuplicateNumber, newOrderId, newOrderNumber, notifyOrderPlaced } from './orderCreate.js';
import { ORDER_SELECT, shapeOrders, type OrderRow } from './orderHistory.js';
import { loadPlacements } from './orderPlacements.js';
import { normalisePhone } from './phoneRules.js';
import { isPincodeServiceable } from './src/lib/deliveryZones.js';
import { getUnitQuantityConfig } from './src/lib/horecaUtils.js';

type Reply = { status: number; body: Record<string, any> };

const SUPABASE_URL = () => (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const configured = (): boolean => !!SUPABASE_URL() && !!SERVICE_KEY();

async function sb<T>(path: string, init: { method?: string; prefer?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${SUPABASE_URL()}/rest/v1/${path}`, {
    method: init.method ?? 'GET',
    headers: {
      apikey: SERVICE_KEY(), Authorization: `Bearer ${SERVICE_KEY()}`, 'Content-Type': 'application/json',
      ...(init.prefer ? { Prefer: init.prefer } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${init.method ?? 'GET'} ${path.split('?')[0]} -> ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}
const enc = encodeURIComponent;

/** How many live rows match, without reading them. */
async function sbCount(path: string): Promise<number> {
  const res = await fetch(`${SUPABASE_URL()}/rest/v1/${path}&limit=1`, {
    headers: { apikey: SERVICE_KEY(), Authorization: `Bearer ${SERVICE_KEY()}`, Prefer: 'count=exact' },
  });
  const n = Number(res.headers.get('content-range')?.split('/')[1]);
  if (!res.ok || !Number.isFinite(n)) throw new Error(`Supabase count ${path.split('?')[0]} -> ${res.status}`);
  return n;
}

/** A refusal the page can show as it is. */
class Refusal extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}
const invalid = (message: string) => new Refusal(400, 'USER_INPUT_ERROR', message);
const rule = (message: string, code = 'BUSINESS_RULE_REJECTION', extra = {}) => new Refusal(409, code, message, extra);

// --- the rules the shop's checkout applies (Cart.tsx) ----------------------------

export const SALES_ROLES = ['sales', 'admin'];
export const MIN_DELIVERY_TOTAL = 1000;
/** Word for word what checkout writes: the dashboard and the ERP read "Store Pickup" from it. */
export const PICKUP_ADDRESS = 'Gr Floor Hall, Reva Dham Apartment, Uma Bhawan Crossroad, Opp. Ashirwad Palace, Bhatar, Surat, Gujarat (Store Pickup)';
const PAGE = 50;
const MAX_BASKET = 100;
/** How long a claimed request is left alone before a repeat may take it over. */
const CLAIM_MS = 60_000;

const paise = (n: number) => Math.round(n * 100) / 100;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Free text, trimmed and on one line; refuses anything too long. */
function line(v: unknown, label: string, max: number, required = false): string {
  if (v != null && typeof v !== 'string') throw invalid(`${label} is not valid.`);
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (required && !s) throw invalid(`Please enter the ${label.toLowerCase()}.`);
  if (s.length > max) throw invalid(`${label} is too long.`);
  return s;
}

// --- the basket ------------------------------------------------------------------------

interface BasketItem { productId: string; unit: string; quantity: number }

export function parseBasket(raw: unknown): BasketItem[] {
  if (!Array.isArray(raw) || raw.length === 0) throw invalid('Add at least one product.');
  if (raw.length > MAX_BASKET) throw invalid(`An order can have at most ${MAX_BASKET} products.`);
  const seen = new Set<string>();
  return raw.map((r: any) => {
    const productId = String(r?.productId ?? '');
    const unit = typeof r?.unit === 'string' ? r.unit.trim() : '';
    const quantity = r?.quantity;
    if (!/^[A-Za-z0-9_]{1,64}$/.test(productId) || unit.length > 50) throw invalid('A product in the order is not valid.');
    if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity > 1000) throw invalid('A quantity is not valid.');
    const { initialQty, step } = getUnitQuantityConfig(unit);
    if (quantity < initialQty || !Number.isInteger(quantity / step)) {
      throw invalid(`Quantity must be at least ${initialQty}, in steps of ${step}.`);
    }
    const key = `${productId}|${unit}`;
    if (seen.has(key)) throw invalid('The same product is in the order twice.');
    seen.add(key);
    return { productId, unit, quantity };
  });
}

interface PriceRow {
  id: string; name: string; unit: string | null; price: number | null; image_url: string | null;
  in_stock: boolean | null; is_deactivated: boolean | null; has_own_variants: boolean | null;
  web_product_variants: Array<{ unit: string | null; price: number | null; position: number | null }> | null;
}

/** The size asked for, exactly as the shop lists them: the product's own first, then its variants. */
function priceOf(p: PriceRow, unit: string): number | null {
  const options = [
    { unit: p.unit, price: p.price },
    ...(p.has_own_variants ? [...(p.web_product_variants ?? [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0)) : []),
  ];
  const hit = options.find(o => String(o.unit ?? '').trim() === unit);
  return hit ? Number(hit.price) || 0 : null;
}

interface Gift { id: string; name: string; unit: string; imageUrl: string; originalPrice: number; productId?: string }
interface Quote {
  items: Array<{ product: Record<string, any>; quantity: number }>;
  gifts: { options: Gift[]; choose: number; chosen: string[] };
  total: number;
}

const imageOk = (u: unknown): u is string => typeof u === 'string' && u.startsWith('http') && u.length < 500;

async function priceBasket(basket: BasketItem[], method: 'delivery' | 'pickup', giftIds: string[]): Promise<Quote> {
  const ids = [...new Set(basket.map(b => b.productId))];
  const [rows, promo] = await Promise.all([
    sb<PriceRow[]>(
      `web_products?select=${enc('id,name,unit,price,image_url,in_stock,is_deactivated,has_own_variants,web_product_variants(unit,price,position)')}` +
      `&id=in.(${ids.map(i => `"${i}"`).join(',')})&is_deleted=eq.false&web_product_variants.is_deleted=eq.false`),
    sb<Array<{ value: any }>>('web_settings?select=value&key=eq.promotions&limit=1'),
  ]);
  const byId = new Map(rows.map(r => [r.id, r]));

  let total = 0;
  const items: Quote['items'] = basket.map(b => {
    const p = byId.get(b.productId);
    const price = p && p.is_deactivated !== true ? priceOf(p, b.unit) : null;
    if (!p || price === null) throw rule(`${p?.name ?? 'A product'}${b.unit ? ` (${b.unit})` : ''} is no longer sold. Remove it to continue.`, 'PRODUCT_UNAVAILABLE');
    if (p.in_stock === false) throw rule(`${p.name} is out of stock. Remove it to continue.`, 'PRODUCT_UNAVAILABLE');
    if (price <= 0) throw rule(`${p.name} has no price on the website, so it cannot be ordered here.`, 'PRODUCT_UNAVAILABLE');
    const packs = b.quantity / getUnitQuantityConfig(b.unit).initialQty;
    total += price * packs;
    return {
      product: {
        // The cart's own key (ProductCard.tsx). The ERP's mappings are found by it.
        id: b.unit ? `${p.id}-${b.unit}` : p.id,
        name: p.name.slice(0, 100), price, unit: p.unit === null && !b.unit ? undefined : b.unit,
        ...(imageOk(p.image_url) ? { imageUrl: p.image_url } : {}),
      },
      quantity: b.quantity,
    };
  });
  total = paise(total);

  // The free gift, by checkout's rule (Cart.tsx isOfferEligible / awardedGifts).
  const offer = promo[0]?.value;
  let options: Gift[] = [];
  if (offer?.enabled) {
    const where = offer.deliveryMethodRequired ?? 'delivery';
    if (total >= (Number(offer.minOrderAmount) || 1000) && (where === 'any' || where === method)) {
      const list: any[] = Array.isArray(offer.giftItems) && offer.giftItems.length ? offer.giftItems
        : offer.giftItemName ? [{ id: offer.giftProductId || 'legacy-gift-item', productId: offer.giftProductId, name: offer.giftItemName, unit: offer.giftItemUnit, imageUrl: offer.giftItemImageUrl, originalPrice: offer.giftItemOriginalPrice }]
        : [];
      options = list.map((g, i) => ({
        id: String(g.id ?? i), name: String(g.name ?? ''), unit: g.unit || '1 Pc', imageUrl: g.imageUrl || '',
        originalPrice: Number(g.originalPrice) || 0, ...(g.productId ? { productId: String(g.productId) } : {}),
      }));
    }
  }
  const choose = offer?.rewardType === 'all' ? options.length : Math.min(options.length, Math.max(1, Number(offer?.maxChoices) || 1));
  const picked = options.filter(g => giftIds.includes(g.id)).slice(0, choose);
  const chosen = (offer?.rewardType === 'all' ? options : picked.length ? picked : options.slice(0, choose)).map(g => g.id);
  return { items, gifts: { options, choose, chosen }, total };
}

const parseMethod = (v: unknown): 'delivery' | 'pickup' => {
  if (v !== 'delivery' && v !== 'pickup') throw invalid('Choose delivery or store pickup.');
  return v;
};
const parseGiftIds = (v: unknown): string[] => (Array.isArray(v) ? v.slice(0, 50).map(String) : []);

/** Why this basket cannot be placed yet, or null. */
const minimumProblem = (total: number, method: string): string | null =>
  method === 'delivery' && total < MIN_DELIVERY_TOTAL
    ? `Delivery needs an order of at least ₹${MIN_DELIVERY_TOTAL}. Add ₹${paise(MIN_DELIVERY_TOTAL - total)} more, or choose store pickup.` : null;

async function opQuote(body: Record<string, any>): Promise<Reply> {
  const method = parseMethod(body.method);
  const q = await priceBasket(parseBasket(body.items), method, parseGiftIds(body.giftIds));
  return { status: 200, body: { ok: true, ...q, problem: minimumProblem(q.total, method) } };
}

// --- customers ---------------------------------------------------------------------------

interface CustomerRow { id: string; display_name: string | null; phone: string | null; role: string; email: string | null }
interface AddressRow {
  id: string; label: string; name: string | null; phone: string | null; line1: string; line2: string;
  landmark: string | null; city: string; state: string; pincode: string; is_default: boolean;
}

/**
 * Every live account on one phone number. Phones were typed by hand for years
 * ("+91 98765-43210"), so the database is asked for the ten digits in order
 * with anything between them, and normalisePhone decides.
 */
async function accountsOnPhone(phone: string): Promise<CustomerRow[]> {
  const rows = await sb<CustomerRow[]>(
    `web_users?select=id,display_name,phone,role,email&is_deleted=eq.false&phone=ilike.*${phone.split('').join('*')}*&limit=200`);
  return rows.filter(r => normalisePhone(r.phone) === phone);
}

function refuseIfNotRetail(accounts: CustomerRow[]): void {
  if (accounts.some(a => a.role === 'horeca')) throw rule('This number belongs to a hotel (HoReCa) account. Hotel orders have their own rates and cannot be placed here.');
  if (accounts.some(a => a.role !== 'customer')) throw rule('This number belongs to a staff account, not a customer.');
}

function parsePhone(v: unknown): string {
  const phone = typeof v === 'string' ? normalisePhone(v) : null;
  if (!phone) throw invalid('Enter the customer’s full 10-digit mobile number.');
  return phone;
}

const publicAddress = (a: AddressRow) => ({
  id: a.id, label: a.label, phone: a.phone ?? undefined, line1: a.line1, line2: a.line2, landmark: a.landmark ?? undefined,
  city: a.city, state: a.state, pincode: a.pincode, isDefault: a.is_default, serviceable: isPincodeServiceable(a.pincode),
});

async function opCustomer(body: Record<string, any>): Promise<Reply> {
  const phone = parsePhone(body.phone);
  const accounts = await accountsOnPhone(phone);
  refuseIfNotRetail(accounts);
  const addresses = accounts.length ? await sb<Array<AddressRow & { user_id: string }>>(
    `web_addresses?select=*&user_id=in.(${accounts.map(a => `"${a.id}"`).join(',')})&is_deleted=eq.false&order=created_at.asc`) : [];
  return {
    status: 200,
    body: {
      ok: true, phone,
      // Name and addresses only: no email, no points, no order history.
      customers: accounts.map(a => ({
        id: a.id, name: a.display_name ?? '',
        addresses: addresses.filter(x => x.user_id === a.id).map(publicAddress),
      })),
    },
  };
}

// --- orders, read only -----------------------------------------------------------------------

/** A search a person typed, with everything that means something to PostgREST removed. */
export const cleanSearch = (v: unknown): string =>
  String(v ?? '').replace(/[^\p{L}\p{M}\p{N} +-]/gu, ' ').replace(/ +/g, ' ').trim().slice(0, 60);

const ORDER_STATUSES = ['pending', 'confirmed', 'shipped', 'delivered', 'ready', 'takeaway', 'cancelled'];

/** A moment in milliseconds, or null when not given. */
function moment(v: unknown): string | null {
  if (v == null) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > 8.64e15) throw invalid('That date is not valid.');
  return new Date(v).toISOString();
}

async function opOrders(body: Record<string, any>): Promise<Reply> {
  const q = cleanSearch(body.search);
  const before = moment(body.before);
  const from = moment(body.from);
  const to = moment(body.to);
  const status = body.status ?? null;
  if (status !== null && !ORDER_STATUSES.includes(status)) throw invalid('That status is not valid.');
  const type = body.type ?? null;
  if (type !== null && type !== 'hotel' && type !== 'retail') throw invalid('That customer type is not valid.');

  const phone = normalisePhone(q);
  const words = q
    ? [`order_number.ilike.*${q}*`, `ship_name.ilike.*${q}*`, `ship_phone.ilike.*${phone ? phone.split('').join('*') : q}*`]
    : [];
  const match = 'is_deleted=eq.false' +
    (words.length ? `&or=${enc(`(${words.join(',')})`)}` : '') +
    (type ? `&is_horeca=eq.${type === 'hotel'}` : '') +
    (from ? `&created_at=gte.${enc(from)}` : '') +
    (to ? `&created_at=lt.${enc(to)}` : '');
  const count = (s: string | null) => (status && s && s !== status ? 0
    : sbCount(`web_orders?select=id&${match}${s ?? status ? `&status=eq.${s ?? status}` : ''}`));
  const [rows, total, pending, delivered] = await Promise.all([
    sb<OrderRow[]>(
      `web_orders?select=${enc(ORDER_SELECT)}&${match}` +
      (status ? `&status=eq.${status}` : '') +
      (before ? `&created_at=lt.${enc(before)}` : '') +
      `&order=created_at.desc&limit=${PAGE + 1}`),
    // The totals cover every match, so they are worked out once, not per page.
    ...(before ? [] : [count(null), count('pending'), count('delivered')]),
  ]);
  const page = rows.slice(0, PAGE);
  const [shaped, placements] = await Promise.all([shapeOrders(page), loadPlacements(page.map(r => r.id))]);
  return {
    status: 200,
    body: {
      ok: true, hasMore: rows.length > PAGE,
      ...(before ? {} : { totals: { total, pending, delivered } }),
      orders: shaped.map(o => ({
        id: o.id, orderNumber: o.orderNumber, status: o.status, createdAt: o.createdAt,
        totalAmount: o.totalAmount, discount: o.discount, isHoreca: o.isHoreca,
        paymentMethod: o.paymentMethod, deliveryMethod: o.deliveryMethod,
        name: o.shippingDetails.name, phone: o.shippingDetails.phone, address: o.shippingDetails.address,
        items: o.items.map((i: any) => ({ name: i.product.name, unit: i.product.unit, price: i.product.price, quantity: i.quantity, imageUrl: i.product.imageUrl || undefined })),
        placedBy: placements.get(o.id),
      })),
    },
  };
}

// --- placing an order ----------------------------------------------------------------------------

interface Claim { request_key: string; order_id: string; order_number: string | null; placed_by: string; request_hash: string; state: string; updated_at: string }

type Customer = { id: string } | { phone: string; name: string };
type Address = { id: string } | { label: string; line1: string; line2: string; landmark: string; pincode: string } | null;

function parsePlace(body: Record<string, any>) {
  const requestKey = String(body.requestKey ?? '').toLowerCase();
  if (!UUID_RE.test(requestKey)) throw invalid('This order could not be read. Refresh the page and try again.');
  const method = parseMethod(body.method);
  const items = parseBasket(body.items);
  const giftIds = parseGiftIds(body.giftIds).sort();
  if (typeof body.expectedTotal !== 'number' || !Number.isFinite(body.expectedTotal)) throw invalid('Review the total before placing the order.');

  const phone = parsePhone(body.phone);
  const name = line(body.name, 'Customer name', 50, true);
  if (name.length < 2) throw invalid('Please enter the customer name.');
  const customerId = body.customerId == null ? null : String(body.customerId);
  if (customerId !== null && !ID_RE.test(customerId)) throw invalid('That customer is not valid.');
  const customer: Customer = customerId !== null ? { id: customerId } : { phone, name };

  let address: Address = null;
  if (method === 'delivery') {
    const a = body.address;
    if (!a || typeof a !== 'object') throw invalid('Choose or enter a delivery address.');
    if (a.id != null) {
      if (!ID_RE.test(String(a.id))) throw invalid('That address is not valid.');
      address = { id: String(a.id) };
    } else {
      const pincode = line(a.pincode, 'Pincode', 6, true);
      if (!/^\d{6}$/.test(pincode)) throw invalid('Pincode must be 6 digits.');
      address = {
        label: line(a.label, 'Address label', 30) || 'Home', line1: line(a.line1, 'House / building', 150, true),
        line2: line(a.line2, 'Area / street', 150, true), landmark: line(a.landmark, 'Landmark', 100), pincode,
      };
    }
  }
  const hash = createHash('sha256').update(JSON.stringify({ customer, phone, name, method, items, giftIds, address })).digest('hex');
  return { requestKey, method, items, giftIds, expectedTotal: body.expectedTotal as number, phone, name, customer, address, hash };
}

const claimPath = (key: string) => `web_order_placements?request_key=eq.${enc(key)}`;

/** The order a claim stands for, once it is whole: a live row with at least one line. */
async function finishedOrder(orderId: string): Promise<{ order_number: string | null; total_amount: number } | null> {
  const row = (await sb<Array<{ order_number: string | null; total_amount: number; web_order_items: unknown[] }>>(
    `web_orders?select=order_number,total_amount,web_order_items(id)&id=eq.${enc(orderId)}&limit=1`))[0];
  return row?.web_order_items?.length ? row : null;
}

/** This request's claim: a finished order to hand back, or the order id to write. */
async function claim(p: ReturnType<typeof parsePlace>, actor: Actor): Promise<{ replay: Reply } | { orderId: string }> {
  const now = new Date().toISOString();
  const orderId = newOrderId();
  const inserted = await sb<Claim[]>('web_order_placements?on_conflict=request_key', {
    method: 'POST', prefer: 'resolution=ignore-duplicates,return=representation',
    body: { request_key: p.requestKey, order_id: orderId, placed_by: actor.uid, placed_by_name: actor.name, request_hash: p.hash, state: 'pending', created_at: now, updated_at: now },
  });
  if (inserted?.length) return { orderId };

  const c = (await sb<Claim[]>(`${claimPath(p.requestKey)}&limit=1`))[0];
  if (!c || c.placed_by !== actor.uid) throw rule('This order could not be placed. Refresh the page and start again.');
  const done = await finishedOrder(c.order_id);
  if (done) {
    if (c.request_hash !== p.hash) {
      throw rule(`This order was already placed as ${done.order_number}, before your last change. Check it under Orders.`, 'ALREADY_PLACED', { orderNumber: done.order_number });
    }
    return { replay: { status: 200, body: { ok: true, id: c.order_id, orderNumber: done.order_number, total: Number(done.total_amount), repeated: true } } };
  }
  if (c.state === 'pending' && Date.now() - Date.parse(c.updated_at) < CLAIM_MS) {
    throw rule('This order is still being saved. Wait a minute, then check Orders before trying again.', 'IN_PROGRESS');
  }
  // Take over a failed or abandoned attempt. Matching the time we read means
  // two repeats arriving together cannot both win.
  const taken = await sb<Claim[]>(`${claimPath(p.requestKey)}&updated_at=eq.${enc(c.updated_at)}`, {
    method: 'PATCH', prefer: 'return=representation', body: { state: 'pending', request_hash: p.hash, updated_at: now },
  });
  if (!taken?.length) throw rule('This order is still being saved. Wait a minute, then check Orders before trying again.', 'IN_PROGRESS');
  return { orderId: c.order_id };
}

const setClaim = (key: string, fields: Record<string, unknown>) => sb(claimPath(key), {
  method: 'PATCH', prefer: 'return=minimal', body: { ...fields, updated_at: new Date().toISOString() },
});

/** The customer this order is for, checked. Null when one still has to be created. */
async function findCustomer(p: ReturnType<typeof parsePlace>): Promise<CustomerRow | null> {
  const accounts = await accountsOnPhone(p.phone);
  refuseIfNotRetail(accounts);
  if ('id' in p.customer) {
    // By the number AND the id: an id alone would let any account be named.
    const id = p.customer.id;
    const hit = accounts.find(a => a.id === id);
    if (!hit) throw rule('That customer could not be found on this number. Search again.');
    return hit;
  }
  if (accounts.length > 1) throw rule('This number has more than one account. Search again and choose one.');
  // Added since the search, or by an earlier attempt at this same order.
  return accounts[0] ?? null;
}

const fullAddress = (a: { line1: string; line2: string; landmark?: string | null; city: string; state: string; pincode: string }) =>
  [a.line1, a.line2, a.landmark ? `Landmark: ${a.landmark}` : '', a.city, a.state, a.pincode ? `PIN: ${a.pincode}` : ''].filter(Boolean).join(', ');

async function opPlace(body: Record<string, any>, actor: Actor): Promise<Reply> {
  const p = parsePlace(body);

  // Everything that can refuse the order comes before anything is written,
  // except for a repeat of an order that already exists, which must get that
  // order back even if a price has moved since.
  const earlier = (await sb<Claim[]>(`${claimPath(p.requestKey)}&limit=1`))[0];
  if (earlier && await finishedOrder(earlier.order_id)) {
    const c = await claim(p, actor);
    if ('replay' in c) return c.replay;
  }

  let customer = await findCustomer(p);
  const quote = await priceBasket(p.items, p.method, p.giftIds);
  const problem = minimumProblem(quote.total, p.method);
  if (problem) throw rule(problem);
  if (Math.abs(quote.total - p.expectedTotal) >= 0.01) {
    throw rule(`The price has changed: the total is now ₹${quote.total}. Check the order again.`, 'PRICE_CHANGED', { total: quote.total });
  }

  let saved: AddressRow | null = null;
  if (p.address && 'id' in p.address) {
    saved = customer ? (await sb<AddressRow[]>(
      `web_addresses?select=*&id=eq.${enc(p.address.id)}&user_id=eq.${enc(customer.id)}&is_deleted=eq.false&limit=1`))[0] ?? null : null;
    if (!saved) throw rule('That address is no longer on this customer’s account. Choose another.');
  }
  const pincode = saved ? saved.pincode : p.address && 'pincode' in p.address ? p.address.pincode : null;
  if (p.method === 'delivery' && !isPincodeServiceable(pincode)) {
    throw rule(`We do not deliver to pincode ${pincode}. Choose another address or store pickup.`);
  }

  const claimed = await claim(p, actor);
  if ('replay' in claimed) return claimed.replay;
  const { orderId } = claimed;

  let orderNumber = '';
  let toWrite: Record<string, any>;
  try {
    if (!customer) {
      // Left unlinked: when this person first signs in with a WhatsApp code,
      // registration finds the row by its phone and this order is in their
      // history (customerRegistration.ts).
      const row = { id: randomUUID(), display_name: p.name, phone: p.phone, role: 'customer', email: null };
      await sb('web_users', { method: 'POST', prefer: 'return=minimal', body: { ...row, points: 0, created_at: new Date().toISOString() } });
      customer = row;
    }

    let shipPhone = p.phone;
    let shipAddress = PICKUP_ADDRESS;
    if (saved) {
      shipAddress = fullAddress(saved);
      shipPhone = saved.phone || p.phone;
    } else if (p.address && 'line1' in p.address) {
      const a = { ...p.address, landmark: p.address.landmark || null, city: 'Surat', state: 'Gujarat' };
      shipAddress = fullAddress(a);
      const hasAny = (await sb<unknown[]>(`web_addresses?select=id&user_id=eq.${enc(customer.id)}&is_deleted=eq.false&limit=1`)).length > 0;
      // Its id comes from the request key, so finishing a failed attempt does
      // not save the address twice.
      await sb('web_addresses?on_conflict=id', {
        method: 'POST', prefer: 'resolution=ignore-duplicates,return=minimal',
        body: { id: `sales_${p.requestKey}`, user_id: customer.id, name: p.name, phone: p.phone, ...a, is_default: !hasAny },
      });
    }

    const awarded = quote.gifts.options.filter(g => quote.gifts.chosen.includes(g.id));
    const giftNotes = awarded.map(g => ({ name: g.name, unit: g.unit, originalPrice: g.originalPrice }));
    const at = Date.now();
    toWrite = {
      userId: customer.id, uid: customer.id, customerType: 'customer', isHoreca: false,
      items: [
        ...quote.items,
        ...awarded.map(g => ({ product: { id: g.productId || `promo-free-gift-${g.id}`, name: `[FREE PROMO GIFT] ${g.name}`, price: 0, unit: g.unit, imageUrl: g.imageUrl }, quantity: 1 })),
      ],
      freeGiftsAwarded: giftNotes, freeGiftAwarded: giftNotes[0] ?? null,
      totalAmount: quote.total, discount: 0,
      pointsEarned: Math.floor(quote.total / 100) * 2, pointsRedeemed: 0, pointsAwarded: false,
      status: 'pending', paymentMethod: 'COD', deliveryMethod: p.method,
      shippingDetails: { name: p.name, email: customer.email ?? undefined, phone: shipPhone.slice(0, 20), address: shipAddress.slice(0, 500) },
      createdAt: at, updatedAt: at,
    };

    for (let attempt = 1; ; attempt++) {
      orderNumber = newOrderNumber();
      try {
        await mirrorOrderToSupabase(orderId, { ...toWrite, orderNumber }, null);
        break;
      } catch (err) {
        if (!isDuplicateNumber(err) || attempt >= 5) throw err;
      }
    }
  } catch (err) {
    // The claim keeps the order id, so pressing the button again finishes this
    // order rather than making a second one.
    await setClaim(p.requestKey, { state: 'failed' }).catch(() => {});
    throw err;
  }

  // The order exists from here on. Nothing below may turn it into a failure.
  await Promise.all([
    setClaim(p.requestKey, { state: 'done', order_number: orderNumber }).catch(err =>
      console.error(`[SALES] ${orderNumber}: could not close its placement record:`, err instanceof Error ? err.message : err)),
    orderEmailsEnabled()
      ? notifyOrderPlaced(orderId, toWrite.userId, { ...toWrite, orderNumber }).catch(err =>
          console.error(`[SALES] ${orderNumber}: emails threw:`, err instanceof Error ? err.message : err))
      : Promise.resolve(),
    notifyErpOfNewOrder(orderNumber),
  ]);
  return { status: 200, body: { ok: true, id: orderId, orderNumber, total: quote.total } };
}

// --- who is calling ----------------------------------------------------------------------------------

interface Actor { uid: string; role: string; name: string | null }

async function authorize(idToken: unknown): Promise<Actor> {
  const caller = await lookupCaller(String(idToken ?? ''));
  if (!caller.uid) {
    if (caller.transient) throw new Refusal(503, 'DEPENDENCY_ERROR', 'Could not check your sign-in just now. Please try again.');
    throw new Refusal(401, 'AUTHENTICATION_FAILURE', 'You are signed out. Sign in again and retry.');
  }
  const who = (await sb<Array<{ role: string; display_name: string | null }>>(
    `web_users?select=role,display_name&id=eq.${enc(caller.uid)}&is_deleted=eq.false&limit=1`))[0];
  if (!who || !SALES_ROLES.includes(who.role)) {
    console.warn(JSON.stringify({ event: 'sales.denied', error_code: 'AUTHORIZATION_DENIED', actor_id: caller.uid, role: who?.role ?? null }));
    throw new Refusal(403, 'AUTHORIZATION_DENIED', 'You do not have access to the sales page.');
  }
  return { uid: caller.uid, role: who.role, name: who.display_name };
}

export async function handleSales(rawBody: unknown): Promise<Reply> {
  if (!configured()) return { status: 503, body: { error: 'Sales orders are not configured on this server.' } };
  const body = typeof rawBody === 'string'
    ? (() => { try { return JSON.parse(rawBody) ?? {}; } catch { return {}; } })()
    : ((rawBody ?? {}) as Record<string, any>);
  const op = String(body.op ?? '');
  let actor: Actor | null = null;
  // Ids and outcomes only: no names, phones, addresses or prices in the log.
  const audit = (outcome: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({
    event: `sales.${op}`, outcome, actor_id: actor?.uid, actor_role: actor?.role, ...extra,
  }));
  try {
    actor = await authorize(body.idToken);
    let reply: Reply;
    switch (op) {
      case 'orders': reply = await opOrders(body); break;
      case 'customer': reply = await opCustomer(body); break;
      case 'quote': return await opQuote(body);
      case 'place': reply = await opPlace(body, actor); break;
      default: throw invalid('Unknown request.');
    }
    // Looking up a person is recorded too, not only placing an order.
    audit('success', op === 'place' ? { resource_type: 'order', resource_id: reply.body.id, repeated: reply.body.repeated === true }
      : op === 'customer' ? { found: reply.body.customers.length } : { count: reply.body.orders.length });
    return reply;
  } catch (err) {
    if (err instanceof Refusal) {
      if (actor) audit('rejected', { error_code: err.code });
      return { status: err.status, body: { error: err.message, code: err.code, ...err.extra } };
    }
    const reference = randomUUID().slice(0, 8);
    console.error(JSON.stringify({
      event: 'sales.error', op: op.slice(0, 20), error_code: 'DATABASE_ERROR', reference, actor_id: actor?.uid,
      message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
    }));
    return {
      status: 500,
      body: {
        error: op === 'place'
          ? `The order could not be saved. Press Place order again; it will not be placed twice. (Ref ${reference})`
          : `Something went wrong. Please try again. (Ref ${reference})`,
        code: 'DATABASE_ERROR',
      },
    };
  }
}

export function registerSales(app: Express): void {
  app.post('/api/orders/sales', async (req, res) => {
    const { status, body } = await handleSales(req.body);
    res.status(status).json(body);
  });
}
