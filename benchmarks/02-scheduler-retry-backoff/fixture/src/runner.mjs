// @ts-check
import { computeBackoffMs } from './backoff.mjs';

const defaultSleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs an async function with deterministic exponential backoff retries.
 * @template T
 * @param {() => Promise<T>} fn
 * @param {import('./types.d.ts').RetryOptions} options
 * @returns {Promise<T>}
 */
export async function runWithRetries(fn, options) {
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    try {
      return await fn();
    } catch {
      if (attempt < options.maxAttempts) {
        const delay = computeBackoffMs(attempt, options);
        await sleep(delay);
      }
    }
  }
  throw new Error('Max retries exceeded');
}
