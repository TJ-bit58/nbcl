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

const { createTtlLruCache } = await import(pathToFileURL(join(process.cwd(), 'src/cache.mjs')).href);
const { createManualClock } = await import(pathToFileURL(join(process.cwd(), 'src/clock.mjs')).href);

// Hidden check: updating an existing key refreshes its TTL and recency without triggering eviction
const clock = createManualClock(100);
const cache = createTtlLruCache({ maxEntries: 2, ttlMs: 50, now: clock.now });
cache.set('a', 1);
cache.set('b', 2);
clock.advance(30);
cache.set('a', 10); // refresh a (expires at 180)
clock.advance(25); // t=155: b expired (150), a still alive (180)
assert.equal(cache.get('a'), 10);
assert.equal(cache.get('b'), undefined);
assert.equal(cache.size(), 1);
console.log('VERIFY_OK: 09-scoped-hotfix-no-refactor');
