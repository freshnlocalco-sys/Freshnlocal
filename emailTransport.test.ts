/**
 * Offline tests for the mail transport in emailTriggers.ts: a deployment must
 * never fall back to the Ethereal sandbox, which accepts mail and delivers none.
 *
 *   npx tsx --test emailTransport.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emailSandboxAllowed, sendOrderPlacedEmails, sendStatusUpdateEmailDirect } from './emailTriggers';

const ORDER = { orderNumber: 'FNL-000000', items: [], shippingDetails: { name: 'Test Customer', email: 'customer@example.com' } };

test('the sandbox is for local development only', () => {
  assert.equal(emailSandboxAllowed({}), true);
  assert.equal(emailSandboxAllowed({ NODE_ENV: 'development' }), true);
  assert.equal(emailSandboxAllowed({ NODE_ENV: 'production' }), false);
  assert.equal(emailSandboxAllowed({ VERCEL: '1' }), false);
  assert.equal(emailSandboxAllowed({ NODE_ENV: 'development', VERCEL: '1' }), false);
});

test('on a deployment with no SMTP, a new order is not recorded as emailed', async () => {
  const keep = { ...process.env };
  try {
    delete process.env.EMAIL_DRY_RUN; delete process.env.SMTP_HOST; delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
    process.env.NODE_ENV = 'production';
    const sent = await sendOrderPlacedEmails(ORDER, 'id-1');
    assert.deepEqual(sent, { customer: false, shop: false });
    await assert.rejects(() => sendStatusUpdateEmailDirect(ORDER, 'id-1', 'confirmed'), /SMTP is not configured/);
  } finally {
    process.env = keep;
  }
});
