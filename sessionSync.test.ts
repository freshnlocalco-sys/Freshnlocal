/**
 * Offline tests for src/lib/sessionSync.ts: what the page shows for a sign-in
 * session, and above all that "could not check" is never shown as "signed out".
 *
 * The bug these pin down (11 Dec 2026): customers reported being signed out
 * "after a day". Their sessions were intact. The account check made as the
 * page opened had failed -- no signal yet, a dropped request, Supabase
 * answering 503 -- and the page cleared the user and opened the login form.
 *
 *   npx tsx --test sessionSync.test.ts
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import {
  checkAccount, createSessionSync, meReplyIsUnknown, RECHECK_DELAYS_MS, THIS_DEVICE_ONLY,
  type AccountCheck, type SessionLike,
} from './src/lib/sessionSync.ts';

const CUSTOMER = { uid: 'cust-1', email: 'c@example.test', displayName: 'Test Customer', role: 'customer', createdAt: 0 } as any;
const STAFF = { uid: 'adm-1', email: 'a@example.test', displayName: 'Test Admin', role: 'admin', createdAt: 0 } as any;
const SESSION: SessionLike = { user: { id: 'auth-1', phone: '919800000001' } };

/** A page with fakes for everything outside sessionSync. */
function page(opts: { cachedUser?: any } = {}) {
  const calls: string[] = [];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const state = {
    user: opts.cachedUser ?? null as any,
    loading: true,
    /** What the next account check answers; a function throws or returns. */
    account: (async () => ({ answer: 'user', user: CUSTOMER })) as () => Promise<AccountCheck>,
    /** What the browser's saved session is. */
    saved: (async () => ({ session: SESSION })) as () => Promise<{ session: SessionLike | null; failed?: boolean }>,
    setPasswordPage: false,
  };
  const sync = createSessionSync({
    getSession: () => { calls.push('getSession'); return state.saved(); },
    checkAccount: () => { calls.push('checkAccount'); return state.account(); },
    hasUser: () => !!state.user,
    signedIn: (u) => { calls.push('signedIn'); state.user = u; },
    signedOut: () => { calls.push('signedOut'); state.user = null; },
    noAccount: (event) => { calls.push(`noAccount:${event}`); state.user = null; },
    endSession: async () => { calls.push('endSession'); },
    setLoading: (l) => { state.loading = l; },
    onSetPasswordPage: () => state.setPasswordPage,
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => { t.cancelled = true; };
    },
  });
  /** Fire the oldest timer still waiting, and let what it started finish. */
  const runNextTimer = async () => {
    const t = timers.find(x => !x.cancelled);
    assert.ok(t, 'expected a timer to be waiting');
    t.cancelled = true;
    t.fn();
    await new Promise(r => setImmediate(r));
  };
  const waiting = () => timers.filter(t => !t.cancelled);
  return { sync, state, calls, runNextTimer, waiting };
}

const unknown = async (): Promise<AccountCheck> => ({ answer: 'unknown' });
const dropped = async (): Promise<AccountCheck> => { throw new TypeError('Failed to fetch'); };

describe('the page-open check', () => {
  test('a customer whose account reads fine is signed in', async () => {
    const p = page({ cachedUser: CUSTOMER });
    await p.sync.onAuthEvent('INITIAL_SESSION', SESSION);
    assert.deepEqual(p.calls, ['checkAccount', 'signedIn']);
    assert.equal(p.state.user.uid, 'cust-1');
    assert.equal(p.state.loading, false);
    assert.equal(p.waiting().length, 0);
  });

  test('REGRESSION: the check cannot be completed -> the customer stays on screen, no login form', async () => {
    for (const failure of [unknown, dropped]) {
      const p = page({ cachedUser: CUSTOMER });
      p.state.account = failure;
      await p.sync.onAuthEvent('INITIAL_SESSION', SESSION);
      assert.equal(p.state.user?.uid, 'cust-1', 'the cached customer must not be cleared');
      assert.ok(!p.calls.includes('signedOut'));
      assert.ok(!p.calls.some(c => c.startsWith('noAccount')), 'the login form must not open');
      assert.equal(p.state.loading, false);
      assert.equal(p.sync.isUnresolved(), true);
      assert.equal(p.waiting().length, 1, 'one retry is waiting');
      assert.equal(p.waiting()[0].ms, RECHECK_DELAYS_MS[0]);
    }
  });

  test('...and it signs itself in once the check gets through', async () => {
    const p = page({ cachedUser: CUSTOMER });
    p.state.account = dropped;
    await p.sync.onAuthEvent('INITIAL_SESSION', SESSION);
    p.state.account = async () => ({ answer: 'user', user: CUSTOMER });
    await p.runNextTimer();
    assert.equal(p.calls.at(-1), 'signedIn');
    assert.equal(p.sync.isUnresolved(), false);
    assert.equal(p.waiting().length, 0);
  });

  test('REGRESSION: back after a day, the renewal did not get through -> still on screen', async () => {
    // The library hands over NO session when it could not renew the saved one.
    const p = page({ cachedUser: CUSTOMER });
    p.state.saved = async () => ({ session: null, failed: true });
    await p.sync.onAuthEvent('INITIAL_SESSION', null);
    assert.equal(p.state.user?.uid, 'cust-1');
    assert.equal(p.state.loading, false);
    await p.runNextTimer();                       // the deferred look at the saved session
    assert.equal(p.state.user?.uid, 'cust-1');
    assert.ok(!p.calls.includes('signedOut'));
    assert.equal(p.sync.isUnresolved(), true);

    // The renewal finally succeeds. The old listener ignored this event.
    await p.sync.onAuthEvent('TOKEN_REFRESHED', SESSION);
    assert.equal(p.calls.at(-1), 'signedIn');
    assert.equal(p.sync.isUnresolved(), false);
  });

  test('a cached user whose session really is gone IS signed out', async () => {
    const p = page({ cachedUser: CUSTOMER });
    p.state.saved = async () => ({ session: null });          // nothing saved, no failure
    await p.sync.onAuthEvent('INITIAL_SESSION', null);
    await p.runNextTimer();
    assert.equal(p.state.user, null);
    assert.equal(p.calls.at(-1), 'signedOut');
    assert.equal(p.sync.isUnresolved(), false);
  });

  test('a visitor who was never signed in: signed out at once, nothing looked up', async () => {
    const p = page();
    await p.sync.onAuthEvent('INITIAL_SESSION', null);
    assert.deepEqual(p.calls, ['signedOut']);
    assert.equal(p.state.loading, false);
    assert.equal(p.waiting().length, 0);
  });
});

describe('definite answers still act', () => {
  test('SIGNED_OUT clears the user, even mid-retry, and stops the retries', async () => {
    const p = page({ cachedUser: CUSTOMER });
    p.state.account = unknown;
    await p.sync.onAuthEvent('INITIAL_SESSION', SESSION);
    await p.sync.onAuthEvent('SIGNED_OUT', null);
    assert.equal(p.state.user, null);
    assert.equal(p.waiting().length, 0);
    assert.equal(p.sync.isUnresolved(), false);
  });

  test('a session with no account behind it: cleared, and told which event', async () => {
    const p = page({ cachedUser: CUSTOMER });
    p.state.account = async () => ({ answer: 'none' });
    await p.sync.onAuthEvent('INITIAL_SESSION', SESSION);
    assert.deepEqual(p.calls, ['checkAccount', 'noAccount:INITIAL_SESSION']);
    assert.equal(p.state.user, null);
  });

  test('a staff WhatsApp session past its limit is ended', async () => {
    const p = page({ cachedUser: STAFF });
    p.state.account = async () => ({ answer: 'expired' });
    await p.sync.onAuthEvent('INITIAL_SESSION', SESSION);
    assert.deepEqual(p.calls, ['checkAccount', 'endSession']);
  });

  test('a set-password link is never treated as an account session', async () => {
    const p = page();
    p.state.setPasswordPage = true;
    await p.sync.onAuthEvent('SIGNED_IN', SESSION);
    assert.deepEqual(p.calls, []);
    assert.equal(p.state.loading, false);
    const q = page();
    await q.sync.onAuthEvent('PASSWORD_RECOVERY', SESSION);
    assert.deepEqual(q.calls, []);
  });
});

describe('retries are quiet and bounded', () => {
  test('a settled page ignores the hourly TOKEN_REFRESHED (no lookup per tab per hour)', async () => {
    const p = page({ cachedUser: CUSTOMER });
    await p.sync.onAuthEvent('INITIAL_SESSION', SESSION);
    p.calls.length = 0;
    await p.sync.onAuthEvent('TOKEN_REFRESHED', SESSION);
    assert.deepEqual(p.calls, []);
  });

  test('retries follow the schedule and then stop', async () => {
    const p = page({ cachedUser: CUSTOMER });
    p.state.account = unknown;
    await p.sync.onAuthEvent('INITIAL_SESSION', SESSION);
    const seen: number[] = [];
    while (p.waiting().length) {
      seen.push(p.waiting()[0].ms);
      await p.runNextTimer();
    }
    assert.deepEqual(seen, RECHECK_DELAYS_MS);
    assert.equal(p.state.user?.uid, 'cust-1', 'still not cleared after the last retry');
    assert.equal(p.sync.isUnresolved(), true);
  });

  test('the connection returning rechecks at once, but only when something is unresolved', async () => {
    const p = page({ cachedUser: CUSTOMER });
    await p.sync.onAuthEvent('INITIAL_SESSION', SESSION);
    p.calls.length = 0;
    p.sync.recheckIfUnresolved();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(p.calls, [], 'settled: nothing to do');

    p.state.account = unknown;
    await p.sync.onAuthEvent('SIGNED_IN', SESSION);
    p.state.account = async () => ({ answer: 'user', user: CUSTOMER });
    p.calls.length = 0;
    p.sync.recheckIfUnresolved();
    await new Promise(r => setImmediate(r));
    assert.deepEqual(p.calls, ['getSession', 'checkAccount', 'signedIn']);
  });
});

describe('checkAccount', () => {
  const ok = async () => ({ user: CUSTOMER });
  const noRow = async () => ({ user: null });
  const failed = async () => ({ failed: true });

  test('a customer row is enough; the server is not asked', async () => {
    let asked = false;
    const r = await checkAccount({ readCustomer: ok, fetchMe: async () => { asked = true; return { user: null }; } });
    assert.equal(r.answer, 'user');
    assert.equal(asked, false);
  });

  test('staff have no customer row; the server answers for them', async () => {
    const r = await checkAccount({ readCustomer: noRow, fetchMe: async () => ({ user: STAFF }) });
    assert.equal(r.user?.uid, 'adm-1');
  });

  test('both looked, nothing there: none', async () => {
    assert.equal((await checkAccount({ readCustomer: noRow, fetchMe: async () => ({ user: null }) })).answer, 'none');
  });

  test('the direct read failed but the server looked and refused: none', async () => {
    assert.equal((await checkAccount({ readCustomer: failed, fetchMe: async () => ({ user: null }) })).answer, 'none');
  });

  test('the server could not check, or never answered: unknown', async () => {
    assert.equal((await checkAccount({ readCustomer: failed, fetchMe: async () => ({ user: null, unknown: true }) })).answer, 'unknown');
    assert.equal((await checkAccount({ readCustomer: noRow, fetchMe: async () => { throw new TypeError('Failed to fetch'); } })).answer, 'unknown');
    assert.equal((await checkAccount({ readCustomer: async () => { throw new Error('boom'); }, fetchMe: async () => ({ user: null, unknown: true }) })).answer, 'unknown');
  });

  test('an expired staff WhatsApp session is its own answer', async () => {
    assert.equal((await checkAccount({ readCustomer: noRow, fetchMe: async () => ({ user: null, expired: true }) })).answer, 'expired');
  });
});

describe('meReplyIsUnknown', () => {
  test('only 401 and 403 are a definite "no account"', () => {
    assert.equal(meReplyIsUnknown(401), false);
    assert.equal(meReplyIsUnknown(403), false);
    for (const s of [undefined, 0, 200, 408, 429, 500, 502, 503, 504]) assert.equal(meReplyIsUnknown(s), true, String(s));
  });
});

/**
 * The real Supabase library against a fake auth server holding two sessions of
 * one account. Staff share logins, so a sign-out on one device must not reach
 * the others (24 Dec 2026).
 */
describe('signing out of one device', () => {
  async function phoneSignsOut(options?: { scope: 'local' | 'global' }) {
    const live = new Set(['laptop', 'phone']);
    const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const token = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: 'u1', exp, session_id: 'phone' })}.c2ln`;
    const store = new Map([['k', JSON.stringify({
      access_token: token, refresh_token: 'r', token_type: 'bearer', expires_in: 3600, expires_at: exp, user: { id: 'u1' },
    })]]);
    const sb = createClient('http://auth.test', 'anon', {
      global: {
        fetch: (async (input: string | URL) => {
          const url = new URL(String(input));
          assert.equal(url.pathname, '/auth/v1/logout');
          if (url.searchParams.get('scope') === 'global') live.clear(); else live.delete('phone');
          return new Response(null, { status: 204 });
        }) as typeof fetch,
      },
      auth: {
        storageKey: 'k', autoRefreshToken: false, detectSessionInUrl: false, persistSession: true,
        storage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: k => { store.delete(k); } },
      },
    });
    const { error } = await sb.auth.signOut(options);
    assert.equal(error, null);
    assert.equal(store.has('k'), false, 'this browser is signed out');
    return [...live];
  }

  test('the fault: with no scope, the other device is signed out too', async () => {
    assert.deepEqual(await phoneSignsOut(), []);
  });

  test('THIS_DEVICE_ONLY leaves the other device signed in', async () => {
    assert.deepEqual(await phoneSignsOut(THIS_DEVICE_ONLY), ['laptop']);
  });

  test('no sign-out in the page code falls back to the all-devices default', () => {
    for (const f of ['src/lib/auth.ts', 'src/lib/otpAuth.ts', 'src/pages/SetPassword.tsx']) {
      assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /auth\.signOut\(\s*\)/, f);
    }
  });
});
