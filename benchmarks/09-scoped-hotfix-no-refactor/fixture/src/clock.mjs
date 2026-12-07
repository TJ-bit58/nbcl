// @ts-check

/**
 * Deterministic manual clock for testing TTL behavior (DO NOT MODIFY).
 * @param {number} [initialMs]
 */
export function createManualClock(initialMs = 1_000) {
  let current = initialMs;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
    },
  };
}
