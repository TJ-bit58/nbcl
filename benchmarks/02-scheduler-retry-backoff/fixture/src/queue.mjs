// @ts-check
import { runWithRetries } from './runner.mjs';

/**
 * Executes a batch of jobs sequentially using the shared retry policy.
 * @template T
 * @param {Array<() => Promise<T>>} jobs
 * @param {import('./types.d.ts').RetryOptions} options
 * @returns {Promise<T[]>}
 */
export async function runBatch(jobs, options) {
  const results = [];
  for (const job of jobs) {
    results.push(await runWithRetries(job, options));
  }
  return results;
}
