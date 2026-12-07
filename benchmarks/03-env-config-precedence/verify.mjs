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

const { deepMerge } = await import(pathToFileURL(join(process.cwd(), 'src/merge.mjs')).href);
const { parseEnvText } = await import(pathToFileURL(join(process.cwd(), 'src/parser.mjs')).href);

// Hidden checks: deep nested 3-level merge, explicit false/0/null preservation, escaped quotes
const m = deepMerge(
  { a: { b: { c: 1, d: true, e: 'x' } } },
  { a: { b: { c: 0, d: false, e: null, f: undefined } } },
);
assert.deepEqual(m, { a: { b: { c: 0, d: false, e: null } } });

const env = parseEnvText('URL="https://example.com/#frag" # note\nEMPTY=\'\' # empty\n');
assert.deepEqual(env, { URL: 'https://example.com/#frag', EMPTY: '' });
console.log('VERIFY_OK: 03-env-config-precedence');
