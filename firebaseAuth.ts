/**
 * Who is calling, according to Google.
 *
 * Firebase is being kept for one job -- signing people in -- and dropped for
 * everything else. That makes this the seam: the browser presents the Firebase
 * ID token it already holds, the server asks Google whose it is, and from that
 * point on the request is identified by a uid and the data lives in Supabase.
 *
 * Every endpoint that replaces a Firestore call goes through here, so there is
 * one place that decides what counts as a signed-in customer, and one place to
 * change when sign-in itself eventually moves to Supabase Auth.
 *
 * Validation is Google's, not ours. accounts:lookup rejects a token that is
 * expired, revoked, malformed, or from another Firebase project, and we do not
 * attempt to read or trust the token's own claims.
 */

import firebaseConfig from './firebaseServerConfig.js';

const cfg = firebaseConfig as Record<string, string>;

export interface CallerLookup {
  uid: string | null;
  /** Why there is no uid -- for logs, never for the response body. */
  reason?: string;
  /**
   * True when there is no uid because the check itself could not be made --
   * Supabase did not answer, or answered with a server error -- as opposed to
   * the token being refused. Nobody is let in either way; the difference is
   * what the caller is told. "Not signed in" would be a guess, and the browser
   * acts on it by showing a signed-in customer the login form.
   */
  transient?: boolean;
}

// --- Supabase Auth -----------------------------------------------------------
//
// "one place to change when sign-in itself eventually moves to Supabase Auth"
// -- that moment arrived. Customers now sign in with phone + WhatsApp OTP and
// hold a SUPABASE access token; staff still hold a Firebase one. Both have to
// resolve to the same thing: a web_users.id.
//
// Read lazily, per the convention the rest of the server follows: server.ts
// calls dotenv.config() after its imports evaluate.
const SB_URL = () => (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SB_KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';

/**
 * Which issuer minted this token.
 *
 * The payload is decoded WITHOUT verifying it, and that is safe because the
 * answer is used only to pick which issuer to ask. Both branches below then
 * validate authoritatively against that issuer, exactly as the Firebase path
 * always has. A forged `iss` buys nothing: claiming to be a Supabase token
 * means Supabase gets asked, and Supabase says no.
 */
function issuerOf(token: string): 'firebase' | 'supabase' | 'unknown' {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8')
    ) as { iss?: string };
    const iss = String(payload.iss || '');
    if (iss.includes('securetoken.google.com')) return 'firebase';
    if (iss.includes('/auth/v1') || iss.includes('supabase')) return 'supabase';
  } catch {
    // Not a readable JWT. Fall through; the Firebase path will reject it.
  }
  return 'unknown';
}

/**
 * A Supabase caller's storefront uid (Stage 5 of removing Firebase,
 * STAGE5_STAFF_SIGNIN.md).
 *
 * Supabase says whose token it is (GET /auth/v1/user); we never decide identity
 * from the token's own claims. Then HOW the session was made decides which
 * account it may act as, read from the `amr` claim of that same, now
 * validated, token:
 *
 *   password   The web_users row linked to this login (auth_user_id), any
 *              role -- but only for PASSWORD_HOURS after the password was
 *              entered. Staff and the HoReCa account sign in this way; their
 *              login is created and linked by scripts/staffSetPasswordLinks.ts.
 *
 *   otp        A WhatsApp code proves the phone. If that phone belongs to
 *              exactly ONE live staff account (admin, horeca_admin, horeca, sales),
 *              the session is that account -- but only for STAFF_PHONE_HOURS
 *              after the code was entered, so an old phone session cannot keep
 *              admin rights for ever, or gain them long after a number is
 *              added to a staff row. A number shared by several staff accounts
 *              is refused outright. Otherwise it is the CUSTOMER row linked to
 *              the login, with no time limit.
 *
 *   anything else (a set-password link, a magic link)
 *              Customer rows only. A set-password session must not act as staff.
 *
 * The phone rule is the one the old staffPhoneAuth.ts applied on 27 Nov 2026, chosen by
 * the owner; this replaces its Firebase custom token with the Supabase session
 * itself. The database keeps a WhatsApp session to customers in
 * web_firebase_uid() (supabase_web_otp_customer_only.sql), so staff reach the
 * data only through these server routes, never through row rules.
 */
/**
 * How long a staff sign-in lasts, counted from when the password or the code
 * was entered (the `amr` timestamp, which a token renewal does not move).
 *
 * 15 days for both, the owner's decision of 24 Dec 2026. It was one week from
 * 11 Dec; before that a WhatsApp code lasted 12 hours and a password sign-in
 * never ended. The limit
 * is enforced here, on every request, so it holds whatever the browser does;
 * the page learns of it from /api/account/me and ends the session.
 *
 * Customers (a WhatsApp code on a number that is not a staff member's) have no
 * limit.
 */
const STAFF_SIGN_IN_HOURS = 15 * 24;
export const STAFF_PHONE_HOURS = STAFF_SIGN_IN_HOURS;
export const PASSWORD_HOURS = STAFF_SIGN_IN_HOURS;

/** Is a sign-in made at `at` (epoch seconds) still inside its `hours`? */
const within = (at: number, hours: number): boolean => {
  const ageHours = (Date.now() / 1000 - at) / 3600;
  // A sign-in time slightly in the future is clock skew; anything else outside
  // the window, including a missing time (0), is refused.
  return ageHours >= -0.02 && ageHours <= hours;
};
const CUSTOMER_ROLES = ['customer'];
const STAFF_LIKE_ROLES = ['admin', 'horeca_admin', 'horeca', 'sales'];

/** The sign-in methods in a validated token, newest first, with their times. */
export function sessionMethods(token: string): Array<{ method: string; at: number }> {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8'));
    return (Array.isArray(payload?.amr) ? payload.amr : [])
      .map((a: any) => ({ method: String(a?.method ?? ''), at: Number(a?.timestamp) || 0 }))
      .sort((x: { at: number }, y: { at: number }) => y.at - x.at);
  } catch {
    return [];
  }
}

const bare10 = (raw: unknown): string | null => {
  let d = String(raw ?? '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
};

async function sbRows<T>(path: string): Promise<T[]> {
  const r = await fetch(`${SB_URL()}/rest/v1/${path}`, { headers: { apikey: SB_KEY(), Authorization: `Bearer ${SB_KEY()}` } });
  if (!r.ok) throw new Error(`${path.split('?')[0]} ${r.status} ${(await r.text().catch(() => '')).slice(0, 160)}`);
  return (await r.json()) as T[];
}

async function lookupSupabaseCaller(token: string): Promise<CallerLookup> {
  if (!SB_URL() || !SB_KEY()) {
    return { uid: null, reason: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set' };
  }

  let user: { id?: string; phone?: string | null } | null = null;
  try {
    const r = await fetch(`${SB_URL()}/auth/v1/user`, {
      headers: { apikey: SB_KEY(), Authorization: `Bearer ${token}` },
    });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      // 401/403 is Supabase refusing the token. A 5xx or a rate limit is
      // Supabase not answering the question.
      const transient = r.status >= 500 || r.status === 429;
      return { uid: null, reason: `supabase auth ${r.status} ${body.slice(0, 160)}`, ...(transient ? { transient } : {}) };
    }
    user = (await r.json()) as { id?: string; phone?: string | null };
  } catch (err) {
    // A network failure is not evidence that the caller is signed out, but
    // there is still no safe way on.
    return { uid: null, reason: `supabase auth unreachable: ${err instanceof Error ? err.message : String(err)}`, transient: true };
  }
  const authUserId = user?.id ?? null;
  if (!authUserId) return { uid: null, reason: 'supabase token carried no user id' };

  const methods = sessionMethods(token);
  const latest = methods[0]?.method ?? '';

  try {
    // Password: the account linked to this login, whatever its role, for
    // PASSWORD_HOURS from when the password was entered.
    if (latest === 'password') {
      if (!within(methods[0].at, PASSWORD_HOURS)) {
        return { uid: null, reason: `password session older than ${PASSWORD_HOURS} h; sign in again` };
      }
      const rows = await sbRows<{ id: string }>(
        `web_users?select=id&auth_user_id=eq.${encodeURIComponent(authUserId)}&is_deleted=eq.false&limit=1`);
      return rows[0] ? { uid: rows[0].id } : { uid: null, reason: 'password login is not linked to an account' };
    }

    // WhatsApp code: staff if the phone is one staff member's, else customer.
    if (latest === 'otp' || latest === 'sms') {
      const phone = bare10(user?.phone);
      if (phone) {
        const staff = (await sbRows<{ id: string; phone: string | null }>(
          `web_users?select=id,phone&is_deleted=eq.false&role=in.(${STAFF_LIKE_ROLES.join(',')})`))
          .filter(r => bare10(r.phone) === phone);
        if (staff.length > 1) return { uid: null, reason: 'this number is on more than one staff account' };
        if (staff.length === 1) {
          if (!within(methods[0].at, STAFF_PHONE_HOURS)) {
            return { uid: null, reason: `staff WhatsApp session older than ${STAFF_PHONE_HOURS} h; sign in again` };
          }
          return { uid: staff[0].id };
        }
      }
    }

    // Everyone else: a customer account linked to this login.
    const rows = await sbRows<{ id: string }>(
      `web_users?select=id&auth_user_id=eq.${encodeURIComponent(authUserId)}` +
      `&role=in.(${CUSTOMER_ROLES.join(',')})&is_deleted=eq.false&limit=1`);
    return rows[0]
      ? { uid: rows[0].id }
      : { uid: null, reason: `no live customer row linked to auth user ${authUserId}` };
  } catch (err) {
    return { uid: null, reason: `web_users lookup failed: ${err instanceof Error ? err.message : String(err)}`, transient: true };
  }
}

/**
 * The caller's uid, or null with a reason.
 *
 * Accepts EITHER a Supabase access token (customers, phone + WhatsApp OTP) or
 * a Firebase ID token (staff, email+password), and returns a web_users.id
 * either way. Every endpoint that replaced a Firestore call goes through here,
 * so adding the second token type is one change rather than one per endpoint.
 *
 * Callers must report every null the same way to the browser ("not signed in").
 * Distinguishing "expired" from "not ours" to an unauthenticated caller tells
 * them which tokens exist, and nothing they could do about it differs.
 */
export async function lookupCaller(idToken: string): Promise<CallerLookup> {
  const token = String(idToken ?? '').trim();
  if (!token) return { uid: null, reason: 'no token supplied' };

  if (issuerOf(token) === 'supabase') return lookupSupabaseCaller(token);

  if (!cfg.apiKey) return { uid: null, reason: 'firebase apiKey missing from config' };

  try {
    const r = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${cfg.apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token }),
      },
    );
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      return { uid: null, reason: `identitytoolkit ${r.status} ${body.slice(0, 160)}` };
    }
    const body = (await r.json()) as { users?: Array<{ localId?: string; email?: string; displayName?: string }> };
    const uid = body.users?.[0]?.localId ?? null;
    return uid ? { uid } : { uid: null, reason: 'token carried no uid' };
  } catch (err) {
    // A network failure here must not read as "this customer is not signed in",
    // because the caller may well be. It is still a null uid -- there is no safe
    // way to proceed -- but the reason says it was us, not them.
    return { uid: null, reason: `identitytoolkit unreachable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** The uid alone, for callers that do not need the reason. */
export async function uidFromIdToken(idToken: string): Promise<string | null> {
  return (await lookupCaller(idToken)).uid;
}

/** The Firestore REST base for this project, for the endpoints still reading it. */
export const firestoreDocsBase = (): string => {
  const dbId = cfg.firestoreDatabaseId || 'ai-studio-6ec7829e-2bd5-4dd4-9c99-1e64c572ed67';
  return `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/${dbId}/documents`;
};
