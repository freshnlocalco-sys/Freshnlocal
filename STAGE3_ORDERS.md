# Stage 3: orders live only in Supabase

Status: **built on `dev`, 28 Nov 2026. Not released.** This is part of removing Firebase (see SUPABASE_MIGRATION.md and STAGE2_ADMIN_WRITES.md). Size: L (orders, money, customer emails).

## Goal

After this stage, Firebase holds no order data in use:
- Checkout creates the order in `web_orders` and writes no Firestore copy.
- The admin dashboard lists, edits, and deletes orders in `web_orders`.
- The new-order alert reads `web_orders`.
- Nothing polls Firestore for orders.

## What discovery found (28 Nov)

| Item | Finding |
|---|---|
| Already done | Checkout created orders in Supabase first (`orderCreate.ts`, since 28 Oct). Customers' history read Supabase (`orderHistory.ts`). |
| Still on Firestore | Checkout's "shadow" copy (`Cart.tsx`). The dashboard's list and 8 write sites. The new-order alert (`AdminNotifier`, a live Firestore listener). The email poller in `emailTriggers.ts`. |
| Two truths | The dashboard edited Firestore, then `admin-sync` copied each edit to Supabase. It never saw statuses the ERP writes, and a failed copy left the customer seeing an old order. |
| **Emails** | The poller runs only inside `server.ts`, which Vercel does not deploy. Yet `confirmationEmailSent`, which only the poller sets, is on almost every order up to 22 Nov. So a copy of `server.ts` has been running somewhere and emailing customers: a laptop running `npm run dev`, or another host. **Where it runs is unknown.** |
| **Open email relay** | `api/emails/cancel-order` (deployed) and `/api/emails/send-status-email` (local only) took an order body from anyone and emailed whatever address it named. |
| Hardcoded credential | `emailTriggers.ts` signed in to Firebase with an email and password written in the file. It is now removed from the file but is still in git history. |
| Status trust | `orderCreate.ts` took the new order's status from the browser, so a hand-made request could create an order that was already "delivered". |
| Data | 344 orders in `web_orders`: 82 live, 262 soft-deleted. Every status in Supabase is a website status (`pending … delivered`), with no ERP packing states. |

## Decisions

1. **One staff-only route, `POST /api/orders/admin`, as a new action in the existing `api/orders.ts`.** It adds no Vercel function. Same staff check as Stage 2: sign-in token → `lookupCaller` → `web_users` live with role `admin` or `horeca_admin`. The role is never taken from the request.
2. **The server works out the total** from the lines and the order's own discount, using the dashboard's existing rule. The total in a request is ignored.
3. **Delete is a soft delete** (`is_deleted`, `deleted_on`, `deleted_by` = the staff uid). Firestore's delete was permanent.
4. **Order emails are off unless `ORDER_EMAILS=on`.** They reach real customers, so switching them on is the owner's call at release, not a side effect of a deploy. With it on, the deployed functions send what the poller sent:
   - At checkout: the customer confirmation and the shop's "New Order Received" email.
   - On a status change: the status email.
   - On a price change: the rates email, by the poller's rule. A price edit *queues* the rates email (no email per keystroke). The next status change or the Send Rates Email button sends it.
5. **The cancellation email stays on whatever the setting**, because production has always sent it. It now goes out from the delete itself, after the staff check, to the address on the order in Supabase.
6. **The confirmation goes to the account's email in `web_users`**, never to the address in the browser's payload.
7. **The new-order alert polls every 30 s** instead of using Supabase Realtime. A staff Firebase sign-in cannot pass row-level security on a realtime channel; revisit after Stage 5.
8. **`admin-sync` and `mirror` stay registered for a transition period**, so a dashboard tab still open on the old build keeps working. Remove them in Stage 7.

## API: `POST /api/orders/admin`, body `{ idToken, op, ... }`

| op | Body | Effect |
|---|---|---|
| `list` | – | Live orders, newest first (up to 2,000), in the shape the dashboard already renders, email flags included |
| `since` | `after` (epoch ms) | Orders created after that moment: id, number, total, time. Used by the new-order alert |
| `status` | `orderId, status, pointsAwarded?` | Sets the status (one of `pending confirmed shipped delivered ready takeaway cancelled`). `pointsAwarded` marks an order that earns nothing as done, with its timestamp. Sends the due email if emails are on. Every status except `pending` and `confirmed` also asks the ERP to send the customer's WhatsApp message (fresh-n-local/ORDER_MESSAGES.md) |
| `lines` | `orderId, items[], queueRatesEmail?` | Replaces the lines (up to 200; each checked; unknown product fields dropped). Writes lines first, then the server-computed total |
| `ratesEmail` | `orderId` | Queues the rates email; sends it if emails are on |
| `delete` | `orderId` | Soft delete, then the cancellation email |

Errors use the standard envelope: 401 not signed in, 403 not staff (checked **before** the request is validated), 400 `USER_INPUT_ERROR` with `details`, 404 for a missing or deleted order, 500 `DATABASE_ERROR` with no internal detail. Every change writes a JSON audit line (`order_admin.<op>`: actor, role, order id, changed field names). Audit lines never include prices, addresses or emails.

## Threat model (short)

| Threat | Control | Test |
|---|---|---|
| Customer or stranger changes an order | Staff check from `web_users`, role never from the body | `orderAdmin.test.ts`: 401, 403, forged role ignored |
| Total tampering | Server recomputes the total; request total ignored | "lines: the server computes the total" |
| Extra fields smuggled onto a line | Allow-list of 8 product fields | `validateLine` tests |
| Shop used to email arbitrary inboxes | Open email routes removed; confirmation goes to the account email; status emails go to the order's stored address and only after a staff action | Code review; the routes no longer exist |
| Order created as already delivered | `orderCreate.ts` forces `pending` | Code review |
| Lost order history | Soft delete only; a hard delete is not offered | "delete is a soft delete" |
| Leaking detail in errors | Generic 500 body | "a database failure is a generic 500" |

Residual risk: prices, discounts and points at checkout still come from the browser. That was already noted in `orderCreate.ts` and is out of scope here.

## As built (28 Nov 2026)

**New:**
- `orderAdmin.ts`: the route.
- `orderAdmin.test.ts`: 29 offline tests. fetch is stubbed and `EMAIL_DRY_RUN=1`.
- `src/lib/orderAdmin.ts`: the browser client.
- `scripts/reconcileOrders.ts`: read-only comparison of Firestore and Supabase.

**Changed:**
- `orderHistory.ts`: the row→order shaping is shared (`shapeOrders`).
- `orderCreate.ts`: status forced to pending; gated new-order emails to the account email.
- `emailTriggers.ts`: poller, ERP mirror pass, Firebase sign-in and credential removed. Added `sendOrderPlacedEmails`, `orderEmailsEnabled`, and an `EMAIL_DRY_RUN` transport. Addresses removed from log lines.
- `server.ts`: poller start and the two open email routes removed; route registered.
- `api/orders.ts`: `admin` action.
- `AdminDashboard.tsx`: list and all 8 order writes go through the route, and the screen shows the server's copy.
- `AdminNotifier.tsx`: polling.
- `Cart.tsx`: shadow write removed.
- `Orders.tsx` and `Profile.tsx`: Firestore fallback removed.

**Deleted:** `api/emails/cancel-order.ts` (Vercel functions 9 → 8), `src/lib/orderSource.ts`, `src/lib/mirrorOrder.ts`, `src/lib/syncOrderChange.ts`.

**Checks run:**
- `npm test`: 53 passed, 0 failed (24 Stage 2 + 29 Stage 3).
- `tsc --noEmit`: clean.
- `npm run build`: clean.
- `api/orders.ts` bundles with esbuild.
- The local site (Vite only, no server) loads `/` and `/admin` with no console errors.

**Not run:**
- The dashboard with a staff sign-in (I have none).
- A real checkout.
- Any real email.
- `reconcileOrders.ts` against live Firestore (it needs a staff token).
- The order-create email path has no unit test; it is off by default.

## Release steps, in order

1. **Find the running copy of `server.ts`.** Ask whoever might run `npm run dev` or host the site elsewhere (an old AI Studio deployment?). Once Stage 3 is live it sends nothing new, but it should be stopped.
2. **Decide `ORDER_EMAILS`.** If customers have been getting confirmation emails (step 1 says yes), set `ORDER_EMAILS=on` in Vercel. Check that `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS` and `SMTP_FROM` are set there too; the user's list showed `SMTP_*`. If nobody has been getting them, leave it off.
3. **Reconcile.** Sign in as staff on the local Vite site, get a token (see the top of `scripts/reconcileOrders.ts`), then run `FIREBASE_ID_TOKEN=… npx tsx scripts/reconcileOrders.ts`. Any order "live in Firestore, missing from Supabase" must be copied before release, or it vanishes from the dashboard.
4. **Staff check on a preview build:** list orders, change a status, edit a quantity and a price, Send Rates Email, delete a test order. Watch the new-order alert with a test order.
5. **Release.** Then place one real order and confirm it appears on the dashboard and in the alert.
6. **Disable the Firebase account `system-email-trigger@freshnlocal.com`** (Firebase console → Authentication). Its password is in git history. Deleting the Firebase project at the end also removes it.

## Rollback

Revert the Stage 3 commit. The Firestore copy at checkout and the old dashboard return. Orders placed in between exist only in Supabase. `admin-sync` copies Firestore edits to Supabase, not the other way, so the old dashboard would not see those orders until they are copied back (`reconcileOrders.ts` lists them under "Live in Supabase, not in Firestore").
