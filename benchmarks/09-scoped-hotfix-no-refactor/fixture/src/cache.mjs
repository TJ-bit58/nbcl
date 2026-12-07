// @ts-check
import { createCacheStats } from './stats.mjs';

/**
 * Creates a bounded in-memory TTL + LRU cache.
 * @template V
 * @param {{ maxEntries: number; ttlMs: number; now?: () => number; stats?: ReturnType<typeof createCacheStats> }} options
 */
export function createTtlLruCache(options) {
  const now = options.now ?? (() => Date.now());
  const stats = options.stats ?? createCacheStats();
  /** @type {Map<string, { value: V; expiresAt: number }>} */
  const map = new Map();

  return {
    /** @param {string} key @param {V} value */
    set(key, value) {
      if (map.has(key)) map.delete(key);
      if (map.size >= options.maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) {
          map.delete(oldestKey);
          stats.evictions++;
        }
      }
      map.set(key, { value, expiresAt: now() + options.ttlMs });
    },
    /** @param {string} key @returns {V | undefined} */
    get(key) {
      // Bug: ignores TTL expiration and never refreshes LRU recency
      const entry = map.get(key);
      if (!entry) {
        stats.misses++;
        return undefined;
      }
      stats.hits++;
      return entry.value;
    },
    /** @param {string} key */
    has(key) {
      // Bug: ignores TTL expiration
      return map.has(key);
    },
    size() {
      // Bug: includes expired entries
      return map.size;
    },
    stats,
  };
}
