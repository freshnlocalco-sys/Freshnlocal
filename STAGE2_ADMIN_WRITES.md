# Stage 2: admin catalogue writes go straight to Supabase

Status: **built on `dev`, 28 Nov 2026. Not released.** This is part of removing Firebase (see SUPABASE_MIGRATION.md). What was built and tested is in "As built" at the end.

## Goal

When staff edit products, categories, banners, spotlights, branding or offers in the website's admin dashboard, the change is written to Supabase (`web_products`, `web_product_variants`, `web_settings`) and nowhere else. After this stage:
- Firestore `products` and `settings` are frozen. Nothing writes them and nothing reads them.
- There is no copy step left to lag or fail.

## What discovery found (28 Nov)

| Item | Finding |
|---|---|
| Admin write sites | AdminDashboard has 41 product/settings calls, useSettings 37, useOffers 3, FNLJuice 4 (the juice editor) |
| Admin reads | The dashboard's product list comes from the shop store (now Supabase). Two maintenance tools still scan Firestore directly: AI descriptions (line 782) and base64 image migration (line 981) |
| **Live gaps today** | **Deactivate (3528) and reactivate (3559) use plain `updateDoc` with no copy, so a deactivated product stays on sale in the live shop.** Item-code renumbering (2074–2096) isn't copied either |
| Hidden bug | Reordering the juice menu writes `settings/juiceCategories`, which nothing reads. The shop reads `categoriesConfig.juiceData`, so the new order never shows |
| Field coverage | Every Firestore product field (28) and option field (10) has a Supabase column. Nothing is lost |
| Trap | The shop's mapping (`src/lib/catalogue.ts`) drops `horecaQuantityValue` and `horecaQuantityUnit` on options. If the admin form loaded through it, re-saving a product would wipe them |
| Browser cannot write | Writes need the `web_is_admin()` row-level rule, which never sees a Firebase sign-in. So writes must go through the server with the service role key, as the copy step does today |
| Vercel limit | The Hobby plan allows 12 functions. A new action inside `api/admin.ts` adds none |

## Decision

**A server write API, one new action on the existing admin function:** `POST /api/admin/catalogue-write`. It reuses the admin check the copy step already uses: Firebase ID token → Google lookup → `web_users` with role `admin` or `horeca_admin`. Stage 5 later swaps the sign-in check and leaves everything else as is.

Alternatives considered:
1. **Let Supabase accept Firebase tokens, so the browser writes directly.** This changes production auth settings, and Stage 5 throws it away anyway. Rejected.
2. **Keep Firestore as the source and fix the copy step.** That keeps two stores and the lag. It's the opposite of the goal. Rejected.

Revisit when Stage 5 moves staff sign-in to Supabase Auth. Row-level rules could then take over and the browser could write directly.

## API

One endpoint, one JSON body: `{ idToken, op, ... }`. Every operation answers `{ ok, rows }` with the server's real result, so the dashboard only shows success after the server confirms.

| op | Body | Effect |
|---|---|---|
| `product.upsert` | `products: [{ id?, ...fields }]` (up to 600) | Merge each entry into the current row; insert it if new. A missing id gets a new id in the same 20-character format. Runs through `transformProduct`, so the shape is identical to today's |
| `product.patch` | `patches: [{ id, fields }]` (up to 600) | Partial update: stock, price, deactivate/reactivate, reorder, item codes, category moves |
| `product.delete` | `ids: [...]` | **Soft delete** (`is_deleted`, `deleted_on`, `deleted_by`), as the copy step does now. Kept for the ERP's SKU links |
| `settings.merge` | `key, value` | Top-level merge into the `web_settings` row. Only the six public keys are accepted |

Validation happens on the server for every request:
- **Allowed fields:** only the 28 product fields and 10 option fields found above. Anything else is refused, never silently dropped.
- **Types and limits:** price and stock must be finite and zero or more; text has length limits; image addresses must be `https:`. A batch is all-or-nothing on any validation error.

## Security review (lightweight threat model)

- **What needs protecting:** catalogue correctness (prices and stock customers buy at), the ERP's SKU links, and the availability of the shop.
- **Who could misuse it:** an anonymous caller, a signed-in customer, a revoked staff member, an admin making a mistake, a stolen admin token.

| Threat | How it's handled | Test that proves it |
|---|---|---|
| Write without signing in, or with a forged token | Google verifies the token; with no valid user, the answer is 401 | Missing token and garbage token → 401 |
| A customer writes | `web_users` role check → 403 | Customer token → 403 |
| A removed admin writes | `is_deleted = false` and the role is re-checked on every call; nothing is cached | Deleted admin → 403 |
| Unknown fields or unexpected types | Allowed-field list and type checks; the whole batch is refused | `isAdmin: true`, `price: -1`, `price: "abc"` → 400 |
| Image address pointing somewhere unsafe | Only `https:` addresses; `javascript:` and `data:` are refused | Test each |
| Oversized request (denial of service) | 600 rows per request, 5 MB body limit | 601 rows → 400 |
| Admin mistake | Soft delete only; every write is audit-logged; nightly database backups | Delete, then check the row is soft-deleted |
| Nobody knows who changed what | A structured audit line for every write: user, op, ids, field names changed (not values) | Read the log line |

What remains after this:
- A stolen admin token works until it expires, which is about an hour.
- `horeca_admin` keeps full catalogue rights, the same as today. Narrowing that is a business decision.

## Rollout, and what it does to the data

1. Build on `dev`. (A switch back to the Firestore path was planned, but dropped while building: it would have meant two code paths at every write site. Rollback is reverting the commit, after step 5.)
2. **Before release:** run the drift check. If Firestore has edits Supabase lacks, resync first (with a backup). This is the lesson from 27 Nov.
3. Release. Firestore `products`/`settings` stop changing from that moment.
4. Retire the `--apply` mode of `scripts/syncCatalogueToSupabase.mjs`. **After release, running it would overwrite real Supabase edits with stale Firestore data.** It gets a hard refusal, plus a reverse export script for any rollback.
5. Rolling back after real edits means copying Supabase back to Firestore first. A one-off script is part of this stage.

## Work items

1. A server module `catalogueWrite.ts`: validation, the four operations, audit lines and unit tests. Wired into `api/admin.ts` and `server.ts`.
2. A browser client `src/lib/catalogueWrite.ts`, plus an admin product loader that keeps every field (fixes the HORECA quantity trap).
3. Move every admin write: AdminDashboard (product form, quick price/stock, deactivate/reactivate, delete, reorder, item codes, bulk edit, CSV/Excel import, seeding, banners, spotlights), useSettings, useOffers and FNLJuice.
4. Point the two Firestore scans (AI descriptions, base64 migration) at Supabase.
5. The juice menu order is written into `categoriesConfig.juiceData`, which the shop actually reads. **This fixes a bug you'll see as a behaviour change.**
6. Delete `mirrorToSupabase.ts` and the copy action, retire the sync script, and add the reverse export script.
7. Testing:
   - Unit tests for validation and the authorization checks above, with no network.
   - One end-to-end edit round trip against a **non-production** target: a Supabase dev branch if one exists, otherwise a disposable test product that is then soft-deleted, only with your OK.
   - A local browser check of every admin action, run with Vite only, never the email poller.
8. Docs: SUPABASE_MIGRATION.md, the admin role matrix note, and how to roll back.

## Decisions (owner, 28 Nov 2026)

- **Testing writes:** use one clearly named test product in the live Supabase. It's created deactivated, so customers never see it, and soft-deleted after the check.
- **Juice menu order:** yes, save it into `categoriesConfig.juiceData`, where the shop reads it.
- **`horeca_admin`:** keeps full catalogue edit rights, as today. There's no permission change in this stage.

## As built (28 Nov 2026)

**Server**
- `catalogueWrite.ts` is reached through the `catalogue-write` action in `api/admin.ts` (no new Vercel function) and through `server.ts` locally.
- Every write reads the live row, turns it back into the product shape (`rowToDoc`, with every field kept), merges the change, and runs the same `transformProduct`. SKUs therefore can't drift from what the ERP's mappings expect.
- Before upserting, option rows that are going away or changing size are soft-deleted. That's what lets two options swap sizes without tripping the live unique index.

**Browser**
- `src/lib/catalogueWrite.ts` provides `upsertProducts`, `patchProducts`, `patchProduct`, `deleteProducts`, `writeSetting` and `newClientProductId`.
- Each one throws on failure, so the dashboard only shows success after the server confirms.

**Moved off Firestore**
- **AdminDashboard:** the product form; quick price and stock edits; deactivate and reactivate (these never reached the shop before); delete (soft); drag reorder; category rename; item-code renumbering (this never reached the shop or the ERP before; now it does); bulk spreadsheet edit; juice seeding; banners and spotlights (both read and write); the AI description and base64 image tools.
- **useSettings** (all 18 writes) and **useOffers.**
- **Reorder buttons:** "Reorder" on Profile and Orders now reads live prices from Supabase rather than frozen Firestore.

**Behaviour changes**
- **Juice menu order** saves into `categoriesConfig.juiceData`, so it shows on the shop (approved).
- **Settings merges are shallow,** so removing a category mapping really removes it.
- **The juice page no longer seeds the database by itself.** It shows the built-in menu when the catalogue has no juices, and seeding is the dashboard button.
- **The shop mapping (`src/lib/catalogue.ts`) now carries more fields:** `subCategory` and `thumbnailUrl`, and the options' HORECA quantities. The juice page groups juices added after the built-in list correctly, and re-saving in the dashboard can no longer wipe those fields.

**Retired**
- `src/lib/mirrorToSupabase.ts` is deleted.
- `scripts/syncCatalogueToSupabase.mjs --apply` now refuses to run. Its dry run is still a drift report.
- The server copy route (`mirror-catalogue`) stays for a transition period, so dashboard tabs still open on the old build keep working.

**Added:** `scripts/exportCatalogueFromSupabase.ts`, a full-field export for backup and for the first half of a rollback.

**Checked**
- `npm test`: 24 offline tests covering validation, parsing, authorization with the network stubbed, and a row → document → row round trip over all 449 backed-up products. All pass.
- `tsc --noEmit` is clean.
- Live round trip, approved, against the production Supabase with the deactivated test product `5gcHqkxSD0u3pelyltTI`. Only the sign-in lookup was stubbed. Results:
  - create: 200
  - price-only edit, other fields kept: 200
  - swapping two option sizes: 200
  - dropping an option, the old row soft-deleted: 200
  - a negative price: refused with 400, nothing written
  - soft delete: 200, and shoppers can't see the product
  - re-creating a deleted id: refused with 400
  - editing a deleted product: refused with 404
- Vite-only browser check of the juice page: it reads from Supabase with no console errors.

**Not checked, still to do before release**
- The admin dashboard UI itself, which needs a staff sign-in. Before release, someone with staff access should save one product, toggle stock, reorder, and change one banner on a local or preview build.
- `settings.write` against the live database. It's covered offline only, and the first real use is the dashboard check above.

**Before release**
1. Run the drift check (`node scripts/syncCatalogueToSupabase.mjs`, dry run). If Firestore has edits Supabase lacks, resync first, with a backup. Until this release goes out, production still writes Firestore, so a resync then is correct and needs `--apply --i-know-firestore-is-frozen`. **Never run that after release.**
2. Export a backup: `npx tsx scripts/exportCatalogueFromSupabase.ts`.
3. Release, then make one real edit and confirm it on the shop.

**Spotted, not fixed here:** the `spotlights` setting embeds 14 images as base64 (834 KB), and every home-page visit downloads it. Moving those images to storage URLs would shrink it.
