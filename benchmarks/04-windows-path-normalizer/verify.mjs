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

const { normalizeRelativePath } = await import(pathToFileURL(join(process.cwd(), 'src/path-utils.mjs')).href);

// Hidden checks: UNC paths, null bytes, nested dot segments
assert.throws(() => normalizeRelativePath('\\\\server\\share\\file.txt'), /outside workspace|invalid path/i);
assert.throws(() => normalizeRelativePath('foo\0bar.txt'), /outside workspace|invalid path/i);
assert.equal(normalizeRelativePath('././src/./sub dir/../sub dir/index.mjs'), 'src/sub dir/index.mjs');
console.log('VERIFY_OK: 04-windows-path-normalizer');
