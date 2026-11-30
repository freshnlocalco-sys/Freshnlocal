/**
 * Offline tests for src/lib/orderReceipt.ts: who is offered a receipt, what it
 * adds up to, and that customer-typed text cannot inject markup.
 *
 *   npx tsx --test orderReceipt.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { receiptAvailable, receiptLines, renderReceiptHtml } from './src/lib/orderReceipt';

const order = (over: Record<string, unknown> = {}) => ({
  id: 'abc12345xyz', orderNumber: 'FNL-000001', status: 'takeaway', totalAmount: 72,
  createdAt: Date.UTC(2026, 10, 30, 16, 50), updatedAt: Date.UTC(2026, 10, 30, 16, 51),
  items: [{ product: { name: 'Strawberry', price: 72, unit: '200 g' }, quantity: 1 }],
  shippingDetails: { name: 'Test Customer', phone: '0000000000', address: 'Shop address (Store Pickup)' },
  ...over,
});

test('a receipt is offered only for a completed, priced order', () => {
  assert.equal(receiptAvailable(order()), true);
  assert.equal(receiptAvailable(order({ status: 'delivered' })), true);
  for (const status of ['pending', 'confirmed', 'ready', 'shipped', 'cancelled'])
    assert.equal(receiptAvailable(order({ status })), false, status);
  assert.equal(receiptAvailable(order({ totalAmount: 0 })), false);
  assert.equal(receiptAvailable(null), false);
});

test('lines read both stored shapes and stay exact to the paisa', () => {
  const lines = receiptLines({ items: [
    { product: { name: 'A', price: 0.1 }, quantity: 3 },
    { name: 'B', price: 99.99, quantity: 2, unit: 'kg' },
  ] });
  assert.deepEqual(lines.map(l => l.amount), [0.3, 199.98]);
  assert.equal(lines[1].unit, 'kg');
});

test('the receipt shows the order, its lines and the saved total', () => {
  const html = renderReceiptHtml(order());
  assert.match(html, /FNL-000001/);
  assert.match(html, /Strawberry/);
  assert.match(html, /Total paid<\/span><span>&#8377;72\.00/);
  assert.match(html, /Picked up/);
  assert.doesNotMatch(html, /Discounts and charges/);
});

test('a total below the sum of the lines is shown as one adjustment', () => {
  const html = renderReceiptHtml(order({ totalAmount: 62, status: 'delivered', shippingDetails: { address: 'Home' } }));
  assert.match(html, /Discounts and charges<\/span><span>&minus;&#8377;10\.00/);
  assert.match(html, /Delivered to/);
});

test('customer-typed text is escaped', () => {
  const html = renderReceiptHtml(order({
    shippingDetails: { name: '<img src=x onerror=alert(1)>', address: '"><script>alert(1)</script>', phone: '1' },
    items: [{ product: { name: '<b>Tomato</b>', price: 10 }, quantity: 1 }],
  }));
  assert.doesNotMatch(html, /<script|<img|<b>/);
  assert.match(html, /&lt;script&gt;/);
});
