/**
 * Tell the ERP an order was just placed, so it becomes a packing order now.
 *
 * Before 1 Dec 2026 the ERP only brought website orders across when a staff
 * member opened its Party Order page, so an order placed at 10:55 reached the
 * floor whenever that happened next. This call makes the ERP import it at once
 * (fresh-n-local: app/api/website-orders/import/route.ts).
 *
 * Never throws and never fails a checkout: the order is already saved, and if
 * this call is lost the ERP's own page still imports it the old way. Bounded by
 * a short timeout, and the ERP answers 202 before doing the work, so it adds a
 * fraction of a second at most -- and it runs alongside the other post-order
 * steps rather than after them.
 *
 * Environment (server-side only, no VITE_ prefix):
 *   ERP_BASE_URL            e.g. https://fresh-n-local.vercel.app
 *   WEBSITE_IMPORT_SECRET   the same value set on the ERP
 * Either missing: logs once per call and does nothing.
 */

const TIMEOUT_MS = 3_000;

export async function notifyErpOfNewOrder(orderNumber: string): Promise<void> {
  const base = (process.env.ERP_BASE_URL || '').trim().replace(/\/+$/, '');
  const secret = (process.env.WEBSITE_IMPORT_SECRET || '').trim();
  if (!base || !secret) {
    console.warn('[ERP NOTIFY] ERP_BASE_URL or WEBSITE_IMPORT_SECRET not set; the ERP will import', orderNumber, 'when its page is next opened.');
    return;
  }
  const started = Date.now();
  try {
    const res = await fetch(`${base}/api/website-orders/import`, {
      method: 'POST',
      headers: { 'x-website-import-secret': secret, 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    console.log(`[ERP NOTIFY] ${orderNumber}: ERP answered ${res.status} in ${Date.now() - started} ms`);
  } catch (err) {
    console.warn(`[ERP NOTIFY] ${orderNumber}: could not reach the ERP after ${Date.now() - started} ms:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Same call, for a change to an existing order (the shop cancelling it). The
 * ERP route runs its import and then sends any WhatsApp updates the database
 * queued -- for a cancel, the customer's "cancelled" message. The body is still
 * ignored, so this names nothing the ERP has to trust. Never throws.
 */
export async function notifyErpOfOrderChange(label: string): Promise<void> {
  await notifyErpOfNewOrder(label);
}
