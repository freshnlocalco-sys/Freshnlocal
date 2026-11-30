/**
 * A customer's receipt for a finished website order.
 *
 * Built in the browser from the order the customer is already looking at, so
 * it shows nothing the Orders page does not, and opened in the print dialog,
 * where "Save as PDF" downloads it. No PDF library: the page is plain HTML,
 * printed the same way the packing slips are (thermalPrinter.ts).
 *
 * This is a receipt, not the shop's "Bill of Supply": it has no invoice
 * number, balance or bank details, because the invoice series lives in the
 * ERP and is not built yet (CLIENT_CALL_2026-11-27_TASKS.md, item 5).
 *
 * Everything from the order is escaped: names and addresses are typed by
 * customers, and this HTML is written into a document.
 *
 * renderReceiptHtml and receiptAvailable are pure; checked by
 * orderReceipt.test.ts.
 */

import { sumRupees, toPaise } from './money';

const STORE_NAME = 'FreshNLocal Co.';
const STORE_PHONE = '+91 9106070032';

const FINISHED = new Set(['delivered', 'takeaway']);

export const escapeHtml = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Always two decimals on a receipt: 72.00, 1013.50. */
const rupees = (amount: unknown): string => `&#8377;${(toPaise(amount) / 100).toFixed(2)}`;

export type ReceiptLine = { name: string; quantity: number; unit: string; price: number; amount: number };

/** Order lines in either stored shape: { product, quantity } or flattened. */
export function receiptLines(order: any): ReceiptLine[] {
  const items = Array.isArray(order?.items) ? order.items : [];
  return items.map((it: any) => {
    const product = it?.product || it || {};
    const quantity = Number(it?.quantity) || 1;
    const raw = it?.price ?? product.price;
    const price = Number(raw) || 0;
    return {
      name: String(product.name || it?.name || 'Item'),
      quantity,
      unit: String(product.unit || it?.unit || ''),
      price,
      amount: toPaise(price * quantity) / 100,
    };
  });
}

/**
 * A receipt is offered only once the order is complete and priced. A B2B
 * order still waiting for its rates has no total to print.
 */
export function receiptAvailable(order: any): boolean {
  if (!order || !FINISHED.has(String(order.status))) return false;
  return Number(order.totalAmount) > 0;
}

export function renderReceiptHtml(order: any): string {
  const orderNumber = order.orderNumber || `#FNL-${String(order.id || '').slice(0, 8).toUpperCase()}`;
  const lines = receiptLines(order);
  const subtotal = sumRupees(lines.map(l => l.amount));
  const total = toPaise(order.totalAmount) / 100;
  // The saved total is what the customer paid. Whatever separates it from the
  // sum of the lines (discount, points, delivery) is shown as one line rather
  // than guessed apart.
  const adjustment = (toPaise(total) - toPaise(subtotal)) / 100;
  const isPickup = String(order.shippingDetails?.address || '').includes('Store Pickup');
  const date = (ms: unknown) => (ms ? new Date(Number(ms)).toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }) : '');

  const rows = lines.map((l, i) => `
        <tr>
          <td class="num">${i + 1}</td>
          <td>${escapeHtml(l.name)}</td>
          <td class="num">${escapeHtml(l.quantity)}${l.unit ? ` &times; ${escapeHtml(l.unit)}` : ''}</td>
          <td class="num">${rupees(l.price)}</td>
          <td class="num">${rupees(l.amount)}</td>
        </tr>`).join('');

  return `
    <main class="receipt">
      <header>
        <h1>${escapeHtml(STORE_NAME)}</h1>
        <p>${escapeHtml(STORE_PHONE)}</p>
        <h2>Order Receipt</h2>
      </header>

      <section class="meta">
        <div><span>Order no.</span><strong>${escapeHtml(orderNumber)}</strong></div>
        <div><span>Placed</span><strong>${escapeHtml(date(order.createdAt))}</strong></div>
        <div><span>${isPickup ? 'Picked up' : 'Delivered'}</span><strong>${escapeHtml(date(order.updatedAt || order.createdAt))}</strong></div>
        ${order.paymentMethod ? `<div><span>Payment</span><strong>${escapeHtml(order.paymentMethod)}</strong></div>` : ''}
      </section>

      <section class="party">
        <div>
          <span>Customer</span>
          <strong>${escapeHtml(order.shippingDetails?.name || 'Customer')}</strong>
          <p>${escapeHtml(order.shippingDetails?.phone || '')}</p>
        </div>
        <div>
          <span>${isPickup ? 'Pickup from' : 'Delivered to'}</span>
          <p>${escapeHtml(order.shippingDetails?.address || '')}</p>
        </div>
      </section>

      <table>
        <thead>
          <tr><th class="num">#</th><th>Item</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Amount</th></tr>
        </thead>
        <tbody>${rows}
        </tbody>
      </table>

      <section class="totals">
        <div><span>Subtotal</span><span>${rupees(subtotal)}</span></div>
        ${adjustment !== 0 ? `<div><span>Discounts and charges</span><span>${adjustment < 0 ? '&minus;' : '+'}${rupees(Math.abs(adjustment))}</span></div>` : ''}
        <div class="grand"><span>Total paid</span><span>${rupees(total)}</span></div>
      </section>

      <footer>
        <p>Thank you for shopping with ${escapeHtml(STORE_NAME)}</p>
        <p class="small">This is a receipt for your order, not a tax invoice.</p>
      </footer>
    </main>`;
}

export const RECEIPT_STYLES = `
  @page { size: A5; margin: 12mm; }
  body { font-family: -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 11pt; line-height: 1.4; }
  .receipt { max-width: 130mm; margin: 0 auto; }
  header { text-align: center; padding-bottom: 8pt; border-bottom: 1.5pt solid #000; }
  h1 { font-size: 17pt; letter-spacing: 0.5pt; }
  h2 { font-size: 11pt; margin-top: 6pt; text-transform: uppercase; letter-spacing: 1.5pt; }
  section { padding: 8pt 0; border-bottom: 0.5pt solid #999; }
  .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 4pt 12pt; }
  .meta div, .party div { display: flex; flex-direction: column; }
  .party { display: grid; grid-template-columns: 1fr 1fr; gap: 12pt; }
  span { font-size: 8pt; text-transform: uppercase; letter-spacing: 0.8pt; color: #444; }
  table { width: 100%; border-collapse: collapse; margin-top: 8pt; }
  th { font-size: 8pt; text-transform: uppercase; letter-spacing: 0.8pt; text-align: left; border-bottom: 1pt solid #000; padding: 4pt 3pt; }
  td { padding: 5pt 3pt; border-bottom: 0.5pt solid #ccc; vertical-align: top; }
  .num { text-align: right; white-space: nowrap; }
  th.num:first-child, td.num:first-child { text-align: left; width: 18pt; }
  .totals { border-bottom: 0; }
  .totals div { display: flex; justify-content: space-between; padding: 2pt 3pt; }
  .totals span { font-size: 10pt; text-transform: none; letter-spacing: 0; color: #000; }
  .totals .grand { border-top: 1.5pt solid #000; margin-top: 4pt; padding-top: 6pt; }
  .totals .grand span { font-size: 13pt; font-weight: 700; }
  footer { text-align: center; margin-top: 14pt; }
  .small { font-size: 8pt; color: #444; margin-top: 3pt; }
`;

/**
 * Opens the receipt in the print dialog (Save as PDF to download). The print
 * helper is loaded only on the click, so the Orders page does not carry the
 * label and packing-slip code for every visitor.
 */
export async function downloadReceipt(order: any): Promise<void> {
  const { dispatchDirectPrint } = await import('./thermalPrinter');
  const orderNumber = order.orderNumber || order.id;
  dispatchDirectPrint(renderReceiptHtml(order), RECEIPT_STYLES, `Receipt ${escapeHtml(orderNumber)}`);
}
