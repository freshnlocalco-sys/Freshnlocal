/**
 * Uploading an image from the admin dashboard to Supabase Storage (Stage 6 of
 * removing Firebase, STAGE6_IMAGES.md).
 *
 * Two steps: the server checks the caller is staff and returns a one-time
 * signed address for a new file (imageUpload.ts), then the browser PUTs the
 * file straight to Supabase. Returns the public address to store on the
 * product or setting. THROWS on failure, with a message fit for a toast.
 */

import { getCallerToken } from './callerToken';
import { readApiJson } from './apiJson';

export type ImageFolder = 'products' | 'categories' | 'heroBanners' | 'spotlights' | 'branding';

/** The type the server and bucket accept, from the file's own type or its name. */
function contentTypeOf(file: Blob, fileName: string): string {
  const t = (file.type || '').toLowerCase();
  if (t === 'image/jpg') return 'image/jpeg';
  if (t) return t;
  const ext = fileName.toLowerCase().split('.').pop();
  return ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', ico: 'image/x-icon' } as Record<string, string>)[ext ?? ''] ?? '';
}

export async function uploadImage(
  file: Blob,
  folder: ImageFolder,
  opts: { fileName?: string; onProgress?: (percent: number) => void } = {}
): Promise<string> {
  const fileName = opts.fileName ?? (file instanceof File ? file.name : 'image');
  const contentType = contentTypeOf(file, fileName);

  const { token, reason } = await getCallerToken();
  if (!token) throw new Error(reason && reason !== 'not signed in' ? reason : 'You are signed out. Sign in again and retry.');

  const res = await fetch('/api/admin/image-upload-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token, folder, fileName, contentType, size: file.size }),
  });
  const signed = await readApiJson<{ uploadUrl: string; publicUrl: string; contentType: string; details?: string[] }>(res);
  if (!signed.ok || !signed.data?.uploadUrl) {
    throw new Error(signed.reason?.replace(/^\d+\s*/, '') || 'Could not start the upload.');
  }
  const { uploadUrl, publicUrl } = signed.data;

  // XMLHttpRequest rather than fetch, for upload progress.
  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl);
    xhr.setRequestHeader('Content-Type', signed.data!.contentType);
    // Every stored name is new, so the file never changes: cache it for a year.
    xhr.setRequestHeader('Cache-Control', 'max-age=31536000');
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && opts.onProgress) opts.onProgress((e.loaded / e.total) * 100);
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300)
      ? resolve()
      : reject(new Error(`Image storage refused the file (${xhr.status}). ${xhr.responseText.slice(0, 160)}`));
    xhr.onerror = () => reject(new Error('The upload did not reach image storage. Check the connection and retry.'));
    xhr.send(file);
  });

  if (opts.onProgress) opts.onProgress(100);
  return publicUrl;
}
