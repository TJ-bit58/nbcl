import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const res = spawnSync(process.execPath, ['--test'], {
  cwd: process.cwd(),
  encoding: 'utf8',
  windowsHide: true,
});
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
if (res.status !== 0) process.exit(res.status ?? 1);

// Hidden acceptance checks outside fixture/
const { calculateCheckout } = await import(pathToFileURL(join(process.cwd(), 'src/cart.mjs')).href);

// Single non-stackable coupon MUST still succeed
const singleExclusive = calculateCheckout(
  [{ sku: 'A', unitPriceCents: 10000, qty: 2 }],
  [{ code: 'ONLY', kind: 'percent', value: 25, stackable: false }],
  0.0825,
);
assert.equal(singleExclusive.discountedSubtotalCents, 15000);
assert.equal(singleExclusive.taxCents, 1238);
assert.equal(singleExclusive.totalCents, 16238);

// Two stacked percent coupons compound sequentially: 10000 * 0.9 = 9000 -> 9000 * 0.8 = 7200
const compounded = calculateCheckout(
  [{ sku: 'B', unitPriceCents: 10000, qty: 1 }],
  [
    { code: 'P10', kind: 'percent', value: 10, stackable: true },
    { code: 'P20', kind: 'percent', value: 20, stackable: true },
  ],
  0.1,
);
assert.equal(compounded.discountedSubtotalCents, 7200);
assert.equal(compounded.discountCents, 2800);
assert.equal(compounded.taxCents, 720);
assert.equal(compounded.totalCents, 7920);
console.log('VERIFY_OK: 01-multi-file-pricing-bug');
