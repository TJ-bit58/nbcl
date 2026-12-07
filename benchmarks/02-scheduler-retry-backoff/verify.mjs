import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const res = spawnSync(process.execPath, ['--test'], {
  cwd: process.cwd(),
  encoding: 'utf8',
  windowsHide: true,
});
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
if (res.status !== 0) process.exit(res.status ?? 1);

const { computeBackoffMs } = await import(pathToFileURL(join(process.cwd(), 'src/backoff.mjs')).href);
const { runWithRetries } = await import(pathToFileURL(join(process.cwd(), 'src/runner.mjs')).href);

// Hidden checks: baseDelayMs > maxDelayMs clamp & non-Error throwable propagation
assert.equal(computeBackoffMs(1, { baseDelayMs: 500, factor: 3, maxDelayMs: 250 }), 250);
let count = 0;
const delays = [];
await assert.rejects(
  () =>
    runWithRetries(
      async () => {
        count++;
        if (count === 1) throw new Error('first');
        throw Object.assign(new Error('fatal-second'), { retryable: false });
      },
      { maxAttempts: 4, baseDelayMs: 25, factor: 2, maxDelayMs: 100, sleep: async (ms) => delays.push(ms) },
    ),
  /fatal-second/,
);
assert.equal(count, 2);
assert.deepEqual(delays, [25]);
console.log('VERIFY_OK: 02-scheduler-retry-backoff');
