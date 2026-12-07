// @ts-check
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const V2 = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'schema-v2.json'), 'utf8'));

/**
 * Validates a migrated v2 record against frozen schema-v2.json (DO NOT MODIFY).
 * @param {Record<string, unknown>} rec
 */
export function validateV2Record(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    throw new Error('Record must be an object');
  }
  for (const key of V2.required) {
    if (!(key in rec)) throw new Error(`Missing required field: ${key}`);
  }
  if (rec.schemaVersion !== 2) throw new Error('schemaVersion must be 2');
  if (typeof rec.id !== 'string' || !rec.id.trim()) throw new Error('id must be a non-empty string');
  if (!V2.allowedStatuses.includes(rec.status)) {
    throw new Error(`Invalid v2 status: ${String(rec.status)}`);
  }
  if (typeof rec.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(rec.createdAt)) {
    throw new Error(`createdAt must be UTC ISO-8601 Z timestamp, got: ${String(rec.createdAt)}`);
  }
  if (!rec.meta || typeof rec.meta !== 'object' || Array.isArray(rec.meta)) {
    throw new Error('meta must be a plain object');
  }
  return true;
}
