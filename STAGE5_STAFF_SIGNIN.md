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
| password | The `web_users` row linked to the login, any role, **if the password was entered within 15 days** (`PASSWORD_HOURS`) |
| WhatsApp code (`otp`) | The staff account if the phone is exactly one staff member's **and the code was entered within 15 days** (`STAFF_PHONE_HOURS`). A number on several staff accounts is refused. Otherwise the linked customer row, with no time limit. |
| anything else (set-password link, magic link) | Customer rows only |

A staff sign-in lasts **15 days** from when the password or the code was entered, whichever way they signed in (owner, 24 Dec 2026; one week from 11 Dec). Before that it was 12 hours for a WhatsApp code and unlimited for a password. The clock is the sign-in time inside the token (`amr`), which renewing the token does not move, and it is checked on the server on every request. An old phone session cannot keep admin rights for ever, or gain them long after a number is added to a staff row: the window for both is now 15 days.

**Routes**, added to existing functions, so no new Vercel function (`accountServer.ts`):

| Route | Who may call it | What it does |
|---|---|---|
| `/api/account/me` | anyone signed in | Their own account |
| `/api/account/profile` | anyone signed in | Their own name, legacy address and address book. An address id owned by another account is refused. |
| `/api/admin/customers` | staff | The customer list |
| `/api/admin/set-role` | admins only | Change another account's role. Never their own; known roles only; audited. |

**Browser:**
- `src/lib/firebase.ts` keeps its name and contains no Firebase (Stage 7 renames it).
- The session listener uses the customer's own row, or `/me` for staff and HoReCa. It ends a staff session past its 15 days. Since 11 Dec it signs nobody out on a check that could not be completed; see "Staying signed in".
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
| A WhatsApp code becomes a long-lived admin session | Staff via phone only within 15 days of the code (12 h until 11 Dec, 7 days until 24 Dec; the owner accepted the longer window) | "older than 360 h is refused" |
| A staff browser left signed in for ever | Password sign-ins end after 15 days, server-side | "a password entered 16 days ago is refused", "reaches no staff route" |
| A shared number picks the wrong staff account | Refused, not guessed | "more than one staff account is refused" |
| A set-password link used as a staff session | Recovery sessions act as customers only | "set-password session never acts as staff" |
| A staff member promotes someone or themself | Admin only; never own role; known roles | three role tests |
| Profile route used to change role or points, or steal an address | Two fields only; address owner checked; pinned to the caller | profile tests |

## Staying signed in (11 Dec 2026)

**How long a sign-in lasts.** Customers have no time limit. Staff and the HoReCa account are signed out 15 days after they signed in, by password or by WhatsApp code. Supabase's own limits are all off (Authentication → Sessions: time-box 0, inactivity timeout 0, single session off; checked 11 Dec). The access token lasts an hour and renews itself. The only timer is that staff limit, above.

**The bug.** Customers reported being signed out "after a day". Their sessions were intact. When the account check made as the page opens could not be completed (no signal yet, a dropped request, Supabase answering 503), the page treated "could not check" as "signed out": it cleared the user and, for a phone session, opened the login form. After an hour away it did not recover without a reload, because the renewal that eventually succeeded raised an event the listener ignored.

**The fix** (`src/lib/sessionSync.ts`, wired in `otpAuth.ts`). Only a definite answer changes what the page shows:

| Answer | Meaning | Page |
|---|---|---|
| `user` | Account read | Signed in |
| `none` | Real session, no account behind it | Signed out (registration form for an unfinished phone sign-up) |
| `expired` | Staff sign-in (password or WhatsApp) past 15 days | Session ended |
| `unknown` | The check could not be completed | Unchanged; retried after 2, 5, 15, 30 s, then every 60 s, 8 times in all, and at once when the connection or the tab comes back |

- The name kept on screen during `unknown` is display only. Every request is still authorized on the server from the token.
- `/api/account/*` now answers **503 `DEPENDENCY_ERROR`** when Supabase could not be asked, instead of 401. A refused token is still 401. Nobody is let in either way (`CallerLookup.transient`, `firebaseAuth.ts`).
- Tests: `sessionSync.test.ts` (20) and "when Supabase cannot be asked" in `accountServer.test.ts` (6).

**Not covered by this.** A phone keeps a separate sign-in for each browser: Safari, the home-screen app on an iPhone, and the browser that opens inside WhatsApp or Instagram. A customer signed in in one looks signed out in another.

**Sign out ends this browser only (24 Dec 2026).** Staff reported being signed out after about a day, well inside the limit. The page called Supabase's `signOut()` with no scope, and the library's default is every device of that account. So one person pressing Sign out on a shared login, or one old browser reaching the limit, signed the others out within the hour. Every call now passes `THIS_DEVICE_ONLY` (`sessionSync.ts`). The set-password page still ends every session, on purpose. To cut off a lost phone, change that account's role or remove it, or have the person set a new password.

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
