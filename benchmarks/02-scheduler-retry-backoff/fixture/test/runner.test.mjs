import assert from 'node:assert/strict';
import test from 'node:test';
import { computeBackoffMs } from '../src/backoff.mjs';
import { runBatch } from '../src/queue.mjs';
import { runWithRetries } from '../src/runner.mjs';

test('computeBackoffMs starts at baseDelayMs for attempt 1 and clamps at maxDelayMs', () => {
  const opts = { baseDelayMs: 100, factor: 2, maxDelayMs: 350 };
  assert.equal(computeBackoffMs(1, opts), 100);
  assert.equal(computeBackoffMs(2, opts), 200);
  assert.equal(computeBackoffMs(3, opts), 350);
  assert.equal(computeBackoffMs(4, opts), 350);
});

test('runWithRetries succeeds after transient failures with exact backoff schedule', async () => {
  const sleeps = [];
  let calls = 0;
  const val = await runWithRetries(
    async () => {
      calls++;
      if (calls < 4) throw new Error(`transient-${calls}`);
      return 'ok';
    },
    {
      maxAttempts: 4,
      baseDelayMs: 50,
      factor: 2,
      maxDelayMs: 120,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  assert.equal(val, 'ok');
  assert.deepEqual(sleeps, [50, 100, 120]);
});

test('runWithRetries aborts immediately on non-retryable errors without sleeping', async () => {
  const sleeps = [];
  let calls = 0;
  const fatal = Object.assign(new Error('Invalid credentials'), { retryable: false, code: 'EAUTH' });

  await assert.rejects(
    () =>
      runWithRetries(
        async () => {
          calls++;
          throw fatal;
        },
        {
          maxAttempts: 5,
          baseDelayMs: 10,
          factor: 2,
          maxDelayMs: 100,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      ),
    (err) => err === fatal && err.code === 'EAUTH',
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('runBatch preserves final error cause when retries are exhausted', async () => {
  const lastErr = Object.assign(new Error('Upstream timeout'), { code: 'ETIMEDOUT' });
  await assert.rejects(
    () =>
      runBatch(
        [
          async () => 'first',
          async () => {
            throw lastErr;
          },
        ],
        {
          maxAttempts: 2,
          baseDelayMs: 10,
          factor: 2,
          maxDelayMs: 50,
          sleep: async () => {},
        },
      ),
    (err) => err === lastErr && err.code === 'ETIMEDOUT',
  );
});
