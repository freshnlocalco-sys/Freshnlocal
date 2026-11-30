# Stage 7: remove what is left of Firebase

Status: **Part A built on `dev`, 30 Nov 2026. Part B waits until after release.** Part of removing Firebase (SUPABASE_MIGRATION.md). Size: M.

## Why two parts

Some Firebase pieces are still needed, for one of two reasons.

- **Release safety.** When the new site goes live, a dashboard tab still open on the old build keeps writing Firestore and calling three bridge routes. The routes copy those edits into Supabase, so nothing is lost. They need the `firebase` package and the Firebase branch of the server's sign-in check.
- **The pre-release checks.** You run three scripts that read Firestore before release:
  - the catalogue drift report (`syncCatalogueToSupabase.mjs`);
  - the order reconcile (`reconcileOrders.ts`);
  - the HoReCa rate catch-up (`syncHorecaPricesFromFirestore.ts`).

Removing either set now would break the release. So Part A removes everything else now, and Part B is a short checklist for after.

## Part A: done now

| Removed or changed | Why it was safe |
|---|---|
| `firebase-admin` package (`npm uninstall`) | Its last runtime use, the staff-token route, went in Stage 5. It was the cause of the 27 Nov production crash. |
| `scripts/syncCustomersToSupabase.mjs`, `scripts/lib/customerTransform.mjs` | One-time customer copy, finished |
| `scripts/backfillReviewsToSupabase.mjs` | One-time review copy, finished |
| `scripts/verifyCatalogueParity.mjs` | Replaced by the drift report |
| `stage0-token-test.sh` | Tested Firebase tokens against Supabase (Stage 0, Oct) |
| `src/lib/firebase.ts` renamed to `src/lib/auth.ts`; 18 imports updated | It held no Firebase since Stage 5 |
| `AuthOwner` narrowed to `'supabase'` | Nothing claims a Firebase session any more |

`package-lock.json` also carries an earlier, unrelated local `npm install` change (dev flags, and two unused entries dropped). It was already in the working copy before Stage 7, and `npm uninstall` rewrote the same file.

**Checks:**
- `npm test`: 98 passed.
- `tsc`: clean.
- Build: clean.
- All four `api/` functions bundle.
- In the browser, the shop lists 298 products and the dashboard sign-in renders.

## Part B: after release

Do this once **all** of these are true:
1. Stages 1–6 are live.
2. The three pre-release scripts have been run, and their fixes applied.
3. A week has passed, so no dashboard tab on the old build is still open.

| Step | What |
|---|---|
| 1 | Remove the bridge routes and their files:<br>• `catalogueMirror.ts` and the `mirror-catalogue` action in `api/admin.ts`<br>• `orderAdminSync.ts` and the `admin-sync` action in `api/orders.ts`<br>• `orderMirror.ts` and the `mirror` action in `api/orders.ts`<br>• their `register…` calls and config warnings in `server.ts`<br>• `scripts/verifyOrderAdminSync.ts` |
| 2 | `firebaseAuth.ts`:<br>• remove the Firebase branch of `lookupCaller` (`issuerOf`, the identitytoolkit call) and `firestoreDocsBase`<br>• rename the file `callerIdentity.ts` and update its imports |
| 3 | Delete the Firestore-reading scripts:<br>• `syncCatalogueToSupabase.mjs`<br>• `reconcileOrders.ts`<br>• `syncHorecaPricesFromFirestore.ts` |
| 4 | Delete `firebaseServerConfig.ts`, `firebase-applet-config.json`, `firebase-blueprint.json` and `firestore.rules` |
| 5 | `npm uninstall firebase` |
| 6 | `public/sw.js`: drop the `firebasestorage.googleapis.com` match, but **only after** the image links are rewritten (`moveImagesToSupabase.ts --rewrite`) and caches have turned over |
| 7 | ERP repo (`fresh-n-local`): add the Supabase storage host to `next.config.ts` `remotePatterns` and to `ProductThumb.tsx`, so ERP thumbnails stay optimised after the rewrite. Remove the Firebase host there once no links use it. |
| 8 | Check: `grep -ri firebase` over code (not docs) finds nothing. Tests, build and functions bundle. |
| 9 | **Owner:** export Firestore, Firebase Auth users and Firebase Storage. Then delete the Firebase project. |

## Not part of this stage, noticed while checking

- The shop renders products with no image as `<img src="">`, which React warns about and which can make the browser re-request the page. The fix is to render nothing, or a placeholder, when `imageUrl` is empty. This happens today, independent of this work.
