// @ts-check

/**
 * Computes deterministic exponential backoff delay in milliseconds for a 1-based attempt number.
 * @param {number} attempt
 * @param {import('./types.d.ts').BackoffOptions} options
 * @returns {number}
 */
export function computeBackoffMs(attempt, options) {
  if (attempt < 1) throw new Error('attempt must be >= 1');
  const raw = options.baseDelayMs * Math.pow(options.factor, attempt);
  return Math.round(raw);
}
