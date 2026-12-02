/**
 * The admin dashboard's only way to read or change orders (Stage 3 of removing
 * Firebase, STAGE3_ORDERS.md).
 *
 * Every call goes to POST /api/orders/admin, which checks the caller is staff
 * and reads or writes web_orders with the service role key (orderAdmin.ts).
 * Nothing here touches Firestore, and nothing here writes Supabase directly.
 *
 * Every function THROWS on failure, with a message fit for a toast, and the
 * changes return the order as the server now holds it. Callers update the
 * screen from that, after the server confirms, never optimistically.
 */

import { getCallerToken } from './callerToken';
import { readApiJson } from './apiJson';

export type AdminOrder = Record<string, any> & { id: string };

async function send<T>(body: Record<string, unknown>): Promise<T> {
  const { token, reason } = await getCallerToken();
  if (!token) throw new Error(reason === 'not signed in' || !reason ? 'You are signed out. Sign in again and retry.' : reason);

  const res = await fetch('/api/orders/admin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, idToken: token }),
  });
  // readApiJson, not res.ok: an undeployed function answers 200 with the
  // page's own HTML. See src/lib/apiJson.ts.
  const result = await readApiJson<T & { ok?: boolean }>(res);
  if (!result.ok) {
    console.error(`[ORDER ADMIN] ${String(body.op)} failed:`, result.reason);
    throw new Error(result.reason?.replace(/^\d+\s*/, '') || 'The order could not be saved.');
  }
  return result.data as T;
}

/** Every live order, newest first. */
export async function listOrders(): Promise<AdminOrder[]> {
  // compact: the server sends each product's image and category once, in
  // productInfo, instead of on every order line (orderAdmin.ts opList). They
  // are put back here, so every screen sees the same shape as before.
  const r = await send<{
    orders: AdminOrder[];
    productInfo?: Record<string, { imageUrl: string; category: string }>;
    truncated?: boolean;
  }>({ op: 'list', compact: true });
  if (r.truncated) console.warn('[ORDER ADMIN] the order list was cut at the server limit; older orders are not shown.');
  const orders = r.orders ?? [];
  const info = r.productInfo;
  if (!info) return orders;
  return orders.map(o => ({
    ...o,
    items: Array.isArray(o.items)
      ? o.items.map((line: any) => {
          const extra = line?.product ? info[String(line.product.id)] : undefined;
          return extra ? { ...line, product: { ...line.product, ...extra } } : line;
        })
      : o.items,
  }));
}

/** Orders created after `after` (epoch ms), oldest first, for the new-order alert. */
export async function ordersSince(after: number): Promise<Array<{ id: string; orderNumber?: string; totalAmount: number; createdAt: number }>> {
  const r = await send<{ orders: Array<{ id: string; orderNumber?: string; totalAmount: number; createdAt: number }> }>({ op: 'since', after });
  return r.orders ?? [];
}

/**
 * Change the status. `pointsAwarded` marks an order that earns nothing as
 * done, so it is not offered for crediting again; the points themselves go
 * through awardOrderPoints first.
 */
export async function setOrderStatus(orderId: string, status: string, opts: { pointsAwarded?: boolean; cancelReason?: string } = {}) {
  return send<{ order: AdminOrder; emailSent: boolean }>({
    op: 'status', orderId, status, pointsAwarded: opts.pointsAwarded === true,
    // Only with a cancel: it is the reason in the customer's WhatsApp message.
    ...(status === 'cancelled' && opts.cancelReason ? { cancelReason: opts.cancelReason } : {}),
  });
}

/**
 * Replace the lines. The server works out the new total from them and the
 * order's own discount. `queueRatesEmail` is for a price change: the customer
 * is owed the updated-rates email.
 */
export async function setOrderLines(orderId: string, items: unknown[], opts: { queueRatesEmail?: boolean } = {}) {
  return send<{ order: AdminOrder; totalAmount: number }>({ op: 'lines', orderId, items, queueRatesEmail: opts.queueRatesEmail === true });
}

/** The Send Rates Email button. `emailsEnabled` false means it was queued, not sent. */
export async function sendRatesEmail(orderId: string) {
  return send<{ order: AdminOrder; emailSent: boolean; emailsEnabled: boolean }>({ op: 'ratesEmail', orderId });
}

/** Soft delete, then the cancellation email if the order has an address. */
export async function deleteOrder(orderId: string) {
  return send<{ deleted: string; emailSent: boolean }>({ op: 'delete', orderId });
}
