/**
 * Accounts in Supabase, replacing Firestore `users` (Stage 5 of removing
 * Firebase, STAGE5_STAFF_SIGNIN.md).
 *
 *   POST /api/account/me          the caller's own account, as the app's AppUser
 *   POST /api/account/profile     the caller saves their own name / address / address book
 *   POST /api/admin/customers     staff: the customer list for the dashboard
 *   POST /api/admin/set-role      ADMINS only: change another account's role
 *
 * Why a server route at all: customers read and write their own rows through
 * row rules (customerProfile.ts), but those rules let a Supabase session act
 * only as a customer (web_firebase_uid(), supabase_web_otp_customer_only.sql).
 * Staff and the HoReCa account would match no rows -- which a plain UPDATE
 * reports as success. So they come through here: lookupCaller decides who the
 * caller is, and every query is pinned to that id.
 *
 * Roles come from web_users only. The browser's role, email or id are never
 * used to decide anything.
 */

import type { Express } from 'express';
import { lookupCaller } from './firebaseAuth.js';
import { STAFF_ROLES, normalisePhone } from './phoneRules.js';

type Reply = { status: number; body: Record<string, any> };

const SUPABASE_URL = () => (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const configured = (): boolean => !!SUPABASE_URL() && !!SERVICE_KEY();

const H = (prefer?: string) => ({
  apikey: SERVICE_KEY(), Authorization: `Bearer ${SERVICE_KEY()}`, 'Content-Type': 'application/json',
  ...(prefer ? { Prefer: prefer } : {}),
});
async function sb<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${SUPABASE_URL()}/rest/v1/${path}`, { ...init, headers: { ...H(), ...(init.headers as Record<string, string> ?? {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${init.method ?? 'GET'} ${path.split('?')[0]} -> ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}
const parse = (raw: unknown): Record<string, any> => typeof raw === 'string'
  ? (() => { try { return JSON.parse(raw); } catch { return {}; } })()
  : ((raw ?? {}) as Record<string, any>);

export const ROLES = ['customer', 'horeca', 'horeca_admin', 'sales', 'admin'] as const;
const STAFF = ['admin', 'horeca_admin'];

interface UserRow {
  id: string; email: string | null; display_name: string | null; role: string; phone: string | null;
  legacy_address: string | null; points: number | null; created_at: string | null; is_deleted?: boolean;
}
interface AddressRow {
  id: string; label: string | null; name: string | null; phone: string | null; line1: string | null; line2: string | null;
  landmark: string | null; city: string | null; state: string | null; pincode: string | null; is_default: boolean | null;
}

const toAddress = (r: AddressRow) => ({
  id: String(r.id), label: r.label || '', name: r.name ?? undefined, phone: r.phone ?? undefined,
  line1: r.line1 || '', line2: r.line2 || '', landmark: r.landmark ?? undefined,
  city: r.city || '', state: r.state || '', pincode: r.pincode || '', isDefault: !!r.is_default,
});

/** A web_users row in the app's AppUser shape. Exported for tests. */
export function toAppUser(u: UserRow, addresses: AddressRow[] = []) {
  return {
    uid: u.id,
    email: u.email || '',
    displayName: u.display_name || '',
    role: ((ROLES as readonly string[]).includes(u.role) ? u.role : 'customer'),
    phone: u.phone ?? undefined,
    address: u.legacy_address ?? undefined,
    addresses: addresses.map(toAddress),
    points: Number(u.points) || 0,
    createdAt: u.created_at ? Date.parse(u.created_at) || 0 : 0,
  };
}

const USER_COLS = 'id,email,display_name,role,phone,legacy_address,points,created_at,is_deleted';

async function caller(body: Record<string, any>): Promise<{ row: UserRow } | Reply> {
  const c = await lookupCaller(String(body.idToken ?? ''));
  if (!c.uid) {
    // The check could not be made (Supabase unreachable or erroring). That is
    // not "not signed in", and saying so made the browser sign a valid
    // customer out on screen. Nobody is let in; they are told to try again.
    if (c.transient) {
      console.error('[ACCOUNT] could not check the caller:', c.reason);
      return { status: 503, body: { error: 'Could not check your sign-in just now. Please try again.', code: 'DEPENDENCY_ERROR' } };
    }
    // Two cases the sign-in form explains; everything else is "not signed in".
    const reason = c.reason?.includes('older than') ? 'staff-session-expired'
      : c.reason?.includes('more than one staff account') ? 'staff-shared' : undefined;
    return { status: 401, body: { error: 'Not signed in.', reason } };
  }
  const row = (await sb<UserRow[]>(`web_users?select=${USER_COLS}&id=eq.${encodeURIComponent(c.uid)}&is_deleted=eq.false&limit=1`))[0];
  if (!row) return { status: 401, body: { error: 'Not signed in.' } };
  return { row };
}

// --- me ------------------------------------------------------------------------------------------

export async function handleMe(rawBody: unknown): Promise<Reply> {
  if (!configured()) return { status: 503, body: { error: 'Not configured on this server.' } };
  try {
    const who = await caller(parse(rawBody));
    if ('status' in who) return who;
    const addresses = await sb<AddressRow[]>(
      `web_addresses?select=*&user_id=eq.${encodeURIComponent(who.row.id)}&is_deleted=eq.false&order=created_at.asc`);
    return { status: 200, body: { ok: true, user: toAppUser(who.row, addresses) } };
  } catch (err) {
    console.error('[ACCOUNT] me failed:', err instanceof Error ? err.message : err);
    return { status: 500, body: { error: 'Could not load your account.', code: 'DATABASE_ERROR' } };
  }
}

// --- own profile ------------------------------------------------------------------------------------

const TEXT = (v: unknown, max: number) => typeof v === 'string' && v.length <= max;

/** Checked profile change, or reasons. Exported for tests. */
export function parseProfile(raw: Record<string, any>):
  { fields: Record<string, string>; addresses?: Array<Record<string, any>> } | { errors: string[] } {
  const errors: string[] = [];
  const fields: Record<string, string> = {};
  const f = raw.fields ?? {};
  if (f.display_name !== undefined) {
    if (!TEXT(f.display_name, 80) || !String(f.display_name).trim()) errors.push('display_name must be 1 to 80 characters');
    else fields.display_name = String(f.display_name).trim();
  }
  if (f.legacy_address !== undefined) {
    if (!TEXT(f.legacy_address, 500)) errors.push('legacy_address is too long');
    else fields.legacy_address = String(f.legacy_address);
  }
  for (const k of Object.keys(f)) if (!['display_name', 'legacy_address'].includes(k)) errors.push(`${k} cannot be changed here`);

  let addresses: Array<Record<string, any>> | undefined;
  if (raw.addresses !== undefined) {
    if (!Array.isArray(raw.addresses) || raw.addresses.length > 20) errors.push('addresses must be a list of at most 20');
    else {
      addresses = [];
      raw.addresses.forEach((a: any, i: number) => {
        if (!a || typeof a !== 'object' || !/^[A-Za-z0-9_-]{1,64}$/.test(String(a.id ?? ''))) { errors.push(`addresses[${i}].id is not valid`); return; }
        for (const k of ['label', 'name', 'phone', 'line1', 'line2', 'landmark', 'city', 'state', 'pincode']) {
          if (a[k] != null && !TEXT(a[k], 300)) errors.push(`addresses[${i}].${k} is too long`);
        }
        addresses!.push(a);
      });
    }
  }
  return errors.length ? { errors } : { fields, addresses };
}

export async function handleSaveProfile(rawBody: unknown): Promise<Reply> {
  if (!configured()) return { status: 503, body: { error: 'Not configured on this server.' } };
  const body = parse(rawBody);
  try {
    const who = await caller(body);
    if ('status' in who) return who;
    const parsed = parseProfile(body);
    if ('errors' in parsed) return { status: 400, body: { error: 'That change was not valid.', code: 'USER_INPUT_ERROR', details: parsed.errors } };
    const uid = who.row.id;
    const now = new Date().toISOString();

    if (Object.keys(parsed.fields).length) {
      await sb(`web_users?id=eq.${encodeURIComponent(uid)}&is_deleted=eq.false`, {
        method: 'PATCH', headers: H('return=minimal'), body: JSON.stringify({ ...parsed.fields, updated_at: now }),
      });
    }

    if (parsed.addresses) {
      const keep = parsed.addresses;
      const keepIds = keep.map(a => String(a.id));
      // An address id that already belongs to somebody else is refused, not
      // overwritten: the service role would otherwise let an upsert by id move
      // another customer's address into this account.
      if (keepIds.length) {
        const owners = await sb<Array<{ id: string; user_id: string }>>(
          `web_addresses?select=id,user_id&id=in.(${keepIds.map(id => `"${id}"`).join(',')})`);
        if (owners.some(o => o.user_id !== uid)) {
          console.warn(JSON.stringify({ event: 'account.profile.denied', error_code: 'AUTHORIZATION_DENIED', actor_id: uid, reason: 'address id owned by another account' }));
          return { status: 403, body: { error: 'That address cannot be changed from this account.' } };
        }
      }
      // The same four steps as customerProfile.saveAddresses, for the same
      // reason: never two live defaults, even for an instant.
      const existing = await sb<Array<{ id: string }>>(`web_addresses?select=id&user_id=eq.${encodeURIComponent(uid)}&is_deleted=eq.false`);
      const gone = existing.map(r => r.id).filter(id => !keepIds.includes(id));
      if (gone.length) {
        await sb(`web_addresses?id=in.(${gone.map(id => `"${id}"`).join(',')})&user_id=eq.${encodeURIComponent(uid)}`, {
          method: 'PATCH', headers: H('return=minimal'), body: JSON.stringify({ is_deleted: true, deleted_on: now, deleted_by: uid }),
        });
      }
      if (keep.length) {
        await sb(`web_addresses?user_id=eq.${encodeURIComponent(uid)}&is_deleted=eq.false&is_default=eq.true`, {
          method: 'PATCH', headers: H('return=minimal'), body: JSON.stringify({ is_default: false }),
        });
        await sb('web_addresses?on_conflict=id', {
          method: 'POST', headers: H('resolution=merge-duplicates,return=minimal'),
          body: JSON.stringify(keep.map(a => ({
            id: String(a.id), user_id: uid, label: a.label ?? '', name: a.name ?? null, phone: a.phone ?? null,
            line1: a.line1 ?? '', line2: a.line2 ?? '', landmark: a.landmark ?? null, city: a.city ?? '',
            state: a.state ?? '', pincode: a.pincode ?? '', is_default: false, is_deleted: false, deleted_on: null, deleted_by: null,
          }))),
        });
        const wanted = keep.find(a => a.isDefault) ?? keep[0];
        await sb(`web_addresses?id=eq.${encodeURIComponent(String(wanted.id))}&user_id=eq.${encodeURIComponent(uid)}`, {
          method: 'PATCH', headers: H('return=minimal'), body: JSON.stringify({ is_default: true }),
        });
      }
    }
    console.log(JSON.stringify({ event: 'account.profile.saved', actor_id: uid, fields: Object.keys(parsed.fields), addresses: parsed.addresses?.length ?? null }));
    return handleMe(body);
  } catch (err) {
    console.error('[ACCOUNT] profile save failed:', err instanceof Error ? err.message : err);
    return { status: 500, body: { error: 'Your details could not be saved. Please try again.', code: 'DATABASE_ERROR' } };
  }
}

// --- staff: customers and roles -------------------------------------------------------------------------

export async function handleCustomers(rawBody: unknown): Promise<Reply> {
  if (!configured()) return { status: 503, body: { error: 'Not configured on this server.' } };
  try {
    const who = await caller(parse(rawBody));
    if ('status' in who) return who;
    if (!STAFF.includes(who.row.role)) {
      console.warn(JSON.stringify({ event: 'account.customers.denied', error_code: 'AUTHORIZATION_DENIED', actor_id: who.row.id, role: who.row.role }));
      return { status: 403, body: { error: 'You do not have access to the customer list.' } };
    }
    const rows: UserRow[] = [];
    for (let from = 0; ; from += 1000) {
      const res = await fetch(`${SUPABASE_URL()}/rest/v1/web_users?select=${USER_COLS}&is_deleted=eq.false&order=created_at.desc`, {
        headers: { ...H(), Range: `${from}-${from + 999}` },
      });
      if (!res.ok) throw new Error(`web_users ${res.status}`);
      const page = (await res.json()) as UserRow[];
      rows.push(...page);
      if (page.length < 1000) break;
    }
    return { status: 200, body: { ok: true, customers: rows.map(r => toAppUser(r)) } };
  } catch (err) {
    console.error('[ACCOUNT] customers failed:', err instanceof Error ? err.message : err);
    return { status: 500, body: { error: 'Could not load customers.', code: 'DATABASE_ERROR' } };
  }
}

export async function handleSetRole(rawBody: unknown): Promise<Reply> {
  if (!configured()) return { status: 503, body: { error: 'Not configured on this server.' } };
  const body = parse(rawBody);
  try {
    const who = await caller(body);
    if ('status' in who) return who;
    // Admins only, by the owner's decision of 30 Nov 2026: horeca_admin may see
    // customers but not change anyone's role.
    if (who.row.role !== 'admin') {
      console.warn(JSON.stringify({ event: 'account.set_role.denied', error_code: 'AUTHORIZATION_DENIED', actor_id: who.row.id, role: who.row.role }));
      return { status: 403, body: { error: 'Only admins can change roles.' } };
    }
    const targetId = String(body.userId ?? '').trim();
    const role = String(body.role ?? '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(targetId)) return { status: 400, body: { error: 'userId is not valid.', code: 'USER_INPUT_ERROR' } };
    if (!(ROLES as readonly string[]).includes(role)) return { status: 400, body: { error: `role must be one of ${ROLES.join(', ')}.`, code: 'USER_INPUT_ERROR' } };
    if (targetId === who.row.id) return { status: 409, body: { error: 'You cannot change your own role.', code: 'BUSINESS_RULE_REJECTION' } };

    const target = (await sb<UserRow[]>(`web_users?select=${USER_COLS}&id=eq.${encodeURIComponent(targetId)}&is_deleted=eq.false&limit=1`))[0];
    if (!target) return { status: 404, body: { error: 'No such account.' } };
    if (role === 'sales' && target.role !== 'sales') {
      // Sales people sign in with a WhatsApp code, which finds them by phone
      // (firebaseAuth.ts). Without a number of their own they would be locked out.
      const refuse = (error: string): Reply => ({ status: 409, body: { error, code: 'BUSINESS_RULE_REJECTION' } });
      if (target.role !== 'customer') return refuse('Only a customer account can be made Sales. Remove its current role first.');
      const phone = normalisePhone(target.phone);
      if (!phone) return refuse('This account has no valid mobile number. Sales people sign in with a WhatsApp code, so add their number first.');
      const staff = await sb<Array<{ phone: string | null }>>(
        `web_users?select=phone&role=in.(${STAFF_ROLES.join(',')})&is_deleted=eq.false`);
      if (staff.some(s => normalisePhone(s.phone) === phone)) return refuse('This mobile number is already on another staff or hotel account.');
    }
    if (target.role !== role) {
      await sb(`web_users?id=eq.${encodeURIComponent(targetId)}&is_deleted=eq.false`, {
        method: 'PATCH', headers: H('return=minimal'), body: JSON.stringify({ role, updated_at: new Date().toISOString() }),
      });
    }
    console.log(JSON.stringify({
      event: 'account.role_changed', outcome: 'success', actor_id: who.row.id, actor_role: who.row.role,
      resource_type: 'web_user', resource_id: targetId, from_role: target.role, to_role: role,
    }));
    return { status: 200, body: { ok: true, user: toAppUser({ ...target, role }) } };
  } catch (err) {
    console.error('[ACCOUNT] set-role failed:', err instanceof Error ? err.message : err);
    return { status: 500, body: { error: 'The role could not be changed.', code: 'DATABASE_ERROR' } };
  }
}

export function registerAccountServer(app: Express): void {
  const route = (path: string, fn: (b: unknown) => Promise<Reply>) =>
    app.post(path, async (req, res) => { const { status, body } = await fn(req.body); res.status(status).json(body); });
  route('/api/account/me', handleMe);
  route('/api/account/profile', handleSaveProfile);
  route('/api/admin/customers', handleCustomers);
  route('/api/admin/set-role', handleSetRole);
}
