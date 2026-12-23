/**
 * Create website sales accounts (SALES_DESK.md). One person, one number.
 *
 *   npx tsx scripts/createSalesAccounts.ts "98xxxxxxxx=First Person" "98xxxxxxxx=Second Person"
 *   ... add --apply to write. Without it, nothing is written.
 *
 * Needs supabase_web_sales_role.sql to have been run, and the website release
 * that knows the role to be live: before that, the number's WhatsApp sign-in
 * would find no account and offer to register it as a customer.
 *
 * All or nothing on checking: if any number is not usable, none is created.
 * Safe to run again; a number that already has its sales account is left alone.
 *
 * Environment (.env): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 */

import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { normalisePhone } from '../phoneRules.js';

const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const headers = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };

async function main() {
  const apply = process.argv.includes('--apply');
  const args = process.argv.slice(2).filter(a => a !== '--apply');
  if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set.');
  if (!args.length) throw new Error('Give at least one "number=Name".');

  const wanted = args.map(a => {
    const i = a.indexOf('=');
    const phone = normalisePhone(i < 0 ? '' : a.slice(0, i));
    const name = i < 0 ? '' : a.slice(i + 1).trim();
    if (!phone || name.length < 2 || name.length > 80) throw new Error(`Not a valid "number=Name": ${a}`);
    return { phone, name };
  });
  if (new Set(wanted.map(w => w.phone)).size !== wanted.length) throw new Error('The same number is given twice.');

  type Row = { id: string; phone: string | null; role: string };
  const live: Row[] = [];
  for (let from = 0; ; from += 1000) {
    const res = await fetch(`${url}/rest/v1/web_users?select=id,phone,role&is_deleted=eq.false&phone=not.is.null&order=id&limit=1000&offset=${from}`, { headers });
    if (!res.ok) throw new Error(`Could not read accounts: ${res.status}`);
    const page = (await res.json()) as Row[];
    live.push(...page);
    if (page.length < 1000) break;
  }

  const toCreate: typeof wanted = [];
  let blocked = 0;
  for (const w of wanted) {
    const on = live.filter(r => normalisePhone(r.phone) === w.phone);
    if (!on.length) { toCreate.push(w); console.log(`...${w.phone.slice(-4)}  ${w.name}: will be created`); }
    else if (on.length === 1 && on[0].role === 'sales') console.log(`...${w.phone.slice(-4)}  ${w.name}: already a sales account, left alone`);
    else { blocked++; console.log(`...${w.phone.slice(-4)}  ${w.name}: BLOCKED, the number is already on: ${on.map(r => r.role).join(', ')}`); }
  }
  if (blocked) throw new Error(`${blocked} number(s) blocked. Nothing was written.`);
  if (!apply) return console.log(`Dry run: ${toCreate.length} to create. Add --apply to write.`);
  if (!toCreate.length) return;

  const res = await fetch(`${url}/rest/v1/web_users`, {
    method: 'POST', headers: { ...headers, Prefer: 'return=minimal' },
    body: JSON.stringify(toCreate.map(w => ({ id: randomUUID(), display_name: w.name, phone: w.phone, role: 'sales', points: 0, created_at: new Date().toISOString() }))),
  });
  if (!res.ok) throw new Error(`Not created: ${res.status} ${(await res.text()).slice(0, 200)}`);
  console.log(`Created ${toCreate.length} sales account(s).`);
}

main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exit(1); });
