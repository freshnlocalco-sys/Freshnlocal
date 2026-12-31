/**
 * The sales team's page: see website orders, place one for a customer
 * (SALES_DESK.md). What a person sees here is a convenience; what they may do
 * is decided on the server (salesDesk.ts), which also works out every price.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { Calendar, Filter, Leaf, Minus, Plus, Search, ShoppingBasket, Trash2, Users } from 'lucide-react';
import { useAuth } from '../lib/auth';
import { SEO } from '../components/SEO';
import { NoImage } from '../components/NoImage';
import { useProducts } from '../store/useProducts';
import type { Product } from '../store/useCart';
import { formatRupees } from '../lib/money';
import { getUnitQuantityConfig, safeAddQuantity } from '../lib/horecaUtils';
import { optimizeProductImageUrl } from '../lib/imageUtils';
import { getZoneByPincode } from '../lib/deliveryZones';
import {
  findCustomers, placeOrder, quoteBasket, salesOrders, SalesError,
  type Method, type OrderFilter, type OrderTotals, type Quote, type SalesCustomer, type SalesOrder,
} from '../lib/salesDesk';
import SearchSelect from '../components/SearchSelect';

const INPUT = 'w-full border border-border rounded-lg bg-white px-3 py-2.5 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20';
const PRIMARY = 'rounded-lg bg-primary px-5 py-2.5 text-sm font-bold text-foreground hover:brightness-95 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground';
const PLAIN = 'rounded-lg border border-border bg-white px-4 py-2.5 text-sm font-semibold hover:bg-secondary disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground';
const CARD = 'rounded-xl border border-border bg-white p-4 sm:p-5';

const STATUSES = [
  ['pending', 'Pending', 'bg-amber-400'], ['confirmed', 'Confirmed', 'bg-blue-500'], ['shipped', 'Shipped', 'bg-indigo-500'],
  ['delivered', 'Delivered', 'bg-emerald-500'], ['ready', 'Ready for pickup', 'bg-indigo-500'],
  ['takeaway', 'Take away', 'bg-emerald-500'], ['cancelled', 'Cancelled', 'bg-red-500'],
] as const;
const rupees = (n: number) => `₹${formatRupees(n)}`;
const message = (err: unknown) => (err instanceof Error ? err.message : 'Something went wrong. Please try again.');

function Problem({ children }: { children: React.ReactNode }) {
  return <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{children}</p>;
}
function Field({ label, ...input }: { label: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block text-sm font-semibold">
      {label}
      <input {...input} className={`${INPUT} mt-1 font-normal`} />
    </label>
  );
}

/** A product photo, or a plain leaf when there is none or it will not load. */
function Photo({ src, name, className, small }: { src?: string; name: string; className: string; small?: boolean }) {
  const [broken, setBroken] = useState(false);
  const url = optimizeProductImageUrl(src, small ? 120 : 400);
  useEffect(() => setBroken(false), [url]);
  if (!url || broken) {
    return small
      ? <span aria-hidden className={`flex items-center justify-center bg-secondary ${className}`}><Leaf className="h-5 w-5 text-muted-foreground opacity-50" /></span>
      : <NoImage className={className} />;
  }
  return <img src={url} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setBroken(true)} className={`bg-white object-contain ${className}`} />;
}

// --- Orders ---------------------------------------------------------------------------

// The look of Admin's Consignments screen (AdminDashboard.tsx), read only.
const LABEL = 'flex items-center gap-1.5 text-[10px] font-black uppercase tracking-widest text-muted-foreground';
const FILTER = 'mt-1.5 block h-10 w-full rounded-xl border border-border bg-white px-3 text-xs font-bold text-foreground shadow-sm outline-none focus:border-primary focus:ring-2 focus:ring-primary/20';

function StatusPill({ status }: { status: string }) {
  const [, label, colour] = STATUSES.find(s => s[0] === status) ?? [status, status, 'bg-neutral-400'];
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap rounded-xl border border-border bg-white px-3 py-2 text-[10px] font-black uppercase tracking-wider">
      <span aria-hidden className={`h-2 w-2 rounded-full ${colour}`} />{label}
    </span>
  );
}

const NO_FILTER = { status: '', type: '' as '' | 'hotel' | 'retail', start: '', end: '' };

function OrdersTab({ refresh }: { refresh: number }) {
  const [text, setText] = useState('');
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState(NO_FILTER);
  const [orders, setOrders] = useState<SalesOrder[]>([]);
  const [totals, setTotals] = useState<OrderTotals | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const latest = useRef(0);

  // Search once typing pauses, not on every letter.
  useEffect(() => {
    const t = setTimeout(() => setSearch(text.trim()), text ? 350 : 0);
    return () => clearTimeout(t);
  }, [text]);

  const filter = useMemo<OrderFilter>(() => {
    const day = (d: string, plus = 0) => { const t = new Date(`${d}T00:00`); t.setDate(t.getDate() + plus); return t.getTime(); };
    return {
      search,
      ...(picked.status ? { status: picked.status } : {}),
      ...(picked.type ? { type: picked.type } : {}),
      ...(picked.start ? { from: day(picked.start) } : {}),
      ...(picked.end ? { to: day(picked.end, 1) } : {}),
    };
  }, [search, picked]);

  const load = useCallback(async (f: OrderFilter, before?: number) => {
    const mine = ++latest.current;
    setLoading(true);
    setError('');
    try {
      const r = await salesOrders(f, before);
      if (mine !== latest.current) return; // a newer search has replaced this one
      setOrders(prev => (before ? [...prev, ...r.orders] : r.orders));
      if (r.totals) setTotals(r.totals);
      setHasMore(r.hasMore);
    } catch (err) {
      if (mine === latest.current) setError(message(err));
    } finally {
      if (mine === latest.current) setLoading(false);
    }
  }, []);
  useEffect(() => { load(filter); }, [load, filter, refresh]);

  const filtered = !!text || picked !== NO_FILTER;
  const set = (change: Partial<typeof NO_FILTER>) => setPicked(prev => ({ ...prev, ...change }));

  return (
    <div className="space-y-5">
      <dl className="grid grid-cols-3 gap-3 sm:gap-4">
        {([['Total orders', totals?.total], ['Pending', totals?.pending], ['Delivered', totals?.delivered]] as const).map(([label, n]) => (
          <div key={label} className="rounded-2xl border border-border bg-secondary p-4 sm:p-5">
            <dt className={LABEL}>{label}</dt>
            <dd className="mt-1 text-2xl font-black tabular-nums tracking-tighter text-primary sm:text-3xl">{n ?? '–'}</dd>
          </div>
        ))}
      </dl>

      <div role="search" className="grid grid-cols-2 gap-3 rounded-2xl border border-border bg-secondary p-4 sm:p-5 md:grid-cols-4 md:gap-4">
        <label className={`${LABEL} col-span-2 !block md:col-span-4`}>
          <span className="flex items-center gap-1.5"><Search aria-hidden className="h-3 w-3" /> Search order</span>
          <input type="search" placeholder="Order number, name or phone" value={text} maxLength={60} onChange={e => setText(e.target.value)} className={FILTER} />
        </label>
        <label className={`${LABEL} !block`}>
          <span className="flex items-center gap-1.5"><Filter aria-hidden className="h-3 w-3" /> Status</span>
          <SearchSelect value={picked.status} onChange={e => set({ status: e.target.value })} className={`${FILTER} cursor-pointer`}>
            <option value="">Any status</option>
            {STATUSES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </SearchSelect>
        </label>
        <label className={`${LABEL} !block`}>
          <span className="flex items-center gap-1.5"><Users aria-hidden className="h-3 w-3" /> Customer type</span>
          <SearchSelect value={picked.type} onChange={e => set({ type: e.target.value as typeof picked.type })} className={`${FILTER} cursor-pointer`}>
            <option value="">All orders</option>
            <option value="retail">Retail</option>
            <option value="hotel">HoReCa</option>
          </SearchSelect>
        </label>
        <label className={`${LABEL} !block`}>
          <span className="flex items-center gap-1.5"><Calendar aria-hidden className="h-3 w-3" /> Start date</span>
          <input type="date" value={picked.start} max={picked.end || undefined} onChange={e => set({ start: e.target.value })} className={FILTER} />
        </label>
        <label className={`${LABEL} !block`}>
          <span className="flex items-center gap-1.5"><Calendar aria-hidden className="h-3 w-3" /> End date</span>
          <input type="date" value={picked.end} min={picked.start || undefined} onChange={e => set({ end: e.target.value })} className={FILTER} />
        </label>
        {filtered && <button type="button" className="col-span-2 cursor-pointer justify-self-start text-sm font-semibold underline md:col-span-4" onClick={() => { setText(''); setPicked(NO_FILTER); }}>Clear filters</button>}
      </div>

      {error && <Problem>{error} <button type="button" className="cursor-pointer font-semibold underline" onClick={() => load(filter)}>Try again</button></Problem>}

      {!(error && !orders.length) && (
        <div className="overflow-hidden rounded-2xl border border-border bg-secondary" aria-busy={loading}>
          <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Orders">
            <table className={`w-full min-w-[900px] border-collapse text-left text-xs transition-opacity ${loading && orders.length ? 'opacity-50' : ''}`}>
              <thead>
                <tr className="border-b border-border text-[10px] font-black uppercase tracking-widest text-muted-foreground">
                  {['Order ID', 'Customer details', 'Items ordered', 'Date and time', 'Amount & payment', 'Order status'].map(h => <th key={h} scope="col" className="whitespace-nowrap p-4">{h}</th>)}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {orders.map(o => (
                  <tr key={o.id} className="align-top hover:bg-black/5">
                    <th scope="row" className="whitespace-nowrap p-4 font-mono font-extrabold tracking-wider">{o.orderNumber ?? o.id}</th>
                    <td className="max-w-60 p-4">
                      <span className="block font-extrabold uppercase">{o.name || 'Customer'}</span>
                      <span className={`mt-1 inline-block rounded px-2 py-0.5 text-[10px] font-black uppercase tracking-wider ${o.isHoreca ? 'bg-primary/10' : 'bg-blue-500/10 text-blue-700'}`}>{o.isHoreca ? 'HoReCa' : 'Retail'}</span>
                      <span className="mt-1 block font-mono font-bold tracking-wider text-muted-foreground">{o.phone || 'No phone'}</span>
                      <span className="mt-1 block text-[11px] leading-snug text-muted-foreground">{o.address?.includes('Store Pickup') ? 'Store pickup' : o.address || 'No address'}</span>
                    </td>
                    <td className="min-w-64 p-4">
                      <ul className="space-y-1.5">
                        {o.items.map((i, n) => (
                          <li key={n} className="flex items-center gap-2">
                            <Photo small src={i.imageUrl} name={i.name} className="h-8 w-8 shrink-0 rounded-md border border-border" />
                            <span className="flex-1 leading-tight"><b>{i.quantity}x</b> {i.name}{i.unit ? <span className="text-muted-foreground"> ({i.unit})</span> : null}</span>
                            <span className="font-mono font-bold text-muted-foreground">{rupees(i.price * i.quantity)}</span>
                          </li>
                        ))}
                      </ul>
                    </td>
                    <td className="whitespace-nowrap p-4">
                      <span className="block font-bold">{new Date(o.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                      <span className="mt-0.5 block text-muted-foreground">{new Date(o.createdAt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}</span>
                      {o.placedBy && <span className="mt-1 block font-bold">Placed by {o.placedBy}</span>}
                    </td>
                    <td className="whitespace-nowrap p-4">
                      <span className="block text-base font-black">{rupees(o.totalAmount)}</span>
                      {o.discount > 0 && <span className="block text-muted-foreground">Discount {rupees(o.discount)}</span>}
                      <span className="mt-1 inline-block rounded border border-border bg-white px-2 py-0.5 text-[10px] font-bold uppercase tracking-widest">{o.paymentMethod || 'COD'}</span>
                    </td>
                    <td className="p-4"><StatusPill status={o.status} /></td>
                  </tr>
                ))}
                {!orders.length && (
                  <tr><td colSpan={6} className="p-10 text-center text-sm text-muted-foreground">{loading ? 'Loading orders…' : filtered ? 'No orders match these filters.' : 'No orders yet.'}</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <p role="status" className="sr-only">{loading ? 'Loading orders' : `${orders.length} orders shown`}</p>
      {hasMore && (
        <button type="button" disabled={loading} className={`${PLAIN} w-full`} onClick={() => load(filter, orders[orders.length - 1].createdAt)}>{loading ? 'Loading…' : 'Show older orders'}</button>
      )}
    </div>
  );
}

// --- New order ----------------------------------------------------------------------------

/** The sizes a product is sold in, as the shop lists them (ProductCard.tsx). */
function sizesOf(p: Product): Array<{ unit: string; price: number }> {
  const seen = new Set<string>();
  return [{ unit: p.unit, price: p.price }, ...(p.variants ?? [])]
    .map(o => ({ unit: String(o.unit ?? '').trim(), price: Number(o.price) || 0 }))
    .filter(o => o.price > 0 && !seen.has(o.unit) && seen.add(o.unit));
}

interface Line { productId: string; unit: string; name: string; price: number; quantity: number; imageUrl?: string }
const lineKey = (l: { productId: string; unit: string }) => `${l.productId}|${l.unit}`;
const PAGE = 24;

/** "Indian Vegetables" and "indian vegetables" are one category to a person. */
const categoryKey = (c?: string) => (c ?? '').trim().toLowerCase();
const categoryLabel = (key: string) => key.replace(/(^|\s)\S/g, m => m.toUpperCase());

function Stepper({ line, onQuantity }: { line: Line; onQuantity: (key: string, quantity: number) => void }) {
  const { initialQty, step, isDiscrete } = getUnitQuantityConfig(line.unit);
  const label = `${line.name}${line.unit ? ` (${line.unit})` : ''}`;
  const last = line.quantity <= initialQty;
  const button = 'flex h-9 w-9 cursor-pointer items-center justify-center hover:bg-primary/15 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-foreground';
  return (
    <span className="inline-flex shrink-0 items-center overflow-hidden rounded-lg border border-primary bg-primary/5">
      <button type="button" className={button} aria-label={last ? `Remove ${label}` : `Less ${label}`}
        onClick={() => onQuantity(lineKey(line), last ? 0 : Math.max(initialQty, safeAddQuantity(line.quantity, -step, isDiscrete)))}>
        {last ? <Trash2 aria-hidden className="h-4 w-4" /> : <Minus aria-hidden className="h-4 w-4" />}
      </button>
      <span className="min-w-7 text-center text-sm font-bold tabular-nums" aria-live="polite">{line.quantity}</span>
      <button type="button" className={button} aria-label={`More ${label}`} onClick={() => onQuantity(lineKey(line), safeAddQuantity(line.quantity, step, isDiscrete))}>
        <Plus aria-hidden className="h-4 w-4" />
      </button>
    </span>
  );
}

function ProductPicker({ lines, onAdd, onQuantity }: {
  lines: Line[]; onAdd: (l: Omit<Line, 'quantity'>) => void; onQuantity: (key: string, quantity: number) => void;
}) {
  const { products, loading, error, fetchProducts } = useProducts();
  const [text, setText] = useState('');
  const [category, setCategory] = useState('');
  const [shown, setShown] = useState(PAGE);
  // Prices move daily, so this never starts from yesterday's saved list.
  useEffect(() => { fetchProducts(true); }, [fetchProducts]);
  useEffect(() => { setShown(PAGE); }, [text, category]);

  const failed = !!error && !products.length;
  const sold = useMemo(() => products
    .filter(p => !p.isDeactivated)
    .map(p => ({ p, sizes: sizesOf(p) }))
    .filter(r => r.sizes.length)
    // What can be ordered comes first; the shop's own order otherwise.
    .sort((a, b) => Number(!a.p.inStock) - Number(!b.p.inStock)), [products]);
  const categories = useMemo(() => {
    const count = new Map<string, number>();
    sold.forEach(({ p }) => { const k = categoryKey(p.category); if (k) count.set(k, (count.get(k) ?? 0) + 1); });
    return [...count].sort((a, b) => a[0].localeCompare(b[0]));
  }, [sold]);
  const found = useMemo(() => {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    return sold.filter(({ p }) => (!category || categoryKey(p.category) === category)
      && words.every(w => `${p.name} ${p.itemCode ?? ''}`.toLowerCase().includes(w)));
  }, [sold, text, category]);
  const inBasket = new Map(lines.map(l => [lineKey(l), l]));

  return (
    <div className="@container space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input type="search" aria-label="Find a product" placeholder="Find a product by name or code" value={text}
            onChange={e => setText(e.target.value)} className={`${INPUT} pl-9`} />
        </div>
        <SearchSelect aria-label="Category" value={category} onChange={e => setCategory(e.target.value)} className={`${INPUT} cursor-pointer sm:w-60`}>
          <option value="">All categories</option>
          {categories.map(([k, n]) => <option key={k} value={k}>{categoryLabel(k)} ({n})</option>)}
        </SearchSelect>
      </div>
      {failed && <Problem>Products could not be loaded. <button type="button" className="cursor-pointer font-semibold underline" onClick={() => fetchProducts(true)}>Try again</button></Problem>}
      {!failed && !found.length && (loading && !sold.length ? (
        <div role="status" aria-label="Loading products" className="grid grid-cols-2 gap-3 @lg:grid-cols-3 @3xl:grid-cols-4">
          {Array.from({ length: 8 }, (_, i) => <div key={i} className="h-56 animate-pulse rounded-xl bg-muted motion-reduce:animate-none" />)}
        </div>
      ) : (
        <p className="py-10 text-center text-sm text-muted-foreground">{text.trim() ? `No product matches “${text.trim()}”.` : 'No products here.'}</p>
      ))}
      <ul className="grid grid-cols-2 gap-3 empty:hidden @lg:grid-cols-3 @3xl:grid-cols-4">
        {found.slice(0, shown).map(({ p, sizes }) => (
          <li key={p.id} className={`flex flex-col overflow-hidden rounded-xl border bg-white ${sizes.some(s => inBasket.has(`${p.id}|${s.unit}`)) ? 'border-primary' : 'border-border'}`}>
            <Photo src={p.imageUrl} name={p.name} className={`aspect-[4/3] w-full border-b border-border ${p.inStock ? '' : 'opacity-50 grayscale'}`} />
            <div className="flex flex-1 flex-col gap-2 p-3">
              <h3 className="line-clamp-2 text-sm font-bold leading-snug">{p.name}</h3>
              <div className="mt-auto space-y-2">
                {!p.inStock && <p className="text-sm text-muted-foreground">Out of stock</p>}
                {p.inStock && sizes.map(s => {
                  const line = inBasket.get(`${p.id}|${s.unit}`);
                  return (
                    <div key={s.unit} className="flex min-h-9 flex-wrap items-center justify-between gap-x-2 gap-y-1">
                      <span className="text-sm leading-tight">
                        <span className="block font-bold tabular-nums">{rupees(s.price)}</span>
                        <span className="block text-xs text-muted-foreground">{s.unit || 'Each'}</span>
                      </span>
                      {line ? <Stepper line={line} onQuantity={onQuantity} /> : (
                        <button type="button" aria-label={`Add ${p.name} ${s.unit} at ${rupees(s.price)}`}
                          className="h-9 cursor-pointer rounded-lg border border-primary px-4 text-sm font-bold hover:bg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
                          onClick={() => onAdd({ productId: p.id, unit: s.unit, name: p.name, price: s.price, imageUrl: p.imageUrl })}>Add</button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </li>
        ))}
      </ul>
      {found.length > shown && (
        <button type="button" className={`${PLAIN} w-full`} onClick={() => setShown(n => n + PAGE)}>Show more ({found.length - shown} left)</button>
      )}
    </div>
  );
}

const NEW_ADDRESS = { label: 'Home', line1: '', line2: '', landmark: '', pincode: '' };

function NewOrderTab({ onPlaced, onSeeOrders }: { onPlaced: () => void; onSeeOrders: () => void }) {
  const [phoneText, setPhoneText] = useState('');
  const [found, setFound] = useState<{ phone: string; customers: SalesCustomer[] } | null>(null);
  const [customerId, setCustomerId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [lines, setLines] = useState<Line[]>([]);
  const [method, setMethod] = useState<Method>('delivery');
  const [addressId, setAddressId] = useState('new');
  const [address, setAddress] = useState(NEW_ADDRESS);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState<'' | 'find' | 'quote' | 'place'>('');
  const [error, setError] = useState<{ at: 'customer' | 'review'; text: string; code?: string } | null>(null);
  const [placed, setPlaced] = useState<{ orderNumber: string; total: number; name: string } | null>(null);
  // One key per order, kept through every failed try, so the server can tell a
  // second press from a second order. Renewed only when an order is finished.
  const requestKey = useRef(crypto.randomUUID());
  // State updates after a render; this refuses the second click of a double click.
  const working = useRef(false);
  const reviewRef = useRef<HTMLElement>(null);
  const orderRef = useRef<HTMLDivElement>(null);
  const doneRef = useRef<HTMLHeadingElement>(null);

  const customer = found?.customers.find(c => c.id === customerId) ?? null;
  const undecided = !!found && found.customers.length > 1 && !customer;
  const addresses = customer?.addresses ?? [];
  const zone = getZoneByPincode(address.pincode);

  // Whatever was priced no longer matches what is on screen.
  const edited = () => { setQuote(null); setError(null); };

  useEffect(() => { if (quote) reviewRef.current?.focus(); }, [!!quote]);
  useEffect(() => { if (placed) doneRef.current?.focus(); }, [placed]);

  const run = async (what: 'find' | 'quote' | 'place', at: 'customer' | 'review', fn: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(what);
    setError(null);
    try { await fn(); } catch (err) { setError({ at, text: message(err), code: err instanceof SalesError ? err.code : undefined }); }
    finally { working.current = false; setBusy(''); }
  };

  const choose = (c: SalesCustomer | null) => {
    edited();
    setCustomerId(c?.id ?? null);
    setName(c?.name ?? '');
    const usable = c?.addresses.filter(a => a.serviceable) ?? [];
    setAddressId((usable.find(a => a.isDefault) ?? usable[0])?.id ?? 'new');
    setAddress(NEW_ADDRESS);
  };
  const find = () => run('find', 'customer', async () => {
    setFound(null);
    choose(null);
    const r = await findCustomers(phoneText);
    setFound(r);
    // Two accounts on one number: the sales person says which, never a guess.
    if (r.customers.length === 1) choose(r.customers[0]);
  });

  const basket = lines.map(({ productId, unit, quantity }) => ({ productId, unit, quantity }));
  const review = (giftIds: string[] = quote?.gifts.chosen ?? []) => run('quote', 'review', async () => {
    setQuote(await quoteBasket(basket, method, giftIds));
  });

  const place = () => run('place', 'review', async () => {
    try {
      const r = await placeOrder({
        requestKey: requestKey.current, phone: found!.phone, name, customerId, method,
        address: method === 'pickup' ? null : addressId === 'new' ? address : { id: addressId },
        items: basket, giftIds: quote!.gifts.chosen, expectedTotal: quote!.total,
      });
      setPlaced({ orderNumber: r.orderNumber, total: r.total, name });
      onPlaced();
    } catch (err) {
      // Show today's price, and make them confirm it.
      if (err instanceof SalesError && err.code === 'PRICE_CHANGED') setQuote(await quoteBasket(basket, method, quote!.gifts.chosen));
      throw err;
    }
  });

  const startAgain = () => {
    requestKey.current = crypto.randomUUID();
    setPhoneText(''); setFound(null); setCustomerId(null); setName(''); setLines([]); setMethod('delivery');
    setAddressId('new'); setAddress(NEW_ADDRESS); setQuote(null); setError(null); setPlaced(null);
  };

  const setQuantity = (key: string, quantity: number) => {
    edited();
    setLines(prev => (quantity <= 0 ? prev.filter(l => lineKey(l) !== key) : prev.map(l => (lineKey(l) === key ? { ...l, quantity } : l))));
  };
  const add = (l: Omit<Line, 'quantity'>) => {
    edited();
    const { initialQty, step, isDiscrete } = getUnitQuantityConfig(l.unit);
    setLines(prev => prev.some(x => lineKey(x) === lineKey(l))
      ? prev.map(x => (lineKey(x) === lineKey(l) ? { ...x, price: l.price, quantity: safeAddQuantity(x.quantity, step, isDiscrete) } : x))
      : [...prev, { ...l, quantity: initialQty }]);
  };

  if (placed) {
    return (
      <div className={`${CARD} mx-auto max-w-xl space-y-3 text-center`}>
        <h2 ref={doneRef} tabIndex={-1} className="text-xl font-bold outline-none">Order {placed.orderNumber} placed</h2>
        <p>{rupees(placed.total)}, cash on delivery, for {placed.name}.</p>
        <div className="flex flex-wrap justify-center gap-2 pt-2">
          <button type="button" className={PRIMARY} onClick={startAgain}>New order</button>
          <button type="button" className={PLAIN} onClick={onSeeOrders}>See orders</button>
        </div>
      </div>
    );
  }

  const estimate = lines.reduce((s, l) => s + l.price * l.quantity, 0);
  const missing = !found ? 'Find the customer first.'
    : undecided ? 'Choose which customer account to use.'
    : name.trim().length < 2 ? 'Enter the customer’s name.'
    : !lines.length ? 'Add at least one product.'
    : method === 'delivery' && addressId === 'new' && (!address.line1.trim() || !address.line2.trim() || !zone) ? 'Complete the delivery address.'
    : '';
  const locked = busy === 'place';

  // Phone: customer, products, order, top to bottom. Wide screen: products on
  // the left; customer and order on the right, with the order staying in view.
  return (
    <fieldset disabled={locked} className="grid min-w-0 gap-4 @4xl:grid-cols-[minmax(0,1fr)_21rem] @4xl:grid-rows-[auto_1fr] @4xl:items-start @4xl:gap-5">
      <section className={`${CARD} space-y-3 @4xl:col-start-2 @4xl:row-start-1`} aria-labelledby="s-customer">
        <h2 id="s-customer" className="text-lg font-bold">Customer</h2>
        <form className="flex items-end gap-2" onSubmit={e => { e.preventDefault(); find(); }}>
          <div className="flex-1">
            <Field label="Mobile number" type="tel" inputMode="tel" autoComplete="off" maxLength={16} placeholder="10-digit number" required
              value={phoneText} onChange={e => { setPhoneText(e.target.value); if (found) { setFound(null); choose(null); } }} />
          </div>
          <button type="submit" className={PLAIN} disabled={!!busy}>{busy === 'find' ? 'Finding…' : 'Find'}</button>
        </form>
        {error?.at === 'customer' && <Problem>{error.text}</Problem>}
        {found && found.customers.length > 1 && (
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold">This number has more than one account. Choose one.</legend>
            {found.customers.map(c => (
              <label key={c.id} className="flex items-center gap-2 text-sm">
                <input type="radio" name="customer" checked={customerId === c.id} onChange={() => choose(c)} />
                {c.name || 'No name'}{c.addresses[0] ? `, ${c.addresses[0].line2}` : ''}
              </label>
            ))}
          </fieldset>
        )}
        {found && !undecided && (
          <>
            <p role="status" className="text-sm text-muted-foreground">
              {customer ? 'Existing customer. This order will show in their account.' : 'New customer. Their account is created with this order.'}
            </p>
            <Field label="Name on the order" autoComplete="off" maxLength={50} value={name} onChange={e => { edited(); setName(e.target.value); }} />
          </>
        )}
      </section>

      <section className={`${CARD} space-y-3 @4xl:col-start-1 @4xl:row-span-2 @4xl:row-start-1`} aria-labelledby="s-products">
        <h2 id="s-products" className="text-lg font-bold">Products</h2>
        <ProductPicker lines={lines} onAdd={add} onQuantity={setQuantity} />
        {lines.length > 0 && (
          <button type="button" onClick={() => orderRef.current?.scrollIntoView({ block: 'start' })}
            className="sticky bottom-3 z-10 flex w-full cursor-pointer items-center justify-between rounded-lg bg-foreground px-4 py-3 text-sm font-bold text-white shadow-lg @4xl:hidden">
            <span>{lines.length} {lines.length === 1 ? 'product' : 'products'}, {rupees(estimate)}</span><span>View order</span>
          </button>
        )}
      </section>

      <div ref={orderRef} className="min-w-0 scroll-mt-24 @4xl:sticky @4xl:top-24 @4xl:col-start-2 @4xl:row-start-2">
        {!quote ? (
          <section className="flex flex-col rounded-xl border border-border bg-white @4xl:max-h-[calc(100vh-7rem)]" aria-labelledby="s-order">
            <div className="space-y-4 p-4 sm:p-5 @4xl:min-h-0 @4xl:overflow-y-auto">
              <h2 id="s-order" className="text-lg font-bold">Order</h2>
              {!lines.length && (
                <p className="flex flex-col items-center gap-2 rounded-lg bg-secondary px-4 py-6 text-center text-sm text-muted-foreground">
                  <ShoppingBasket aria-hidden className="h-6 w-6" /> Products you add appear here.
                </p>
              )}
              <ul className="divide-y divide-border empty:hidden">
                {lines.map(l => (
                  <li key={lineKey(l)} className="flex items-center gap-3 py-3 first:pt-0">
                    <Photo small src={l.imageUrl} name={l.name} className="h-12 w-12 shrink-0 rounded-lg border border-border" />
                    <span className="min-w-0 flex-1 text-sm">
                      <span className="block font-semibold leading-snug">{l.name}</span>
                      <span className="block text-xs text-muted-foreground">{l.unit || 'Each'}</span>
                      <span className="block font-bold tabular-nums">{rupees(l.price * l.quantity)}</span>
                    </span>
                    <Stepper line={l} onQuantity={setQuantity} />
                  </li>
                ))}
              </ul>
              <div className="space-y-3 border-t border-border pt-4">
                <h3 id="s-delivery" className="font-bold">Delivery</h3>
        <div role="radiogroup" aria-labelledby="s-delivery" className="flex gap-5 text-sm font-semibold">
          {(['delivery', 'pickup'] as const).map(m => (
            <label key={m} className="flex items-center gap-2">
              <input type="radio" name="method" checked={method === m} onChange={() => { edited(); setMethod(m); }} />
              {m === 'delivery' ? 'Home delivery' : 'Store pickup'}
            </label>
          ))}
        </div>
        {method === 'delivery' && (
          <>
            {addresses.map(a => (
              <label key={a.id} className={`flex items-start gap-2 text-sm ${a.serviceable ? '' : 'text-muted-foreground'}`}>
                <input type="radio" name="address" className="mt-1" disabled={!a.serviceable} checked={addressId === a.id} onChange={() => { edited(); setAddressId(a.id); }} />
                <span>{a.label && <b>{a.label}: </b>}{[a.line1, a.line2, a.landmark, a.pincode].filter(Boolean).join(', ')}{a.phone ? ` (phone ${a.phone})` : ''}{a.serviceable ? '' : ' (outside the delivery area)'}</span>
              </label>
            ))}
            {addresses.length > 0 && (
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="address" checked={addressId === 'new'} onChange={() => { edited(); setAddressId('new'); }} /> New address
              </label>
            )}
            {found && addressId === 'new' && (
              <div className="grid gap-3 sm:grid-cols-2 @4xl:grid-cols-1">
                <Field label="House / building" autoComplete="off" maxLength={150} value={address.line1} onChange={e => { edited(); setAddress({ ...address, line1: e.target.value }); }} />
                <Field label="Area / street" autoComplete="off" maxLength={150} value={address.line2} onChange={e => { edited(); setAddress({ ...address, line2: e.target.value }); }} />
                <Field label="Landmark (optional)" autoComplete="off" maxLength={100} value={address.landmark} onChange={e => { edited(); setAddress({ ...address, landmark: e.target.value }); }} />
                <div>
                  <Field label="Pincode" inputMode="numeric" autoComplete="off" maxLength={6} aria-describedby="s-zone" value={address.pincode}
                    onChange={e => { edited(); setAddress({ ...address, pincode: e.target.value.replace(/\D/g, '') }); }} />
                  <p id="s-zone" role="status" className={`mt-1 text-sm ${zone ? 'text-muted-foreground' : 'text-red-700'}`}>
                    {address.pincode.length < 6 ? '' : zone ? zone.mainArea : 'We do not deliver to this pincode.'}
                  </p>
                </div>
              </div>
            )}
          </>
        )}
              </div>
            </div>
            <div className="space-y-3 border-t border-border p-4 sm:px-5">
              <p className="flex justify-between text-lg font-bold"><span>Total</span><span className="tabular-nums">{rupees(estimate)}</span></p>
              {error?.at === 'review' && <Problem>{error.text}</Problem>}
              <button type="button" className={`${PRIMARY} w-full`} disabled={!!missing || !!busy} aria-describedby="s-missing" onClick={() => review()}>
                {busy === 'quote' ? 'Checking prices…' : 'Review order'}
              </button>
              <p id="s-missing" className="text-center text-sm text-muted-foreground empty:hidden">{missing}</p>
            </div>
          </section>
        ) : (
          <section ref={reviewRef} tabIndex={-1} className={`${CARD} scroll-mt-24 space-y-3 border-2 border-primary outline-none @4xl:max-h-[calc(100vh-7rem)] @4xl:overflow-y-auto`} aria-labelledby="s-review">
            <div className="flex items-center justify-between">
              <h2 id="s-review" className="text-lg font-bold">Review</h2>
              <button type="button" className="cursor-pointer px-2 py-1 text-sm font-semibold underline" disabled={!!busy} onClick={edited}>Edit order</button>
            </div>
          <p className="text-sm">
            {name.trim()}, {found!.phone}<br />
            {method === 'pickup' ? 'Store pickup' : addressId === 'new'
              ? [address.line1, address.line2, address.landmark, address.pincode].filter(Boolean).join(', ')
              : (() => { const a = addresses.find(x => x.id === addressId)!; return [a.line1, a.line2, a.landmark, a.pincode].filter(Boolean).join(', '); })()}
          </p>
          <ul className="space-y-2 text-sm">
            {quote.items.map(i => (
              <li key={i.product.id} className="flex items-center gap-3">
                <Photo small src={i.product.imageUrl} name={i.product.name} className="h-10 w-10 shrink-0 rounded-lg border border-border" />
                <span className="flex-1">{i.quantity} × {i.product.name}{i.product.unit ? ` (${i.product.unit})` : ''}</span>
                <span className="font-semibold tabular-nums">{rupees(i.product.price * i.quantity)}</span>
              </li>
            ))}
          </ul>
          {quote.gifts.options.length > 0 && (
            <fieldset className="space-y-1 text-sm">
              <legend className="font-semibold">Free gift{quote.gifts.choose < quote.gifts.options.length ? ` (choose ${quote.gifts.choose})` : ''}</legend>
              {quote.gifts.options.map(g => {
                const on = quote.gifts.chosen.includes(g.id);
                const all = quote.gifts.choose >= quote.gifts.options.length;
                return (
                  <label key={g.id} className="flex items-center gap-2">
                    <input type={quote.gifts.choose === 1 ? 'radio' : 'checkbox'} name="gift" checked={on} disabled={all || !!busy}
                      onChange={() => review(quote.gifts.choose === 1 ? [g.id] : on ? quote.gifts.chosen.filter(x => x !== g.id) : [...quote.gifts.chosen, g.id].slice(-quote.gifts.choose))} />
                    <Photo small src={g.imageUrl} name={g.name} className="h-10 w-10 shrink-0 rounded-lg border border-border" />
                    {g.name} ({g.unit})
                  </label>
                );
              })}
            </fieldset>
          )}
          <p className="flex justify-between border-t border-border pt-3 text-lg font-bold"><span>Total, cash on delivery</span><span className="tabular-nums">{rupees(quote.total)}</span></p>
          {quote.problem && <Problem>{quote.problem}</Problem>}
          {error?.at === 'review' && <Problem>{error.text}</Problem>}
          {error?.code === 'ALREADY_PLACED' ? (
            <button type="button" className={`${PRIMARY} w-full`} onClick={() => { startAgain(); onPlaced(); onSeeOrders(); }}>See orders</button>
          ) : (
            <button type="button" className={`${PRIMARY} w-full`} disabled={!!quote.problem || !!busy} onClick={place}>
              {busy === 'place' ? 'Placing order…' : 'Place order'}
            </button>
          )}
          </section>
        )}
      </div>
    </fieldset>
  );
}

// --- the page --------------------------------------------------------------------------------

/** /sales: the sales person's own page. An admin is sent to the same screen inside Admin. */
export function SalesPage() {
  const { user, loading } = useAuth();
  if (loading) return <p role="status" className="py-24 text-center text-sm text-muted-foreground">Loading…</p>;
  if (user?.role === 'admin') return <Navigate to="/admin/sales" replace />;
  if (user?.role === 'sales') return <SalesDesk />;
  return (
    <div className="mx-auto my-20 max-w-md space-y-4 px-4 text-center">
      <h1 className="text-xl font-bold">Sales</h1>
      <p className="text-sm">{user ? 'Your account does not have access to this page.' : 'Sign in with your sales number to continue.'}</p>
      {!user && <button type="button" className={PRIMARY} onClick={() => window.dispatchEvent(new CustomEvent('open-auth-modal', { detail: { mode: 'login' } }))}>Sign in</button>}
    </div>
  );
}

/** Orders and New order. Shown on /sales and at /admin/sales; both check who is looking first. */
export function SalesDesk() {
  const [tab, setTab] = useState<'orders' | 'new'>('orders');
  const [refresh, setRefresh] = useState(0);
  const tabs = [['orders', 'Orders'], ['new', 'New order']] as const;

  return (
    <div className="w-full space-y-5">
      <SEO title="Sales" description="Fresh N Local sales team page." />
      <h1 className="text-2xl font-bold">Sales</h1>
      <div role="tablist" aria-label="Sales" className="flex gap-1 border-b border-border">
        {tabs.map(([id, label], i) => (
          <button key={id} id={`tab-${id}`} role="tab" type="button" aria-selected={tab === id} aria-controls={`panel-${id}`} tabIndex={tab === id ? 0 : -1}
            onClick={() => setTab(id)}
            onKeyDown={e => {
              if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
              const next = tabs[1 - i][0];
              setTab(next);
              document.getElementById(`tab-${next}`)?.focus();
            }}
            className={`-mb-px cursor-pointer border-b-2 px-4 py-2.5 text-sm font-bold ${tab === id ? 'border-primary' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>
            {label}
          </button>
        ))}
      </div>
      {/* Both stay mounted, so looking up an order does not lose a half-typed one. */}
      <div role="tabpanel" id="panel-orders" aria-labelledby="tab-orders" hidden={tab !== 'orders'}><OrdersTab refresh={refresh} /></div>
      <div role="tabpanel" id="panel-new" aria-labelledby="tab-new" className="@container" hidden={tab !== 'new'}>
        <NewOrderTab onPlaced={() => setRefresh(n => n + 1)} onSeeOrders={() => setTab('orders')} />
      </div>
    </div>
  );
}
