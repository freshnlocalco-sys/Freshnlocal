/**
 * Image uploads to Supabase Storage (Stage 6 of removing Firebase,
 * STAGE6_IMAGES.md).
 *
 * The admin dashboard used to upload product, category, banner, spotlight and
 * branding images to Firebase Storage. They go to the public Supabase bucket
 * `web-images` now, kept apart from the ERP's `photos` bucket.
 *
 * HOW
 *
 * POST /api/admin/image-upload-url, staff only, returns a one-time signed
 * upload address for one new file. The browser then PUTs the file straight to
 * Supabase. The file never passes through a Vercel function, whose request
 * limit (about 4.5 MB) is below the 10 MB the bucket allows.
 *
 * WHAT IS CHECKED HERE
 *
 * Staff role from web_users; the folder against a fixed list; the declared
 * type against an image allow-list (no SVG: it can carry script); the size.
 * The bucket enforces the same types and the 10 MB limit again on upload, so a
 * client that lies about the type or size here is refused by Supabase. The
 * server picks the file name, so a caller cannot overwrite or plant a file at
 * a path of their choosing: upsert is off and every name is new.
 *
 * Environment: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, server-side only.
 */

import type { Express } from 'express';
import { createHash } from 'node:crypto';
import { lookupCaller } from './firebaseAuth.js';

type Reply = { status: number; body: Record<string, any> };

export const WEB_IMAGES_BUCKET = 'web-images';
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_FOLDERS = ['products', 'categories', 'heroBanners', 'spotlights', 'branding'] as const;
export const IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
};

const SUPABASE_URL = () => (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SERVICE_KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';
export const imageUploadConfigured = (): boolean => !!SUPABASE_URL() && !!SERVICE_KEY();

const H = () => ({ apikey: SERVICE_KEY(), Authorization: `Bearer ${SERVICE_KEY()}`, 'Content-Type': 'application/json' });

/** The public address of an object in the bucket. Exported for the copy script and tests. */
export const publicImageUrl = (base: string, path: string): string =>
  `${base.replace(/\/$/, '')}/storage/v1/object/public/${WEB_IMAGES_BUCKET}/${path.split('/').map(encodeURIComponent).join('/')}`;

/**
 * A safe stored name: the original's readable part, lower-cased, letters,
 * digits and dashes only, prefixed with the time and a random tag so it is
 * always new. The extension comes from the declared type, not the name.
 */
export function storedName(fileName: string, contentType: string, now = Date.now(), rand = Math.random().toString(36).slice(2, 8)): string {
  const base = String(fileName ?? '').replace(/\.[^.]*$/, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'image';
  return `${now}_${rand}_${base}.${IMAGE_TYPES[contentType]}`;
}

export function parseUploadRequest(raw: Record<string, any>):
  { folder: string; fileName: string; contentType: string; size: number } | { errors: string[] } {
  const errors: string[] = [];
  const folder = String(raw.folder ?? '');
  const contentType = String(raw.contentType ?? '').toLowerCase();
  const size = raw.size;
  if (!(IMAGE_FOLDERS as readonly string[]).includes(folder)) errors.push(`folder must be one of ${IMAGE_FOLDERS.join(', ')}`);
  if (!IMAGE_TYPES[contentType]) errors.push('only JPEG, PNG, WebP, GIF and ICO images can be uploaded');
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) errors.push('size is required');
  else if (size > MAX_IMAGE_BYTES) errors.push('images must be 10 MB or smaller');
  return errors.length ? { errors } : { folder, fileName: String(raw.fileName ?? ''), contentType, size };
}

// A Firebase download link runs to the end of its ?alt=media&token=<uuid>. File
// names keep ( ) ' and other characters unencoded, so the path is matched up to
// the "?", not up to the first bracket: stopping at ")" cut six links short and
// made working images look missing.
export const FIREBASE_LINK_RE = /https?:\/\/firebasestorage\.googleapis\.com\/v0\/b\/[^/\s"'\\]+\/o\/[^?\s"\\<>]+\?alt=media(?:&token=[0-9a-fA-F-]{36})?/g;

/**
 * Where a Firebase file goes. Deterministic, so a re-run maps a link to the
 * same object: the original folder, a cleaned name, and a short hash of the
 * original path so two names that clean to the same thing stay apart.
 */
export function destPathFor(firebaseUrl: string, contentType: string): string {
  const objectPath = decodeURIComponent(firebaseUrl.split('/o/')[1].split('?')[0]);
  const parts = objectPath.split('/');
  const folder = parts.length > 1 ? parts[0].replace(/[^A-Za-z0-9_-]/g, '') || 'misc' : 'misc';
  const name = parts.slice(1).join('-') || parts[0];
  const clean = name.replace(/\.[^.]*$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'image';
  const hash = createHash('sha1').update(objectPath).digest('hex').slice(0, 8);
  return `fb/${folder}/${clean}-${hash}.${IMAGE_TYPES[contentType] ?? 'bin'}`;
}

async function authorizeStaff(idToken: unknown): Promise<{ uid: string } | Reply> {
  const caller = await lookupCaller(String(idToken ?? ''));
  if (!caller.uid) return { status: 401, body: { error: 'Not signed in.' } };
  const res = await fetch(`${SUPABASE_URL()}/rest/v1/web_users?select=role,is_deleted&id=eq.${encodeURIComponent(caller.uid)}&limit=1`, { headers: H() });
  if (!res.ok) return { status: 500, body: { error: 'Could not check your access. Please try again.' } };
  const who = ((await res.json()) as Array<{ role: string; is_deleted: boolean }>)[0];
  if (!who || who.is_deleted || (who.role !== 'admin' && who.role !== 'horeca_admin')) {
    console.warn(JSON.stringify({ event: 'image_upload.denied', error_code: 'AUTHORIZATION_DENIED', actor_id: caller.uid, role: who?.role ?? null }));
    return { status: 403, body: { error: 'You do not have access to upload images.' } };
  }
  return { uid: caller.uid };
}

export async function handleImageUploadUrl(rawBody: unknown): Promise<Reply> {
  if (!imageUploadConfigured()) return { status: 503, body: { error: 'Image uploads are not configured on this server.' } };
  const body = typeof rawBody === 'string'
    ? (() => { try { return JSON.parse(rawBody); } catch { return {}; } })()
    : ((rawBody ?? {}) as Record<string, any>);

  const auth = await authorizeStaff(body.idToken);
  if ('status' in auth) return auth;

  const parsed = parseUploadRequest(body);
  if ('errors' in parsed) return { status: 400, body: { error: 'That file cannot be uploaded.', code: 'USER_INPUT_ERROR', details: parsed.errors } };

  const path = `${parsed.folder}/${storedName(parsed.fileName, parsed.contentType)}`;
  try {
    const res = await fetch(`${SUPABASE_URL()}/storage/v1/object/upload/sign/${WEB_IMAGES_BUCKET}/${path}`, { method: 'POST', headers: H(), body: '{}' });
    const text = await res.text();
    if (!res.ok) throw new Error(`sign ${res.status} ${text.slice(0, 200)}`);
    const token = new URL(SUPABASE_URL() + (JSON.parse(text) as { url: string }).url).searchParams.get('token');
    if (!token) throw new Error('no token in the signed upload reply');

    console.log(JSON.stringify({ event: 'image_upload.signed', actor_id: auth.uid, folder: parsed.folder, path, bytes: parsed.size }));
    return {
      status: 200,
      body: {
        ok: true,
        path,
        contentType: parsed.contentType,
        uploadUrl: `${SUPABASE_URL()}/storage/v1/object/upload/sign/${WEB_IMAGES_BUCKET}/${path}?token=${encodeURIComponent(token)}`,
        publicUrl: publicImageUrl(SUPABASE_URL(), path),
      },
    };
  } catch (err) {
    console.error(JSON.stringify({ event: 'image_upload.sign_failed', error_code: 'DEPENDENCY_ERROR', actor_id: auth.uid, message: (err instanceof Error ? err.message : String(err)).slice(0, 300) }));
    return { status: 502, body: { error: 'Image storage did not respond. Please try again.', code: 'DEPENDENCY_ERROR' } };
  }
}

export function registerImageUpload(app: Express): void {
  app.post('/api/admin/image-upload-url', async (req, res) => {
    const { status, body } = await handleImageUploadUrl(req.body);
    res.status(status).json(body);
  });
}
