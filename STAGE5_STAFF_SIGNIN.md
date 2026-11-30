# Stage 5: staff sign in to Supabase; Firestore `users` retired

Status: **built on `dev`, 30 Nov 2026. Not released. No staff logins created yet.** Part of removing Firebase (SUPABASE_MIGRATION.md). Size: L (sign-in, roles, who can reach the admin dashboard). **Releasing this is a hard stop: confirm with the owner first**, because a mistake locks staff out.

## What discovery found (30 Nov)

| Item | Finding |
|---|---|
| Staff sign-in | Firebase email + password, Google, and a 27 Nov "WhatsApp code → Firebase token" exchange (`staffPhoneAuth.ts`). That exchange needed a Firebase service-account key that never arrived. |
| Roles | Read from the Firestore `users` document in the browser, live. Server checks already used Supabase `web_users`, so the two could disagree. |
| **Security** | `firebase.ts` made **any email starting `admin@`** (any domain, Google included) and a fixed list of addresses an **admin**, client-side. The dashboard's customer list did the same each time it opened. The dashboard's sign-in screen **created a new account** when an email was not found. "Make Admin" was one click with no confirmation, open to `horeca_admin` too. |
| Staff in Supabase | 8 live non-customer accounts: 6 admin, 1 horeca_admin, 1 horeca (a hotel customer). None linked to a Supabase login. 4 have no phone. |
| Supabase Auth | Email and phone sign-in on; Google off. |
| Database rule | `web_firebase_uid()` lets a Supabase session act only as a customer (27 Nov, `supabase_web_otp_customer_only.sql`). Staff therefore never use row rules; every staff action goes through the server. |

## Owner decisions (30 Nov 2026)

1. **Email + password on Supabase for staff and the HoReCa account, plus WhatsApp code** for a phone that belongs to exactly one staff account.
2. **One-time set-password links**, printed by a script, handed over privately. No email is sent, and nobody else sees a password.
3. **Google sign-in removed.**
4. **Only admins change roles.** `horeca_admin` can see customers.

## Design

**Who a Supabase sign-in is** (`firebaseAuth.ts lookupSupabaseCaller`). Supabase validates the token, then the session's own sign-in method decides:

| Method | Acts as |
|---|---|
| password | The `web_users` row linked to the login, any role |
| WhatsApp code (`otp`) | The staff account if the phone is exactly one staff member's **and the code was entered within 12 hours** (`STAFF_PHONE_HOURS`). A number on several staff accounts is refused. Otherwise the linked customer row. |
| anything else (set-password link, magic link) | Customer rows only |

The 12-hour limit is new. An old phone session cannot keep admin rights, or gain them because a number was later added to a staff row. Staff using WhatsApp re-enter a code once a day.

**Routes**, added to existing functions, so no new Vercel function (`accountServer.ts`):

| Route | Who may call it | What it does |
|---|---|---|
| `/api/account/me` | anyone signed in | Their own account |
| `/api/account/profile` | anyone signed in | Their own name, legacy address and address book. An address id owned by another account is refused. |
| `/api/admin/customers` | staff | The customer list |
| `/api/admin/set-role` | admins only | Change another account's role. Never their own; known roles only; audited. |

**Browser:**
- `src/lib/firebase.ts` keeps its name and contains no Firebase (Stage 7 renames it).
- The session listener uses the customer's own row, or `/me` for staff and HoReCa. It ends a staff phone session past 12 h.
- The staff form and the dashboard sign-in are sign-in only, email + password. "Forgot password?" says to ask an admin.
- Checkout's "Proceed with phone number / Login" opened **Google** sign-in; it now opens the phone form.
- "Make Admin" asks first. Role buttons show only to admins, never on their own row.
- `/set-password` sets the password from the one-time link, then signs out.

**Removed:**
- `staffPhoneAuth.ts` and the `staff-token` route (the last runtime `firebase-admin` use).
- The Firebase sign-in, Firestore `users` reads and writes, and the auto-admin rules.
- **The built site contains no Firebase code.**

## Threat model (short)

| Threat | Control | Test (`accountServer.test.ts`) |
|---|---|---|
| Anyone becomes admin by choosing an email | Roles only from `web_users`; auto-admin code deleted | code removed |
| A WhatsApp code becomes a long-lived admin session | Staff via phone only within 12 h of the code | "older than 12 h is refused" |
| A shared number picks the wrong staff account | Refused, not guessed | "more than one staff account is refused" |
| A set-password link used as a staff session | Recovery sessions act as customers only | "set-password session never acts as staff" |
| A staff member promotes someone or themself | Admin only; never own role; known roles | three role tests |
| Profile route used to change role or points, or steal an address | Two fields only; address owner checked; pinned to the caller | profile tests |

## Known limits

- **Staff and the HoReCa account cannot save recipes.** Recipes use row rules, which are customer-only. Customers are unaffected. Fixing it means either a database rule change (owner runs SQL) or a server route.
- The Firebase branch of `lookupCaller` stays until Stage 7, for dashboard tabs still open on the old build.

## Checks run

- `npm test`: 98 passed (14 new).
- `tsc`: clean.
- Build: clean, with no Firebase in the built JS.
- All three `api/` functions bundle.
- Browser (Vite only):
  - The dashboard sign-in screen shows email + password only.
  - The sign-in pop-up opens on the phone form; its staff form has no Google or sign-up.
  - "Forgot password?" says to ask an admin and sends nothing.
  - `/set-password` shows "expired" for a missing or expired link.
  - No console errors.
- `scripts/staffSetPasswordLinks.ts` dry run: 8 accounts, all "create a login and link it". Nothing created.

**Not run:**
- A real staff sign-in, password or WhatsApp. That needs logins, which the script creates on `--apply`.
- A real set-password link.

## Release steps (in this order)

1. **Supabase → Authentication → URL Configuration → Redirect URLs:** add `https://www.freshnlocal.co/set-password`, plus the preview address while testing.
2. Optional but wise: Supabase → Authentication → Policies → set a minimum password length of 10 and turn on leaked-password protection.
3. **Create the logins:** `npx tsx scripts/staffSetPasswordLinks.ts --apply --site <preview URL>`. Send each link privately. Each staff member sets a password on the preview build.
4. **Test on the preview build:**
   - An admin signs in with a password and with a WhatsApp code.
   - The horeca_admin signs in, sees customers, and cannot change roles.
   - The HoReCa account signs in and sees its rates.
   - An admin changes a test customer's role and back.
   - A customer signs in by WhatsApp as before.
5. **Release** (owner's go-ahead). Existing staff Firebase sessions end; staff sign in again with their new password.
6. Firestore `users` is now frozen. It is included in the final Firebase export.

## Rollback

Revert the commit. Staff sign in with Firebase again: their Firebase passwords are untouched. Supabase logins created by the script stay harmless: they act as nothing without the Stage 5 server rules.
