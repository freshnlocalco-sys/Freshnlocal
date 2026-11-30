/**
 * Offline tests for catalogueWrite.ts: validation, request parsing, the
 * row <-> document round trip, and authorization. No network: fetch is
 * stubbed, and nothing here can reach Supabase, Google or the live site.
 *
 *   npx tsx --test catalogueWrite.test.ts
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  validateProductFields, parseRequest, rowToDoc, mergeDoc, newProductId, ID_RE,
  handleCatalogueWrite, MAX_ROWS,
} from './catalogueWrite.ts';
import { transformProduct } from './catalogueTransform.mjs';

describe('validateProductFields', () => {
  test('accepts a normal product edit', () => {
    assert.deepEqual(validateProductFields({
      name: 'Black Carrot', price: 125, inStock: true, imageUrl: 'https://example.com/a.jpg',
      variants: [{ unit: '1 Kg', price: 240, horecaQuantityValue: 1 }], itemCode: 475, updatedAt: Date.now(),
    }), []);
  });
  test('refuses unknown fields instead of dropping them', () => {
    const e = validateProductFields({ name: 'x', isAdmin: true });
    assert.equal(e.length, 1); assert.match(e[0], /isAdmin is not an allowed/);
  });
  test('refuses negative and non-numeric amounts', () => {
    assert.equal(validateProductFields({ price: -1 }).length, 1);
    assert.equal(validateProductFields({ price: 'abc' }).length, 1);
    assert.equal(validateProductFields({ stock: Number.NaN }).length, 1);
    assert.equal(validateProductFields({ stock: Infinity }).length, 1);
  });
  test('allows a negative orderIndex (it is a position, not an amount)', () => {
    assert.deepEqual(validateProductFields({ orderIndex: -5 }), []);
  });
  test('image addresses must be https', () => {
    assert.equal(validateProductFields({ imageUrl: 'javascript:alert(1)' }).length, 1);
    assert.equal(validateProductFields({ imageUrl: 'data:image/png;base64,AAAA' }).length, 1);
    assert.equal(validateProductFields({ imageUrl: 'http://example.com/a.jpg' }).length, 1);
    assert.deepEqual(validateProductFields({ imageUrl: '' }), []);
  });
  test('checks option fields and option count', () => {
    assert.equal(validateProductFields({ variants: [{ unit: '1 kg', bogus: 1 }] }).length, 1);
    assert.equal(validateProductFields({ variants: [{ price: -3 }] }).length, 1);
    assert.equal(validateProductFields({ variants: Array.from({ length: 31 }, () => ({})) }).length, 1);
    assert.equal(validateProductFields({ variants: 'no' }).length, 1);
  });
  test('null clears and undefined is ignored', () => {
    assert.deepEqual(validateProductFields({ metaDescription: null, price: undefined }), []);
  });
  test('length limits', () => {
    assert.equal(validateProductFields({ name: 'x'.repeat(501) }).length, 1);
    assert.deepEqual(validateProductFields({ description: 'x'.repeat(20_000) }), []);
    assert.equal(validateProductFields({ description: 'x'.repeat(20_001) }).length, 1);
  });
});

describe('parseRequest', () => {
  test('unknown op is refused', () => {
    assert.equal(parseRequest({ op: 'product.drop' }).ok, false);
  });
  test('batch is all-or-nothing', () => {
    const r = parseRequest({ op: 'product.patch', patches: [
      { id: 'abc', fields: { price: 10 } }, { id: 'def', fields: { price: -1 } },
    ] });
    assert.equal(r.ok, false);
  });
  test(`more than ${MAX_ROWS} rows is refused`, () => {
    const ids = Array.from({ length: MAX_ROWS + 1 }, (_, i) => `p${i}`);
    assert.equal(parseRequest({ op: 'product.delete', ids }).ok, false);
    assert.equal(parseRequest({ op: 'product.delete', ids: ids.slice(0, MAX_ROWS) }).ok, true);
  });
  test('ids must be plain', () => {
    assert.equal(parseRequest({ op: 'product.delete', ids: ['a,b'] }).ok, false);
    assert.equal(parseRequest({ op: 'product.delete', ids: ['"x"'] }).ok, false);
    assert.equal(parseRequest({ op: 'product.delete', ids: ['../x'] }).ok, false);
  });
  test('settings keys are limited to the six public ones', () => {
    assert.equal(parseRequest({ op: 'settings.write', key: 'categoriesConfig', value: { a: 1 } }).ok, true);
    assert.equal(parseRequest({ op: 'settings.write', key: 'secrets', value: { a: 1 } }).ok, false);
    assert.equal(parseRequest({ op: 'settings.write', key: 'branding', value: [] }).ok, false);
    assert.equal(parseRequest({ op: 'settings.write', key: 'branding', value: {}, mode: 'deep' }).ok, false);
  });
});

describe('ids', () => {
  test('new ids look like Firestore auto ids', () => {
    const id = newProductId();
    assert.equal(id.length, 20); assert.ok(ID_RE.test(id));
    assert.notEqual(newProductId(), id);
  });
});

describe('mergeDoc', () => {
  test('undefined ignored, null clears, values replace, variants replaced whole', () => {
    const out = mergeDoc({ a: 1, b: 2, variants: [{ unit: '1 kg' }, { unit: '2 kg' }] },
      { a: undefined, b: null, c: 3, variants: [{ unit: '5 kg' }] });
    assert.deepEqual(out, { a: 1, c: 3, variants: [{ unit: '5 kg' }] });
  });
});

/**
 * The property everything rests on: reading a live row back into a document
 * and running the transform again must reproduce the same row. If it did not,
 * every edit -- even changing one price -- would quietly rewrite other fields.
 * Checked against every product in the 28 Nov backup when it is present.
 */
describe('rowToDoc round trip', () => {
  const dir = '../backup-catalogue-2026-11-28';
  const have = existsSync(`${dir}/web_products.json`);
  test('every backed-up product survives row -> doc -> row unchanged', { skip: !have && 'backup not present' }, () => {
    const products = JSON.parse(readFileSync(`${dir}/web_products.json`, 'utf8')) as Record<string, any>[];
    const variants = JSON.parse(readFileSync(`${dir}/web_product_variants.json`, 'utf8')) as Record<string, any>[];
    const byProduct = new Map<string, Record<string, any>[]>();
    for (const v of variants) if (!v.is_deleted) byProduct.set(v.web_product_id, [...(byProduct.get(v.web_product_id) ?? []), v]);

    const productCols = ['name', 'category', 'sub_category', 'description', 'meta_description', 'image_url', 'thumbnail_url',
      'order_index', 'use_base_pricing', 'base_price', 'base_unit', 'base_original_price', 'base_horeca_price',
      'in_stock', 'stock', 'unit', 'quantity_value', 'quantity_unit', 'pack_size', 'price', 'original_price',
      'horeca_price', 'horeca_unit', 'has_own_variants', 'item_code', 'is_deactivated'];
    const variantCols = ['id', 'sku', 'unit', 'quantity_value', 'quantity_unit', 'pack_size', 'price', 'original_price',
      'horeca_price', 'horeca_unit', 'horeca_quantity_value', 'horeca_quantity_unit', 'position'];
    const norm = (v: unknown) => (v === undefined ? null : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v);

    let checked = 0;
    const problems: string[] = [];
    for (const row of products) {
      if (row.is_deleted) continue;
      const vrows = byProduct.get(row.id) ?? [];
      const out = transformProduct(rowToDoc(row, vrows));
      assert.ok(out, `${row.id} produced no row`);
      for (const c of productCols) {
        if (JSON.stringify(norm(out!.product[c])) !== JSON.stringify(norm(row[c]))) problems.push(`${row.id}.${c}: ${JSON.stringify(row[c])} -> ${JSON.stringify(out!.product[c])}`);
      }
      const before = [...vrows].sort((a, b) => a.position - b.position);
      if (before.length !== out!.variants.length) problems.push(`${row.id}: ${before.length} options -> ${out!.variants.length}`);
      before.forEach((v, i) => {
        for (const c of variantCols) {
          const a = norm(v[c]), b = norm(out!.variants[i]?.[c]);
          if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`${row.id} option ${i}.${c}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
        }
      });
      checked++;
    }
    assert.ok(checked > 400, `only ${checked} products checked`);
    assert.deepEqual(problems.slice(0, 15), [], `${problems.length} differences`);
  });
});

describe('authorization (network stubbed)', () => {
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  let role: { role: string; is_deleted: boolean } | null;
  let calls: string[];

  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://stub.invalid';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub-key';
    calls = [];
    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url);
      calls.push(u.replace(/\?.*$/, ''));
      if (u.includes('identitytoolkit')) {
        return new Response(JSON.stringify({ users: [{ localId: 'UID123' }] }), { status: 200 });
      }
      if (u.includes('/rest/v1/web_users')) {
        return new Response(JSON.stringify(role ? [role] : []), { status: 200 });
      }
      throw new Error(`unexpected network call in test: ${u}`);
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env = { ...env };
  });

  test('no token: 401 and nothing written', async () => {
    role = { role: 'admin', is_deleted: false };
    const r = await handleCatalogueWrite({ op: 'product.delete', ids: ['abc'] });
    assert.equal(r.status, 401);
    assert.ok(!calls.some(c => c.includes('web_products')));
  });
  test('customer: 403', async () => {
    role = { role: 'customer', is_deleted: false };
    const r = await handleCatalogueWrite({ idToken: 'tok', op: 'product.delete', ids: ['abc'] });
    assert.equal(r.status, 403);
    assert.ok(!calls.some(c => c.includes('web_products')));
  });
  test('deleted admin: 403', async () => {
    role = { role: 'admin', is_deleted: true };
    assert.equal((await handleCatalogueWrite({ idToken: 'tok', op: 'product.delete', ids: ['abc'] })).status, 403);
  });
  test('unknown user: 403', async () => {
    role = null;
    assert.equal((await handleCatalogueWrite({ idToken: 'tok', op: 'product.delete', ids: ['abc'] })).status, 403);
  });
  test('role in the request body is ignored', async () => {
    role = { role: 'customer', is_deleted: false };
    const r = await handleCatalogueWrite({ idToken: 'tok', role: 'admin', op: 'product.delete', ids: ['abc'] });
    assert.equal(r.status, 403);
  });
  test('admin with an invalid change: 400 before any write', async () => {
    role = { role: 'admin', is_deleted: false };
    const r = await handleCatalogueWrite({ idToken: 'tok', op: 'product.patch', patches: [{ id: 'abc', fields: { price: -1 } }] });
    assert.equal(r.status, 400);
    assert.ok(!calls.some(c => c.includes('web_products')));
  });
  test('horeca_admin passes the check (unchanged from today)', async () => {
    role = { role: 'horeca_admin', is_deleted: false };
    const r = await handleCatalogueWrite({ idToken: 'tok', op: 'product.patch', patches: [{ id: 'abc', fields: { price: -1 } }] });
    assert.equal(r.status, 400); // got past authorization to validation
  });
  test('not configured: 503', async () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.equal((await handleCatalogueWrite({ idToken: 'tok', op: 'product.delete', ids: ['abc'] })).status, 503);
  });
});
