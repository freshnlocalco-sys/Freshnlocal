/**
 * What a Supabase "set your password" link leaves in the address bar.
 *
 * scripts/staffSetPasswordLinks.ts prints a recovery link. Supabase checks it
 * and sends the browser to /set-password with the session in the fragment:
 *
 *   /set-password#access_token=…&refresh_token=…&expires_in=3600&type=recovery
 *
 * or, for a used or expired link, an error instead:
 *
 *   /set-password#error=access_denied&error_code=otp_expired&error_description=…
 *
 * The shop's Supabase client has detectSessionInUrl OFF on purpose (see
 * src/lib/supabase.ts), so nothing reads that fragment automatically. Until
 * 30 Nov 2026 the page waited for the client to do it, which it never did,
 * and every valid link showed "expired". The page now reads it with this.
 *
 * Pure, so recoveryLink.test.ts checks it without a browser.
 */

export type RecoveryFragment =
  | { kind: 'tokens'; accessToken: string; refreshToken: string }
  | { kind: 'error'; code: string }
  | { kind: 'none' };

export const readRecoveryFragment = (hash: string): RecoveryFragment => {
  const params = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  const error = params.get('error_code') || params.get('error');
  if (error) return { kind: 'error', code: error };
  const accessToken = params.get('access_token') || '';
  const refreshToken = params.get('refresh_token') || '';
  if (accessToken && refreshToken) return { kind: 'tokens', accessToken, refreshToken };
  return { kind: 'none' };
};
