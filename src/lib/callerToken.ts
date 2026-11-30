/**
 * The token that proves who the caller is, whichever way they signed in.
 *
 * Everyone holds a Supabase access token: customers from a WhatsApp code,
 * staff from email + password or a WhatsApp code. lookupCaller() on the server
 * resolves it to a web_users.id.
 *
 * Every client call that posts an `idToken` to our own API should get it from
 * here. Reading `auth.currentUser` directly is now a bug: for a signed-in
 * customer it is null, and the call fails with "not signed in" while the
 * customer is looking at their own name in the header.
 *
 * The field is still called `idToken` on the wire. Renaming it would mean a
 * flag day where an old browser tab posts `idToken` to a server that only
 * reads `token`, and every one of those tabs is someone's checkout.
 */

import { supabase } from './supabase';

export interface CallerToken {
  token: string | null;
  /** Why there is no token. For logs and for the caller's own `reason`. */
  reason?: string;
}

export async function getCallerToken(): Promise<CallerToken> {
  // A local read of the already-cached session.
  if (supabase) {
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (token) return { token };
    } catch (err) {
      console.warn('[AUTH] could not read the Supabase session:', err);
    }
  }

  // No Firebase fallback any more: since Stage 5 everyone, staff included,
  // signs in with Supabase (STAGE5_STAFF_SIGNIN.md).
  return { token: null, reason: 'not signed in' };
}
