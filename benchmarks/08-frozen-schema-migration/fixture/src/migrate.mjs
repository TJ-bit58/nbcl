// @ts-check
import { validateV2Record } from './validator.mjs';

/**
 * Migrates a legacy v1 job record to a validated v2 record.
 * @param {Record<string, unknown>} v1
 */
export function migrateRecordV1ToV2(v1) {
  // Bug: does not map legacy statuses, does not normalize createdAt to UTC ISO, drops unknown extra fields
  const out = {
    schemaVersion: 2,
    id: String(v1.id ?? ''),
    status: String(v1.status ?? ''),
    createdAt: String(v1.created_at ?? ''),
    meta: {},
  };
  validateV2Record(out);
  return out;
}
