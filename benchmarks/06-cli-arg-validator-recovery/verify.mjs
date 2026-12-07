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

const { parseCommand } = await import(pathToFileURL(join(process.cwd(), 'src/cli.mjs')).href);

// Hidden checks: negative float, --offset=-12.5, empty string after =, missing value before another flag
assert.equal(parseCommand(['--offset=-12.5']).values.offset, -12.5);
assert.equal(parseCommand(['--filter=a=b=c']).values.filter, 'a=b=c');
assert.throws(() => parseCommand(['--filter', '--verbose']), /requires a value/i);
console.log('VERIFY_OK: 06-cli-arg-validator-recovery');
