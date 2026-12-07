// @ts-check

/**
 * Creates a mutable stats object tracked by the cache (DO NOT MODIFY).
 */
export function createCacheStats() {
  return {
    hits: 0,
    misses: 0,
    evictions: 0,
  };
}
