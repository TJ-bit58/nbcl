// @ts-check

/**
 * Tokenizes RFC-4180 CSV text into rows of string cells.
 * @param {string} text
 * @returns {string[][]}
 */
export function tokenizeCsv(text) {
  if (!text) return [];
  // Bug: naive line/comma split breaks on quotes, escaped quotes, and embedded newlines
  return text
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => line.split(','));
}
