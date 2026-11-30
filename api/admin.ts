/**
 * POST /api/admin/<action> -- one Vercel function for every admin route.
 *
 * WHY ONE FILE: Vercel's Hobby plan refuses a deployment with more than 12
 * serverless functions ("No more than 12 Serverless Functions can be added to
 * a Deployment on the Hobby plan"), and every file under api/ is one function.
 * dev reached 13 on 27 Nov 2026. A dynamic segment keeps every public URL
 * exactly as it was, so the browser code did not change.
 *
 * HOW A REQUEST GETS HERE: vercel.json rewrites /api/admin/<action> to
 * /api/admin?action=<action>, ahead of its catch-all rules. A dynamic-segment
 * file (api/admin/[action].ts) was tried first and Vercel never routed to it in
 * production (27 Nov 2026: 405s, checkout down), so this deliberately uses a
 * plain file name and an explicit rewrite instead.
 *
 * Each action is a thin wrapper over a transport-free handler, the same one
 * server.ts registers for local development, so the two cannot drift.
 * Authorization happens inside each handler; nothing here trusts the body.
 *
 * Environment (server-side only, NO VITE_ prefix): SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY.
 */

import { handleAwardPoints, handleAwardOrderPoints } from '../adminPoints.js';
import { handleMirrorRequest } from '../catalogueMirror.js';
import { handleCatalogueWrite } from '../catalogueWrite.js';
import { handleSaveHorecaPrice } from '../horecaPrices.js';
import { handleImageUploadUrl } from '../imageUpload.js';
import { handleCustomers, handleSetRole } from '../accountServer.js';

type Reply = { status: number; body: unknown };
const ACTIONS: Record<string, (body: unknown) => Promise<Reply>> = {
  'award-points': (b) => handleAwardPoints(b),
  'award-order-points': (b) => handleAwardOrderPoints(b),
  // This handler expects an object; a string arrives when the content type is
  // missing, so it is parsed here, exactly as api/admin/mirror-catalogue.ts did.
  'mirror-catalogue': (b) => handleMirrorRequest(
    typeof b === 'string' ? (() => { try { return JSON.parse(b); } catch { return {}; } })() : b
  ),
  // Stage 2: admin product and settings writes, straight to Supabase.
  'catalogue-write': (b) => handleCatalogueWrite(b),
  // Stage 4: staff save a customer's HoReCa rate, to Supabase.
  'horeca-price': (b) => handleSaveHorecaPrice(b),
  // Stage 6: a one-time signed address to upload one image to Supabase Storage.
  'image-upload-url': (b) => handleImageUploadUrl(b),
  // Stage 5: the dashboard's customer list (staff) and role changes (admins only).
  customers: (b) => handleCustomers(b),
  'set-role': (b) => handleSetRole(b),
};

/** The action from the rewrite's ?action=, or the URL's last part as a fallback. */
function actionOf(req: any): string {
  const q = req.query?.action;
  if (typeof q === 'string' && q) return q;
  if (Array.isArray(q) && q[0]) return String(q[0]);
  const path = String(req.url ?? '').split('?')[0];
  return path.split('/').filter(Boolean).pop() ?? '';
}

export default async function handler(req: any, res: any) {
  const run = ACTIONS[actionOf(req)];
  if (!run) return res.status(404).json({ error: 'Not Found' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const { status, body } = await run(req.body);
  return res.status(status).json(body);
}
