/**
 * Rupee sums for the dashboard, done in whole paise.
 *
 * Adding prices as JavaScript numbers leaves binary leftovers: the orders
 * summary showed "₹466603.85000000003" (30 Nov 2026). Each amount is rounded
 * to paise before it is added, so the total is exact, and it is shown with
 * at most two decimals: 466603.85, 1100, 1013.50.
 *
 * Pure; checked by money.test.ts.
 */

/** Whole paise for an amount in rupees; NaN and non-numbers count as 0. */
export const toPaise = (rupees: unknown): number => {
  const n = typeof rupees === 'number' ? rupees : Number(rupees);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

/** Sum of rupee amounts, exact to the paisa. */
export const sumRupees = (amounts: Iterable<unknown>): number => {
  let paise = 0;
  for (const a of amounts) paise += toPaise(a);
  return paise / 100;
};

/** "466603.85", "1100", "1013.50": no leftovers, paise only when there are any. */
export const formatRupees = (rupees: number): string => {
  const paise = toPaise(rupees);
  return paise % 100 === 0 ? String(paise / 100) : (paise / 100).toFixed(2);
};
