/**
 * Copy every image the website and the ERP link to in Firebase Storage into
 * Supabase Storage (bucket `web-images`), then rewrite the links. Stage 6 of
 * removing Firebase, STAGE6_IMAGES.md.
 *
 *   npx tsx scripts/moveImagesToSupabase.ts                 # dry run: report only
 *   npx tsx scripts/moveImagesToSupabase.ts --copy          # create the bucket if missing, copy files
 *   npx tsx scripts/moveImagesToSupabase.ts --rewrite       # point links at the copies
 *   npx tsx scripts/moveImagesToSupabase.ts --undo <map>    # put the old links back
 *
 * --copy and --rewrite can be given together. Both can be re-run: a copy that
 * is already there is checked and skipped, and a link already rewritten no
 * longer matches. A link is rewritten ONLY when its copy has been verified
 * (same size, served publicly). Links to files Firebase no longer has (404)
 * are reported and left alone.
 *
 * WHERE LINKS ARE
 *   web_products.image_url, web_products.thumbnail_url   (the shop)
 *   web_settings.value                                    (banners, spotlights, categories, branding)
 *   web_recipe_chats.messages                             (product cards in old chats)
 *   products.image_url                                    (the ERP's own table; owner approved 28 Nov)
 *
 * Every rewrite run writes image-move-map-<time>.json beside it: old link ->
 * new link, nothing else (no customer data). --undo with that file reverses it.
 *
 * Uses the service role key from .env. Firebase is read through its public
 * download links, so it needs no Firebase sign-in.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { WEB_IMAGES_BUCKET, MAX_IMAGE_BYTES, IMAGE_TYPES, publicImageUrl, destPathFor, FIREBASE_LINK_RE } from '../imageUpload.ts';

const args = process.argv.slice(2);
const COPY = args.includes('--copy');
const REWRITE = args.includes('--rewrite');
const UNDO = args.includes('--undo') ? args[args.indexOf('--undo') + 1] : null;

const env: Record<string, string> = {};
for (const l of readFileSync('.env', 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}
const SB = (process.env.SUPABASE_URL || env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
if (!SB || !KEY) { console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be in .env.'); process.exit(1); }
const H = { apikey: KEY, Authorization: `Bearer ${KEY}` };

async function sbAll<T>(path: string): Promise<T[]> {
  let out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const r = await fetch(`${SB}/rest/v1/${path}`, { headers: { ...H, Range: `${from}-${from + 999}` } });
    if (!r.ok) throw new Error(`read ${path.split('?')[0]}: ${r.status} ${(await r.text()).slice(0, 200)}`);
    const page = await r.json() as T[];
    out = out.concat(page);
    if (page.length < 1000) return out;
  }
}
async function patch(table: string, filter: string, body: Record<string, unknown>): Promise<void> {
  const r = await fetch(`${SB}/rest/v1/${table}?${filter}`, {
    method: 'PATCH', headers: { ...H, 'Content-Type': 'application/json', Prefer: 'return=minimal' }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`update ${table} ${filter}: ${r.status} ${(await r.text()).slice(0, 200)}`);
}

// --- the rows that hold links ----------------------------------------------------------------
type Target = {
  table: string; filter: string; column: string; value: unknown; json: boolean;
  /** web_ tables record when a row changed; the ERP's products table has no such column. */
  stamp: boolean;
};

async function loadTargets(): Promise<Target[]> {
  const t: Target[] = [];
  for (const r of await sbAll<{ id: string; image_url: string | null; thumbnail_url: string | null }>('web_products?select=id,image_url,thumbnail_url')) {
    t.push({ table: 'web_products', filter: `id=eq.${encodeURIComponent(r.id)}`, column: 'image_url', value: r.image_url, json: false, stamp: true });
    t.push({ table: 'web_products', filter: `id=eq.${encodeURIComponent(r.id)}`, column: 'thumbnail_url', value: r.thumbnail_url, json: false, stamp: true });
  }
  for (const r of await sbAll<{ key: string; value: unknown }>('web_settings?select=key,value')) {
    t.push({ table: 'web_settings', filter: `key=eq.${encodeURIComponent(r.key)}`, column: 'value', value: r.value, json: true, stamp: true });
  }
  for (const r of await sbAll<{ id: string; messages: unknown }>('web_recipe_chats?select=id,messages')) {
    t.push({ table: 'web_recipe_chats', filter: `id=eq.${encodeURIComponent(r.id)}`, column: 'messages', value: r.messages, json: true, stamp: true });
  }
  for (const r of await sbAll<{ id: string | number; image_url: string | null }>('products?select=id,image_url')) {
    t.push({ table: 'products', filter: `id=eq.${encodeURIComponent(String(r.id))}`, column: 'image_url', value: r.image_url, json: false, stamp: false });
  }
  return t;
}

const FB_RE = FIREBASE_LINK_RE;
const textOf = (t: Target) => t.json ? JSON.stringify(t.value ?? null) : String(t.value ?? '');


// --- undo ----------------------------------------------------------------------------------------
async function rewriteAll(map: Map<string, string>, label: string): Promise<number> {
  const targets = await loadTargets();
  let rows = 0;
  for (const t of targets) {
    const before = textOf(t);
    let after = before;
    for (const [from, to] of map) if (after.includes(from)) after = after.split(from).join(to);
    if (after === before) continue;
    const body: Record<string, unknown> = { [t.column]: t.json ? JSON.parse(after) : after };
    if (t.stamp) body.updated_at = new Date().toISOString();
    await patch(t.table, t.filter, body);
    rows++;
  }
  console.log(`${label}: ${rows} row/column value(s) changed.`);
  return rows;
}

if (UNDO) {
  const map = JSON.parse(readFileSync(UNDO, 'utf8')) as Record<string, string>;
  const reverse = new Map(Object.entries(map).map(([from, to]) => [to, from]));
  console.log(`Undo: putting back ${reverse.size} link(s) from ${UNDO}.`);
  await rewriteAll(reverse, 'Undo');
  process.exit(0);
}

// --- inventory -------------------------------------------------------------------------------------
const targets = await loadTargets();
const places = new Map<string, Set<string>>();
for (const t of targets) for (const m of textOf(t).matchAll(FB_RE)) {
  if (!places.has(m[0])) places.set(m[0], new Set());
  places.get(m[0])!.add(`${t.table}.${t.column}`);
}
// Every Firebase host mention must be a link the pattern understood; one it did
// not would silently keep pointing at Firebase.
let unmatched = 0;
for (const t of targets) {
  const text = textOf(t);
  const mentions = text.split('firebasestorage.googleapis.com').length - 1;
  const matched = [...text.matchAll(FB_RE)].length;
  if (mentions !== matched) { unmatched += mentions - matched; console.log(`   NOT UNDERSTOOD: ${mentions - matched} Firebase mention(s) in ${t.table}.${t.column} ${t.filter}`); }
}
if (unmatched) console.log(`*** ${unmatched} Firebase mention(s) the script cannot rewrite. Fix before deleting Firebase.`);

const perPlace: Record<string, number> = {};
for (const s of places.values()) for (const p of s) perPlace[p] = (perPlace[p] ?? 0) + 1;
console.log(`Firebase image links: ${places.size} distinct`);
for (const [p, n] of Object.entries(perPlace).sort()) console.log(`   ${String(n).padStart(4)}  ${p}`);

// --- check the bucket ------------------------------------------------------------------------------
const bucketRes = await fetch(`${SB}/storage/v1/bucket/${WEB_IMAGES_BUCKET}`, { headers: H });
let bucketExists = bucketRes.ok;
console.log(`\nBucket ${WEB_IMAGES_BUCKET}: ${bucketExists ? 'exists' : 'missing'}`);
if (!bucketExists && COPY) {
  const r = await fetch(`${SB}/storage/v1/bucket`, {
    method: 'POST', headers: { ...H, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: WEB_IMAGES_BUCKET, name: WEB_IMAGES_BUCKET, public: true, file_size_limit: MAX_IMAGE_BYTES, allowed_mime_types: Object.keys(IMAGE_TYPES) }),
  });
  if (!r.ok) { console.error(`Could not create the bucket: ${r.status} ${(await r.text()).slice(0, 200)}`); process.exit(1); }
  bucketExists = true;
  console.log(`Created bucket ${WEB_IMAGES_BUCKET}: public read, images only, 10 MB per file.`);
}

// --- copy and verify -------------------------------------------------------------------------------
const verified = new Map<string, string>();      // firebase link -> public Supabase link
const gone: string[] = [];
const failed: string[] = [];
let copied = 0, alreadyThere = 0, bytes = 0;

const queue = [...places.keys()];
async function worker() {
  while (queue.length) {
    const url = queue.shift()!;
    try {
      // Retried, because the connection to Firebase drops now and then.
      const retry = async <T>(work: () => Promise<T>): Promise<T> => {
        for (let attempt = 1; ; attempt++) {
          try { return await work(); }
          catch (e) { if (attempt >= 5) throw e; await new Promise(res => setTimeout(res, 2000 * attempt)); }
        }
      };

      // First a HEAD: type and size, without the file. That is enough to find
      // the copy and check it, so a re-run downloads only what is missing.
      const head0 = await retry(() => fetch(url, { method: 'HEAD' }));
      if (head0.status === 404) { gone.push(url); continue; }
      if (!head0.ok) { failed.push(`${head0.status} ${url.slice(0, 120)}`); continue; }
      const type = (head0.headers.get('content-type') || '').split(';')[0].toLowerCase();
      const size = Number(head0.headers.get('content-length') || 0);
      if (!IMAGE_TYPES[type]) { failed.push(`type ${type} ${url.slice(0, 120)}`); continue; }
      const dest = destPathFor(url, type);
      const pub = publicImageUrl(SB, dest);
      bytes += size;

      const isCopied = async () => {
        const h = await retry(() => fetch(pub, { method: 'HEAD' }));
        return h.ok && size > 0 && Number(h.headers.get('content-length')) === size;
      };
      if (await isCopied()) { verified.set(url, pub); alreadyThere++; continue; }
      if (!COPY) continue;

      // The whole download is retried, body included.
      const body = await retry(async () => {
        const r = await fetch(url);
        if (!r.ok) throw new Error(`download ${r.status}`);
        return Buffer.from(await r.arrayBuffer());
      });
      if (size && body.length !== size) { failed.push(`size changed while copying ${url.slice(0, 120)}`); continue; }
      const up = await retry(() => fetch(`${SB}/storage/v1/object/${WEB_IMAGES_BUCKET}/${dest}`, {
        method: 'POST', headers: { ...H, 'Content-Type': type, 'Cache-Control': 'max-age=31536000', 'x-upsert': 'false' }, body,
      }));
      if (!up.ok) {
        const text = await up.text();
        if (!/already exists|Duplicate|409/i.test(text + up.status)) { failed.push(`upload ${up.status} ${text.slice(0, 100)}`); continue; }
      } else copied++;
      if (await isCopied()) verified.set(url, pub);
      else failed.push(`verify ${dest}`);
    } catch (err) {
      failed.push(`${err instanceof Error ? err.message : String(err)} ${url.slice(0, 120)}`);
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));

console.log(`\nFiles: ${places.size - gone.length} on Firebase, ${(bytes / 1048576).toFixed(1)} MB`);
if (COPY) console.log(`Copied now: ${copied}. Already in ${WEB_IMAGES_BUCKET}: ${alreadyThere}.`);
else console.log(`Already copied and verified: ${alreadyThere}.`);
console.log(`Verified copies: ${verified.size}`);
if (gone.length) {
  console.log(`\nAlready missing on Firebase (404), links left as they are: ${gone.length}`);
  for (const u of gone) console.log(`   ${[...places.get(u)!].join(', ')}  ${decodeURIComponent(u.split('/o/')[1].split('?')[0])}`);
}
if (failed.length) {
  console.log(`\nFailed: ${failed.length}`);
  for (const f of failed.slice(0, 20)) console.log(`   ${f}`);
}

// --- rewrite ------------------------------------------------------------------------------------------
if (!REWRITE) {
  console.log(COPY ? '\nLinks not changed. Re-run with --rewrite to point them at the copies.' : '\nDry run. Nothing written.');
  process.exit(failed.length ? 1 : 0);
}
if (failed.length) {
  console.error('\nNot rewriting: some copies failed. Fix those and re-run.');
  process.exit(1);
}
const mapFile = `image-move-map-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
writeFileSync(mapFile, JSON.stringify(Object.fromEntries(verified), null, 1));
console.log(`\nMap of old -> new links written to ${mapFile} (keep it: --undo uses it).`);
await rewriteAll(verified, 'Rewrite');
