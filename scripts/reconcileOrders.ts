/**
 * Firestore `orders` against Supabase `web_orders`, before Stage 3 is released.
 * READ-ONLY: it writes nothing, anywhere.
 *
 * Until Stage 3 the admin dashboard listed Firestore's orders. From Stage 3 it
 * lists web_orders. An order that is live in Firestore but missing or deleted
 * in Supabase would disappear from the dashboard on release day, so this
 * finds those first.
 *
 * Firestore's rules only let staff list orders, so it needs a staff sign-in
 * token. Signed in as an admin on the local Vite site, in the browser console:
 *
 *     const { auth } = await import('/src/lib/firebase.ts');
 *     copy(await auth.currentUser.getIdToken());
 *
 * then, within the hour the token lasts:
 *
 *     FIREBASE_ID_TOKEN=<paste> npx tsx scripts/reconcileOrders.ts
 *
 * Prints order numbers and counts only: no names, phones, emails or addresses.
 * Supabase is read with the service role key from .env.
 */

import { readFileSync } from 'node:fs';
import { firestoreDocsBase } from '../firebaseAuth.ts';
import { docToObject } from '../orderMirror.ts';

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

// --- Firestore, as the staff member -----------------------------------------------
type FsOrder = { id: string; orderNumber?: string; status?: string; totalAmount?: number; createdAt?: number; items?: unknown[] };
const firestore: FsOrder[] = [];
let pageToken = '';
do {
  const url = `${firestoreDocsBase()}/orders?pageSize=300${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (!r.ok) {
    console.error(`Firestore said ${r.status}. An expired token (they last an hour) or a non-staff account is the usual cause.`);
    process.exit(1);
  }
  const page = await r.json() as { documents?: any[]; nextPageToken?: string };
  for (const d of page.documents ?? []) {
    const o = docToObject(d);
    firestore.push({ id: String(d.name).split('/').pop()!, ...o });
  }
  pageToken = page.nextPageToken ?? '';
} while (pageToken);

// --- Supabase ------------------------------------------------------------------------
const sr = await fetch(`${SB_URL}/rest/v1/web_orders?select=id,order_number,status,total_amount,is_deleted,created_at,web_order_items(id)&limit=10000`, {
  headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
});
if (!sr.ok) { console.error(`Supabase said ${sr.status}.`); process.exit(1); }
const supa = await sr.json() as Array<{ id: string; order_number: string | null; status: string; total_amount: number; is_deleted: boolean; created_at: string; web_order_items: unknown[] }>;
const byId = new Map(supa.map(o => [o.id, o]));
const fsIds = new Set(firestore.map(o => o.id));

const label = (o: { id: string; orderNumber?: string | null; order_number?: string | null }) => `${o.orderNumber ?? o.order_number ?? '(no number)'} ${o.id}`;

const missing = firestore.filter(o => !byId.has(o.id));
const deletedInSupabase = firestore.filter(o => byId.get(o.id)?.is_deleted);
const onlyInSupabase = supa.filter(o => !o.is_deleted && !fsIds.has(o.id));
const statusDiff: string[] = [];
const totalDiff: string[] = [];
const lineDiff: string[] = [];
for (const f of firestore) {
  const s = byId.get(f.id);
  if (!s || s.is_deleted) continue;
  if (String(f.status ?? 'pending') !== s.status) statusDiff.push(`${label(f)}  firestore=${f.status}  supabase=${s.status}`);
  if (Math.abs(Number(f.totalAmount ?? 0) - Number(s.total_amount ?? 0)) > 0.005) totalDiff.push(`${label(f)}  firestore=${f.totalAmount}  supabase=${s.total_amount}`);
  const fLines = Array.isArray(f.items) ? f.items.length : 0;
  if (fLines !== (s.web_order_items?.length ?? 0)) lineDiff.push(`${label(f)}  firestore=${fLines}  supabase=${s.web_order_items?.length ?? 0}`);
}

const show = (title: string, rows: string[], note: string) => {
  console.log(`\n${title}: ${rows.length}${rows.length ? `  -- ${note}` : ''}`);
  for (const r of rows.slice(0, 60)) console.log(`   ${r}`);
  if (rows.length > 60) console.log(`   ... and ${rows.length - 60} more`);
};

console.log(`Firestore orders (live there): ${firestore.length}`);
console.log(`Supabase orders: ${supa.length} (${supa.filter(o => !o.is_deleted).length} live, ${supa.filter(o => o.is_deleted).length} soft-deleted)`);

show('Live in Firestore, MISSING from Supabase', missing.map(label),
  'these would vanish from the dashboard. Copy them before release (POST /api/orders/mirror as staff, or erpMirror.mirrorOrderToSupabase).');
show('Live in Firestore, DELETED in Supabase', deletedInSupabase.map(label),
  'these would vanish from the dashboard. Decide per order whether the delete was meant.');
show('Live in Supabase, not in Firestore', onlyInSupabase.map(label),
  'these will APPEAR on the dashboard: usually a Firestore copy that failed at checkout, or a delete that never reached Supabase.');
show('Status differs', statusDiff, 'Supabase wins after release. The ERP writes status too, so some of these are expected.');
show('Total differs', totalDiff, 'Supabase wins after release.');
show('Line count differs', lineDiff, 'Supabase wins after release.');
