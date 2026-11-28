# Stage 4: HoReCa rates and saved recipes leave Firestore

Status: **built on `dev`, 28 Nov 2026. Not released.** Part of removing Firebase (SUPABASE_MIGRATION.md). Size: L, because it touches prices customers are charged.

## What discovery found (28 Nov)

| Item | Finding |
|---|---|
| HoReCa rates | Firestore `horecaPrices`, read and written straight from the browser (`src/lib/horecaPrices.ts`). Only staff write them, from the dashboard: on a price edit, on adding a product to an order, and for every item whenever **any** order is confirmed. Only accounts with role `horeca` or `horeca_admin` see them. |
| Supabase copy | `web_horeca_prices` exists, with one live row per (customer, product, pack size). It has **1,376 live rows for 58 customers**, all from the 26 Oct backfill (`set_by = firestore-migration`). **Nothing has written to it since**, so rates agreed after 26 Oct exist only in Firestore. |
| Who owns rates | 58 accounts. In `web_users` most have role `customer`, and only one account has role `horeca`. Rates are saved for retail orders too (see above), but they show only to HoReCa roles. |
| Recipes | `src/lib/recipeStore.ts` already used Supabase (`web_saved_recipes` 3 rows, `web_recipe_chats` 57 rows) for customers with a WhatsApp sign-in. Only **staff** still fell back to Firestore. |
| Bug | Saving a recipe that failed called `handleFirestoreError`, which throws. The "Failed to save recipe" message never showed, and the error escaped the click handler. |

## Decisions

1. **Rates go through the server**, because staff and some customers still sign in with Firebase, which Supabase's row rules cannot see. No new Vercel functions; two new actions on existing ones:
   - `POST /api/account/horeca-prices`: the caller's **own** rates. Any signed-in user. No parameter says whose.
   - `POST /api/admin/horeca-price`: staff (`admin`, `horeca_admin`, from `web_users`) save one rate. It updates the live row for that (customer, product, pack size), comparing pack sizes the way the unique index does, or inserts one. `set_by` records the staff member.
2. **The read returns the Firestore document shape** (`productId` = lower-cased `<id>-<pack size>`, `productName`, `price`, `unit`, `basePrice`), so the shop's price lookup is unchanged. A test follows a Supabase row all the way to the price the shop shows.
3. **Email-only rates are dropped.** Firestore also filed rates by email for orders with no account. Every order has an account now, so a rate needs one.
4. **Staff recipe history stays in the browser until Stage 5.** For a Firebase-only sign-in, the recipe store no longer touches Firestore:
   - Chat history comes from this browser's own copy.
   - Chat saves are skipped.
   - Saving a recipe says it needs a customer sign-in.
   
   Staff recipe data copied on 26 Oct stays in Supabase under their account and comes back once staff sign in with Supabase.
5. **Behaviour kept as is, for a later business decision:** the dashboard still remembers a rate for every item of every confirmed order, retail included.

## Threat model (short)

| Threat | Control | Test |
|---|---|---|
| Customer reads another customer's rates | The server uses the caller's own id only | "a customer gets only their own rates, whatever they ask for" |
| Customer sets their own rate | Staff check from `web_users`, before validation | "save: a customer is 403" |
| Duplicate rates for one pack size | Pack sizes are compared like the unique index; on a race the insert retries once as an update | "two saves at once settle on one row" |
| Rate filed against a wrong or missing product or customer | Product resolved in `web_products` (case-insensitive and unique), customer must be live | "unknown product or customer is 404" |

## As built

**New:**
- `horecaPrices.ts`: server.
- `horecaPrices.test.ts`: 18 offline tests.
- `scripts/syncHorecaPricesFromFirestore.ts`: catch-up. Dry run by default; never deletes; never overwrites a newer Supabase rate.

**Changed:**
- `src/lib/horecaPrices.ts`: server routes. A failed save shows a toast instead of failing silently.
- `src/lib/horecaUtils.ts`: `rateDocsToLookup` moved here so it can be tested.
- `src/lib/recipeStore.ts` and `src/pages/RecipeAI.tsx`: no Firestore, and the error fix above.
- `api/account.ts`, `api/admin.ts`, `server.ts`: routes registered.

**Checks run:**
- `npm test`: 71 passed, 0 failed.
- `tsc --noEmit`: clean.
- `npm run build`: clean.
- `api/account.ts` and `api/admin.ts` bundle.
- The local site (Vite only) loads the recipe page signed out with no errors from this code.

**Not run:**
- Anything signed in as staff or as a HoReCa customer.
- The catch-up script, which needs a staff token.

## Release steps

1. **After the last dashboard edit on the old build**, run the catch-up as a dry run, then with `--apply`:
   `FIREBASE_ID_TOKEN=… npx tsx scripts/syncHorecaPricesFromFirestore.ts`.
   It reports how many rates are missing or older in Supabase. It needs the same staff token as `reconcileOrders.ts`.
2. **Staff check on a preview build:**
   - Change a price on a HoReCa order and confirm the toast says the rate was remembered.
   - Sign in as that HoReCa customer and check the product shows the agreed rate.
3. **Release together with Stage 3**, or after it.

## Rollback

Revert the commit. Rates saved in Supabase after release would not be in Firestore. The old build would then show HoReCa customers the older Firestore rate until staff set it again.
