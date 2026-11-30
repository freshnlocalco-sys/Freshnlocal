/**
 * Admin catalogue writes, straight to Supabase. Stage 2 of removing Firebase
 * (STAGE2_ADMIN_WRITES.md).
 *
 * Before this, the dashboard wrote Firestore and a mirror route copied each
 * change into web_products / web_settings. Now the dashboard sends the change
 * here and this is the only writer. Firestore `products` and `settings` are
 * frozen.
 *
 * WHY THE SERVER, NOT THE BROWSER
 * web_products' write policy is web_is_admin(), which never sees a Firebase
 * sign-in, and staff still sign in with Firebase until Stage 5. So the only
 * credential that can write is the service role key, and it never leaves the
 * server. The browser says what to change, and the server checks who is asking
 * and whether the change is well formed.
 *
 * SHAPE
 * The dashboard speaks the camelCase product shape the Firestore documents had.
 * Every write is: read the live row, turn it back into that shape (rowToDoc),
 * merge the request in, then run the SAME transformProduct the bulk sync used.
 * So SKU and id rules cannot drift from what the ERP's mappings expect.
 *
 * OPERATIONS (POST /api/admin/catalogue-write, body { idToken, op, ... })
 *   product.upsert   { products: [{ id?, ...fields }] }  create or merge
 *   product.patch    { patches:  [{ id, fields }] }       partial update
 *   product.delete   { ids: [...] }                       soft delete
 *   settings.write   { key, value, mode: 'merge' | 'replace' }
 */

import { randomInt } from 'crypto';
import { lookupCaller } from './firebaseAuth.js';
import { transformProduct, SETTINGS_KEYS } from './catalogueTransform.mjs';

// Read lazily: server.ts calls dotenv.config() after its imports evaluate.
const SB_URL = () => (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SB_KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const H = () => ({
  apikey: SB_KEY(),
  Authorization: `Bearer ${SB_KEY()}`,
  'Content-Type': 'application/json',
});

export const catalogueWriteConfigured = (): boolean => Boolean(SB_URL() && SB_KEY());

export const MAX_ROWS = 600;
const MAX_TEXT = 20_000;      // descriptions are the long field
const MAX_SHORT = 500;        // names, units, categories
const MAX_URL = 2_048;
const MAX_VARIANTS = 30;
const MAX_SETTINGS_BYTES = 1_000_000;

export interface Reply { status: number; body: Record<string, unknown> }

// --- validation (pure, unit-tested in catalogueWrite.test.ts) ---------------

type Kind = 'text' | 'short' | 'url' | 'number' | 'int' | 'bool' | 'time' | 'variants';

/**
 * Every product field the dashboard may set, and its type. These are the 28
 * fields found on the live Firestore documents on 28 Nov 2026, plus the two
 * HORECA quantity fields the transform reads. Anything else is refused, never
 * silently dropped, so a typo in the dashboard shows up as an error.
 */
export const PRODUCT_FIELDS: Record<string, Kind> = {
  name: 'short', category: 'short', subCategory: 'short',
  description: 'text', metaDescription: 'text',
  imageUrl: 'url', thumbnailUrl: 'url',
  orderIndex: 'number', itemCode: 'short',
  useBasePricing: 'bool', basePrice: 'number', baseUnit: 'short',
  baseOriginalPrice: 'number', baseHorecaPrice: 'number',
  inStock: 'bool', stock: 'number',
  unit: 'short', quantityValue: 'number', quantityUnit: 'short', packSize: 'short',
  price: 'number', originalPrice: 'number', horecaPrice: 'number', horecaUnit: 'short',
  horecaQuantityValue: 'number', horecaQuantityUnit: 'short',
  isDeactivated: 'bool', variants: 'variants',
  createdAt: 'time', updatedAt: 'time',
};

export const VARIANT_FIELDS: Record<string, Kind> = {
  unit: 'short', quantityValue: 'number', quantityUnit: 'short', packSize: 'short',
  price: 'number', originalPrice: 'number', horecaPrice: 'number', horecaUnit: 'short',
  horecaQuantityValue: 'number', horecaQuantityUnit: 'short',
};

/** Fields that are amounts or counts: never negative. */
const NON_NEGATIVE = new Set([
  'price', 'originalPrice', 'horecaPrice', 'basePrice', 'baseOriginalPrice',
  'baseHorecaPrice', 'stock', 'quantityValue', 'horecaQuantityValue',
]);

/** Firestore-style auto ids: 20 chars of [A-Za-z0-9]. Existing ids match it. */
export const ID_RE = /^[A-Za-z0-9]{1,64}$/;
const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export function newProductId(): string {
  let s = '';
  for (let i = 0; i < 20; i++) s += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  return s;
}

function checkValue(path: string, key: string, kind: Kind, v: unknown, errors: string[]): void {
  // null clears a field. Firestore callers sent undefined/null for "no value".
  if (v === null) return;
  switch (kind) {
    case 'short':
    case 'text': {
      const max = kind === 'text' ? MAX_TEXT : MAX_SHORT;
      // itemCode arrives as a number on some documents; accept and stringify later.
      if (key === 'itemCode' && typeof v === 'number' && Number.isFinite(v)) return;
      if (typeof v !== 'string') { errors.push(`${path} must be text`); return; }
      if (v.length > max) errors.push(`${path} is longer than ${max} characters`);
      return;
    }
    case 'url': {
      if (typeof v !== 'string') { errors.push(`${path} must be text`); return; }
      if (v === '') return;
      if (v.length > MAX_URL) { errors.push(`${path} is too long`); return; }
      let u: URL;
      try { u = new URL(v); } catch { errors.push(`${path} is not a valid address`); return; }
      if (u.protocol !== 'https:') errors.push(`${path} must be an https address`);
      return;
    }
    case 'number':
    case 'int': {
      if (typeof v !== 'number' || !Number.isFinite(v)) { errors.push(`${path} must be a number`); return; }
      if (NON_NEGATIVE.has(key) && v < 0) errors.push(`${path} cannot be negative`);
      return;
    }
    case 'bool':
      if (typeof v !== 'boolean') errors.push(`${path} must be true or false`);
      return;
    case 'time':
      if (!(typeof v === 'number' && Number.isFinite(v)) && typeof v !== 'string') {
        errors.push(`${path} must be a timestamp`);
      }
      return;
    case 'variants': {
      if (!Array.isArray(v)) { errors.push(`${path} must be a list`); return; }
      if (v.length > MAX_VARIANTS) { errors.push(`${path} has more than ${MAX_VARIANTS} options`); return; }
      v.forEach((opt, i) => {
        if (!opt || typeof opt !== 'object' || Array.isArray(opt)) {
          errors.push(`${path}[${i}] must be an object`); return;
        }
        for (const [k, val] of Object.entries(opt as Record<string, unknown>)) {
          if (val === undefined) continue;
          const vk = VARIANT_FIELDS[k];
          if (!vk) { errors.push(`${path}[${i}].${k} is not an allowed option field`); continue; }
          checkValue(`${path}[${i}].${k}`, k, vk, val, errors);
        }
      });
      return;
    }
  }
}

/**
 * Validate a set of product fields. Returns the list of problems (empty when
 * valid). `undefined` values are ignored, as Firestore ignored them.
 */
export function validateProductFields(fields: unknown, path = 'fields'): string[] {
  const errors: string[] = [];
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return [`${path} must be an object`];
  }
  for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
    if (v === undefined || k === 'id') continue;
    const kind = PRODUCT_FIELDS[k];
    if (!kind) { errors.push(`${path}.${k} is not an allowed product field`); continue; }
    checkValue(`${path}.${k}`, k, kind, v, errors);
  }
  return errors;
}

/** Drop undefined values, as Firestore did, so they never overwrite anything. */
function defined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

type Parsed =
  | { ok: true; op: 'product.upsert'; products: Array<{ id?: string } & Record<string, unknown>> }
  | { ok: true; op: 'product.patch'; patches: Array<{ id: string; fields: Record<string, unknown> }> }
  | { ok: true; op: 'product.delete'; ids: string[] }
  | { ok: true; op: 'settings.write'; key: string; value: Record<string, unknown>; mode: 'merge' | 'replace' }
  | { ok: false; errors: string[] };

/** Validate the whole request body. All-or-nothing: one bad row fails the batch. */
export function parseRequest(body: Record<string, unknown>): Parsed {
  const op = body.op;
  const tooMany = (n: number) => n > MAX_ROWS ? [`at most ${MAX_ROWS} items per request`] : [];

  if (op === 'product.upsert') {
    const list = body.products;
    if (!Array.isArray(list) || !list.length) return { ok: false, errors: ['products must be a non-empty list'] };
    const errors = [...tooMany(list.length)];
    list.forEach((p, i) => {
      errors.push(...validateProductFields(p, `products[${i}]`));
      const id = (p as Record<string, unknown>)?.id;
      if (id !== undefined && (typeof id !== 'string' || !ID_RE.test(id))) errors.push(`products[${i}].id is not a valid id`);
    });
    return errors.length ? { ok: false, errors } : { ok: true, op, products: list as never };
  }

  if (op === 'product.patch') {
    const list = body.patches;
    if (!Array.isArray(list) || !list.length) return { ok: false, errors: ['patches must be a non-empty list'] };
    const errors = [...tooMany(list.length)];
    list.forEach((p, i) => {
      const id = (p as Record<string, unknown>)?.id;
      if (typeof id !== 'string' || !ID_RE.test(id)) errors.push(`patches[${i}].id is not a valid id`);
      errors.push(...validateProductFields((p as Record<string, unknown>)?.fields, `patches[${i}].fields`));
    });
    return errors.length ? { ok: false, errors } : { ok: true, op, patches: list as never };
  }

  if (op === 'product.delete') {
    const ids = body.ids;
    if (!Array.isArray(ids) || !ids.length) return { ok: false, errors: ['ids must be a non-empty list'] };
    const errors = [...tooMany(ids.length)];
    ids.forEach((id, i) => { if (typeof id !== 'string' || !ID_RE.test(id)) errors.push(`ids[${i}] is not a valid id`); });
    return errors.length ? { ok: false, errors } : { ok: true, op, ids: [...new Set(ids as string[])] };
  }

  if (op === 'settings.write') {
    const { key, value } = body;
    const mode = body.mode ?? 'merge';
    const errors: string[] = [];
    if (typeof key !== 'string' || !SETTINGS_KEYS.includes(key)) errors.push(`key must be one of ${SETTINGS_KEYS.join(', ')}`);
    if (!value || typeof value !== 'object' || Array.isArray(value)) errors.push('value must be an object');
    if (mode !== 'merge' && mode !== 'replace') errors.push("mode must be 'merge' or 'replace'");
    if (!errors.length && JSON.stringify(value).length > MAX_SETTINGS_BYTES) errors.push('value is too large');
    return errors.length
      ? { ok: false, errors }
      : { ok: true, op, key: key as string, value: value as Record<string, unknown>, mode: mode as 'merge' | 'replace' };
  }

  return { ok: false, errors: ["op must be 'product.upsert', 'product.patch', 'product.delete' or 'settings.write'"] };
}

// --- row <-> document --------------------------------------------------------

const n = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
const s = (v: unknown) => (v === null || v === undefined ? undefined : String(v));

/**
 * A live web_products row plus its live variant rows, back into the camelCase
 * document shape transformProduct takes. The inverse of the transform, with
 * every field kept -- including the HORECA quantity fields the storefront's
 * own mapping leaves out -- so a merge never wipes what it did not touch.
 */
export function rowToDoc(row: Record<string, any>, variantRows: Record<string, any>[]): Record<string, unknown> {
  const sorted = [...variantRows].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  const doc: Record<string, unknown> = defined({
    id: row.id,
    name: row.name,
    category: row.category ?? '',
    subCategory: s(row.sub_category),
    description: row.description ?? '',
    metaDescription: s(row.meta_description),
    imageUrl: s(row.image_url),
    thumbnailUrl: s(row.thumbnail_url),
    orderIndex: n(row.order_index),
    useBasePricing: row.use_base_pricing === true,
    basePrice: n(row.base_price),
    baseUnit: s(row.base_unit),
    baseOriginalPrice: n(row.base_original_price),
    baseHorecaPrice: n(row.base_horeca_price),
    inStock: row.in_stock !== false,
    stock: n(row.stock),
    unit: s(row.unit),
    quantityValue: n(row.quantity_value),
    quantityUnit: s(row.quantity_unit),
    packSize: s(row.pack_size),
    price: n(row.price),
    originalPrice: n(row.original_price),
    horecaPrice: n(row.horeca_price),
    horecaUnit: s(row.horeca_unit),
    itemCode: s(row.item_code),
    isDeactivated: row.is_deactivated === true,
    createdAt: row.created_at ?? undefined,
    updatedAt: row.updated_at ?? undefined,
  });

  const toOpt = (v: Record<string, any>) => defined({
    unit: s(v.unit),
    quantityValue: n(v.quantity_value),
    quantityUnit: s(v.quantity_unit),
    packSize: s(v.pack_size),
    price: n(v.price),
    originalPrice: n(v.original_price),
    horecaPrice: n(v.horeca_price),
    horecaUnit: s(v.horeca_unit),
    horecaQuantityValue: n(v.horeca_quantity_value),
    horecaQuantityUnit: s(v.horeca_quantity_unit),
  });

  if (row.has_own_variants) {
    doc.variants = sorted.map(toOpt);
  } else if (sorted[0]) {
    // The single synthesised option carries the product-level HORECA quantity.
    const o = toOpt(sorted[0]);
    if (o.horecaQuantityValue !== undefined) doc.horecaQuantityValue = o.horecaQuantityValue;
    if (o.horecaQuantityUnit !== undefined) doc.horecaQuantityUnit = o.horecaQuantityUnit;
  }
  return doc;
}

/**
 * Merge request fields into a document the way Firestore's update did: a key
 * set to undefined is ignored, null clears it, anything else replaces it.
 * `variants` is replaced whole (the dashboard always sends the full list), and
 * an empty list means "no own variants".
 */
export function mergeDoc(current: Record<string, unknown>, fields: Record<string, unknown>): Record<string, unknown> {
  const out = { ...current };
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || k === 'id') continue;
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

// --- Supabase I/O -------------------------------------------------------------

async function sb(path: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    return await fetch(`${SB_URL()}/rest/v1/${path}`, {
      ...init, headers: { ...H(), ...(init.headers as Record<string, string> ?? {}) }, signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function sbJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await sb(path, init);
  if (!r.ok) throw new Error(`${init.method ?? 'GET'} ${path.split('?')[0]} failed: ${r.status} ${(await r.text()).slice(0, 300)}`);
  const text = await r.text();
  return (text ? JSON.parse(text) : null) as T;
}

const inList = (ids: string[]) => `(${ids.map(i => `"${i}"`).join(',')})`;

/** Live products and their live variants, keyed by product id. */
async function loadLive(ids: string[]) {
  const rows: Record<string, any>[] = [];
  const vars: Record<string, any>[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = encodeURIComponent(inList(ids.slice(i, i + 100)));
    rows.push(...await sbJson<Record<string, any>[]>(`web_products?select=*&is_deleted=eq.false&id=in.${chunk}`));
    vars.push(...await sbJson<Record<string, any>[]>(`web_product_variants?select=*&is_deleted=eq.false&web_product_id=in.${chunk}`));
  }
  const products = new Map(rows.map(r => [r.id as string, r]));
  const variants = new Map<string, Record<string, any>[]>();
  for (const v of vars) {
    const list = variants.get(v.web_product_id) ?? [];
    list.push(v);
    variants.set(v.web_product_id, list);
  }
  return { products, variants };
}

/** Ids that exist at all, deleted or not -- so a create never revives a deleted row. */
async function existingIds(ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = encodeURIComponent(inList(ids.slice(i, i + 100)));
    for (const r of await sbJson<Array<{ id: string }>>(`web_products?select=id&id=in.${chunk}`)) found.add(r.id);
  }
  return found;
}

async function upsertRows(table: string, rows: unknown[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 200) {
    await sbJson(`${table}?on_conflict=id`, {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(rows.slice(i, i + 200)),
    });
  }
}

async function softDeleteVariants(ids: string[], actor: string): Promise<void> {
  if (!ids.length) return;
  const now = new Date().toISOString();
  for (let i = 0; i < ids.length; i += 100) {
    await sbJson(`web_product_variants?id=in.${encodeURIComponent(inList(ids.slice(i, i + 100)))}`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ is_deleted: true, deleted_on: now, deleted_by: actor }),
    });
  }
}

/**
 * Write documents through transformProduct.
 *
 * Variant rows are positional (`<id>__v<i>`) and a live unique index stops two
 * live options of one product sharing a unit. So before upserting, retire the
 * existing rows that are going away OR changing unit: that frees their units,
 * which is what lets two options swap sizes without tripping the index. Rows
 * that are unchanged are never touched, so an ordinary edit causes no gap.
 */
async function writeDocs(
  docs: Record<string, unknown>[],
  liveVariants: Map<string, Record<string, any>[]>,
  actor: string
): Promise<{ written: string[]; notes: string[] }> {
  const notes: string[] = [];
  const products: Record<string, unknown>[] = [];
  const variants: Record<string, unknown>[] = [];
  const retire: string[] = [];

  for (const d of docs) {
    const out = transformProduct(d, (kind: string, msg: string) => { notes.push(`${kind}: ${msg}`); });
    if (!out) throw new BadRequest([`product ${String(d.id)} has no name`]);
    products.push({ ...out.product, is_deleted: false });

    const next = new Map(out.variants.map(v => [v.id as string, v]));
    for (const old of liveVariants.get(String(d.id)) ?? []) {
      const nv = next.get(old.id);
      if (!nv || String(nv.unit).toLowerCase() !== String(old.unit ?? '').toLowerCase()) retire.push(old.id);
    }
    for (const v of out.variants) variants.push({ ...v, is_deleted: false, deleted_on: null, deleted_by: null });
  }

  await softDeleteVariants(retire, actor);
  await upsertRows('web_products', products);
  await upsertRows('web_product_variants', variants);
  return { written: products.map(p => String(p.id)), notes };
}

class BadRequest extends Error {
  constructor(public errors: string[]) { super(errors.join('; ')); }
}

// --- operations ---------------------------------------------------------------

async function opUpsert(list: Array<{ id?: string } & Record<string, unknown>>, actor: string) {
  const now = Date.now();
  const withIds = list.map(p => ({ ...p, id: p.id ?? newProductId() }));
  const ids = withIds.map(p => p.id);
  if (new Set(ids).size !== ids.length) throw new BadRequest(['the same product id appears twice']);

  const { products: live, variants } = await loadLive(ids);
  const everExisted = await existingIds(ids.filter(id => !live.has(id)));
  if (everExisted.size) throw new BadRequest([`deleted products cannot be overwritten: ${[...everExisted].join(', ')}`]);

  const docs = withIds.map(p => {
    const row = live.get(p.id);
    const base = row ? rowToDoc(row, variants.get(p.id) ?? []) : { id: p.id, createdAt: now };
    return { ...mergeDoc(base, p), id: p.id, updatedAt: now };
  });
  const created = withIds.filter(p => !live.has(p.id)).map(p => p.id);
  const result = await writeDocs(docs, variants, actor);
  return { ...result, created };
}

async function opPatch(patches: Array<{ id: string; fields: Record<string, unknown> }>, actor: string) {
  const now = Date.now();
  const ids = [...new Set(patches.map(p => p.id))];
  const { products: live, variants } = await loadLive(ids);
  const missing = ids.filter(id => !live.has(id));
  if (missing.length) return { status: 404 as const, missing };

  // Several patches to one id in a request apply in order.
  const docs = new Map<string, Record<string, unknown>>();
  for (const p of patches) {
    const base = docs.get(p.id) ?? rowToDoc(live.get(p.id)!, variants.get(p.id) ?? []);
    docs.set(p.id, { ...mergeDoc(base, p.fields), id: p.id, updatedAt: now });
  }
  return writeDocs([...docs.values()], variants, actor);
}

/**
 * Soft delete, never a hard delete: web_products_read hides is_deleted rows
 * from the storefront at once, while web_sku_components and the ERP mappings
 * keep the rows they point at.
 */
async function opDelete(ids: string[], actor: string) {
  const now = new Date().toISOString();
  const list = encodeURIComponent(inList(ids));
  const gone = await sbJson<Array<{ id: string }>>(`web_products?id=in.${list}&is_deleted=eq.false&select=id`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ is_deleted: true, deleted_on: now, deleted_by: actor }),
  });
  await sbJson(`web_product_variants?web_product_id=in.${list}&is_deleted=eq.false`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ is_deleted: true, deleted_on: now, deleted_by: actor }),
  });
  return { deleted: (gone ?? []).map(r => r.id) };
}

/**
 * Shallow merge (or replace) of one public settings row. Shallow on purpose:
 * every caller sends whole top-level values (the full mapping, the full banner
 * list), and a deep merge -- what Firestore's merge:true did -- could never
 * remove a key, so deleting a category mapping silently did nothing.
 */
async function opSettings(key: string, value: Record<string, unknown>, mode: 'merge' | 'replace', actor: string) {
  const rows = await sbJson<Array<{ value: Record<string, unknown> }>>(`web_settings?select=value&key=eq.${encodeURIComponent(key)}`);
  const current = rows?.[0]?.value ?? {};
  const next = mode === 'replace' ? { ...value } : { ...current, ...value };
  for (const [k, v] of Object.entries(next)) if (v === null || v === undefined) delete next[k];
  const now = new Date();
  next.updatedAt = now.getTime();

  await sbJson('web_settings?on_conflict=key', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ key, value: next, updated_at: now.toISOString(), updated_by: actor }]),
  });
  return { key, value: next, changedKeys: Object.keys(value) };
}

// --- authorization ------------------------------------------------------------

/** 'ok' with the caller's uid, or the reply to send. Roles come from the database only. */
async function authorize(idToken: unknown): Promise<{ uid: string; role: string } | Reply> {
  const caller = await lookupCaller(String(idToken ?? ''));
  if (!caller.uid) {
    console.warn('[CATALOGUE WRITE] refused, not signed in:', caller.reason);
    return { status: 401, body: { error: 'Not signed in.' } };
  }
  const r = await sb(`web_users?select=role,is_deleted&id=eq.${encodeURIComponent(caller.uid)}&limit=1`);
  if (!r.ok) {
    console.error('[CATALOGUE WRITE] could not read the caller:', r.status);
    return { status: 500, body: { error: 'Could not check your access. Please try again.' } };
  }
  const who = (await r.json())?.[0];
  if (!who || who.is_deleted || (who.role !== 'admin' && who.role !== 'horeca_admin')) {
    console.warn(JSON.stringify({ event: 'catalogue_write.denied', error_code: 'AUTHORIZATION_DENIED', actor_id: caller.uid, role: who?.role ?? null }));
    return { status: 403, body: { error: 'You do not have access to change the catalogue.' } };
  }
  return { uid: caller.uid, role: who.role };
}

// --- entry point --------------------------------------------------------------

export async function handleCatalogueWrite(rawBody: unknown): Promise<Reply> {
  if (!catalogueWriteConfigured()) {
    return { status: 503, body: { error: 'The catalogue is not configured on this server.' } };
  }
  const body = typeof rawBody === 'string'
    ? (() => { try { return JSON.parse(rawBody); } catch { return {}; } })()
    : ((rawBody ?? {}) as Record<string, unknown>);

  // Sign-in first, so nothing about the request's shape is revealed to a stranger.
  const auth = await authorize(body.idToken);
  if ('status' in auth) return auth;

  const parsed = parseRequest(body);
  if ('errors' in parsed) {
    return { status: 400, body: { error: 'The change was not valid.', code: 'USER_INPUT_ERROR', details: parsed.errors.slice(0, 20) } };
  }

  const started = Date.now();
  const actor = `admin:${auth.uid}`;
  try {
    let result: Record<string, unknown>;
    let ids: string[] = [];
    let fields: string[] = [];

    switch (parsed.op) {
      case 'product.upsert': {
        result = await opUpsert(parsed.products, actor);
        ids = result.written as string[];
        fields = [...new Set(parsed.products.flatMap(p => Object.keys(p).filter(k => k !== 'id')))];
        break;
      }
      case 'product.patch': {
        const r = await opPatch(parsed.patches, actor);
        if ('status' in r) {
          return { status: 404, body: { error: 'Some products no longer exist.', code: 'BUSINESS_RULE_REJECTION', missing: r.missing } };
        }
        result = r;
        ids = r.written;
        fields = [...new Set(parsed.patches.flatMap(p => Object.keys(p.fields)))];
        break;
      }
      case 'product.delete':
        result = await opDelete(parsed.ids, actor);
        ids = result.deleted as string[];
        break;
      case 'settings.write':
        result = await opSettings(parsed.key, parsed.value, parsed.mode, actor);
        ids = [parsed.key];
        fields = Object.keys(parsed.value);
        break;
    }

    // Audit: who, what, which rows, which field NAMES. Never values.
    console.log(JSON.stringify({
      event: `catalogue_write.${parsed.op}`, outcome: 'success', actor_id: auth.uid, actor_role: auth.role,
      resource_ids: ids.slice(0, 50), resource_count: ids.length, changed_fields: fields.slice(0, 40),
      duration_ms: Date.now() - started,
    }));
    const notes = (result as { notes?: string[] }).notes;
    if (notes?.length) console.log('[CATALOGUE WRITE] notes:', notes.slice(0, 10));
    return { status: 200, body: { ok: true, ...result } };
  } catch (err: unknown) {
    if (err instanceof BadRequest) {
      return { status: 400, body: { error: 'The change was not valid.', code: 'USER_INPUT_ERROR', details: err.errors } };
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({
      event: `catalogue_write.${parsed.op}`, outcome: 'failure', error_code: 'DATABASE_ERROR',
      actor_id: auth.uid, message: message.slice(0, 500), duration_ms: Date.now() - started,
    }));
    return { status: 500, body: { error: 'The change could not be saved. Please try again.', code: 'DATABASE_ERROR' } };
  }
}

/** Local development server (server.ts). Production uses api/admin.ts. */
export function registerCatalogueWrite(app: import('express').Express): void {
  app.post('/api/admin/catalogue-write', async (req, res) => {
    const { status, body } = await handleCatalogueWrite(req.body);
    res.status(status).json(body);
  });
}
