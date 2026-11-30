/**
 * The catalogue, read from Supabase, for everything that is not the browser:
 * the build-time scripts (sitemap, product feed, SEO meta pages, Meta feed) and
 * the server's live Meta catalogue feed (server.ts locally, api/meta on Vercel).
 *
 * This replaced scripts/lib/catalogueSource.mjs, which chose between Firestore
 * and Supabase. Firebase is being retired, so there is no longer a choice to
 * make: Supabase is the only source, and a missing configuration is an error
 * rather than a quiet fall back to Firestore.
 *
 * Plain .mjs with no dependencies so it runs under bare node (the build
 * scripts) and bundles into a Vercel function the same way catalogueTransform
 * .mjs already does.
 *
 * Reads use the ANON key only. Every row it touches is public catalogue data
 * that row level security already lets an anonymous visitor read; the service
 * role key is never needed for a read and is deliberately not used here.
 */

import { readFile } from 'fs/promises';

/**
 * .env as a plain object, for local runs. On Vercel there is no .env file and
 * the values come from process.env, which is checked first.
 */
async function readEnvFile() {
  const env = {};
  try {
    for (const line of (await readFile('.env', 'utf8')).split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    // No .env file: fine when the environment carries the values.
  }
  return env;
}

let cachedConfig = null;

/** Supabase URL and anon key, or a thrown error naming what is missing. */
async function supabaseConfig() {
  if (cachedConfig) return cachedConfig;
  const file = await readEnvFile();
  const pick = (...names) => {
    for (const name of names) {
      const v = (process.env[name] ?? file[name] ?? '').trim();
      if (v) return v;
    }
    return '';
  };
  const url = pick('SUPABASE_URL', 'VITE_SUPABASE_URL');
  const key = pick('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!url || !key) {
    // Names only, never values.
    throw new Error(
      'Catalogue read: SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_ANON_KEY ' +
      '(or VITE_SUPABASE_ANON_KEY) must be set.'
    );
  }
  cachedConfig = { url: url.replace(/\/+$/, ''), key };
  return cachedConfig;
}

/** Bounded GET against PostgREST. Never logs the key. */
async function restGet(path) {
  const { url, key } = await supabaseConfig();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const r = await fetch(`${url}/rest/v1/${path}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!r.ok) {
      const body = (await r.text()).slice(0, 300);
      throw new Error(`Supabase read failed (${r.status}) for ${path.split('?')[0]}: ${body}`);
    }
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

const SELECT = [
  'id', 'name', 'category', 'sub_category', 'description', 'meta_description',
  'image_url', 'thumbnail_url', 'order_index',
  'use_base_pricing', 'base_price', 'base_unit', 'base_original_price', 'base_horeca_price',
  'in_stock', 'stock',
  'unit', 'quantity_value', 'quantity_unit', 'pack_size',
  'price', 'original_price', 'horeca_price', 'horeca_unit',
  'has_own_variants', 'item_code', 'is_deactivated', 'created_at', 'updated_at',
  'web_product_variants(sku,unit,quantity_value,quantity_unit,pack_size,price,original_price,horeca_price,horeca_unit,position,is_primary)',
].join(',');

const epoch = iso => {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
};
const n = v => (v === null || v === undefined ? undefined : Number(v));

/**
 * A web_products row in the camelCase product shape the feed generators were
 * written against (the shape the Firestore documents had).
 */
function rowToProduct(row) {
  const doc = {
    id: row.id,
    name: row.name,
    category: row.category ?? '',
    subCategory: row.sub_category ?? undefined,
    description: row.description ?? '',
    metaDescription: row.meta_description ?? undefined,
    imageUrl: row.image_url ?? undefined,
    thumbnailUrl: row.thumbnail_url ?? undefined,
    orderIndex: n(row.order_index),
    useBasePricing: row.use_base_pricing === true,
    basePrice: n(row.base_price),
    baseUnit: row.base_unit ?? undefined,
    baseOriginalPrice: n(row.base_original_price),
    baseHorecaPrice: n(row.base_horeca_price),
    inStock: row.in_stock !== false,
    stock: n(row.stock),
    unit: row.unit ?? undefined,
    quantityValue: n(row.quantity_value),
    quantityUnit: row.quantity_unit ?? undefined,
    packSize: row.pack_size ?? undefined,
    price: n(row.price),
    originalPrice: n(row.original_price),
    horecaPrice: n(row.horeca_price),
    horecaUnit: row.horeca_unit ?? undefined,
    itemCode: row.item_code ?? undefined,
    // Shop, Home, Layout, OffersSettings and the feeds all filter on this; a
    // product that comes back without it reappears everywhere.
    isDeactivated: row.is_deactivated === true,
    createdAt: epoch(row.created_at),
    updatedAt: epoch(row.updated_at),
  };

  // Only when the product genuinely has its own variants. For the rest the
  // single variant row is a synthesised copy of the fields above, and handing
  // it back would invent a second, identical option.
  if (row.has_own_variants) {
    doc.variants = (row.web_product_variants ?? [])
      .slice()
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map(v => ({
        unit: v.unit ?? '',
        quantityValue: n(v.quantity_value),
        quantityUnit: v.quantity_unit ?? undefined,
        packSize: v.pack_size ?? undefined,
        price: Number(v.price) || 0,
        originalPrice: n(v.original_price),
        horecaPrice: n(v.horeca_price),
        horecaUnit: v.horeca_unit ?? undefined,
      }));
  }

  return doc;
}

/**
 * Every product, deactivated ones included (callers filter, as they always
 * did). Throws on failure: an empty list would publish an empty sitemap/feed.
 */
export async function readProducts() {
  const rows = await restGet(
    `web_products?select=${encodeURIComponent(SELECT)}&order=id.asc&limit=5000`
  );
  if (!Array.isArray(rows)) throw new Error('Supabase catalogue read returned a non-array.');

  // Sorted by id with < and > (UTF-8 byte order, uppercase first), not by the
  // database collation, so the generated files keep a stable order.
  return rows.map(rowToProduct)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * One web_settings value (e.g. 'categoriesConfig'), or {} when the row does
 * not exist. Throws on a failed read, so a network fault is not mistaken for
 * "no settings".
 */
export async function readSetting(key) {
  const rows = await restGet(
    `web_settings?select=value&key=eq.${encodeURIComponent(key)}&limit=1`
  );
  const value = Array.isArray(rows) && rows[0] ? rows[0].value : null;
  return value && typeof value === 'object' ? value : {};
}
