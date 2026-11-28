/**
 * Offline tests for imageUpload.ts: what may be uploaded, how files are named,
 * which Firebase links the copy script recognises and where it puts them, and
 * who may get an upload address. fetch is stubbed; nothing here reaches
 * Supabase, Firebase or Google.
 *
 *   npx tsx --test imageUpload.test.ts
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseUploadRequest, storedName, publicImageUrl, destPathFor, FIREBASE_LINK_RE, handleImageUploadUrl, MAX_IMAGE_BYTES,
} from './imageUpload.ts';

const FB = 'https://firebasestorage.googleapis.com/v0/b/freshnlocal-4a420.firebasestorage.app/o/';
const TOKEN = '&token=5818bf45-daf7-4375-aaec-2f4511b9a704';
const link = (encodedPath: string) => `${FB}${encodedPath}?alt=media${TOKEN}`;

describe('parseUploadRequest', () => {
  test('accepts an image in a known folder', () => {
    assert.ok(!('errors' in parseUploadRequest({ folder: 'products', contentType: 'image/jpeg', size: 1000, fileName: 'a.jpg' })));
  });
  test('refuses unknown folders, non-images, SVG, empty and oversized files', () => {
    for (const bad of [
      { folder: '../etc', contentType: 'image/png', size: 1 },
      { folder: 'orders', contentType: 'image/png', size: 1 },
      { folder: 'products', contentType: 'image/svg+xml', size: 1 },
      { folder: 'products', contentType: 'text/html', size: 1 },
      { folder: 'products', contentType: 'application/javascript', size: 1 },
      { folder: 'products', contentType: 'image/png', size: 0 },
      { folder: 'products', contentType: 'image/png', size: MAX_IMAGE_BYTES + 1 },
      { folder: 'products', contentType: 'image/png', size: '5' },
    ]) assert.ok('errors' in parseUploadRequest(bad), JSON.stringify(bad));
  });
});

describe('storedName', () => {
  test('cleans the name, takes the extension from the type, always new', () => {
    assert.equal(storedName("GREEN PUMPKIN'.JPG", 'image/png', 1, 'abc'), '1_abc_green-pumpkin.png');
    assert.equal(storedName('../../evil.html', 'image/jpeg', 1, 'abc'), '1_abc_evil.jpg');
    assert.equal(storedName('', 'image/webp', 1, 'abc'), '1_abc_image.webp');
    assert.notEqual(storedName('a.png', 'image/png'), storedName('a.png', 'image/png'));
  });
});

describe('FIREBASE_LINK_RE', () => {
  const all = (s: string) => [...s.matchAll(FIREBASE_LINK_RE)].map(m => m[0]);
  test('reads names with brackets, apostrophes and encoded spaces to the token', () => {
    for (const p of [
      'products%2F1785746598527_Oyster_mushrooms_on_white_backgr%E2%80%A6_202607281819%20(2).jpeg',
      "products%2F1785302740890_GREEN%20PUMPKIN'.jpeg",
      'categories%2F1787833398810_SAME_PHOTOSHOOT_FOR_Romaine%2C_202606131319.jpeg',
    ]) assert.deepEqual(all(`x "${link(p)}" y`), [link(p)]);
  });
  test('finds a link inside markdown and JSON without taking the closing bracket', () => {
    const l = link('products%2Fkiwi.jpg');
    assert.deepEqual(all(`![Kiwi](${l}) and more`), [l]);
    assert.deepEqual(all(JSON.stringify({ a: [{ img: l }] })), [l]);
  });
});

describe('destPathFor and publicImageUrl', () => {
  test('keeps the folder, cleans the name, adds a hash so near-duplicates stay apart', () => {
    const a = destPathFor(link('products%2F1785302740890_GREEN%20PUMPKIN\'.jpeg'), 'image/jpeg');
    assert.match(a, /^fb\/products\/1785302740890-green-pumpkin-[0-9a-f]{8}\.jpg$/);
    const b = destPathFor(link('products%2F1785302740890_GREEN_PUMPKIN.jpeg'), 'image/jpeg');
    assert.notEqual(a, b);
    assert.equal(destPathFor(link('products%2Fx.png'), 'image/png'), destPathFor(link('products%2Fx.png'), 'image/png'), 'a re-run maps to the same object');
  });
  test('public address', () => {
    assert.equal(publicImageUrl('https://p.supabase.co/', 'fb/products/a-1.jpg'),
      'https://p.supabase.co/storage/v1/object/public/web-images/fb/products/a-1.jpg');
  });
});

describe('handleImageUploadUrl', () => {
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  let calls: string[];
  let role: string | null;

  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://stub.invalid';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub-key';
    calls = [];
    role = 'admin';
    globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      calls.push(`${init.method ?? 'GET'} ${url}`);
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
      if (url.includes('identitytoolkit')) {
        const body = JSON.parse(String(init.body));
        return body.idToken === 'good' ? json({ users: [{ localId: 'staff1' }] }) : json({}, 400);
      }
      if (url.includes('/web_users?')) return json(role ? [{ role, is_deleted: false }] : []);
      if (url.includes('/storage/v1/object/upload/sign/web-images/')) {
        const path = url.split('/upload/sign/')[1];
        return json({ url: `/object/upload/sign/${path}?token=signed123` });
      }
      throw new Error(`unexpected request in test: ${url}`);
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; process.env = { ...env }; });

  const ask = (over: Record<string, unknown> = {}) =>
    handleImageUploadUrl({ idToken: 'good', folder: 'products', fileName: 'Kiwi.JPG', contentType: 'image/jpeg', size: 2048, ...over });

  test('not signed in is 401, nothing signed', async () => {
    assert.equal((await ask({ idToken: 'bad' })).status, 401);
    assert.ok(!calls.some(c => c.includes('/storage/')));
  });
  test('a customer is 403, nothing signed', async () => {
    role = 'customer';
    assert.equal((await ask()).status, 403);
    assert.ok(!calls.some(c => c.includes('/storage/')));
  });
  test('authorization comes before validation', async () => {
    role = 'customer';
    assert.equal((await ask({ contentType: 'text/html' })).status, 403);
  });
  test('a bad file is 400 with reasons', async () => {
    const r = await ask({ contentType: 'image/svg+xml' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'USER_INPUT_ERROR');
  });
  test('staff get a signed address for a new file in the right folder', async () => {
    const r = await ask();
    assert.equal(r.status, 200);
    assert.match(r.body.path, /^products\/\d+_[a-z0-9]+_kiwi\.jpg$/);
    assert.equal(r.body.uploadUrl, `https://stub.invalid/storage/v1/object/upload/sign/web-images/${r.body.path}?token=signed123`);
    assert.equal(r.body.publicUrl, `https://stub.invalid/storage/v1/object/public/web-images/${r.body.path}`);
    assert.equal(r.body.contentType, 'image/jpeg');
  });
  test('a folder in the request cannot escape the bucket', async () => {
    assert.equal((await ask({ folder: '../photos' })).status, 400);
  });
});
