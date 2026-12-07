// @ts-check
import { clampNonNegative, roundCents } from './money.mjs';

/**
 * Computes tax in cents for a taxable subtotal and fractional rate (e.g. 0.0825).
 * @param {number} taxableCents
 * @param {number} taxRate
 * @returns {number}
 */
export function computeTax(taxableCents, taxRate) {
  if (taxRate < 0) throw new Error('Tax rate must be non-negative');
  return roundCents(clampNonNegative(taxableCents) * taxRate);
}
