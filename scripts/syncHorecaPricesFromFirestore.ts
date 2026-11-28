/**
 * Firestore `horecaPrices` -> Supabase `web_horeca_prices`: the catch-up before
 * Stage 4 is released (STAGE4_HORECA_RECIPES.md).
 *
 * Supabase holds the rates as they were at the 26 Oct backfill. Until Stage 4
 * ships, the dashboard keeps writing new rates to Firestore. Run this after the
 * last Firestore write, so no agreed rate is left behind, and before release.
 *
 * DRY RUN BY DEFAULT. Nothing is written without --apply. It only ever adds
 * missing rates or updates a rate to a NEWER Firestore value; it never deletes,
 * and never overwrites a Supabase rate that is as new or newer.
 *
 * Firestore's rules only let staff read these, so it needs a staff sign-in
 * token. Signed in as an admin on the local Vite site, in the browser console:
 *
 *     const { auth } = await import('/src/lib/firebase.ts');
 *     copy(await auth.currentUser.getIdToken());
 *
 *     FIREBASE_ID_TOKEN=<paste> npx tsx scripts/syncHorecaPricesFromFirestore.ts
 *     FIREBASE_ID_TOKEN=<paste> npx tsx scripts/syncHorecaPricesFromFirestore.ts --apply
 *
 * Prints counts and product ids only: no customer names or emails.
 */

import { readFileSync } from 'node:fs';
import { firestoreDocsBase } from '../firebaseAuth.ts';
import { docToObject } from '../orderMirror.ts';
import { normUnit } from '../horecaPrices.ts';
import { parseUnitScale } from '../src/lib/horecaUtils.ts';

const APPLY = process.argv.includes('--apply');

const env: Record<string, string> = {};
for (const l of readFileSync('.env', 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}
const SB_URL = (process.env.SUPABASE_URL || env.SUPABASE_URL || '').replace(/\/$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
const TOKEN = (process.env.FIREBASE_ID_TOKEN || '').trim();
if (!SB_URL || !SB_KEY) { console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be in .env.'); process.exit(1); }
if (!TOKEN) { console.error('Set FIREBASE_ID_TOKEN to a staff sign-in token. See the top of this file.'); process.exit(1); }

const H = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' };
async function sbAll<T>(path: string): Promise<T[]> {
  let out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: { ...H, Range: `${from}-${from + 999}` } });
    if (!r.ok) { console.error(`Supabase said ${r.status} for ${path.split('?')[0]}.`); process.exit(1); }
    const page = await r.json() as T[];
    out = out.concat(page);
    if (page.length < 1000) return out;
  }
}

// --- Firestore, as the staff member ----------------------------------------------------
const docs: Array<Record<string, any>> = [];
let pageToken = '';
do {
  const url = `${firestoreDocsBase()}/horecaPrices?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (!r.ok) { console.error(`Firestore said ${r.status}. An expired token (they last an hour) or a non-staff account is the usual cause.`); process.exit(1); }
  const page = await r.json() as { documents?: any[]; nextPageToken?: string };
  for (const d of page.documents ?? []) docs.push({ _id: String(d.name).split('/').pop(), ...docToObject(d) });
  pageToken = page.nextPageToken ?? '';
} while (pageToken);

// --- Supabase -----------------------------------------------------------------------------
const products = await sbAll<{ id: string }>('web_products?select=id');
const byLower = new Map<string, string[]>();
for (const p of products) byLower.set(p.id.toLowerCase(), [...(byLower.get(p.id.toLowerCase()) ?? []), p.id]);
const users = new Set((await sbAll<{ id: string }>('web_users?select=id&is_deleted=eq.false')).map(u => u.id));
const live = await sbAll<{ id: string; user_id: string; web_product_id: string; unit_label: string | null; price: number; updated_at: string | null }>(
  'web_horeca_prices?select=id,user_id,web_product_id,unit_label,price,updated_at&is_deleted=eq.false');
const liveByKey = new Map(live.map(r => [`${r.user_id}|${r.web_product_id}|${normUnit(r.unit_label)}`, r]));

// --- the same resolution the 26 Oct backfill used -------------------------------------------
const skipped: Record<string, number> = {};
const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; };
const newest = new Map<string, { uid: string; pid: string; unitLabel: string | null; price: number; updatedAt: number }>();

for (const d of docs) {
  const uid = d.userId ? String(d.userId) : '';
  if (!uid) { skip('no account (email-only rate)'); continue; }
  if (!users.has(uid)) { skip('account not in web_users'); continue; }
  if (typeof d.price !== 'number' || !(d.price >= 0)) { skip('no usable price'); continue; }
  const raw = String(d.productId ?? '').trim();
  const i = raw.indexOf('-');
  const ids = byLower.get((i === -1 ? raw : raw.slice(0, i)).toLowerCase()) ?? [];
  if (ids.length !== 1) { skip(ids.length ? 'product id ambiguous' : 'product no longer in the catalogue'); continue; }
  const unitLabel = (i === -1 ? '' : raw.slice(i + 1).trim()) || (d.unit ? String(d.unit).trim() : '') || null;
  const key = `${uid}|${ids[0]}|${normUnit(unitLabel)}`;
  const updatedAt = Number(d.updatedAt) || 0;
  const prev = newest.get(key);
  if (!prev || updatedAt > prev.updatedAt) newest.set(key, { uid, pid: ids[0], unitLabel, price: d.price, updatedAt });
}

const toInsert: Array<[string, typeof newest extends Map<string, infer V> ? V : never]> = [];
const toUpdate: Array<[string, typeof newest extends Map<string, infer V> ? V : never]> = [];
let same = 0, supabaseNewer = 0;
for (const [key, f] of newest) {
  const s = liveByKey.get(key);
  if (!s) { toInsert.push([key, f]); continue; }
  const sAt = s.updated_at ? Date.parse(s.updated_at) : 0;
  if (Number(s.price) === f.price) { same++; continue; }
  if (f.updatedAt > sAt) toUpdate.push([key, f]); else supabaseNewer++;
}

console.log(`Firestore rate documents: ${docs.length} -> ${newest.size} distinct (customer, product, pack size)`);
console.log(`Supabase live rates: ${live.length}`);
console.log(`\nAlready the same:              ${same}`);
console.log(`Supabase is newer, left alone: ${supabaseNewer}`);
console.log(`Missing in Supabase, to add:   ${toInsert.length}`);
console.log(`Newer in Firestore, to update: ${toUpdate.length}`);
if (Object.keys(skipped).length) {
  console.log('\nSkipped Firestore documents:');
  for (const [why, n] of Object.entries(skipped)) console.log(`   ${String(n).padStart(5)}  ${why}`);
}
for (const [label, list] of [['to add', toInsert], ['to update', toUpdate]] as const) {
  if (list.length) console.log(`\nSome ${label}: ${list.slice(0, 15).map(([, f]) => `${f.pid} ${JSON.stringify(f.unitLabel ?? '(default)')}`).join(', ')}`);
}

if (!APPLY) { console.log('\nDry run. Nothing written. Re-run with --apply to write.'); process.exit(0); }

// --- write ---------------------------------------------------------------------------------
const fieldsFor = (f: { unitLabel: string | null; price: number; updatedAt: number }) => {
  const scale = f.unitLabel ? parseUnitScale(f.unitLabel) : 0;
  return {
    price: f.price, unit: f.unitLabel, base_price: scale > 0 ? Number((f.price / scale).toFixed(2)) : f.price,
    base_unit: 'Kg', set_by: 'firestore-catchup', updated_at: new Date(f.updatedAt || Date.now()).toISOString(),
  };
};
let wrote = 0;
for (const [key, f] of toUpdate) {
  const s = liveByKey.get(key)!;
  const r = await fetch(`${SB_URL}/rest/v1/web_horeca_prices?id=eq.${encodeURIComponent(s.id)}&is_deleted=eq.false`, {
    method: 'PATCH', headers: { ...H, Prefer: 'return=minimal' }, body: JSON.stringify(fieldsFor(f)),
  });
  if (!r.ok) { console.error(`update ${s.id} failed: ${r.status} ${(await r.text()).slice(0, 200)}`); process.exit(1); }
  wrote++;
}
for (let i = 0; i < toInsert.length; i += 200) {
  const rows = toInsert.slice(i, i + 200).map(([, f], j) => ({
    id: `hp_fs_${Date.now().toString(36)}_${i + j}`, user_id: f.uid, web_product_id: f.pid, unit_label: f.unitLabel,
    created_at: new Date(f.updatedAt || Date.now()).toISOString(), ...fieldsFor(f),
  }));
  const r = await fetch(`${SB_URL}/rest/v1/web_horeca_prices`, { method: 'POST', headers: { ...H, Prefer: 'return=minimal' }, body: JSON.stringify(rows) });
  if (!r.ok) { console.error(`insert batch ${i} failed: ${r.status} ${(await r.text()).slice(0, 200)}`); process.exit(1); }
  wrote += rows.length;
}
console.log(`\nWrote ${wrote} rate(s).`);
