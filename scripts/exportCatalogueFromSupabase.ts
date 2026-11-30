#!/usr/bin/env -S npx tsx
/**
 * Supabase catalogue -> JSON files in the Firestore document shape, every field
 * kept (it uses the same rowToDoc the admin write route uses).
 *
 * Two uses:
 *   - a point-in-time backup before anything risky;
 *   - the first half of rolling Stage 2 back (STAGE2_ADMIN_WRITES.md): after
 *     release, Supabase holds edits that Firestore never saw, so a rollback
 *     must carry them back. Writing these documents into Firestore needs a
 *     Firebase service account, which this repo does not hold, so that step is
 *     deliberately not automated here.
 *
 * Read-only. Uses the anon key: products, options and settings are public
 * catalogue data under row level security.
 *
 *   npx tsx scripts/exportCatalogueFromSupabase.ts [outDir]
 *   default outDir: ../catalogue-export-<date>
 */

import { mkdir, readFile, writeFile } from 'fs/promises';
import { rowToDoc } from '../catalogueWrite.ts';

const SETTINGS_KEYS = ['heroBanners', 'categoriesConfig', 'categoryImages', 'spotlights', 'branding', 'promotions'];
const outDir = process.argv[2] || `../catalogue-export-${new Date().toISOString().slice(0, 10)}`;

const env: Record<string, string> = {};
try {
  for (const l of (await readFile('.env', 'utf8')).split('\n')) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
} catch { /* environment only */ }
const url = (process.env.SUPABASE_URL || env.SUPABASE_URL || env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
const key = process.env.SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || env.VITE_SUPABASE_ANON_KEY || '';
if (!url || !key) { console.error('Set SUPABASE_URL and SUPABASE_ANON_KEY (or the VITE_ versions).'); process.exit(1); }

async function all(path: string): Promise<any[]> {
  const rows: any[] = [];
  for (let from = 0; ; from += 1000) {
    const r = await fetch(`${url}/rest/v1/${path}`, { headers: { apikey: key, Authorization: `Bearer ${key}`, Range: `${from}-${from + 999}` } });
    if (!r.ok) throw new Error(`${path.split('?')[0]}: ${r.status} ${(await r.text()).slice(0, 200)}`);
    const page = await r.json();
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}

const products = await all('web_products?select=*&order=id.asc');
const variants = await all('web_product_variants?select=*&order=id.asc');
const byProduct = new Map<string, any[]>();
for (const v of variants) if (!v.is_deleted) byProduct.set(v.web_product_id, [...(byProduct.get(v.web_product_id) ?? []), v]);
const docs = products.map(p => rowToDoc(p, byProduct.get(p.id) ?? []));

const settings: Record<string, unknown> = {};
for (const row of await all(`web_settings?select=key,value&key=in.(${SETTINGS_KEYS.join(',')})`)) settings[row.key] = row.value;

await mkdir(outDir, { recursive: true });
await writeFile(`${outDir}/products.json`, JSON.stringify(docs, null, 1));
await writeFile(`${outDir}/settings.json`, JSON.stringify(settings, null, 1));
console.log(`Exported ${docs.length} products and ${Object.keys(settings).length} settings to ${outDir}`);
