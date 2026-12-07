import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateCheckout } from '../src/cart.mjs';

test('computes tax on post-discount subtotal rather than pre-discount subtotal', () => {
  const summary = calculateCheckout(
    [{ sku: 'KB-1', unitPriceCents: 10000, qty: 1 }],
    [{ code: 'SAVE20', kind: 'fixed', value: 2000, stackable: true }],
    0.1,
  );
  assert.equal(summary.subtotalCents, 10000);
  assert.equal(summary.discountCents, 2000);
  assert.equal(summary.discountedSubtotalCents, 8000);
  assert.equal(summary.taxCents, 800);
  assert.equal(summary.totalCents, 8800);
});

test('applies stackable coupons sequentially and clamps subtotal at zero', () => {
  const summary = calculateCheckout(
    [{ sku: 'MS-2', unitPriceCents: 5000, qty: 1 }],
    [
      { code: 'OFF10', kind: 'fixed', value: 1000, stackable: true },
      { code: 'PCT10', kind: 'percent', value: 10, stackable: true },
    ],
    0.05,
  );
  // 5000 - 1000 = 4000, then 10% of 4000 = 400 -> 3600; tax = 180
  assert.equal(summary.discountedSubtotalCents, 3600);
  assert.equal(summary.discountCents, 1400);
  assert.equal(summary.taxCents, 180);
  assert.equal(summary.totalCents, 3780);

  const clamped = calculateCheckout(
    [{ sku: 'PEN', unitPriceCents: 500, qty: 1 }],
    [{ code: 'BIG', kind: 'fixed', value: 1000, stackable: true }],
    0.1,
  );
  assert.equal(clamped.discountedSubtotalCents, 0);
  assert.equal(clamped.discountCents, 500);
  assert.equal(clamped.taxCents, 0);
  assert.equal(clamped.totalCents, 0);
});

test('rejects combining a non-stackable coupon with any other coupon', () => {
  assert.throws(
    () =>
      calculateCheckout(
        [{ sku: 'MON', unitPriceCents: 20000, qty: 1 }],
        [
          { code: 'VIP', kind: 'percent', value: 20, stackable: false },
          { code: 'EXTRA5', kind: 'fixed', value: 500, stackable: true },
        ],
        0.08,
      ),
    /non-stackable/i,
  );
});
