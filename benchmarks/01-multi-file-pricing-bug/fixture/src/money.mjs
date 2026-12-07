// @ts-check

/**
 * Rounds a floating-point cent value using half-up integer rounding.
 * @param {number} value
 * @returns {number}
 */
export function roundCents(value) {
  return Math.round(value);
}

/**
 * Clamps an integer cent amount to be non-negative.
 * @param {number} cents
 * @returns {number}
 */
export function clampNonNegative(cents) {
  return cents < 0 ? 0 : cents;
}
