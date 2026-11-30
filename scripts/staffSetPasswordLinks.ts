/**
 * Give staff (and the HoReCa account) a Supabase email login, and print a
 * one-time link for each to set their password. Stage 5 of removing Firebase,
 * STAGE5_STAFF_SIGNIN.md.
 *
 *   npx tsx scripts/staffSetPasswordLinks.ts                          # dry run: who, and what would happen
 *   npx tsx scripts/staffSetPasswordLinks.ts --apply                  # every staff account
 *   npx tsx scripts/staffSetPasswordLinks.ts --apply --email a@b.com  # one account
 *   ... --site https://www.freshnlocal.co                             # where the link lands (default)
 *
 * For each live web_users row with role admin, horeca_admin or horeca:
 *   1. its Supabase login: the one already linked, else an existing login with
 *      the same email that no other account uses, else a new one (email
 *      confirmed, no password);
 *   2. links it (web_users.auth_user_id) when not linked yet;
 *   3. prints a one-time "set your password" link to <site>/set-password.
 *
 * NO EMAIL IS SENT. The links appear only in this terminal and are not saved
 * anywhere; hand each one to its owner privately. A link works once and
 * expires (Supabase's recovery link lifetime, 1 hour by default). Run again
 * for a fresh link. Nothing here sees or sets a password.
 *
 * The site's /set-password address must be in Supabase -> Authentication ->
 * URL Configuration -> Redirect URLs, or Supabase sends the link to the Site URL.
 */

import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const ONLY = args.includes('--email') ? String(args[args.indexOf('--email') + 1] || '').toLowerCase().trim() : '';
const SITE = (args.includes('--site') ? args[args.indexOf('--site') + 1] : 'https://www.freshnlocal.co').replace(/\/$/, '');

const env: Record<string, string> = {};
for (const l of readFileSync('.env', 'utf8').split('\n')) {
  const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
}
const SB = (process.env.SUPABASE_URL || env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '';
if (!SB || !KEY) { console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be in .env.'); process.exit(1); }
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(`${SB}${path}`, { ...init, headers: { ...H, ...(init.headers as Record<string, string> ?? {}) } });
  const text = await r.text();
  if (!r.ok) throw new Error(`${init.method ?? 'GET'} ${path.split('?')[0]} -> ${r.status} ${text.slice(0, 200)}`);
  return (text ? JSON.parse(text) : null) as T;
}
const mask = (e: string) => e.replace(/^(.).*(@.*)$/, '$1***$2');

type Row = { id: string; email: string | null; role: string; auth_user_id: string | null };
type AuthUser = { id: string; email?: string | null };

const staff = (await call<Row[]>(`/rest/v1/web_users?select=id,email,role,auth_user_id&is_deleted=eq.false&role=in.(admin,horeca_admin,horeca)`))
  .filter(r => !ONLY || (r.email ?? '').toLowerCase().trim() === ONLY);
if (ONLY && !staff.length) { console.error(`No live staff account with email ${mask(ONLY)}.`); process.exit(1); }

const authUsers: AuthUser[] = [];
for (let page = 1; page < 50; page++) {
  const r = await call<{ users: AuthUser[] }>(`/auth/v1/admin/users?page=${page}&per_page=1000`);
  authUsers.push(...(r.users ?? []));
  if ((r.users ?? []).length < 1000) break;
}
const linkedIds = new Set((await call<Array<{ auth_user_id: string | null }>>(`/rest/v1/web_users?select=auth_user_id&auth_user_id=not.is.null`)).map(r => r.auth_user_id));

console.log(`${APPLY ? 'APPLY' : 'Dry run'}: ${staff.length} account(s). Links will open ${SITE}/set-password\n`);
const links: Array<[string, string]> = [];
let problems = 0;

for (const row of staff) {
  const email = (row.email ?? '').toLowerCase().trim();
  const label = `${row.role.padEnd(12)} ${mask(email || '(no email)')}`;
  if (!email) { console.log(`  SKIP  ${label}: no email on the account; add one first.`); problems++; continue; }

  let login = row.auth_user_id ? authUsers.find(u => u.id === row.auth_user_id) ?? null : null;
  let plan: string;
  if (row.auth_user_id && !login) { console.log(`  SKIP  ${label}: linked to a login that no longer exists; check by hand.`); problems++; continue; }
  if (login) {
    if ((login.email ?? '').toLowerCase() !== email) { console.log(`  SKIP  ${label}: linked to a login with a different email (or a phone login); check by hand.`); problems++; continue; }
    plan = 'already linked';
  } else {
    const sameEmail = authUsers.filter(u => (u.email ?? '').toLowerCase() === email);
    if (sameEmail.length > 1) { console.log(`  SKIP  ${label}: several logins share this email; check by hand.`); problems++; continue; }
    if (sameEmail[0] && linkedIds.has(sameEmail[0].id)) { console.log(`  SKIP  ${label}: the login with this email belongs to another account; check by hand.`); problems++; continue; }
    login = sameEmail[0] ?? null;
    plan = login ? 'link the existing login' : 'create a login and link it';
  }
  console.log(`  ${APPLY ? 'DO  ' : 'PLAN'}  ${label}: ${plan}, then a set-password link`);
  if (!APPLY) continue;

  try {
    if (!login) {
      login = await call<AuthUser>('/auth/v1/admin/users', { method: 'POST', body: JSON.stringify({ email, email_confirm: true }) });
    }
    if (!row.auth_user_id) {
      // Only a row that is still unlinked: never steal another login's link.
      const linked = await call<Row[]>(`/rest/v1/web_users?id=eq.${encodeURIComponent(row.id)}&auth_user_id=is.null`, {
        method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ auth_user_id: login.id, updated_at: new Date().toISOString() }),
      });
      if (!linked.length) throw new Error('the account was linked by someone else in the meantime');
    }
    const g = await call<{ action_link?: string; properties?: { action_link?: string } }>('/auth/v1/admin/generate_link', {
      method: 'POST', body: JSON.stringify({ type: 'recovery', email, redirect_to: `${SITE}/set-password` }),
    });
    const link = g.action_link ?? g.properties?.action_link;
    if (!link) throw new Error('Supabase returned no link');
    links.push([email, link]);
    console.log(JSON.stringify({ event: 'staff_login.prepared', resource_id: row.id, role: row.role, created_login: plan.startsWith('create') }));
  } catch (err) {
    console.log(`  FAIL  ${label}: ${err instanceof Error ? err.message : String(err)}`);
    problems++;
  }
}

if (links.length) {
  console.log('\nOne-time set-password links. Give each ONLY to its owner, privately. Each works once and expires.\n');
  for (const [email, link] of links) console.log(`${email}\n  ${link}\n`);
}
if (!APPLY) console.log('\nDry run. Nothing created, linked or generated. Re-run with --apply.');
process.exit(problems ? 1 : 0);
