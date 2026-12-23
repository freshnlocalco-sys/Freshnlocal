/**
 * A small in-memory stand-in for the parts of Supabase the Sales page uses:
 * the REST filters, "on conflict", unique keys and the "who is this token"
 * call. For tests only. Synthetic data; nothing leaves the process.
 */

// Before anything else loads: catalogueMirror.ts reads these once, on import.
process.env.SUPABASE_URL ||= 'https://stub.invalid';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'stub-key';

type Row = Record<string, any>;
const now = () => Math.floor(Date.now() / 1000);

/** A token shaped like Supabase's. The stand-in plays Supabase, so it is never verified. */
export const fakeToken = (sub: string, method = 'otp', at = now()) =>
  ['e30', Buffer.from(JSON.stringify({ iss: 'https://stub.supabase.co/auth/v1', sub, exp: now() + 3600, amr: [{ method, timestamp: at }] })).toString('base64url'), 'sig'].join('.');

const like = (pattern: string, v: unknown) =>
  v != null && new RegExp(`^${pattern.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(String(v));

function matches(row: Row, col: string, expr: string): boolean {
  const v = row[col];
  if (expr.startsWith('eq.')) return String(v) === expr.slice(3);
  if (expr.startsWith('gte.')) return Date.parse(v) >= Date.parse(expr.slice(4));
  if (expr.startsWith('lt.')) return Date.parse(v) < Date.parse(expr.slice(3));
  if (expr.startsWith('ilike.')) return like(expr.slice(6), v);
  if (expr === 'not.is.null') return v != null;
  if (expr.startsWith('in.(')) return expr.slice(4, -1).split(',').map(s => s.replace(/^"|"$/g, '')).includes(String(v));
  throw new Error(`fakeSupabase: unknown filter ${col}=${expr}`);
}

export class FakeSupabase {
  authUsers: Record<string, { id: string; phone: string | null }> = {};
  tables: Record<string, Row[]> = {
    web_users: [], web_addresses: [], web_products: [], web_product_variants: [],
    web_settings: [], web_orders: [], web_order_items: [], web_order_placements: [],
  };
  writes: Array<{ method: string; table: string }> = [];
  /** Return a Response to make a request fail, or undefined to let it through. */
  intercept: (method: string, table: string, body: any) => Response | undefined = () => undefined;

  private json(body: unknown, status = 200) {
    return new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  async handle(url: string, init: { method?: string; headers?: Record<string, string>; body?: string | null } = {}): Promise<Response> {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const header = (n: string) => Object.entries(init.headers ?? {}).find(([k]) => k.toLowerCase() === n)?.[1] ?? '';

    if (u.pathname.endsWith('/auth/v1/user')) {
      try {
        const { sub } = JSON.parse(Buffer.from(header('authorization').split('.')[1], 'base64url').toString());
        return this.authUsers[sub] ? this.json(this.authUsers[sub]) : this.json({ msg: 'bad token' }, 403);
      } catch { return this.json({ msg: 'bad token' }, 403); }
    }

    const table = u.pathname.split('/rest/v1/')[1];
    const body = init.body ? JSON.parse(init.body) : null;
    const failed = this.intercept(method, table, body);
    if (failed) return failed;
    const rows = this.tables[table];
    if (!rows) return this.json({ message: `no table ${table}` }, 404);

    const filters = [...u.searchParams].filter(([k]) => !['select', 'order', 'limit', 'offset', 'on_conflict', 'or'].includes(k) && !k.includes('.'));
    const or = u.searchParams.get('or')?.slice(1, -1).split(',').map(p => { const i = p.indexOf('.'); return [p.slice(0, i), p.slice(i + 1)] as const; });
    const hits = () => rows.filter(r => filters.every(([k, e]) => matches(r, k, e)) && (!or || or.some(([k, e]) => matches(r, k, e))));
    if (method !== 'GET') this.writes.push({ method, table });

    if (method === 'POST') {
      const pk = table === 'web_order_placements' ? 'request_key' : 'id';
      const prefer = header('prefer');
      const out: Row[] = [];
      for (const r of Array.isArray(body) ? body : [body]) {
        const same = rows.find(x => x[pk] === r[pk]);
        if (same) {
          if (prefer.includes('merge-duplicates')) { Object.assign(same, r); out.push(same); }
          else if (!prefer.includes('ignore-duplicates')) return this.json({ code: '23505', message: 'duplicate key' }, 409);
          continue;
        }
        if (table === 'web_orders' && rows.some(x => !x.is_deleted && x.order_number === r.order_number)) {
          return this.json({ code: '23505', message: 'duplicate key uq_web_orders_number_live' }, 409);
        }
        const row = { is_deleted: false, ...r };
        rows.push(row);
        out.push(row);
      }
      return prefer.includes('return=representation') ? this.json(out, 201) : this.json(null, 201);
    }
    if (method === 'PATCH') {
      const h = hits();
      h.forEach(r => Object.assign(r, body));
      return this.json(h);
    }
    if (method === 'DELETE') {
      const h = hits();
      this.tables[table] = rows.filter(r => !h.includes(r));
      return this.json(h);
    }

    let list = hits().map(r => ({ ...r }));
    const [col, dir] = (u.searchParams.get('order') ?? '').split('.');
    if (col) list.sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (dir === 'desc' ? -1 : 1));
    const count = list.length;
    const from = Number(u.searchParams.get('offset') ?? 0);
    list = list.slice(from, from + Number(u.searchParams.get('limit') ?? 1000));
    if (table === 'web_orders') list.forEach(o => { o.web_order_items = this.tables.web_order_items.filter(i => i.order_id === o.id); });
    if (table === 'web_products') list.forEach(p => { p.web_product_variants = this.tables.web_product_variants.filter(v => v.web_product_id === p.id && !v.is_deleted); });
    // .maybeSingle() / .single() ask for one object.
    const res = this.json(header('accept').includes('vnd.pgrst.object') ? list[0] ?? null : list);
    if (header('prefer').includes('count=exact')) res.headers.set('content-range', `0-0/${count}`);
    return res;
  }

  /** People, products and offers every test starts from. */
  seed() {
    const user = (id: string, role: string, phone: string | null, name: string, extra: Row = {}) =>
      this.tables.web_users.push({ id, role, phone, display_name: name, email: null, points: 0, auth_user_id: null, is_deleted: false, created_at: '2026-01-01T00:00:00Z', ...extra });
    user('sal1', 'sales', '9000000001', 'Sales One');
    user('sal2', 'sales', '9000000002', 'Sales Two');
    user('adm1', 'admin', '9000000003', 'Admin');
    user('hadm', 'horeca_admin', '9000000004', 'Hotel Admin');
    user('hot1', 'horeca', '9000000005', 'Test Hotel');
    user('cus1', 'customer', '+91 90000-00011', 'Asha Test', { email: 'asha@example.invalid', auth_user_id: 'auth-cus1', points: 500 });
    user('cus2', 'customer', '9000000012', 'Twin A');
    user('cus3', 'customer', '09000000012', 'Twin B');
    for (const [id, phone] of [['auth-sal1', '919000000001'], ['auth-sal2', '919000000002'], ['auth-adm1', '919000000003'], ['auth-hadm', '919000000004'], ['auth-hot1', '919000000005'], ['auth-cus1', '919000000011']]) {
      this.authUsers[id] = { id, phone };
    }
    const address = (id: string, user_id: string, pincode: string, is_default: boolean, phone: string | null = null) =>
      this.tables.web_addresses.push({ id, user_id, label: 'Home', name: null, phone, line1: '1 Test House', line2: 'Test Road', landmark: null, city: 'Surat', state: 'Gujarat', pincode, is_default, is_deleted: false, created_at: '2026-01-01T00:00:00Z' });
    address('adr1', 'cus1', '395001', true);
    address('adrFar', 'cus1', '110001', false);
    address('adrTwin', 'cus2', '395001', true);

    const product = (id: string, name: string, unit: string | null, price: number, extra: Row = {}) =>
      this.tables.web_products.push({ id, name, unit, price, image_url: 'https://img.invalid/x.jpg', category: 'Vegetables', in_stock: true, is_deactivated: false, has_own_variants: false, is_deleted: false, order_index: 1, ...extra });
    product('prodTomato', 'Tomato', '500 g', 40, { has_own_variants: true });
    this.tables.web_product_variants.push(
      { id: 'v1', web_product_id: 'prodTomato', unit: '1 kg', price: 75, position: 0, is_deleted: false },
      { id: 'v2', web_product_id: 'prodTomato', unit: '5 kg', price: 1, position: 1, is_deleted: true });
    product('prodMango', 'Mango Box', '1 Box', 1200.5);
    product('prodLoose', 'Loose Potato', 'Kg', 30);
    product('prodOut', 'Sold Out Fruit', '1 Pc', 50, { in_stock: false });
    product('prodOff', 'Retired Fruit', '1 Pc', 50, { is_deactivated: true });
    product('prodFree', 'Ask For Price', '1 Pc', 0);
    this.tables.web_settings.push({ key: 'promotions', value: {
      enabled: true, minOrderAmount: 1000, deliveryMethodRequired: 'delivery', rewardType: 'choice', maxChoices: 1,
      giftItems: [{ id: 'g1', productId: 'prodGiftA', name: 'Coriander', unit: '1 Bunch', imageUrl: '', originalPrice: 20 }, { id: 'g2', name: 'Lemon', unit: '2 Pc', imageUrl: '', originalPrice: 10 }],
    } });
    return this;
  }
}
