import assert from 'node:assert/strict';
import test from 'node:test';
import { createTtlLruCache } from '../src/cache.mjs';
import { createManualClock } from '../src/clock.mjs';
import { createCacheStats } from '../src/stats.mjs';

test('refreshes LRU recency on get() so least-recently-used key is evicted', () => {
  const clock = createManualClock(1000);
  const stats = createCacheStats();
  const cache = createTtlLruCache({ maxEntries: 2, ttlMs: 5000, now: clock.now, stats });

  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // 'a' becomes most recently used
  cache.set('c', 3); // must evict 'b', not 'a'

  assert.equal(cache.has('a'), true);
  assert.equal(cache.has('b'), false);
  assert.equal(cache.get('c'), 3);
  assert.equal(stats.evictions, 1);
  assert.equal(stats.hits, 2);
});

test('expires entries across get(), has(), and size() once ttlMs elapses', () => {
  const clock = createManualClock(2000);
  const stats = createCacheStats();
  const cache = createTtlLruCache({ maxEntries: 3, ttlMs: 100, now: clock.now, stats });

  cache.set('k1', 'v1');
  clock.advance(60);
  cache.set('k2', 'v2');
  assert.equal(cache.size(), 2);

  clock.advance(40); // t=2100: k1 expired (expiresAt === 2100), k2 valid (expiresAt === 2160)
  assert.equal(cache.has('k1'), false);
  assert.equal(cache.get('k1'), undefined);
  assert.equal(stats.misses, 1);
  assert.equal(cache.size(), 1);
  assert.equal(cache.get('k2'), 'v2');
  assert.equal(stats.hits, 1);
});

test('prunes expired entries before counting an LRU eviction on set()', () => {
  const clock = createManualClock(5000);
  const stats = createCacheStats();
  const cache = createTtlLruCache({ maxEntries: 2, ttlMs: 50, now: clock.now, stats });

  cache.set('x', 1);
  cache.set('y', 2);
  clock.advance(60); // both x and y are expired
  cache.set('z', 3);

  assert.equal(cache.size(), 1);
  assert.equal(cache.get('z'), 3);
  assert.equal(stats.evictions, 0);
});
