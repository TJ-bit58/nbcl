// @ts-check

/**
 * Parses KEY=VALUE lines into a string map.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseEnvText(text) {
  /** @type {Record<string, string>} */
  const result = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const noComment = rawLine.split('#')[0].trim();
    if (!noComment) continue;
    const eq = noComment.indexOf('=');
    if (eq <= 0) continue;
    const key = noComment.slice(0, eq).trim();
    let val = noComment.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!val) continue;
    result[key] = val;
  }
  return result;
}
