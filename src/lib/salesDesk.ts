/**
 * The Sales page's calls to POST /api/orders/sales (salesDesk.ts on the
 * server, which decides everything: access, prices, rules).
 *
 * Every function THROWS a SalesError on failure, with a message fit to show.
 */

import { getCallerToken } from './callerToken';

export interface SalesAddress {
  id: string; label: string; phone?: string; line1: string; line2: string; landmark?: string;
  city: string; state: string; pincode: string; isDefault: boolean; serviceable: boolean;
}
export interface SalesCustomer { id: string; name: string; addresses: SalesAddress[] }
export interface SalesOrder {
  id: string; orderNumber?: string; status: string; createdAt: number; totalAmount: number; discount: number;
  isHoreca: boolean; paymentMethod?: string; deliveryMethod?: string; name?: string; phone?: string; address?: string;
  items: Array<{ name: string; unit?: string; price: number; quantity: number; imageUrl?: string }>;
  placedBy?: string;
}
export interface BasketItem { productId: string; unit: string; quantity: number }
export interface Quote {
  items: Array<{ product: { id: string; name: string; unit?: string; price: number; imageUrl?: string }; quantity: number }>;
  gifts: { options: Array<{ id: string; name: string; unit: string; imageUrl?: string }>; choose: number; chosen: string[] };
  total: number;
  /** Why it cannot be placed yet, such as the delivery minimum. */
  problem: string | null;
}
export type Method = 'delivery' | 'pickup';
export interface PlaceRequest {
  requestKey: string; phone: string; name: string; customerId: string | null; method: Method;
  address: { id: string } | { label: string; line1: string; line2: string; landmark: string; pincode: string } | null;
  items: BasketItem[]; giftIds: string[]; expectedTotal: number;
}

export class SalesError extends Error {
  constructor(message: string, public code: string) { super(message); }
}

async function send<T>(body: Record<string, unknown>): Promise<T> {
  const { token } = await getCallerToken();
  if (!token) throw new SalesError('You are signed out. Sign in again and retry.', 'AUTHENTICATION_FAILURE');
  let res: Response;
  try {
    res = await fetch('/api/orders/sales', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, idToken: token }),
    });
  } catch {
    throw new SalesError('No connection. Check the internet and try again.', 'NETWORK');
  }
  // JSON or nothing: an undeployed function answers 200 with the page's HTML
  // (see apiJson.ts).
  const data = (res.headers.get('content-type') ?? '').includes('application/json') ? await res.json().catch(() => null) : null;
  if (!data) throw new SalesError('The server did not answer properly. Please try again.', 'NETWORK');
  if (!res.ok) throw new SalesError(typeof data.error === 'string' ? data.error : 'Something went wrong. Please try again.', String(data.code ?? ''));
  return data as T;
}

export interface OrderFilter { search: string; status?: string; type?: 'hotel' | 'retail'; from?: number; to?: number }
export interface OrderTotals { total: number; pending: number; delivered: number }
/** Newest first. `totals` come with the first page only. */
export const salesOrders = (filter: OrderFilter, before?: number) =>
  send<{ orders: SalesOrder[]; hasMore: boolean; totals?: OrderTotals }>({ op: 'orders', ...filter, ...(before ? { before } : {}) });
export const findCustomers = (phone: string) => send<{ phone: string; customers: SalesCustomer[] }>({ op: 'customer', phone });
export const quoteBasket = (items: BasketItem[], method: Method, giftIds: string[]) => send<Quote>({ op: 'quote', items, method, giftIds });
export const placeOrder = (r: PlaceRequest) => send<{ id: string; orderNumber: string; total: number }>({ op: 'place', ...r });
