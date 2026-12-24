/**
 * Offline tests for Stage 5: who a Supabase sign-in may act as
 * (firebaseAuth.ts lookupSupabaseCaller, reached through accountServer.ts), and
 * the account routes: me, profile, customers, set-role. fetch is stubbed with
 * an in-memory web_users / web_addresses; nothing reaches Supabase or Google.
 *
 *   npx tsx --test accountServer.test.ts
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { sessionMethods, STAFF_PHONE_HOURS, PASSWORD_HOURS } from './firebaseAuth.ts';
import { handleMe, handleSaveProfile, handleCustomers, handleSetRole, parseProfile } from './accountServer.ts';

const now = () => Math.floor(Date.now() / 1000);
/** A token shaped like Supabase's. Its signature is never checked here: the stub plays Supabase. */
const jwt = (sub: string, amr: Array<{ method: string; timestamp: number }>) =>
  ['e30', Buffer.from(JSON.stringify({ iss: 'https://stub.supabase.co/auth/v1', sub, amr })).toString('base64url'), 'sig'].join('.');

type U = { id: string; role: string; email: string; phone: string | null; auth_user_id: string | null; is_deleted: boolean; display_name?: string };

describe('sessionMethods', () => {
  test('newest first, tolerant of junk', () => {
    const t = jwt('a', [{ method: 'otp', timestamp: 10 }, { method: 'password', timestamp: 20 }]);
    assert.deepEqual(sessionMethods(t).map(m => m.method), ['password', 'otp']);
    assert.deepEqual(sessionMethods('not.a.token'), []);
  });
});

describe('parseProfile', () => {
  test('only name and legacy address; addresses checked', () => {
    assert.ok('errors' in parseProfile({ fields: { role: 'admin' } }));
    assert.ok('errors' in parseProfile({ fields: { points: 999 } }));
    assert.ok('errors' in parseProfile({ fields: { display_name: '' } }));
    assert.ok('errors' in parseProfile({ addresses: [{ id: '../x' }] }));
    assert.ok(!('errors' in parseProfile({ fields: { display_name: 'Asha' }, addresses: [{ id: 'addr_1', line1: 'x' }] })));
  });
});

describe('account routes', () => {
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  let users: U[];
  let addresses: Array<{ id: string; user_id: string; is_deleted: boolean; is_default?: boolean }>;
  let authUsers: Record<string, { id: string; phone: string | null }>;
  let writes: Array<{ method: string; url: string; body: any }>;

  beforeEach(() => {
    process.env.SUPABASE_URL = 'https://stub.invalid';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'stub-key';
    users = [
      { id: 'adm1', role: 'admin', email: 'a@x.in', phone: '9000000001', auth_user_id: 'auth-adm1', is_deleted: false },
      { id: 'hadm', role: 'horeca_admin', email: 'h@x.in', phone: null, auth_user_id: 'auth-hadm', is_deleted: false },
      { id: 'cus1', role: 'customer', email: 'c@x.in', phone: '9000000002', auth_user_id: 'auth-cus1', is_deleted: false },
      // A customer row that shares the admin's number, the real "merge trap".
      { id: 'cus2', role: 'customer', email: 'd@x.in', phone: '9000000001', auth_user_id: 'auth-phone-adm', is_deleted: false },
      // A customer later promoted by hand, linked to a phone login.
      { id: 'prom', role: 'admin', email: 'p@x.in', phone: '9000000009', auth_user_id: 'auth-prom', is_deleted: false },
      { id: 'prom2', role: 'admin', email: 'q@x.in', phone: '9000000009', auth_user_id: null, is_deleted: false },
    ];
    addresses = [{ id: 'addr_other', user_id: 'cus1', is_deleted: false }];
    authUsers = {
      'auth-adm1': { id: 'auth-adm1', phone: null },
      'auth-hadm': { id: 'auth-hadm', phone: null },
      'auth-cus1': { id: 'auth-cus1', phone: '919000000002' },
      'auth-phone-adm': { id: 'auth-phone-adm', phone: '919000000001' },
      'auth-prom': { id: 'auth-prom', phone: '919000000009' },
    };
    writes = [];

    globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
      const url = decodeURIComponent(String(input));
      const method = init.method ?? 'GET';
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });
      const eq = (k: string) => url.match(new RegExp(`[?&]${k}=eq\\.([^&]+)`))?.[1];

      if (url.endsWith('/auth/v1/user')) {
        const tok = String((init.headers as Record<string, string>).Authorization).replace('Bearer ', '');
        const sub = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()).sub;
        return authUsers[sub] ? json(authUsers[sub]) : json({}, 401);
      }
      if (method !== 'GET') writes.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/web_users')) {
        if (method === 'PATCH') {
          const u = users.find(x => x.id === eq('id'));
          Object.assign(u!, JSON.parse(String(init.body)));
          return new Response(null, { status: 204 });
        }
        let rows = users.filter(u => !u.is_deleted);
        const id = eq('id'); if (id) rows = rows.filter(u => u.id === id);
        const au = eq('auth_user_id'); if (au) rows = rows.filter(u => u.auth_user_id === au);
        const roleIn = url.match(/role=in\.\(([^)]+)\)/)?.[1]; if (roleIn) rows = rows.filter(u => roleIn.split(',').includes(u.role));
        return json(rows.map(u => ({ ...u, display_name: u.display_name ?? u.email, legacy_address: null, points: 0, created_at: '2026-01-01T00:00:00Z' })));
      }
      if (url.includes('/web_addresses')) {
        if (method === 'GET') {
          const ids = url.match(/id=in\.\(([^)]+)\)/)?.[1];
          if (ids) return json(addresses.filter(a => ids.replace(/"/g, '').split(',').includes(a.id)));
          return json(addresses.filter(a => a.user_id === eq('user_id') && !a.is_deleted));
        }
        if (method === 'POST') {
          for (const r of JSON.parse(String(init.body))) { addresses = addresses.filter(a => a.id !== r.id); addresses.push(r); }
          return new Response(null, { status: 201 });
        }
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected request in test: ${method} ${url}`);
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; process.env = { ...env }; });

  const me = (tok: string) => handleMe({ idToken: tok });

  test('password login: the linked account, staff included', async () => {
    const r = await me(jwt('auth-adm1', [{ method: 'password', timestamp: now() }]));
    assert.equal(r.status, 200);
    assert.equal(r.body.user.uid, 'adm1');
    assert.equal(r.body.user.role, 'admin');
  });

  test('WhatsApp code on one staff member\'s number: that staff account, not the customer sharing it', async () => {
    const r = await me(jwt('auth-phone-adm', [{ method: 'otp', timestamp: now() - 60 }]));
    assert.equal(r.status, 200);
    assert.equal(r.body.user.uid, 'adm1');
  });

  test(`a staff WhatsApp session older than ${STAFF_PHONE_HOURS} h is refused, with its own code`, async () => {
    const r = await me(jwt('auth-phone-adm', [{ method: 'otp', timestamp: now() - (STAFF_PHONE_HOURS + 1) * 3600 }]));
    assert.equal(r.status, 401);
    assert.equal(r.body.reason, 'staff-session-expired');
  });

  // 15 days for both ways a staff member signs in (owner, 24 Dec 2026; one week before).
  describe('staff sign-ins last 15 days', () => {
    const days = (n: number) => now() - Math.round(n * 86400);

    test('the limit is 15 days for a WhatsApp code and for a password', () => {
      assert.equal(STAFF_PHONE_HOURS, 360);
      assert.equal(PASSWORD_HOURS, 360);
    });

    test('a staff WhatsApp code entered 14 days ago still works', async () => {
      const r = await me(jwt('auth-phone-adm', [{ method: 'otp', timestamp: days(14) }]));
      assert.equal(r.status, 200);
      assert.equal(r.body.user.uid, 'adm1');
    });

    test('a password entered 14 days ago still works', async () => {
      const r = await me(jwt('auth-adm1', [{ method: 'password', timestamp: days(14) }]));
      assert.equal(r.status, 200);
      assert.equal(r.body.user.uid, 'adm1');
    });

    test('a password entered 16 days ago is refused, with the code the page ends the session on', async () => {
      const r = await me(jwt('auth-adm1', [{ method: 'password', timestamp: days(16) }]));
      assert.equal(r.status, 401);
      assert.equal(r.body.reason, 'staff-session-expired');
      assert.equal(r.body.user, undefined);
    });

    test('a password sign-in with no time on it is refused, not treated as fresh', async () => {
      const r = await me(jwt('auth-adm1', [{ method: 'password', timestamp: 0 }]));
      assert.equal(r.status, 401);
    });

    test('an expired password sign-in reaches no staff route', async () => {
      const old = jwt('auth-adm1', [{ method: 'password', timestamp: days(16) }]);
      assert.equal((await handleCustomers({ idToken: old })).status, 401);
      assert.equal((await handleSetRole({ idToken: old, userId: 'cus1', role: 'horeca' })).status, 401);
      assert.equal(users.find(u => u.id === 'cus1')!.role, 'customer');
    });

    test('customers are not on the clock: a code entered 60 days ago is still the customer', async () => {
      const r = await me(jwt('auth-cus1', [{ method: 'otp', timestamp: days(60) }]));
      assert.equal(r.status, 200);
      assert.equal(r.body.user.uid, 'cus1');
    });
  });

  test('a number on more than one staff account is refused, not guessed', async () => {
    const r = await me(jwt('auth-prom', [{ method: 'otp', timestamp: now() }]));
    assert.equal(r.status, 401);
    assert.equal(r.body.reason, 'staff-shared');
  });

  test('WhatsApp code on a customer number: the customer', async () => {
    const r = await me(jwt('auth-cus1', [{ method: 'otp', timestamp: now() - 86400 * 30 }]));
    assert.equal(r.status, 200);
    assert.equal(r.body.user.uid, 'cus1');
  });

  // "Could not check" must not be reported as "not signed in": the browser
  // acts on a 401 by signing the customer out on screen (sessionSync.ts).
  describe('when Supabase cannot be asked', () => {
    const cus = () => jwt('auth-cus1', [{ method: 'otp', timestamp: now() - 86400 }]);
    /** Replace the answer for requests whose URL matches, leaving the rest to the stub. */
    const failing = (match: (url: string) => boolean, reply: () => Response | Promise<Response>) => {
      const stub = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL, init?: RequestInit) =>
        match(String(input)) ? reply() : stub(input, init)) as typeof fetch;
    };

    test('Supabase Auth answers 503: the reply is 503, not 401', async () => {
      failing(u => u.endsWith('/auth/v1/user'), () => new Response('upstream unavailable', { status: 503 }));
      const r = await me(cus());
      assert.equal(r.status, 503);
      assert.equal(r.body.code, 'DEPENDENCY_ERROR');
      assert.equal(r.body.user, undefined);
    });

    test('Supabase Auth cannot be reached at all: 503', async () => {
      failing(u => u.endsWith('/auth/v1/user'), () => { throw new TypeError('fetch failed'); });
      assert.equal((await me(cus())).status, 503);
    });

    test('Supabase Auth rate-limits us: 503', async () => {
      failing(u => u.endsWith('/auth/v1/user'), () => new Response('{}', { status: 429 }));
      assert.equal((await me(cus())).status, 503);
    });

    test('the account lookup fails: 503', async () => {
      failing(u => u.includes('/web_users'), () => new Response('boom', { status: 500 }));
      assert.equal((await me(cus())).status, 503);
    });

    test('Supabase REFUSING the token is still 401, and still lets nobody in', async () => {
      const r = await me(jwt('nobody-known', [{ method: 'otp', timestamp: now() }]));
      assert.equal(r.status, 401);
      assert.equal(r.body.user, undefined);
    });

    test('a failed check never lets a staff route through', async () => {
      failing(u => u.endsWith('/auth/v1/user'), () => new Response('upstream unavailable', { status: 503 }));
      const r = await handleCustomers({ idToken: jwt('auth-adm1', [{ method: 'password', timestamp: now() }]) });
      assert.equal(r.status, 503);
      assert.equal(r.body.customers, undefined);
    });
  });

  test('a set-password (recovery) session never acts as staff', async () => {
    const r = await me(jwt('auth-adm1', [{ method: 'recovery', timestamp: now() }]));
    assert.equal(r.status, 401);
  });

  test('customer list: staff yes, customers no', async () => {
    assert.equal((await handleCustomers({ idToken: jwt('auth-cus1', [{ method: 'otp', timestamp: now() }]) })).status, 403);
    const r = await handleCustomers({ idToken: jwt('auth-hadm', [{ method: 'password', timestamp: now() }]) });
    assert.equal(r.status, 200);
    assert.ok(r.body.customers.length >= 4);
  });

  test('roles: horeca_admin may not change them', async () => {
    const r = await handleSetRole({ idToken: jwt('auth-hadm', [{ method: 'password', timestamp: now() }]), userId: 'cus1', role: 'horeca' });
    assert.equal(r.status, 403);
    assert.equal(users.find(u => u.id === 'cus1')!.role, 'customer');
  });

  test('roles: an admin changes another account, never their own, only to a known role', async () => {
    const tok = jwt('auth-adm1', [{ method: 'password', timestamp: now() }]);
    assert.equal((await handleSetRole({ idToken: tok, userId: 'adm1', role: 'customer' })).status, 409);
    assert.equal((await handleSetRole({ idToken: tok, userId: 'cus1', role: 'superuser' })).status, 400);
    const r = await handleSetRole({ idToken: tok, userId: 'cus1', role: 'horeca' });
    assert.equal(r.status, 200);
    assert.equal(users.find(u => u.id === 'cus1')!.role, 'horeca');
  });

  test('profile: staff save their own name; nobody can set role or points this way', async () => {
    const tok = jwt('auth-hadm', [{ method: 'password', timestamp: now() }]);
    assert.equal((await handleSaveProfile({ idToken: tok, fields: { role: 'admin' } })).status, 400);
    const r = await handleSaveProfile({ idToken: tok, fields: { display_name: 'Hotel Desk' } });
    assert.equal(r.status, 200);
    assert.equal(users.find(u => u.id === 'hadm')!.display_name, 'Hotel Desk');
    const patch = writes.find(w => w.method === 'PATCH' && w.url.includes('web_users'));
    assert.ok(patch!.url.includes('id=eq.hadm'), 'pinned to the caller');
  });

  test("profile: another account's address id is refused, not taken over", async () => {
    const r = await handleSaveProfile({
      idToken: jwt('auth-hadm', [{ method: 'password', timestamp: now() }]),
      addresses: [{ id: 'addr_other', line1: 'mine now' }],
    });
    assert.equal(r.status, 403);
    assert.equal(addresses.find(a => a.id === 'addr_other')!.user_id, 'cus1');
  });

  test('not signed in is 401 everywhere', async () => {
    for (const fn of [handleMe, handleSaveProfile, handleCustomers, handleSetRole]) {
      assert.equal((await fn({ idToken: '' })).status, 401);
    }
  });
});
