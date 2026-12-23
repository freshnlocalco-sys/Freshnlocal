/**
 * Who placed an order on a customer's behalf (salesDesk.ts writes it).
 *
 * Its own small read, and never a failure: web_order_placements comes with
 * supabase_web_sales_role.sql, and the admin's order list must keep working on
 * a database where that has not been run.
 */

const URL_ = () => (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY || '';

/** Order id -> the name of the person who placed it. Pass no ids for the latest 1000. */
export async function loadPlacements(orderIds?: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (orderIds && !orderIds.length) return out;
  try {
    const filter = orderIds ? `&order_id=in.(${orderIds.map(id => `"${id}"`).join(',')})` : '';
    const res = await fetch(`${URL_()}/rest/v1/web_order_placements?select=order_id,placed_by_name&order=created_at.desc&limit=1000${filter}`, {
      headers: { apikey: KEY(), Authorization: `Bearer ${KEY()}` },
    });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text().catch(() => '')).slice(0, 160)}`);
    for (const r of (await res.json()) as Array<{ order_id: string; placed_by_name: string | null }>) {
      out.set(r.order_id, r.placed_by_name || 'Sales');
    }
  } catch (err) {
    console.warn('[PLACEMENTS] could not read who placed orders (has supabase_web_sales_role.sql been run?):', err instanceof Error ? err.message : err);
  }
  return out;
}
