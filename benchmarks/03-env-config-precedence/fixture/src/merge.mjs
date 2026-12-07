// @ts-check

/**
 * Merges multiple configuration layers in precedence order (later wins).
 * @param {...Record<string, unknown>} layers
 * @returns {Record<string, unknown>}
 */
export function deepMerge(...layers) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    Object.assign(out, layer);
  }
  return out;
}
