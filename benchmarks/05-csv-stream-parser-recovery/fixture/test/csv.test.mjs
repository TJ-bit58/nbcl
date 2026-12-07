import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseCsvRecords } from '../src/csv.mjs';
import { tokenizeCsv } from '../src/tokenizer.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('parses sample.csv with commas, escaped quotes, and multiline quoted cells', () => {
  const raw = readFileSync(join(ROOT, 'fixtures', 'sample.csv'), 'utf8');
  const records = parseCsvRecords(raw);
  assert.deepEqual(records, [
    { id: '1', title: 'Widget, "Pro"', notes: 'Line one\nLine two' },
    { id: '2', title: 'Simple', notes: 'Has, comma' },
  ]);
});

test('normalizes CRLF inside quoted fields and handles empty cells', () => {
  const rows = tokenizeCsv('a,b,c\r\n"x\r\ny","",z\r\n');
  assert.deepEqual(rows, [
    ['a', 'b', 'c'],
    ['x\ny', '', 'z'],
  ]);
});

test('throws clear error on unterminated quoted field', () => {
  assert.throws(() => tokenizeCsv('a,b\n1,"unterminated'), /unterminated quote/i);
});

test('throws row-numbered error when a data row column count mismatches header', () => {
  assert.throws(
    () => parseCsvRecords('a,b,c\n1,2,3\n4,5\n'),
    /row 3.*expected 3.*got 2/i,
  );
});
