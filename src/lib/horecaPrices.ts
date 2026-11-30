/**
 * HoReCa remembered rates (Stage 4 of removing Firebase,
 * STAGE4_HORECA_RECIPES.md). They live in Supabase `web_horeca_prices` and are
 * reached through the server (horecaPrices.ts), because staff and some
 * customers still sign in with Firebase, which Supabase's row rules cannot see.
 *
 * The server hands rates back in the shape the Firestore documents had, so
 * processHorecaDocs and the lookup in horecaUtils.ts are unchanged.
 */
import toast from 'react-hot-toast';
import { getCallerToken } from './callerToken';
import { readApiJson } from './apiJson';
import { rateDocsToLookup as processHorecaDocs } from './horecaUtils';

export interface CustomerHorecaPrice {
  userId: string;
  userEmail?: string;
  productId: string;
  productName?: string;
  price: number;
  unit?: string;
  basePrice?: number;
  baseUnit?: string;
  updatedAt: number;
}


/**
 * The signed-in customer's own remembered rates. The arguments are kept for
 * the callers' sake but no longer decide anything: the server answers for
 * whoever holds the sign-in, and nobody can ask for another customer's rates.
 *
 * Throws on failure, so the store keeps the rates it already has rather than
 * replacing them with nothing.
 */
export async function getCustomerHorecaPrices(userId: string, userEmail?: string): Promise<Record<string, any>> {
  if (!userId && !userEmail) return {};
  const { token } = await getCallerToken();
  if (!token) return {};
  const res = await fetch('/api/account/horeca-prices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token }),
  });
  const result = await readApiJson<{ rates?: any[] }>(res);
  if (!result.ok) throw new Error(result.reason || 'Could not load HoReCa rates.');
  return processHorecaDocs(result.data?.rates ?? []);
}

/**
 * Staff remember a rate for a customer (admin dashboard). The server works out
 * the base rate and keeps one live row per customer, product and pack size.
 *
 * Never throws: the order change that prompted it has already been saved, and
 * a missed rate is not a reason to report that change as failed. It does say
 * so, because a rate that silently did not stick is a wrong price next time.
 */
export async function saveCustomerHorecaPrice(
  userId: string,
  productId: string,
  price: number,
  productName?: string,
  userEmail?: string,
  unit?: string
): Promise<void> {
  // Firestore also kept rates by email for orders with no account. Every
  // order has an account now (web_orders.user_id is required), so there is
  // nothing to file a rate against without one.
  if (!userId || !productId) return;
  try {
    const { token, reason } = await getCallerToken();
    if (!token) throw new Error(reason || 'not signed in');
    const res = await fetch('/api/admin/horeca-price', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token, customerId: userId, productId, price: Number(price), ...(unit ? { unit } : {}) }),
    });
    const result = await readApiJson<{ ok?: boolean }>(res);
    if (!result.ok) throw new Error(result.reason || 'the server refused it');
  } catch (err) {
    console.error(`[HORECA RATE] ${productName || productId} was not remembered:`, err);
    toast.error(`The customer's rate for ${productName || 'this item'} was not remembered. Change the price again to retry.`, { duration: 8000 });
  }
}
