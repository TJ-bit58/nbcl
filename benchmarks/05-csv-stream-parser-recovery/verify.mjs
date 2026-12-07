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

const { parseCsvRecords } = await import(pathToFileURL(join(process.cwd(), 'src/csv.mjs')).href);

// Hidden checks: trailing empty cell (`1,2,`), doubled quotes only (`""""`), extra column mismatch
const recs = parseCsvRecords('k,v,note\n"a","""",""\n"b",2,\n');
assert.deepEqual(recs, [
  { k: 'a', v: '"', note: '' },
  { k: 'b', v: '2', note: '' },
]);
assert.throws(() => parseCsvRecords('k,v\n1,2,3\n'), /row 2/i);
console.log('VERIFY_OK: 05-csv-stream-parser-recovery');
