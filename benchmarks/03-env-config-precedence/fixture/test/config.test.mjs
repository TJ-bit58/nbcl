import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/loader.mjs';
import { deepMerge } from '../src/merge.mjs';
import { parseEnvText } from '../src/parser.mjs';

test('parseEnvText preserves # inside quotes and strips trailing comments outside quotes', () => {
  const parsed = parseEnvText([
    '# full line comment',
    'APP_TAG="release#2026" # trailing comment',
    "SERVER_PREFIX='/api/#v2' # keep hash",
    'SERVER_HOST=127.0.0.1 # inline comment',
  ].join('\n'));
  assert.deepEqual(parsed, {
    APP_TAG: 'release#2026',
    SERVER_PREFIX: '/api/#v2',
    SERVER_HOST: '127.0.0.1',
  });
});

test('parseEnvText preserves explicit empty string overrides', () => {
  const parsed = parseEnvText('SERVER_PREFIX=""\nAPP_TAG=\n');
  assert.deepEqual(parsed, { SERVER_PREFIX: '', APP_TAG: '' });
});

test('deepMerge preserves nested sibling keys, replaces arrays, and ignores undefined', () => {
  const base = { server: { host: '127.0.0.1', port: 3000, prefix: '/v1' }, features: ['a', 'b'] };
  const merged = deepMerge(
    base,
    { server: { port: 8080, host: undefined }, features: ['c'] },
  );
  assert.deepEqual(merged, {
    server: { host: '127.0.0.1', port: 8080, prefix: '/v1' },
    features: ['c'],
  });
  // Must not mutate base
  assert.equal(base.server.port, 3000);
});

test('loadConfig combines all 4 layers without losing nested defaults', () => {
  const cfg = loadConfig({
    defaults: { server: { host: '127.0.0.1', port: 3000, prefix: '/api' }, features: ['core'], tag: 'dev' },
    user: { server: { port: 4000 } },
    project: { features: ['core', 'metrics'] },
    envText: 'SERVER_PREFIX=""\nAPP_TAG="v1#canary" # override\n',
  });
  assert.deepEqual(cfg, {
    server: { host: '127.0.0.1', port: 4000, prefix: '' },
    features: ['core', 'metrics'],
    tag: 'v1#canary',
  });
});
