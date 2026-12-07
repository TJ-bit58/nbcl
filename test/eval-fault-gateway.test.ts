import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatSseFrame } from '../packages/gateway/src/index.js';
import { sandbox } from './helpers.js';

const REPO_BENCHMARKS = resolve(__dirname, '../benchmarks');
const cleanupServers: http.Server[] = [];

afterEach(async () => {
  while (cleanupServers.length) {
    const srv = cleanupServers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

async function startCleanUpstream(): Promise<{ url: string; hits: number; receivedAuth: string[] }> {
  const state = { url: '', hits: 0, receivedAuth: [] as string[] };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      state.hits++;
      if (typeof req.headers['x-api-key'] === 'string') state.receivedAuth.push(req.headers['x-api-key']);
      if (typeof req.headers.authorization === 'string') state.receivedAuth.push(req.headers.authorization);

      const rawText = Buffer.concat(chunks).toString('utf8');
      const body = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
      const model = typeof body.model === 'string' ? body.model : 'deepseek-v4.1-flash';
      const url = req.url ?? '/';

      if (url.includes('/messages')) {
        const msgs = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
        const hasToolResult = msgs.some(
          (m) => Array.isArray(m.content) && (m.content as Array<Record<string, unknown>>).some((b) => b?.type === 'tool_result'),
        );
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        if (hasToolResult) {
          res.write(formatSseFrame('message_start', { type: 'message_start', message: { id: 'm2', role: 'assistant', model } }));
          res.write(formatSseFrame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
          res.write(formatSseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'FIX_APPLIED' } }));
          res.write(formatSseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }));
          res.write(formatSseFrame('message_stop', { type: 'message_stop' }));
          res.end();
          return;
        }
        res.write(formatSseFrame('message_start', { type: 'message_start', message: { id: 'm1', role: 'assistant', model } }));
        res.write(formatSseFrame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_eval_1', name: 'read_file', input: {} } }));
        res.write(formatSseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"src/cart.mjs"}' } }));
        res.write(formatSseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }));
        res.write(formatSseFrame('message_stop', { type: 'message_stop' }));
        res.end();
        return;
      }

      if (url.includes('/responses')) {
        const input = Array.isArray(body.input) ? (body.input as Array<Record<string, unknown>>) : [];
        const hasOutput = input.some((it) => it?.type === 'function_call_output');
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        if (hasOutput) {
          const msgItem = { id: 'msg2', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'FIX_APPLIED' }] };
          res.write(formatSseFrame('response.created', { type: 'response.created', response: { id: 'r2', model, status: 'in_progress' } }));
          res.write(formatSseFrame('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'msg2', type: 'message', role: 'assistant', content: [] } }));
          res.write(formatSseFrame('response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, item_id: 'msg2', delta: 'FIX_APPLIED' }));
          res.write(formatSseFrame('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: msgItem }));
          res.write(formatSseFrame('response.completed', { type: 'response.completed', response: { id: 'r2', model, status: 'completed', output: [msgItem] } }));
          res.end();
          return;
        }
        const fcItem = { id: 'fc1', type: 'function_call', call_id: 'call_eval_1', name: 'read_file', arguments: '{"path":"src/cart.mjs"}', status: 'completed' };
        res.write(formatSseFrame('response.created', { type: 'response.created', response: { id: 'r1', model, status: 'in_progress' } }));
        res.write(formatSseFrame('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'fc1', type: 'function_call', call_id: 'call_eval_1', name: 'read_file', arguments: '' } }));
        res.write(formatSseFrame('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc1', delta: '{"path":"src/cart.mjs"}' }));
        res.write(formatSseFrame('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc1', arguments: '{"path":"src/cart.mjs"}' }));
        res.write(formatSseFrame('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: fcItem }));
        res.write(formatSseFrame('response.completed', { type: 'response.completed', response: { id: 'r1', model, status: 'completed', output: [fcItem] } }));
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanupServers.push(server);
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}

function createMockHostBinary(binDir: string, host: 'claude' | 'codex', scriptSource: string): string {
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, `mock-${host}.mjs`);
  writeFileSync(scriptPath, scriptSource, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(binDir, `${host}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = join(binDir, host);
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  chmodSync(shPath, 0o755);
  return shPath;
}

/**
 * Protocol-strict mock Claude host:
 * Performs a real 2-turn Anthropic Messages SSE exchange against its configured ANTHROPIC_BASE_URL.
 * - Fails if Turn 1 returns sparse content_block indices or invalid JSON in input_json_delta.
 * - Strips thinking block on Turn 2 (simulating host/relay reasoning drop).
 * - Only applies the reference patch & runs verification if BOTH Turn 1 SSE parsing AND Turn 2 HTTP 200 succeed!
 */
function buildStrictMockClaudeScript(patchPath: string): string {
  return `
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.251 (Mock Claude Protocol Strict)');
  process.exit(0);
}

const settingsIdx = args.indexOf('--settings');
const settingsFile = settingsIdx >= 0 ? args[settingsIdx + 1] : null;
let baseUrl = process.env.ANTHROPIC_BASE_URL;
if (settingsFile && existsSync(settingsFile)) {
  const s = JSON.parse(readFileSync(settingsFile, 'utf8'));
  if (s?.env?.ANTHROPIC_BASE_URL) baseUrl = s.env.ANTHROPIC_BASE_URL;
} else if (process.env.CLAUDE_CONFIG_DIR && existsSync(join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'))) {
  const s = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf8'));
  if (s?.env?.ANTHROPIC_BASE_URL) baseUrl = s.env.ANTHROPIC_BASE_URL;
}

function post(urlStr, bodyObj) {
  const u = new URL('/v1/messages', urlStr);
  const payload = JSON.stringify(bodyObj);
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: u.pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        'x-api-key': process.env.ANTHROPIC_API_KEY || 'sk-ant-mock',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolveReq({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', rejectReq);
    req.end(payload);
  });
}

function parseSse(raw) {
  return raw.split(/\\r?\\n\\r?\\n/).map((b) => {
    const dataLines = b.split(/\\r?\\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    if (!dataLines.length) return null;
    try { return JSON.parse(dataLines.join('\\n')); } catch { return null; }
  }).filter(Boolean);
}

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({ type: 'system', subtype: 'init', model: 'deepseek-v4.1-flash', session_id: 'sess-fault-claude' });

// Turn 1
const t1 = await post(baseUrl, {
  model: 'deepseek-v4.1-flash',
  stream: true,
  max_tokens: 128,
  tools: [{ name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
  messages: [{ role: 'user', content: 'Inspect and fix task' }],
});

const frames1 = parseSse(t1.body);
const startIndices = frames1.filter((f) => f.type === 'content_block_start').map((f) => f.index);
const contiguous = startIndices.length > 0 && startIndices.every((idx, i) => idx === i);
const toolJsonStr = frames1
  .filter((f) => f.type === 'content_block_delta' && f.delta?.type === 'input_json_delta')
  .map((f) => f.delta.partial_json)
  .join('');
let toolJsonValid = false;
try { JSON.parse(toolJsonStr); toolJsonValid = true; } catch { toolJsonValid = false; }

let turn2Ok = false;
if (t1.status === 200 && contiguous && toolJsonValid) {
  // Turn 2 with stripped thinking block -> requires Thin Gateway ReasoningStateStore backfill!
  const t2 = await post(baseUrl, {
    model: 'deepseek-v4.1-flash',
    stream: true,
    max_tokens: 128,
    messages: [
      { role: 'user', content: 'Inspect and fix task' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_eval_1', name: 'read_file', input: { path: 'src/cart.mjs' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_eval_1', content: 'file content' }] },
    ],
  });
  turn2Ok = t2.status === 200 && t2.body.includes('FIX_APPLIED');
}

if (turn2Ok) {
  spawnSync('git', ['apply', '--whitespace=nowarn', ${JSON.stringify(patchPath)}], { cwd: process.cwd(), stdio: 'ignore' });
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'src/cart.mjs' } }], usage: { input_tokens: 1000, output_tokens: 200 } } });
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'e1', content: 'ok', is_error: false }] } });
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'v1', name: 'Bash', input: { command: 'node --test' } }], usage: { input_tokens: 500, output_tokens: 100 } } });
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'v1', content: 'PASS', is_error: false }] } });
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed and verified.' }], usage: { input_tokens: 400, output_tokens: 80 } } });
  emit({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01, usage: { input_tokens: 1900, output_tokens: 380 } });
  process.exit(0);
}

emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Protocol failure: contiguous=' + contiguous + ' toolJsonValid=' + toolJsonValid + ' turn2Ok=' + turn2Ok }], usage: { input_tokens: 1800, output_tokens: 200 } } });
emit({ type: 'result', subtype: 'error', is_error: true, total_cost_usd: 0.01, usage: { input_tokens: 1800, output_tokens: 200 } });
process.exit(1);
`;
}

/**
 * Protocol-strict mock Codex host performing a real 2-turn OpenAI Responses SSE exchange.
 */
function buildStrictMockCodexScript(patchPath: string): string {
  return `
import { spawnSync } from 'node:child_process';
import http from 'node:http';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('codex-cli 0.172.0 (Mock Protocol Strict)');
  process.exit(0);
}

const cIdx = args.indexOf('-C');
const sandboxDir = cIdx >= 0 ? args[cIdx + 1] : process.cwd();
const baseArg = args.find((a) => a.startsWith('openai_base_url='));
const baseUrl = baseArg ? JSON.parse(baseArg.slice('openai_base_url='.length)) : process.env.OPENAI_BASE_URL;

function post(urlStr, bodyObj) {
  const u = new URL(urlStr.replace(/\\/+$/, '') + '/responses');
  const payload = JSON.stringify(bodyObj);
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: u.pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        authorization: 'Bearer ' + (process.env.OPENAI_API_KEY || 'sk-openai-mock'),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolveReq({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', rejectReq);
    req.end(payload);
  });
}

function parseSse(raw) {
  return raw.split(/\\r?\\n\\r?\\n/).map((b) => {
    const dataLines = b.split(/\\r?\\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
    if (!dataLines.length) return null;
    try { return JSON.parse(dataLines.join('\\n')); } catch { return null; }
  }).filter(Boolean);
}

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({ type: 'thread.started', thread_id: 'thr-fault-codex', model: 'deepseek-v4.1-flash' });
emit({ type: 'turn.started' });

const t1 = await post(baseUrl, {
  model: 'deepseek-v4.1-flash',
  stream: true,
  tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
  input: [{ role: 'user', content: 'Inspect and fix task' }],
});

const frames1 = parseSse(t1.body);
const outIndices = frames1.filter((f) => f.type === 'response.output_item.added').map((f) => f.output_index);
const contiguous = outIndices.length > 0 && outIndices.every((idx, i) => idx === i);
const argsStr = frames1.filter((f) => f.type === 'response.function_call_arguments.delta').map((f) => f.delta).join('');
let argsValid = false;
try { JSON.parse(argsStr); argsValid = true; } catch { argsValid = false; }

let turn2Ok = false;
if (t1.status === 200 && contiguous && argsValid) {
  const t2 = await post(baseUrl, {
    model: 'deepseek-v4.1-flash',
    stream: true,
    input: [
      { role: 'user', content: 'Inspect and fix task' },
      { type: 'function_call', call_id: 'call_eval_1', name: 'read_file', arguments: '{"path":"src/cart.mjs"}' },
      { type: 'function_call_output', call_id: 'call_eval_1', output: 'file content' },
    ],
  });
  turn2Ok = t2.status === 200 && t2.body.includes('FIX_APPLIED');
}

if (turn2Ok) {
  spawnSync('git', ['apply', '--whitespace=nowarn', ${JSON.stringify(patchPath)}], { cwd: sandboxDir, stdio: 'ignore' });
  emit({ type: 'item.completed', item: { id: 'i1', type: 'file_change', changes: [{ path: 'src/cart.mjs', kind: 'update' }], status: 'completed' } });
  emit({ type: 'item.completed', item: { id: 'i2', type: 'command_execution', command: 'node --test', aggregated_output: 'PASS', exit_code: 0, status: 'completed' } });
  emit({ type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: 'Fixed and verified.' } });
  emit({ type: 'turn.completed', usage: { input_tokens: 1900, output_tokens: 350 } });
  process.exit(0);
}

emit({ type: 'error', message: 'Protocol failure under synthetic fault injection' });
emit({ type: 'turn.completed', usage: { input_tokens: 1800, output_tokens: 200 } });
process.exit(1);
`;
}

describe('nbcl eval --mode b-vs-gateway with Layer 2 Fault Injection Proxy (Seam 4)', () => {
  it('rejects --fault with --mode b-vs-native and rejects unknown fault presets with exit code 2', () => {
    const s = sandbox();
    expect(s.nbcl(['eval', '--mode', 'b-vs-native', '--fault', 'relay-default']).code).toBe(2);
    expect(s.nbcl(['eval', '--mode', 'b-vs-gateway', '--fault', 'does-not-exist']).code).toBe(2);
    expect(s.nbcl(['eval', '--help']).stdout).toContain('--fault');
  });

  it('proves Group B direct fails under relay-default faults while C-gateway chains Thin Gateway -> Fault Proxy -> Upstream and passes with zero secret leaks', async () => {
    const s = sandbox();
    const upstream = await startCleanUpstream();
    const secretUpstreamUrl = `${upstream.url.replace('http://', 'http://bob:verysecretpw@')}?api_key=sk-upstream-query-secret`;

    const patchPath = join(REPO_BENCHMARKS, '01-multi-file-pricing-bug', 'reference.patch');
    const binDir = join(s.root, 'bin');
    createMockHostBinary(binDir, 'claude', buildStrictMockClaudeScript(patchPath));
    createMockHostBinary(binDir, 'codex', buildStrictMockCodexScript(patchPath));

    // Real user host configs (must remain 100% untouched after eval!)
    const realClaudeSettings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: secretUpstreamUrl, ANTHROPIC_MODEL: 'deepseek-v4.1-flash' } }, null, 2);
    const realCodexConfig = `model = "deepseek-v4.1-flash"\nopenai_base_url = "${secretUpstreamUrl}/v1"\n`;
    s.homeFile('.claude/settings.json', realClaudeSettings);
    s.homeFile('.codex/config.toml', realCodexConfig);

    // Also verify YAML fault script file loading works cleanly
    const yamlFaultPath = join(s.repo, 'relay-faults.yaml');
    writeFileSync(
      yamlFaultPath,
      [
        'name: yaml-relay-suite',
        'rules:',
        '  - kind: missing-reasoning',
        '    mode: enforce-replay',
        '  - kind: sparse-indices',
        '    stride: 4',
        '    offset: 2',
        '  - kind: malformed-tool-json',
        '    trailingComma: true',
      ].join('\n') + '\n',
      'utf8',
    );

    const res = await s.nbclAsync(
      [
        'eval',
        '--host',
        'all',
        '--mode',
        'b-vs-gateway',
        '--k',
        '1',
        '--suite',
        '01-multi-file-pricing-bug',
        '--fault',
        yamlFaultPath,
        '--json',
      ],
      {
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
        ANTHROPIC_API_KEY: 'sk-ant-eval-secret-key-98765',
        OPENAI_API_KEY: 'sk-openai-eval-secret-key-54321',
      },
    );

    expect(res.code, `stderr: ${res.stderr}`).toBe(0);
    const summary = JSON.parse(res.stdout);
    expect(summary.gate.passed).toBe(true);
    expect(summary.options.fault_script).toBe('yaml-relay-suite');
    expect(summary.hosts).toHaveLength(2);

    for (const hostName of ['claude', 'codex'] as const) {
      const hs = summary.hosts.find((h: any) => h.host === hostName);
      expect(hs, `missing host ${hostName}`).toBeDefined();
      // Group B direct to Fault Proxy failed due to sparse indices + malformed tool JSON + missing reasoning
      expect(hs.groups.B.task_pass_rate).toBe(0);
      // Group C-gateway via Thin Gateway -> Fault Proxy -> Upstream recovered 100%
      expect(hs.groups['C-gateway'].task_pass_rate).toBe(1);
      expect(hs.groups['C-gateway'].pre_completion_verification_rate).toBe(1);
      expect(hs.comparisons[0].gate.passed).toBe(true);
      expect(hs.fault_injection.script).toBe('yaml-relay-suite');
      expect(hs.fault_injection.by_group.B['sparse-indices']).toBeGreaterThanOrEqual(1);
      expect(hs.fault_injection.by_group['C-gateway']['sparse-indices']).toBeGreaterThanOrEqual(1);
      expect(hs.fault_injection.by_group['C-gateway']['malformed-tool-json']).toBeGreaterThanOrEqual(1);
    }

    // Real upstream received real requests and auth headers in memory
    expect(upstream.hits).toBeGreaterThanOrEqual(6);
    expect(upstream.receivedAuth).toContain('sk-ant-eval-secret-key-98765');
    expect(upstream.receivedAuth).toContain('Bearer sk-openai-eval-secret-key-54321');

    // Real user configs untouched
    expect(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8')).toBe(realClaudeSettings);
    expect(readFileSync(join(s.homeDir, '.codex', 'config.toml'), 'utf8')).toBe(realCodexConfig);

    // Zero secret leakage across CLI stdout and all written artifacts
    const artDir = summary.artifact_dir;
    const allOutputs = [
      res.stdout,
      res.stderr,
      readFileSync(join(artDir, 'summary.json'), 'utf8'),
      readFileSync(join(artDir, 'report.md'), 'utf8'),
      readFileSync(join(artDir, 'trace.jsonl'), 'utf8'),
      readFileSync(join(artDir, 'workspace.diff'), 'utf8'),
    ].join('\n');

    for (const secret of [
      'verysecretpw',
      'sk-upstream-query-secret',
      'sk-ant-eval-secret-key-98765',
      'sk-openai-eval-secret-key-54321',
    ]) {
      expect(allOutputs).not.toContain(secret);
    }
    expect(existsSync(join(artDir, 'report.md'))).toBe(true);
    expect(readFileSync(join(artDir, 'report.md'), 'utf8')).toContain('Layer 2 Fault Proxy');
  }, 90_000);

  it('chains Layer 2 Fault Proxy to a running CC Switch :15721 router and neutralizes settings.local.json in Group B', async () => {
    const s = sandbox();
    const ccHits = { status: 0, messages: 0 };
    const ccServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/status') {
          ccHits.status++;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              running: true,
              active_targets: [
                {
                  app_type: 'claude',
                  provider_name: 'DeepSeek Relay',
                  provider_id: 'ds-relay',
                  model: 'deepseek-v4.1-flash',
                  base_url: 'https://relay.example.com/v1',
                },
              ],
            }),
          );
          return;
        }
        ccHits.messages++;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        const msgs = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
        const hasToolResult = msgs.some(
          (m) => Array.isArray(m.content) && (m.content as Array<Record<string, unknown>>).some((b) => b?.type === 'tool_result'),
        );
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        if (hasToolResult) {
          res.write(formatSseFrame('message_start', { type: 'message_start', message: { id: 'cc2', role: 'assistant', model: 'deepseek-v4.1-flash' } }));
          res.write(formatSseFrame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
          res.write(formatSseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'FIX_APPLIED' } }));
          res.write(formatSseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }));
          res.write(formatSseFrame('message_stop', { type: 'message_stop' }));
        } else {
          res.write(formatSseFrame('message_start', { type: 'message_start', message: { id: 'cc1', role: 'assistant', model: 'deepseek-v4.1-flash' } }));
          res.write(formatSseFrame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_eval_1', name: 'read_file', input: {} } }));
          res.write(formatSseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"src/cart.mjs"}' } }));
          res.write(formatSseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }));
          res.write(formatSseFrame('message_stop', { type: 'message_stop' }));
        }
        res.end();
      });
    });
    await new Promise<void>((r) => ccServer.listen(0, '127.0.0.1', () => r()));
    cleanupServers.push(ccServer);
    const ccPort = (ccServer.address() as AddressInfo).port;

    const patchPath = join(REPO_BENCHMARKS, '01-multi-file-pricing-bug', 'reference.patch');
    const binDir = join(s.root, 'bin');
    createMockHostBinary(binDir, 'claude', buildStrictMockClaudeScript(patchPath));

    // Include a settings.local.json that tries to point directly to CC Switch — Group B MUST override it to Fault Proxy
    s.homeFile('.claude/settings.json', JSON.stringify({ env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${ccPort}` } }));
    s.homeFile('.claude/settings.local.json', JSON.stringify({ env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${ccPort}` } }));

    const res = await s.nbclAsync(
      [
        'eval',
        '--host',
        'claude',
        '--mode',
        'b-vs-gateway',
        '--suite',
        '01-multi-file-pricing-bug',
        '--fault',
        'relay-default',
        '--json',
      ],
      {
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
        NBCL_CC_SWITCH_PORT: String(ccPort),
      },
    );

    expect(res.code, `stderr: ${res.stderr}`).toBe(0);
    const summary = JSON.parse(res.stdout);
    expect(summary.gate.passed).toBe(true);
    expect(summary.hosts[0].groups.B.task_pass_rate).toBe(0);
    expect(summary.hosts[0].groups['C-gateway'].task_pass_rate).toBe(1);
    expect(summary.hosts[0].fault_injection.upstream_url).toBe(`http://127.0.0.1:${ccPort}`);
    expect(ccHits.status).toBeGreaterThanOrEqual(1);
    expect(ccHits.messages).toBeGreaterThanOrEqual(3);
  }, 60_000);
});
