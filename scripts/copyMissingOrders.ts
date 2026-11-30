/**
 * Before release: bring Supabase's orders up to date with Firestore, so no
 * order vanishes from the dashboard or a customer's history when the website
 * stops reading Firestore (STAGE3_ORDERS.md).
 *
 * The 30 Nov 2026 reconcile found:
 *   - 71 orders live in Firestore and absent from Supabase, 68 of them from
 *     November, all finished (delivered, takeaway, cancelled, ready);
 *   - 23 orders whose status moved on in Firestore (the live dashboard) and
 *     never reached Supabase.
 *
 * WHAT IT DOES
 *   1. Copies each order that is live in Firestore and has NO row in Supabase,
 *      through the same mirrorOrderToSupabase the checkout uses. An order whose
 *      status is pending or confirmed is NOT copied: those are the statuses the
 *      ERP imports, and copying one would put it on the packing floor. They are
 *      listed for a person to decide.
 *   2. For an order live in both, moves Supabase's status FORWARD to
 *      Firestore's when Firestore's is further along (pending < confirmed <
 *      ready/shipped < takeaway/delivered). Never backwards. Any disagreement
 *      involving "cancelled" is listed, not changed. If Firestore has already
 *      awarded the order's points and Supabase has not, that flag is carried
 *      too, so points are never paid twice.
 *
 * WHAT IT NEVER DOES
 *   Touch orders deleted in Supabase (the 29 Oct clear-out was deliberate),
 *   delete anything, change lines or totals of an order already in Supabase,
 *   or send email.
 *
 * Dry run by default. Signs in to Firestore as staff (password asked in the
 * terminal, hidden). Prints order numbers and counts only.
 *
 *   npx tsx scripts/copyMissingOrders.ts            # report
 *   npx tsx scripts/copyMissingOrders.ts --apply    # write
 */
import { readFileSync } from 'node:fs';
import { readCollectionAsStaff } from './lib/firestoreAsStaff.ts';

const APPLY = process.argv.includes('--apply');

// erpMirror reads its settings from process.env; load .env before importing it.
for (const l of readFileSync('.env', 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}
const { mirrorOrderToSupabase, patchLiveOrder, supabaseConfigured } = await import('../erpMirror.ts');
if (!supabaseConfigured()) { console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be in .env.'); process.exit(1); }

const SB_URL = process.env.SUPABASE_URL!.replace(/\/$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY!;

/**
 * Statuses a person decided, for orders the rules above leave alone.
 * 30 Nov 2026, owner: FNL-465347 was cancelled (Firestore said cancelled,
 * Supabase said shipped).
 */
const DECIDED: Record<string, string> = { OBXeSKfWRpXz0jQs59L8: 'cancelled' };

const RANK: Record<string, number> ={ pending: 0, confirmed: 1, ready: 2, shipped: 2, takeaway: 3, delivered: 3 };
const ERP_IMPORTS = new Set(['pending', 'confirmed']);
const label = (o: { id: string; orderNumber?: unknown }) => `${o.orderNumber ?? '(no number)'} ${o.id}`;

const firestore = (await readCollectionAsStaff('orders')) as Array<{ id: string } & Record<string, any>>;
const sr = await fetch(`${SB_URL}/rest/v1/web_orders?select=id,status,is_deleted,points_awarded&limit=10000`, {
  headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
});
if (!sr.ok) { console.error(`Supabase said ${sr.status} reading web_orders.`); process.exit(1); }
const supa = new Map((await sr.json() as Array<{ id: string; status: string; is_deleted: boolean; points_awarded: boolean }>).map(r => [r.id, r]));

const toCopy: typeof firestore = [];
const heldErp: string[] = [];
const statusMoves: Array<{ o: typeof firestore[number]; from: string; to: string; points: boolean }> = [];
const conflicts: string[] = [];

for (const o of firestore) {
  const s = supa.get(o.id);
  const fsStatus = String(o.status ?? 'pending');
  if (!s) {
    if (ERP_IMPORTS.has(fsStatus)) heldErp.push(`${label(o)}  status=${fsStatus}`);
    else toCopy.push(o);
    continue;
  }
  if (s.is_deleted) continue;
  if (DECIDED[o.id] && s.status !== DECIDED[o.id]) {
    statusMoves.push({ o, from: s.status, to: DECIDED[o.id], points: false });
    continue;
  }
  if (s.status === fsStatus) continue;
  if (fsStatus === 'cancelled' || s.status === 'cancelled') {
    conflicts.push(`${label(o)}  firestore=${fsStatus}  supabase=${s.status}`);
    continue;
  }
  const a = RANK[fsStatus], b = RANK[s.status];
  if (a === undefined || b === undefined) { conflicts.push(`${label(o)}  firestore=${fsStatus}  supabase=${s.status}  (unknown status)`); continue; }
  if (a > b) statusMoves.push({ o, from: s.status, to: fsStatus, points: o.pointsAwarded === true && !s.points_awarded });
}

console.log(`Firestore orders: ${firestore.length}   Supabase orders: ${supa.size}`);
console.log(`\nTo copy into Supabase: ${toCopy.length}`);
for (const o of toCopy) console.log(`   ${label(o)}  ${o.status}`);
if (heldErp.length) {
  console.log(`\nNOT copied, would go to the ERP packing floor (pending/confirmed): ${heldErp.length}`);
  for (const h of heldErp) console.log(`   ${h}`);
}
console.log(`\nStatus to move forward in Supabase: ${statusMoves.length}`);
for (const m of statusMoves) console.log(`   ${label(m.o)}  ${m.from} -> ${m.to}${m.points ? '  (+ points already awarded)' : ''}`);
if (conflicts.length) {
  console.log(`\nLeft alone, needs a person: ${conflicts.length}`);
  for (const c of conflicts) console.log(`   ${c}`);
}

if (!APPLY) { console.log('\nDry run. Nothing written. Re-run with --apply to write.'); process.exit(0); }

let copied = 0, moved = 0;
const failed: string[] = [];
for (const o of toCopy) {
  try { await mirrorOrderToSupabase(o.id, o, null); copied++; }
  catch (err) { failed.push(`${label(o)}: ${(err as Error).message.slice(0, 160)}`); }
}
for (const m of statusMoves) {
  const fields: Record<string, unknown> = { status: m.to, updated_at: new Date().toISOString() };
  if (m.points) { fields.points_awarded = true; fields.points_awarded_at = new Date().toISOString(); }
  try { if (await patchLiveOrder(m.o.id, fields)) moved++; else failed.push(`${label(m.o)}: no live row`); }
  catch (err) { failed.push(`${label(m.o)}: ${(err as Error).message.slice(0, 160)}`); }
}
console.log(`\nApplied. Copied ${copied}/${toCopy.length}; statuses moved ${moved}/${statusMoves.length}.`);
if (failed.length) { console.log(`Failed ${failed.length}:`); for (const f of failed) console.log(`   ${f}`); process.exitCode = 1; }
