import assert from 'node:assert/strict';
import test from 'node:test';
import { migrateRecordV1ToV2 } from '../src/migrate.mjs';

test('maps legacy status aliases and normalizes timestamp to UTC Z', () => {
  const input = {
    id: '  job-42  ',
    status: 'in_progress',
    created_at: '2026-05-01T10:30:00+02:00',
    region: 'eu-west',
    retries: 2,
    meta: { owner: 'ops' },
  };
  const migrated = migrateRecordV1ToV2(input);
  assert.deepEqual(migrated, {
    schemaVersion: 2,
    id: 'job-42',
    status: 'running',
    createdAt: '2026-05-01T08:30:00.000Z',
    meta: { owner: 'ops', region: 'eu-west', retries: 2 },
  });
  assert.deepEqual(Object.keys(migrated), ['schemaVersion', 'id', 'status', 'createdAt', 'meta']);
  assert.deepEqual(Object.keys(migrated.meta), ['owner', 'region', 'retries']);
});

test('prefers explicit v1.meta keys over top-level extra keys and rejects unknown statuses', () => {
  const migrated = migrateRecordV1ToV2({
    id: 'job-99',
    status: 'ok',
    created_at: '2026-06-01T00:00:00Z',
    source: 'legacy',
    meta: { source: 'explicit', zeta: true, alpha: 1 },
  });
  assert.equal(migrated.status, 'completed');
  assert.deepEqual(migrated.meta, { alpha: 1, source: 'explicit', zeta: true });
  assert.deepEqual(Object.keys(migrated.meta), ['alpha', 'source', 'zeta']);

  assert.throws(
    () => migrateRecordV1ToV2({ id: 'bad', status: 'mystery', created_at: '2026-06-01T00:00:00Z' }),
    /status/i,
  );
  assert.throws(
    () => migrateRecordV1ToV2({ id: 'bad2', status: 'queued', created_at: 'not-a-date' }),
    /created_at|date|timestamp/i,
  );
});
