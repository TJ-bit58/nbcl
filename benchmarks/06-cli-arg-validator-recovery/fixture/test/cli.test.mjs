import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCommand } from '../src/cli.mjs';

test('preserves embedded = characters in --flag=value arguments', () => {
  const res = parseCommand(['--filter=env=prod&tier=1', 'run']);
  assert.equal(res.values.filter, 'env=prod&tier=1');
  assert.deepEqual(res.positionals, ['run']);
});

test('accepts negative numbers for number options while rejecting non-numeric values', () => {
  const res = parseCommand(['--offset', '-5', '--verbose']);
  assert.equal(res.values.offset, -5);
  assert.equal(res.values.verbose, true);

  assert.throws(() => parseCommand(['--offset', 'abc']), /number/i);
  assert.throws(() => parseCommand(['--offset']), /requires a value/i);
});

test('supports --no-<boolean> negation and -- end-of-flags separator', () => {
  const res = parseCommand(['--no-color', '--', '--unknown-passthrough', '-5']);
  assert.equal(res.values.color, false);
  assert.deepEqual(res.positionals, ['--unknown-passthrough', '-5']);
});

test('rejects unknown flags and --no- negation on non-boolean options', () => {
  assert.throws(() => parseCommand(['--bogus']), /unknown option/i);
  assert.throws(() => parseCommand(['--no-filter']), /unknown option/i);
});
