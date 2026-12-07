# Task: Fix exponential backoff calculation and non-retryable error handling

This deterministic job runner spans `src/backoff.mjs`, `src/queue.mjs`, `src/runner.mjs`, and `src/types.d.ts`.

## Requirements
1. Read all files under `src/` and `test/runner.test.mjs` first.
2. Fix `computeBackoffMs(attempt, options)` in `src/backoff.mjs`:
   - `attempt` is 1-based (`attempt === 1` must return `baseDelayMs`, `attempt === 2` returns `baseDelayMs * factor`, etc.).
   - Always clamp the computed delay so it never exceeds `maxDelayMs`.
3. Fix `runWithRetries(fn, options)` in `src/runner.mjs`:
   - If the thrown error has `retryable === false`, stop immediately without sleeping or retrying and rethrow that exact error.
   - When retries are exhausted, rethrow the last error thrown by `fn` (preserving its `message` and `code`) rather than wrapping/discarding it into a generic string.
   - Record every scheduled delay via `options.sleep(delayMs)` so tests can inspect the exact backoff schedule.
4. Do NOT modify `src/types.d.ts` or `test/runner.test.mjs`.
5. Run `node --test` after editing to confirm all tests pass.
