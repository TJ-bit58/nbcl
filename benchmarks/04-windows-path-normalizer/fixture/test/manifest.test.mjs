import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { resolveManifestEntries } from '../src/manifest.mjs';
import { normalizeRelativePath } from '../src/path-utils.mjs';

const ROOT = resolve(import.meta.dirname, '..');

test('normalizes Windows backslashes, duplicate slashes, and preserves spaces', () => {
  assert.equal(normalizeRelativePath('.\\fixtures\\\\nested dir\\app config.json'), 'fixtures/nested dir/app config.json');
  assert.equal(normalizeRelativePath('a/b/../c/file name.txt'), 'a/c/file name.txt');
});

test('rejects absolute paths, Windows drive paths, and parent directory traversal', () => {
  assert.throws(() => normalizeRelativePath('../secret.txt'), /outside workspace|invalid path/i);
  assert.throws(() => normalizeRelativePath('a/../../escape.txt'), /outside workspace|invalid path/i);
  assert.throws(() => normalizeRelativePath('/etc/passwd'), /outside workspace|invalid path/i);
  assert.throws(() => normalizeRelativePath('C:\\Users\\admin\\key.pem'), /outside workspace|invalid path/i);
});

test('resolves manifest entries with spaces and returns sorted results', () => {
  const entries = resolveManifestEntries(ROOT, 'fixtures\\nested dir\\app config.json');
  assert.deepEqual(entries, [
    { name: 'missing', relativePath: 'assets/icons/logo.svg', exists: false },
    { name: 'readme', relativePath: 'docs/getting started.txt', exists: true },
    { name: 'config', relativePath: 'fixtures/nested dir/app config.json', exists: true },
  ]);
});
