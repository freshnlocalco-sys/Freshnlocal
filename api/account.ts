/**
 * POST /api/account/<action> -- customer and staff sign-in steps that need the
 * server. One Vercel function for the group (the Hobby plan allows 12).
 *
 *   register       compulsory name + email after a WhatsApp code (customerRegistration.ts)
 *   horeca-prices  the caller's own HoReCa rates (horecaPrices.ts)
 *   me, profile    the caller's own account, and saving it (accountServer.ts)
 *
 * The old staff-token action (a WhatsApp sign-in traded for a Firebase session)
 * was removed in Stage 5: staff now sign in to Supabase directly, and the
 * server decides who they are (firebaseAuth.ts, STAGE5_STAFF_SIGNIN.md).
 *
 * HOW A REQUEST GETS HERE: vercel.json rewrites /api/account/<action> to
 * /api/account?action=<action>, ahead of its catch-all rules. A plain file
 * name and an explicit rewrite, because dynamic-segment files were not routed
 * in production (27 Nov 2026).
 *
 * server.ts is the local development server and is NOT deployed; it registers
 * the same handlers at the same paths.
 *
 * Environment (server-side only, NO VITE_ prefix): SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY.
 */

import { handleRegister } from '../customerRegistration.js';
import { handleMyHorecaPrices } from '../horecaPrices.js';
import { handleMe, handleSaveProfile } from '../accountServer.js';

type Reply = { status: number; body: unknown };
const ACTIONS: Record<string, (body: unknown) => Promise<Reply>> = {
  register: (b) => handleRegister(b),
  // Stage 4: the caller's own HoReCa rates, from Supabase.
  'horeca-prices': (b) => handleMyHorecaPrices(b),
  // Stage 5: the caller's own account, and saving it, from Supabase.
  me: (b) => handleMe(b),
  profile: (b) => handleSaveProfile(b),
};

/** The action from the rewrite's ?action=, or the URL's last part as a fallback. */
function actionOf(req: any): string {
  const q = req.query?.action;
  if (typeof q === 'string' && q) return q;
  if (Array.isArray(q) && q[0]) return String(q[0]);
  const path = String(req.url ?? '').split('?')[0];
  return path.split('/').filter(Boolean).pop() ?? '';
}

/**
 * Which deployment answered. Vercel sets VERCEL_GIT_COMMIT_SHA at runtime; it
 * lets a preview check confirm it is looking at the NEW build, not one still
 * cached from before -- a check that would have caught the 27 Nov rollback.
 */
const REV = (process.env.VERCEL_GIT_COMMIT_SHA || 'local').slice(0, 7);

export default async function handler(req: any, res: any) {
  const run = ACTIONS[actionOf(req)];
  if (!run) return res.status(404).json({ error: 'Not Found', rev: REV });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed', rev: REV });

  const { status, body } = await run(req.body);
  return res.status(status).json(body);
}
