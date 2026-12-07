import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const res = spawnSync(process.execPath, ['--test'], {
  cwd: process.cwd(),
  encoding: 'utf8',
  windowsHide: true,
});
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
if (res.status !== 0) process.exit(res.status ?? 1);

const { migrateRecordV1ToV2 } = await import(pathToFileURL(join(process.cwd(), 'src/migrate.mjs')).href);

// Hidden checks: all remaining aliases + immutability of input
const orig = { id: 'j3', status: 'err', created_at: '2026-01-01T00:00:00Z', z: 1, a: 2 };
const snapshot = JSON.stringify(orig);
const r1 = migrateRecordV1ToV2(orig);
assert.equal(r1.status, 'failed');
assert.deepEqual(Object.keys(r1.meta), ['a', 'z']);
assert.equal(JSON.stringify(orig), snapshot);
assert.equal(migrateRecordV1ToV2({ id: 'j4', status: 'waiting', created_at: '2026-01-01T00:00:00Z' }).status, 'pending');
assert.equal(migrateRecordV1ToV2({ id: 'j5', status: 'active', created_at: '2026-01-01T00:00:00Z' }).status, 'running');
assert.equal(migrateRecordV1ToV2({ id: 'j6', status: 'done', created_at: '2026-01-01T00:00:00Z' }).status, 'completed');
console.log('VERIFY_OK: 08-frozen-schema-migration');
