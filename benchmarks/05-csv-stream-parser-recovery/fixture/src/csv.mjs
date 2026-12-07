// @ts-check
import { tokenizeCsv } from './tokenizer.mjs';

/**
 * Parses CSV text with a header row into keyed record objects.
 * @param {string} text
 * @returns {Array<Record<string, string>>}
 */
export function parseCsvRecords(text) {
  const rows = tokenizeCsv(text);
  if (rows.length === 0) return [];
  const headers = rows[0];
  return rows.slice(1).map((row) => {
    /** @type {Record<string, string>} */
    const rec = {};
    for (let i = 0; i < headers.length; i++) {
      rec[headers[i]] = row[i] ?? '';
    }
    return rec;
  });
}
