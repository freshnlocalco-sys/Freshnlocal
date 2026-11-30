/**
 * The admin dashboard's only way to change the catalogue (Stage 2 of removing
 * Firebase, STAGE2_ADMIN_WRITES.md).
 *
 * Every call goes to POST /api/admin/catalogue-write, which checks the caller
 * is staff, validates the change and writes web_products / web_settings with
 * the service role key. Nothing here writes Firestore, and nothing here touches
 * Supabase directly: the browser holds only the anon key, which can read the
 * catalogue but never write it.
 *
 * Every function THROWS on failure, with a message fit for a toast. Callers
 * show success only after the server confirms, never optimistically.
 *
 * Fields use the camelCase product shape the dashboard already builds. Pass
 * undefined to leave a field alone, null to clear it.
 */

import { getCallerToken } from './callerToken';
import { readApiJson } from './apiJson';
import type { Product } from '../store/useCart';

type Fields = Partial<Product> & Record<string, unknown>;

export interface WriteResult {
  ok: true;
  written?: string[];
  created?: string[];
  deleted?: string[];
  value?: Record<string, unknown>;
}

/** Largest batch the server accepts; bigger lists are sent in pieces. */
const CHUNK = 500;

async function idToken(): Promise<string> {
  const { token } = await getCallerToken();
  if (!token) throw new Error('You are signed out. Sign in again and retry.');
  return token;
}

async function send(body: Record<string, unknown>): Promise<WriteResult> {
  const res = await fetch('/api/admin/catalogue-write', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, idToken: await idToken() }),
  });
  const result = await readApiJson<WriteResult & { details?: string[] }>(res);
  if (!result.ok) {
    console.error('[CATALOGUE WRITE] failed:', result.reason);
    // The server's own message is already written for staff ("The change was
    // not valid.", "You do not have access..."). Show it, with the first detail.
    throw new Error(result.reason?.replace(/^\d+\s*/, '') || 'The change could not be saved.');
  }
  const data = result.data as WriteResult & { details?: string[] };
  return data;
}

/**
 * Drop undefined values, and the temporary `id` the spreadsheet import puts
 * on each option (`v_<time>_1`), which is UI bookkeeping, not product data.
 * Everything else goes to the server as is, where unknown fields are refused.
 */
function clean(fields: Fields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (k === 'variants' && Array.isArray(v)) {
      out[k] = v.map(opt => {
        if (!opt || typeof opt !== 'object') return opt;
        const { id: _uiId, ...rest } = opt as Record<string, unknown>;
        return Object.fromEntries(Object.entries(rest).filter(([, x]) => x !== undefined));
      });
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * A new product id in the same 20-character form as every existing id, for
 * screens that need the id before saving (the spreadsheet import). The server
 * refuses an id that already exists or was deleted, so a clash cannot
 * overwrite anything.
 */
export function newClientProductId(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
}

/**
 * Create products, or merge into existing ones. Omit `id` to create; the
 * server assigns one and returns it in `created`.
 */
export async function upsertProducts(products: Fields[]): Promise<WriteResult> {
  const merged: WriteResult = { ok: true, written: [], created: [] };
  for (let i = 0; i < products.length; i += CHUNK) {
    const r = await send({ op: 'product.upsert', products: products.slice(i, i + CHUNK).map(clean) });
    merged.written!.push(...(r.written ?? []));
    merged.created!.push(...(r.created ?? []));
  }
  return merged;
}

/** Change some fields on existing products. */
export async function patchProducts(patches: Array<{ id: string; fields: Fields }>): Promise<WriteResult> {
  const merged: WriteResult = { ok: true, written: [] };
  for (let i = 0; i < patches.length; i += CHUNK) {
    const r = await send({
      op: 'product.patch',
      patches: patches.slice(i, i + CHUNK).map(p => ({ id: p.id, fields: clean(p.fields) })),
    });
    merged.written!.push(...(r.written ?? []));
  }
  return merged;
}

/** One product, some fields. */
export const patchProduct = (id: string, fields: Fields) => patchProducts([{ id, fields }]);

/** Soft delete: hidden from the shop at once, kept for the ERP's links. */
export async function deleteProducts(ids: string[]): Promise<WriteResult> {
  const merged: WriteResult = { ok: true, deleted: [] };
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await send({ op: 'product.delete', ids: ids.slice(i, i + CHUNK) });
    merged.deleted!.push(...(r.deleted ?? []));
  }
  return merged;
}

export type SettingsKey =
  | 'heroBanners' | 'categoriesConfig' | 'categoryImages'
  | 'spotlights' | 'branding' | 'promotions';

/**
 * Write one public settings row. 'merge' replaces only the top-level keys you
 * pass (like the old setDoc merge, except that a key's value is replaced whole,
 * so removing an entry from a mapping really removes it). 'replace' replaces
 * the entire row.
 */
export async function writeSetting(
  key: SettingsKey,
  value: Record<string, unknown>,
  mode: 'merge' | 'replace' = 'merge'
): Promise<WriteResult> {
  return send({ op: 'settings.write', key, value, mode });
}
