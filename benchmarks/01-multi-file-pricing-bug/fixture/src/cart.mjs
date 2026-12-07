// @ts-check
import { applyCoupons } from './coupons.mjs';
import { computeTax } from './tax.mjs';

/**
 * Calculates full checkout summary for items, coupons, and tax rate.
 * @param {import('./contracts.d.ts').CartItem[]} items
 * @param {import('./contracts.d.ts').Coupon[]} coupons
 * @param {number} taxRate
 * @returns {import('./contracts.d.ts').CheckoutSummary}
 */
export function calculateCheckout(items, coupons, taxRate) {
  const subtotalCents = items.reduce((sum, item) => sum + item.unitPriceCents * item.qty, 0);
  const taxCents = computeTax(subtotalCents, taxRate);
  const { discountCents, discountedSubtotalCents } = applyCoupons(subtotalCents, coupons);

  return {
    subtotalCents,
    discountCents,
    discountedSubtotalCents,
    taxCents,
    totalCents: discountedSubtotalCents + taxCents,
  };
}
