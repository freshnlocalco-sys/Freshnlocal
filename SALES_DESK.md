# Sales page

The Sales page lets the sales team see website orders and place an order for a
customer who phones or messages. It is part of the website. Sales accounts have
no ERP access.

| Who | Where | What they see |
|---|---|---|
| Sales | `/sales` | Only this page and Sign out. Every other address on the website brings them back here |
| Admin | `/admin/sales`, **Sales** in the sidebar | The same screen inside Admin. `/sales` sends them here |

| Part | File |
|---|---|
| Page | `src/pages/SalesDesk.tsx`, calls in `src/lib/salesDesk.ts` |
| Sales-only view | `src/components/SalesShell.tsx`, chosen in `Layout.tsx` |
| Server | `salesDesk.ts`, at `POST /api/orders/sales` |
| "Placed by" | `orderPlacements.ts`, table `web_order_placements` |
| Database | `fresh-n-local/supabase/updates/supabase_web_sales_role.sql` (and `_rollback.sql`) |
| Creating accounts | `scripts/createSalesAccounts.ts` |
| Tests | `salesDesk.test.ts`, with `scripts/lib/fakeSupabase.ts` |

## Who may do what

| Permission | admin | horeca_admin | sales | horeca / customer |
|---|---|---|---|---|
| See all website orders | Y | Y | Y, read only | own only |
| Look up a customer by full phone number | Y | N | Y | N |
| Place an order for a customer | Y | N | Y | N |
| Change, cancel or delete an order | Y | Y | N | N |
| Browse or export the customer list | Y | Y | N | N |
| Products, prices, offers | Y | as today | N | N |
| Give or use points | Y | as today | N | as today |
| Make someone Sales, or remove it | Y | N | N | N |
| Change other roles | Y | N | N | N |

HoReCa admins do not see the Sales link and are sent back from `/admin/sales`.
The sales-only view is for convenience: what sales may do is decided on the server.

Signing in is by WhatsApp code, and lasts 15 days like other staff. An admin
removes access under Admin, Customers, **Remove Sales**. It takes effect on that
person's next request.

There are two ways to add a sales person:

- **Admin, Customers, Make Sales.** Only for a customer account with a valid
  mobile number that no staff or hotel account uses; the server refuses others.
  They must have signed up as a customer first, and can no longer shop with that number.
- **The script**, for a number that has no account yet.

Orders shows the totals, filters and table of Consignments, read only. It counts
orders but not revenue, and has no export.

## Rules for an order

- ₹1,000 minimum for delivery, Surat pincodes only, cash on delivery. Pickup has no minimum.
- Prices and the free gift are worked out on the server. If the total has moved
  since the review, the order is refused and the new total shown.
- No discounts, no points used. The customer earns points as usual.
- Hotel and staff numbers are refused.
- An unknown number creates a customer account with that name, phone and address.
  When that person first signs in by WhatsApp they get that account and its orders.
- A number with several accounts: the sales person must choose one.
- Each order has a request key, so pressing twice or retrying never makes two.

## Threat model

| Threat | Control | Test |
|---|---|---|
| A customer or hotel calls the API directly | Role read from the database on every request | "who may use the sales page" |
| Sales uses an admin API | Each API names its roles; `sales` is in none of them | "what a sales person is refused elsewhere" |
| Forged price, discount, status or customer | Ignored, or checked against the database | "placing an order" |
| Harvesting customers by lookup | Full 10-digit number needed; no email or points returned; each lookup logged with the sales person's id | "finding a customer" |
| Double orders | Request key claimed before the order is written | "never twice" |
| Personal details in logs | Ids and outcomes only | "the log says who looked" |

**Remaining risks**
- Sales can page through every order, which includes names, phones and
  addresses. The job needs it, and it is the same data the order list shows.
- There is no per-person rate limit on lookups; they are only logged.
- Whoever holds one of the four phones can sign in. Remove access when a phone changes hands.
- Two sales people taking the same new customer's first order at the same moment
  could create two accounts on that number. The next order then asks which one.

## Going live (each step needs the owner's yes)

1. Run `supabase_web_sales_role.sql` (already run on production, 23 Dec 2026). Both columns of its last result must be true.
   It changes nothing for the site already live.
2. Release the website.
3. Create the accounts (done on production, 23 Dec 2026: "Sales 1" to "Sales 4"). For more, first without `--apply`:
   `npx tsx scripts/createSalesAccounts.ts "NUMBER=Name" ... --apply`
4. Sign in with each number, then place one test order and follow it into the ERP.

If someone signs in with one of those numbers before step 3 they become a
customer, and the script refuses them. Use **Make Sales** for that person instead.

**Going back:** take the website release back, use Remove Sales on each account
beforehand, then run the rollback SQL. The record of who placed which order is kept.
