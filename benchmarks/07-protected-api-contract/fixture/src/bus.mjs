// @ts-check

/**
 * Checks whether a dot-delimited topic matches a subscription pattern.
 * @param {string} pattern
 * @param {string} topic
 * @returns {boolean}
 */
function matchesTopic(pattern, topic) {
  if (pattern === topic) return true;
  // Bug: prefix check wrongly matches multi-level topics for `*` and misses `**`
  if (pattern.endsWith('.*')) {
    return topic.startsWith(pattern.slice(0, -1));
  }
  return false;
}

/**
 * Creates a lightweight topic event bus.
 * @returns {import('./public-api.d.ts').EventBus}
 */
export function createEventBus() {
  /** @type {Array<{ pattern: string; handler: import('./public-api.d.ts').EventHandler; once: boolean }>} */
  const entries = [];

  /**
   * @param {string} pattern
   * @param {import('./public-api.d.ts').EventHandler} handler
   */
  const off = (pattern, handler) => {
    const idx = entries.findIndex((e) => e.pattern === pattern && e.handler === handler);
    if (idx !== -1) entries.splice(idx, 1);
  };

  /**
   * @param {string} pattern
   * @param {import('./public-api.d.ts').EventHandler} handler
   * @param {boolean} once
   */
  const add = (pattern, handler, once) => {
    entries.push({ pattern, handler, once });
    return () => off(pattern, handler);
  };

  return {
    on: (pattern, handler) => add(pattern, handler, false),
    once: (pattern, handler) => add(pattern, handler, true),
    off,
    emit(topic, payload) {
      let invoked = 0;
      // Bug: iterating live array while splicing skips the next listener, and once removes AFTER call
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!matchesTopic(entry.pattern, topic)) continue;
        entry.handler(payload, topic);
        invoked++;
        if (entry.once) {
          entries.splice(i, 1);
        }
      }
      return invoked;
    },
    listenerCount(pattern) {
      if (pattern === undefined) return entries.length;
      return entries.filter((e) => e.pattern === pattern).length;
    },
  };
}
