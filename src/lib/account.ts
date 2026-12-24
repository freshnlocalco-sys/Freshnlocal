/**
 * The signed-in person's account, and the dashboard's customer list, from
 * Supabase through the server (accountServer.ts). Stage 5 of removing Firebase,
 * STAGE5_STAFF_SIGNIN.md.
 *
 * Customers still read and write their own rows directly under row rules
 * (otpAuth.loadAppUser, customerProfile.ts). Staff and the HoReCa account
 * cannot -- the rules let a Supabase session act only as a customer -- so
 * their account comes through here.
 *
 * Imports only types from ./auth, which imports this file: keeping it that
 * way is what stops the two from loading each other in a loop.
 */

import { supabase } from './supabase';
import { readApiJson } from './apiJson';
import type { AppUser, Address } from './auth';
import { meReplyIsUnknown, type MeRead } from './sessionSync';

async function token(): Promise<string | null> {
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

type Posted<T> = { ok: boolean; data?: T; status?: number; reason: string; code?: string };

async function post<T>(path: string, body: Record<string, unknown> = {}): Promise<Posted<T>> {
  const t = await token();
  if (!t) return { ok: false, reason: 'not signed in' };
  // A request that never arrives throws here, as it always has: the sign-in
  // forms rely on that, and sessionSync.checkAccount reads a throw as "could
  // not check".
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, idToken: t }),
  });
  // Cloned first: readApiJson consumes the body, and the error body carries
  // the one code the sign-in form needs (staff-session-expired).
  const copy = res.clone();
  const r = await readApiJson<T & { reason?: string }>(res);
  if (!r.ok) {
    let code: string | undefined;
    try { code = (await copy.json())?.reason; } catch { /* not JSON */ }
    return { ok: false, status: res.status, reason: r.reason ?? 'request failed', code };
  }
  return { ok: true, data: r.data as T, reason: '' };
}

/**
 * The account behind the current Supabase session, whoever it is, or null.
 * `expired`: a staff sign-in (password or WhatsApp code) past its limit. `shared`: a WhatsApp
 * code for a number that is on more than one staff account. `unknown`: the
 * check could not be completed, so `user: null` says nothing either way.
 */
export async function fetchMe(): Promise<MeRead> {
  const r = await post<{ user: AppUser }>('/api/account/me');
  if (r.ok && r.data) return { user: r.data.user };
  return {
    user: null,
    expired: r.code === 'staff-session-expired',
    shared: r.code === 'staff-shared',
    // `unknown`: nobody actually answered the question (a server error, or
    // no token to send because the session could not be loaded).
    // Callers must not read that as "no account" -- see sessionSync.ts.
    unknown: meReplyIsUnknown(r.status),
  };
}

/**
 * Save the signed-in staff member's (or HoReCa account's) own name, legacy
 * address or address book. Throws on failure. Customers use customerProfile.ts.
 */
export async function saveOwnProfile(change: { fields?: { display_name?: string; legacy_address?: string }; addresses?: Address[] }): Promise<AppUser> {
  const r = await post<{ user: AppUser }>('/api/account/profile', change as Record<string, unknown>);
  if (!r.ok || !r.data) throw new Error(r.reason.replace(/^\d+\s*/, '') || 'Your details could not be saved.');
  return r.data.user;
}

/** Staff: every live account, newest first. Throws on failure. */
export async function listCustomers(): Promise<AppUser[]> {
  const r = await post<{ customers: AppUser[] }>('/api/admin/customers');
  if (!r.ok || !r.data) throw new Error(r.reason.replace(/^\d+\s*/, '') || 'Could not load customers.');
  return r.data.customers ?? [];
}

/** Admins only: change another account's role. Throws with the server's reason. */
export async function setUserRole(userId: string, role: AppUser['role']): Promise<AppUser> {
  const r = await post<{ user: AppUser }>('/api/admin/set-role', { userId, role });
  if (!r.ok || !r.data) throw new Error(r.reason.replace(/^\d+\s*/, '') || 'The role could not be changed.');
  return r.data.user;
}
