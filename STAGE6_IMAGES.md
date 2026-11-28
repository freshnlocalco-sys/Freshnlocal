# Stage 6: images move from Firebase Storage to Supabase Storage

Status: **built on `dev`, 28 Nov 2026. Not released. Images copied (all 406 verified); links not rewritten yet.** Part of removing Firebase (SUPABASE_MIGRATION.md). Size: L (production storage, shop images, the ERP's table).

## What discovery found (28 Nov)

| Item | Finding |
|---|---|
| Uploads | The dashboard uploaded product, category, banner and spotlight images through one function (`uploadRawFileToStorage`), branding icons from `BrandingSettings`, and an old tool that converts embedded images. All went to Firebase Storage, with a second-bucket fallback. |
| Links in data | **406 distinct Firebase links, 233.5 MB, all reachable.** They appear in: website products (`web_products.image_url`) 344, the ERP's `products.image_url` 241, `web_settings` (banners, spotlights, categories, branding) 28, old recipe chats 28. `product_stock_figures` is the ERP's computed view over `products`. |
| Supabase Storage | Buckets `photos` (ERP stock photos, 410 MB) and `inbox` (160 MB). The project is on the **Pro plan**. |
| Link shape | File names keep `(`, `)` and `'` unencoded. A link has to be read up to its `?alt=media&token=…`. A first version stopped at `)` and wrongly reported six working images as missing. |

## Owner decisions (28 Nov)

1. **Copy byte-for-byte**, no resizing (Pro plan; space is not a concern).
2. **Rewrite the ERP's `products.image_url` too**, so ERP images survive the Firebase deletion.
3. **A new public bucket, `web-images`**, separate from the ERP's `photos`.

## Design

- **Uploads:** `POST /api/admin/image-upload-url` (`imageUpload.ts`, a new action in the existing `api/admin.ts`, so no new Vercel function). Staff only, role from `web_users`. It checks:
  - the folder against a fixed list (`products categories heroBanners spotlights branding`);
  - the type against JPEG, PNG, WebP, GIF and ICO only (**no SVG**, which can carry script);
  - the size, 10 MB at most.

  The server picks a new file name, so nothing can be overwritten (upsert off). It returns a one-time signed upload address, and the browser PUTs the file straight to Supabase with progress (`src/lib/imageUpload.ts`). The file never passes through Vercel, whose request limit (~4.5 MB) is below 10 MB. The bucket enforces the same types and size again.
- **Existing images:** `scripts/moveImagesToSupabase.ts`.
  - **Dry run by default.**
  - `--copy` creates the bucket if missing (public, images only, 10 MB) and copies every file to `fb/<folder>/<clean name>-<hash>.<ext>`, the same object on every run. Each copy is verified by size, through the public address.
  - `--rewrite` changes a link only when its copy is verified. It writes `image-move-map-<time>.json` (old link → new link, no customer data).
  - `--undo <map>` puts the old links back.

  It retries dropped downloads, and refuses to rewrite if any copy failed. It also reports any Firebase mention it cannot parse.
- **Firebase Storage removed from the code:** `storage`, `fallbackStorage` and a debug log that ran on every dashboard load. The service worker caches the new image path.

## Threat model (short)

| Threat | Control | Test |
|---|---|---|
| Anyone uploads files to the shop's bucket | Staff check before an address is issued; addresses are one-time, for one path | `imageUpload.test.ts`: 401, 403, staff only |
| Script or HTML hosted as an "image" | Type allow-list without SVG, here and on the bucket | "refuses … SVG" |
| Overwriting an existing image | Server-chosen new name, upsert off | `storedName` tests |
| Path tricks | Folder allow-list; name cleaned to `[a-z0-9-]` | "a folder in the request cannot escape the bucket" |
| A link silently left on Firebase | The script counts every Firebase mention against parsed links | Dry run reports 0 not understood |

## Checks run

- `npm test`: 84 passed (13 new).
- `tsc` clean; build clean; `api/admin.ts` bundles.
- `moveImagesToSupabase.ts` dry run against the live data: 406 links, all reachable, 233.5 MB, 0 links not understood, nothing written.

**Not run:**
- `--copy` and `--rewrite`, which need your go-ahead.
- A real upload from the dashboard, which needs the bucket and a staff sign-in.

## Copy run (28 Nov 2026, owner approved)

- Bucket `web-images` created: public read, 10 MB, JPEG/PNG/WebP/GIF/ICO only.
- **All 406 images copied and verified by size (233.5 MB).** It took three passes. Firebase drops connections part way through downloads, and the first two passes left 17 and 22 failures. The script was then changed to check each copy with a HEAD request and download only what is missing; the third pass copied the last file and verified all 406.
- No links changed: the shop and the ERP still point at Firebase.
- A signed upload was tested the way the dashboard sends it:
  - A PNG was accepted (200) and is publicly readable, byte for byte.
  - Reusing the same signed address is refused (400).
  - An SVG with a script was refused by the bucket itself (415 invalid_mime_type).
  - The test file was deleted.

## Release steps

1. ~~`--copy`~~: done 28 Nov, see above.
2. Release the code (with Stages 1–5 or after them). New uploads go to `web-images`.
3. Staff upload a product image and a banner on the live dashboard, and check they show on the shop.
4. Run `--copy --rewrite` again. It picks up anything uploaded to Firebase by an old dashboard tab in the meantime, then points every link at Supabase. **Keep the map file.**
5. Leave Firebase Storage in place for a couple of weeks. Browsers' cached catalogues still hold old links for a while, and `--undo` needs the old files.
6. Export Firebase Storage as part of the final export, then delete.

## Rollback

- **Links:** `--undo image-move-map-….json`.
- **Code:** revert the commit. Uploads go back to Firebase, and links already rewritten keep working, because Supabase still serves them.
