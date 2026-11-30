/**
 * HoReCa remembered rates, in Supabase (Stage 4 of removing Firebase,
 * STAGE4_HORECA_RECIPES.md).
 *
 * A "remembered rate" is the price a hotel or restaurant customer agreed for a
 * product in a pack size. Firestore kept them in `horecaPrices`, written from
 * the browser. They live in `web_horeca_prices` now, one live row per
 * (customer, product, pack size); a unique index holds that.
 *
 * Two routes, both thin wrappers over the handlers here:
 *
 *   POST /api/account/horeca-prices   the caller's OWN rates (any signed-in user)
 *   POST /api/admin/horeca-price      staff save a rate for a customer
 *
 * WHY THROUGH THE SERVER
 *
 * Staff and some customers still sign in with Firebase, and Supabase's row
 * rules cannot see a Firebase sign-in. The server resolves either kind of
 * token to a web_users id (lookupCaller) and reads or writes with the service
 * role key. A customer can only ever read their own rows: there is no
 * parameter that says whose.
 *
 * THE SHAPE GOING BACK
 *
 * The shop's price lookup (src/lib/horecaUtils.ts) was written against the
 * Firestore documents: `productId` as `<product id>-<pack size>` in lower case,
 * plus `productName`, `price`, `unit` and `basePrice`. The read returns rows in
 * exactly that shape so the lookup does not change. The product name comes
 * from web_products, as the Firestore document carried its own copy.
 */

import type { Express } from 'express';
import { lookupCaller } from './firebaseAuth.js';
import { parseUnitScale } from './src/lib/horecaUtils.js';

type Reply = { status: number; body: Record<string, any> };

const SUPABASE_URL = () => (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';
export const horecaPricesConfigured = (): boolean => !!SUPABASE_URL() && !!SERVICE_KEY();

const H = (prefer?: string) => ({
  apikey: SERVICE_KEY(),
  Authorization: `Bearer ${SERVICE_KEY()}`,
  'Content-Type': 'application/json',
  ...(prefer ? { Prefer: prefer } : {}),
});

async function sb(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${SUPABASE_URL()}/rest/v1/${path}`, { ...init, headers: { ...H(), ...(init.headers as Record<string, string> ?? {}) } });
}
async function sbJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await sb(path, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Supabase ${init.method ?? 'GET'} ${path.split('?')[0]} -> ${res.status} ${body.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

const parseBody = (raw: unknown): Record<string, any> => typeof raw === 'string'
  ? (() => { try { return JSON.parse(raw); } catch { return {}; } })()
  : ((raw ?? {}) as Record<string, any>);

/** Pack sizes compare the way the unique index compares them: no spaces, any case. */
export const normUnit = (u: string | null | undefined): string => String(u ?? '').replace(/\s+/g, '').toLowerCase();

// --- reading -------------------------------------------------------------------------

interface RateRow {
  id: string; web_product_id: string; unit_label: string | null; price: number;
  unit: string | null; base_price: number | null; updated_at: string | null;
  web_products: { name: string | null } | null;
}

/** One Supabase row in the Firestore document's shape. Exported for tests. */
export function rowToRateDoc(r: RateRow): Record<string, unknown> {
  const pid = r.unit_label ? `${r.web_product_id}-${r.unit_label}` : r.web_product_id;
  return {
    productId: pid.toLowerCase(),
    productName: r.web_products?.name ?? '',
    price: Number(r.price),
    unit: r.unit ?? r.unit_label ?? '',
    ...(r.base_price != null ? { basePrice: Number(r.base_price) } : {}),
    updatedAt: r.updated_at ? Date.parse(r.updated_at) || 0 : 0,
  };
}

export async function handleMyHorecaPrices(rawBody: unknown): Promise<Reply> {
  if (!horecaPricesConfigured()) return { status: 503, body: { error: 'Not configured on this server.' } };
  const body = parseBody(rawBody);
  const caller = await lookupCaller(String(body.idToken ?? ''));
  if (!caller.uid) return { status: 401, body: { error: 'Not signed in.' } };

  try {
    const rows = await sbJson<RateRow[]>(
      `web_horeca_prices?select=id,web_product_id,unit_label,price,unit,base_price,updated_at,web_products(name)` +
      `&user_id=eq.${encodeURIComponent(caller.uid)}&is_deleted=eq.false&limit=5000`);
    return { status: 200, body: { ok: true, rates: rows.map(rowToRateDoc) } };
  } catch (err) {
    console.error('[HORECA PRICES] read failed:', err instanceof Error ? err.message : err);
    return { status: 500, body: { error: 'Could not load your rates.', code: 'DATABASE_ERROR' } };
  }
}

// --- writing -------------------------------------------------------------------------

export interface SaveRequest {
  customerId: string;
  productId: string;     // the product id, or `<product id>-<pack size>` as an order line carries it
  price: number;
  unit?: string;
}

/** Checked request, or the reasons it was refused. */
export function parseSave(raw: Record<string, any>): SaveRequest | { errors: string[] } {
  const errors: string[] = [];
  const customerId = String(raw.customerId ?? '').trim();
  const productId = String(raw.productId ?? '').trim();
  const price = raw.price;
  const unit = raw.unit == null ? undefined : String(raw.unit).trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(customerId)) errors.push('customerId is not a valid account id');
  if (!productId || productId.length > 200 || /[,"()\\]/.test(productId)) errors.push('productId is not valid');
  if (typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > 1_000_000) errors.push('price must be 0 to 1,000,000');
  if (unit !== undefined && unit.length > 50) errors.push('unit is too long');
  return errors.length ? { errors } : { customerId, productId, price, unit: unit || undefined };
}

/**
 * Which product, and which pack size, a saved rate is for.
 *
 * An order line's product id is the cart SKU, `<product id>-<pack size>`. No
 * product id contains a hyphen (all are 20 characters of [A-Za-z0-9]), so the
 * first hyphen splits them, exactly as orderHistory.ts does. An explicit unit
 * wins over the one in the SKU. Product ids are matched case-insensitively,
 * because the Firestore rates were stored lower-cased.
 */
export function splitProductRef(productId: string, unit?: string): { pid: string; unitLabel: string | null } {
  const i = productId.indexOf('-');
  const pid = i === -1 ? productId : productId.slice(0, i);
  const fromSku = i === -1 ? '' : productId.slice(i + 1).trim();
  const unitLabel = (unit && unit.trim()) || fromSku || null;
  return { pid, unitLabel };
}

async function resolveProductId(pid: string): Promise<string | null> {
  const exact = await sbJson<Array<{ id: string }>>(`web_products?select=id&id=eq.${encodeURIComponent(pid)}&limit=1`);
  if (exact[0]) return exact[0].id;
  // ilike with no wildcard is a case-insensitive equality; pid has no % or _ worth worrying
  // about beyond _ (a single-character wildcard), which [A-Za-z0-9] ids never contain.
  if (!/^[A-Za-z0-9]+$/.test(pid)) return null;
  const loose = await sbJson<Array<{ id: string }>>(`web_products?select=id&id=ilike.${encodeURIComponent(pid)}&limit=2`);
  return loose.length === 1 ? loose[0].id : null;
}

async function authorizeStaff(idToken: unknown): Promise<{ uid: string; role: string } | Reply> {
  const caller = await lookupCaller(String(idToken ?? ''));
  if (!caller.uid) return { status: 401, body: { error: 'Not signed in.' } };
  let who: { role?: string; is_deleted?: boolean } | undefined;
  try {
    who = (await sbJson<Array<{ role: string; is_deleted: boolean }>>(
      `web_users?select=role,is_deleted&id=eq.${encodeURIComponent(caller.uid)}&limit=1`))[0];
  } catch {
    return { status: 500, body: { error: 'Could not check your access. Please try again.' } };
  }
  if (!who || who.is_deleted || (who.role !== 'admin' && who.role !== 'horeca_admin')) {
    console.warn(JSON.stringify({ event: 'horeca_price.denied', error_code: 'AUTHORIZATION_DENIED', actor_id: caller.uid, role: who?.role ?? null }));
    return { status: 403, body: { error: 'You do not have access to customer rates.' } };
  }
  return { uid: caller.uid, role: String(who.role) };
}

export async function handleSaveHorecaPrice(rawBody: unknown, attempt = 1): Promise<Reply> {
  if (!horecaPricesConfigured()) return { status: 503, body: { error: 'Not configured on this server.' } };
  const body = parseBody(rawBody);

  const auth = await authorizeStaff(body.idToken);
  if ('status' in auth) return auth;

  const parsed = parseSave(body);
  if ('errors' in parsed) return { status: 400, body: { error: 'The rate was not valid.', code: 'USER_INPUT_ERROR', details: parsed.errors } };

  try {
    const { pid, unitLabel } = splitProductRef(parsed.productId, parsed.unit);
    const productId = await resolveProductId(pid);
    if (!productId) return { status: 404, body: { error: 'That product is not in the catalogue.' } };

    const customer = (await sbJson<Array<{ id: string }>>(
      `web_users?select=id&id=eq.${encodeURIComponent(parsed.customerId)}&is_deleted=eq.false&limit=1`))[0];
    if (!customer) return { status: 404, body: { error: 'That customer account was not found.' } };

    // The same base-rate rule as before: price per standard unit (1 Kg / 1 Ltr)
    // when the pack size can be read, else the price itself.
    const scale = unitLabel ? parseUnitScale(unitLabel) : 0;
    const basePrice = scale > 0 ? Number((parsed.price / scale).toFixed(2)) : parsed.price;
    const now = new Date().toISOString();
    const fields = { price: parsed.price, unit: unitLabel, base_price: basePrice, base_unit: 'Kg', set_by: auth.uid, updated_at: now };

    // The live row for this (customer, product, pack size), compared the way
    // the unique index compares pack sizes.
    const existing = (await sbJson<Array<{ id: string; unit_label: string | null }>>(
      `web_horeca_prices?select=id,unit_label&user_id=eq.${encodeURIComponent(customer.id)}` +
      `&web_product_id=eq.${encodeURIComponent(productId)}&is_deleted=eq.false&limit=200`))
      .find(r => normUnit(r.unit_label) === normUnit(unitLabel));

    let id: string;
    if (existing) {
      await sbJson(`web_horeca_prices?id=eq.${encodeURIComponent(existing.id)}&is_deleted=eq.false`, {
        method: 'PATCH', headers: H('return=representation'), body: JSON.stringify(fields),
      });
      id = existing.id;
    } else {
      id = `hp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      const res = await sb('web_horeca_prices', {
        method: 'POST', headers: H('return=minimal'),
        body: JSON.stringify({ id, user_id: customer.id, web_product_id: productId, unit_label: unitLabel, created_at: now, ...fields }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        // Two saves for the same rate at once: the index refused the second
        // insert, so the first one's row is there now. Update it instead.
        if (attempt === 1 && /23505|uq_web_horeca_prices_live/.test(text)) return handleSaveHorecaPrice(rawBody, 2);
        throw new Error(`Supabase POST web_horeca_prices -> ${res.status} ${text.slice(0, 300)}`);
      }
    }

    console.log(JSON.stringify({
      event: existing ? 'horeca_price.updated' : 'horeca_price.created', outcome: 'success',
      actor_id: auth.uid, actor_role: auth.role, resource_type: 'horeca_price', resource_id: id,
      customer_id: customer.id, product_id: productId, changed: ['price', 'base_price', 'unit'],
    }));
    return { status: 200, body: { ok: true, id, productId, unitLabel, price: parsed.price, basePrice } };
  } catch (err) {
    console.error(JSON.stringify({ event: 'horeca_price.save', outcome: 'error', error_code: 'DATABASE_ERROR', actor_id: auth.uid, message: (err instanceof Error ? err.message : String(err)).slice(0, 300) }));
    return { status: 500, body: { error: 'The rate could not be saved. Please try again.', code: 'DATABASE_ERROR' } };
  }
}

export function registerHorecaPrices(app: Express): void {
  app.post('/api/account/horeca-prices', async (req, res) => {
    const { status, body } = await handleMyHorecaPrices(req.body);
    res.status(status).json(body);
  });
  app.post('/api/admin/horeca-price', async (req, res) => {
    const { status, body } = await handleSaveHorecaPrice(req.body);
    res.status(status).json(body);
  });
}
