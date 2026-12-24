/**
 * Deciding what the page shows for a sign-in session: signed in, signed out,
 * or "could not check just now".
 *
 * WHY THIS EXISTS
 *
 * Customers reported being signed out "after a day". Nothing was ending their
 * sessions: Supabase has no time limit set and the session was still in the
 * browser, valid. What happened is that the account check made as the page
 * opens failed -- a phone coming off sleep with no signal yet, a dropped
 * request, Supabase answering 503 -- and the old listener treated "I could not
 * find out" exactly like "nobody is signed in": it cleared the user, forgot
 * the cached name, and for a phone session opened the login form. Once the
 * access token had lapsed (an hour after the last visit) it never recovered
 * without a reload, because the event that followed a late, successful renewal
 * was ignored.
 *
 * So there are three answers here, not two. Only a DEFINITE answer changes
 * what is on screen:
 *
 *   user      the account was read                      -> signed in
 *   none      the session is real but has no account    -> signed out
 *   expired   a staff sign-in past its limit            -> end the session
 *   unknown   the check could not be completed          -> leave the page as
 *             it is and try again, a bounded number of times
 *
 * "Leave the page as it is" means the cached name stays in the header. That is
 * display only. It grants nothing: every read and write is authorized on the
 * server from the token, and a session that really has ended still answers 401.
 *
 * This file imports only a type, so it can be tested offline
 * (sessionSync.test.ts) without the Supabase client or Vite's environment.
 */

import type { AppUser } from './auth';

/**
 * Sign out of THIS browser only. Pass it to every supabase.auth.signOut().
 *
 * With no argument the library's scope is 'global', which ends every session of
 * the account, on every device. On a shared staff login, one person pressing
 * Sign out -- or one old browser reaching its sign-in limit -- threw everybody
 * else on that login out as well, within the hour their access token had left.
 * That can end a staff sign-in long before its limit (found 24 Dec 2026).
 *
 * The one deliberate exception is the set-password page: a new password should
 * end the sessions made with the old one.
 */
export const THIS_DEVICE_ONLY = { scope: 'local' } as const;

/** The customer row read straight from Supabase under the customer's own token. */
export interface CustomerRead {
  /** The read did not complete, so `user` says nothing either way. */
  failed?: boolean;
  user?: AppUser | null;
}

/** What POST /api/account/me said. */
export interface MeRead {
  user: AppUser | null;
  expired?: boolean;
  shared?: boolean;
  /** No definite answer: the request never arrived, or the server could not check. */
  unknown?: boolean;
}

export interface AccountCheck {
  answer: 'user' | 'none' | 'expired' | 'unknown';
  user?: AppUser;
}

/**
 * Is this reply from /api/account/me a definite "no account"?
 *
 * Only 401 and 403 are: the server looked and refused. Anything else that is
 * not a success -- no reply at all (0), a timeout, a rate limit, a 5xx, or the
 * app's HTML coming back because the function is not deployed -- means nobody
 * actually checked.
 */
export function meReplyIsUnknown(status: number | undefined): boolean {
  return !(status === 401 || status === 403);
}

/**
 * Whose account is behind the current session.
 *
 * Customers are read directly; staff and the HoReCa account only exist to the
 * server, so it is asked second. The server's definite answer wins: if the
 * direct read failed but the server looked and found nothing, that is "none".
 */
export async function checkAccount(deps: {
  readCustomer: () => Promise<CustomerRead>;
  fetchMe: () => Promise<MeRead>;
}): Promise<AccountCheck> {
  let customer: CustomerRead;
  try {
    customer = await deps.readCustomer();
  } catch {
    customer = { failed: true };
  }
  if (customer.user) return { answer: 'user', user: customer.user };

  let me: MeRead;
  try {
    me = await deps.fetchMe();
  } catch {
    return { answer: 'unknown' };
  }
  if (me.user) return { answer: 'user', user: me.user };
  if (me.expired) return { answer: 'expired' };
  if (me.unknown) return { answer: 'unknown' };
  return { answer: 'none' };
}

/** The little of a Supabase session this file needs. */
export interface SessionLike {
  user?: { id?: string; phone?: string | null } | null;
}

export interface SessionSyncDeps {
  /**
   * The session saved in this browser. `failed` means it could not be loaded
   * (the renewal did not get through), which is not the same as there being
   * none.
   */
  getSession: () => Promise<{ session: SessionLike | null; failed?: boolean }>;
  checkAccount: () => Promise<AccountCheck>;
  /** Is a user (possibly the cached one) on screen right now? */
  hasUser: () => boolean;
  signedIn: (user: AppUser) => void;
  /** Definitely nobody is signed in. */
  signedOut: () => void;
  /** A real session with no account behind it. */
  noAccount: (event: string, session: SessionLike) => void;
  /** End the Supabase session (a staff sign-in past its limit). */
  endSession: () => Promise<void>;
  setLoading: (loading: boolean) => void;
  /** A set-password link signs in only to set the password; it is never an account session. */
  onSetPasswordPage: () => boolean;
  /** setTimeout, injectable. Returns a cancel function. */
  schedule: (fn: () => void, ms: number) => () => void;
}

/**
 * How long to wait before each retry of a check that could not be completed.
 * Bounded on purpose: about five minutes in all, then it stops until the next
 * page load, the tab coming back into view, or the connection returning.
 */
export const RECHECK_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000, 60_000, 60_000, 60_000];

export function createSessionSync(deps: SessionSyncDeps) {
  /** True while the last check ended in "unknown" and has not been settled since. */
  let unresolved = false;
  let attempt = 0;
  let cancelTimer: (() => void) | null = null;
  let rechecking = false;

  const settle = () => {
    unresolved = false;
    attempt = 0;
    if (cancelTimer) { cancelTimer(); cancelTimer = null; }
  };

  const couldNotCheck = () => {
    unresolved = true;
    if (cancelTimer || attempt >= RECHECK_DELAYS_MS.length) return;
    cancelTimer = deps.schedule(() => { cancelTimer = null; void recheck(); }, RECHECK_DELAYS_MS[attempt++]);
  };

  async function syncWith(event: string, session: SessionLike): Promise<void> {
    if (event === 'PASSWORD_RECOVERY' || deps.onSetPasswordPage()) {
      deps.setLoading(false);
      return;
    }
    let check: AccountCheck;
    try {
      check = await deps.checkAccount();
    } catch {
      check = { answer: 'unknown' };
    }
    if (check.answer === 'user' && check.user) {
      settle();
      deps.signedIn(check.user);
    } else if (check.answer === 'expired') {
      settle();
      // Ending the session raises SIGNED_OUT, which clears the store.
      await deps.endSession();
      return;
    } else if (check.answer === 'none') {
      settle();
      deps.noAccount(event, session);
    } else {
      // Could not find out. Say nothing new; whatever is on screen stays.
      couldNotCheck();
    }
    deps.setLoading(false);
  }

  /** Ask again, outside any auth callback. Safe to call at any time. */
  async function recheck(): Promise<void> {
    if (rechecking) return;
    rechecking = true;
    try {
      let s: { session: SessionLike | null; failed?: boolean };
      try {
        s = await deps.getSession();
      } catch {
        s = { session: null, failed: true };
      }
      if (s.session?.user) {
        await syncWith('RECHECK', s.session);
      } else if (s.failed) {
        couldNotCheck();
        deps.setLoading(false);
      } else {
        settle();
        deps.signedOut();
        deps.setLoading(false);
      }
    } finally {
      rechecking = false;
    }
  }

  async function onAuthEvent(event: string, session: SessionLike | null): Promise<void> {
    // TOKEN_REFRESHED fires on a timer and carries no new identity, so a
    // settled page ignores it (no profile query every hour per open tab). An
    // unsettled one must not: a renewal that finally got through is exactly
    // the news it was waiting for.
    if (event === 'TOKEN_REFRESHED' && !unresolved) return;

    if (event === 'SIGNED_OUT') {
      settle();
      deps.signedOut();
      deps.setLoading(false);
      return;
    }

    if (session?.user) {
      await syncWith(event, session);
      return;
    }

    // No session was handed over. For a browser with nobody on screen that is
    // simply "not signed in", as it always was.
    if (!deps.hasUser()) {
      settle();
      deps.signedOut();
      deps.setLoading(false);
      return;
    }

    // Somebody IS on screen (the cached user), and the library reports no
    // session. That is either a real sign-out or a saved session that could
    // not be renewed just now -- it reports both the same way. Find out which
    // before clearing anything, and do it after this callback has returned:
    // the callback runs inside the auth library's own lock.
    unresolved = true;
    deps.setLoading(false);
    deps.schedule(() => { void recheck(); }, 0);
  }

  return {
    onAuthEvent,
    /** For the connection returning or the tab coming back into view. */
    recheckIfUnresolved: (): void => { if (unresolved) void recheck(); },
    /** For tests. */
    isUnresolved: (): boolean => unresolved,
  };
}
