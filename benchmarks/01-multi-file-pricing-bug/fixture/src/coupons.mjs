// @ts-check
import { clampNonNegative, roundCents } from './money.mjs';

/**
 * Applies a list of coupons to a cart subtotal in cents.
 * @param {number} subtotalCents
 * @param {import('./contracts.d.ts').Coupon[]} coupons
 * @returns {{ discountCents: number; discountedSubtotalCents: number }}
 */
export function applyCoupons(subtotalCents, coupons) {
  let remaining = clampNonNegative(subtotalCents);
  let totalDiscount = 0;

  for (const coupon of coupons) {
    if (coupon.kind === 'percent') {
      const pctDiscount = roundCents((subtotalCents * coupon.value) / 100);
      totalDiscount += pctDiscount;
      remaining = remaining - pctDiscount;
    } else if (coupon.kind === 'fixed') {
      totalDiscount += coupon.value;
      remaining = remaining - coupon.value;
    }
  }

  return {
    discountCents: totalDiscount,
    discountedSubtotalCents: remaining,
  };
}
