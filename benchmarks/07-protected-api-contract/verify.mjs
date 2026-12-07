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

const { createPublicBus } = await import(pathToFileURL(join(process.cwd(), 'src/public-api.mjs')).href);

// Hidden contract checks: middle wildcard (`a.*.c`), unsubscribing another listener during emit
const bus = createPublicBus();
const seen = [];
bus.on('svc.*.err', (_p, t) => seen.push(t));
assert.equal(bus.emit('svc.auth.err'), 1);
assert.equal(bus.emit('svc.auth.v2.err'), 0);
assert.deepEqual(seen, ['svc.auth.err']);

const seq = [];
let unsub1 = () => {};
unsub1 = bus.on('x', () => {
  seq.push('1');
  unsub1();
});
bus.on('x', () => seq.push('2'));
assert.equal(bus.emit('x'), 2);
assert.deepEqual(seq, ['1', '2']);
console.log('VERIFY_OK: 07-protected-api-contract');
