import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run as runCliMain } from '../packages/cli/src/main.js';
import { sandbox } from './helpers.js';

const HOOK_SHIM_BUNDLE = resolve(__dirname, '../packages/hook-runner/dist/nbcl-hook.mjs');

const cleanupServers: http.Server[] = [];
afterEach(async () => {
  while (cleanupServers.length) {
    const srv = cleanupServers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

async function startSimpleMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<{ port: number; url: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      handler(req, Buffer.concat(chunks).toString('utf8'), res);
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  cleanupServers.push(server);
  const { port } = server.address() as AddressInfo;
  return { port, url: `http://127.0.0.1:${port}`, server };
}

function probePortClosed(port: number): Promise<boolean> {
  return new Promise((resolveClosed) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/', method: 'GET', timeout: 500 }, (res) => {
      res.resume();
      resolveClosed(false);
    });
    req.on('error', () => resolveClosed(true));
    req.on('timeout', () => {
      req.destroy();
      resolveClosed(true);
    });
    req.end();
  });
}

/**
 * Installs a runnable mock host executable (`claude` or `codex`) into an isolated bin directory.
 * On Windows, creates a `.cmd` wrapper pointing to `node <script>.mjs` (mirroring real npm shims);
 * on POSIX, creates an executable shell wrapper.
 */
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

const INSPECT_HOST_SCRIPT = `
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const stdinData = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
const out = {
  args,
  stdin: stdinData,
  env: {
    NO_PROXY: process.env.NO_PROXY ?? null,
    no_proxy: process.env.no_proxy ?? null,
    NBCL_TASK: process.env.NBCL_TASK ?? null,
    NBCL_STRICT_BUDGET: process.env.NBCL_STRICT_BUDGET ?? null,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL ?? null,
  },
};
process.stdout.write(JSON.stringify(out));
if (process.env.MOCK_STDERR) process.stderr.write(process.env.MOCK_STDERR);
process.exit(Number(process.env.MOCK_EXIT_CODE ?? '0'));
`;

describe('nbcl run (Seam 1: CLI subprocess + mock host executables)', () => {
  describe('CLI surface, argument parsing, and --no-gateway mode', () => {
    it('lists run under Core commands in --help and supports nbcl run --help', () => {
      const s = sandbox();
      const rootHelp = s.nbcl(['--help']);
      expect(rootHelp.code).toBe(0);
      expect(rootHelp.stdout).toMatch(/Core commands:[\s\S]*^\s+run\s+/m);
      expect(rootHelp.stdout).not.toMatch(/^\s+run\s+.*\(planned\)/m);

      const runHelp = s.nbcl(['run', '--help']);
      expect(runHelp.code).toBe(0);
      expect(runHelp.stdout).toContain('nbcl run <claude|codex>');
      expect(runHelp.stdout).toContain('--gateway');
      expect(runHelp.stdout).toContain('--no-gateway');
      expect(runHelp.stdout).toContain('--task');
      expect(runHelp.stdout).toContain('--strict-budget');
    });

    it('rejects missing host, invalid host, conflicting flags, unknown task, and --show-secrets with exit 2', () => {
      const s = sandbox();
      expect(s.nbcl(['run']).code).toBe(2);
      expect(s.nbcl(['run', 'vim']).code).toBe(2);
      expect(s.nbcl(['run', 'claude', '--gateway', '--no-gateway']).code).toBe(2);
      expect(s.nbcl(['run', 'claude', '--task']).code).toBe(2);
      expect(s.nbcl(['run', 'claude', '--task', 'nonexistent-task']).code).toBe(2);
      expect(s.nbcl(['run', '--show-secrets', 'claude']).code).toBe(2);
      expect(s.nbcl(['run', 'claude', '--show-secrets']).code).toBe(2);
    });

    it('runs with --no-gateway without requiring upstream, merges NO_PROXY/no_proxy, passes through host args, stdio, and exit code', () => {
      const s = sandbox();
      const binDir = join(s.root, 'bin');
      createMockHostBinary(binDir, 'claude', INSPECT_HOST_SCRIPT);

      // 1. Explicit "--" separator + non-zero exit code + piped stdin/stderr + NO_PROXY merge
      const bin = resolve(__dirname, '../packages/cli/dist/bin.js');
      const r1 = spawnSync(
        process.execPath,
        [
          bin,
          'run',
          'claude',
          '--no-gateway',
          '--task',
          'review',
          '--strict-budget',
          '--',
          '-p',
          'hello world',
          '--help',
        ],
        {
          cwd: s.repo,
          input: 'piped-stdin-payload',
          encoding: 'utf8',
          env: {
            PATH: binDir,
            SystemRoot: process.env.SystemRoot ?? '',
            NBCL_HOME: s.home,
            HOME: s.homeDir,
            USERPROFILE: s.homeDir,
            NBCL_CC_SWITCH_PORT: '0',
            NO_PROXY: '*.corp.local,10.0.0.0/8',
            MOCK_STDERR: 'mock-host-warning\n',
            MOCK_EXIT_CODE: '42',
          },
        },
      );

      expect(r1.status).toBe(42);
      expect(r1.stderr).toContain('mock-host-warning');
      const parsed = JSON.parse(r1.stdout);
      expect(parsed.args).toEqual(['-p', 'hello world', '--help']);
      expect(parsed.stdin).toBe('piped-stdin-payload');
      expect(parsed.env.NBCL_TASK).toBe('review');
      expect(parsed.env.NBCL_STRICT_BUDGET).toBe('1');
      // NO_PROXY and no_proxy preserve existing entries and append 127.0.0.1,localhost without duplication
      for (const val of [parsed.env.NO_PROXY, parsed.env.no_proxy]) {
        expect(val).toBe('*.corp.local,10.0.0.0/8,127.0.0.1,localhost');
      }

      // 2. Unambiguous trailing host args without explicit "--" separator
      const r2 = s.nbcl(['run', 'claude', '--no-gateway', '-p', 'fix tests', '--model', 'deepseek-flash'], {
        PATH: binDir,
        NO_PROXY: 'localhost,internal.dev',
      });
      expect(r2.code).toBe(0);
      const parsed2 = JSON.parse(r2.stdout);
      expect(parsed2.args).toEqual(['-p', 'fix tests', '--model', 'deepseek-flash']);
      // Existing localhost kept once, 127.0.0.1 added once
      expect(parsed2.env.NO_PROXY).toBe('localhost,internal.dev,127.0.0.1');
    });

    it('propagates --task and --strict-budget intent through env vars into Hook Runner', () => {
      const s = sandbox();
      // Configure tight budget in project config so strict-budget visibly trims lower-priority rules
      s.projectFile('config.yaml', 'budget_tokens: 180\n');
      const binDir = join(s.root, 'bin');
      const hookInvokingHost = `
import { spawnSync } from 'node:child_process';
const res = spawnSync(process.execPath, [${JSON.stringify(HOOK_SHIM_BUNDLE)}, '--host', 'claude', '--event', 'SessionStart'], {
  input: JSON.stringify({ model: 'deepseek-v4-pro', session_id: 'run-task-intent-1' }),
  encoding: 'utf8',
  env: process.env,
});
process.stdout.write(res.stdout);
process.exit(res.status ?? 1);
`;
      createMockHostBinary(binDir, 'claude', hookInvokingHost);

      // With --task review (no strict budget): review-findings-first rule should be injected
      const rReview = s.nbcl(['run', 'claude', '--no-gateway', '--task', 'review'], { PATH: binDir });
      expect(rReview.code).toBe(0);
      const outReview = JSON.parse(rReview.stdout);
      const ctxReview: string = outReview.hookSpecificOutput?.additionalContext ?? '';
      expect(ctxReview).toContain('findings');

      // With --strict-budget and tight 180-token budget: lower-priority rules get trimmed compared to soft budget
      const rStrict = s.nbcl(['run', 'claude', '--no-gateway', '--task', 'review', '--strict-budget'], {
        PATH: binDir,
      });
      expect(rStrict.code).toBe(0);
      const outStrict = JSON.parse(rStrict.stdout);
      const ctxStrict: string = outStrict.hookSpecificOutput?.additionalContext ?? '';
      expect(ctxStrict.length).toBeGreaterThan(0);
      expect(ctxStrict.length).toBeLessThan(ctxReview.length);
    });
  });

  describe('Claude Code process-level ephemeral gateway launch', () => {
    const CLAUDE_GATEWAY_HOST_SCRIPT = `
import { readFileSync } from 'node:fs';
import http from 'node:http';

const args = process.argv.slice(2);
const settingsIdx = args.indexOf('--settings');
const settingsPath = settingsIdx >= 0 ? args[settingsIdx + 1] : null;
const settingsRaw = settingsPath ? readFileSync(settingsPath, 'utf8') : null;
const settingsJson = settingsRaw ? JSON.parse(settingsRaw) : null;
const baseUrl = settingsJson?.env?.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_BASE_URL;

const u = new URL('/v1/messages', baseUrl);
const payload = JSON.stringify({
  model: process.env.MOCK_REQ_MODEL ?? 'deepseek-v4-pro',
  messages: [{ role: 'user', content: 'ping through gateway' }],
});

const req = http.request(
  {
    hostname: u.hostname,
    port: Number(u.port),
    path: u.pathname,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
      'x-api-key': process.env.MOCK_AUTH_KEY ?? 'sk-ant-test-key-0000',
      'x-nbcl-trace': 'must-be-stripped',
    },
  },
  (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => {
      const respText = Buffer.concat(chunks).toString('utf8');
      process.stdout.write(
        JSON.stringify({
          args,
          settingsPath,
          settingsRaw,
          settingsJson,
          gatewayPort: Number(u.port),
          httpStatus: res.statusCode,
          httpBody: JSON.parse(respText),
          env: {
            NO_PROXY: process.env.NO_PROXY ?? null,
            no_proxy: process.env.no_proxy ?? null,
            CLAUDE_CODE_MAX_CONTEXT_TOKENS: process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ?? null,
            CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE ?? null,
            CLAUDE_CODE_MAX_OUTPUT_TOKENS: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS ?? null,
            CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT: process.env.CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT ?? null,
            CLAUDE_CODE_GATEWAY_HINT_HEADERS: process.env.CLAUDE_CODE_GATEWAY_HINT_HEADERS ?? null,
          },
        }),
      );
      process.exit(Number(process.env.MOCK_EXIT_CODE ?? '0'));
    });
  },
);
req.on('error', (err) => {
  process.stderr.write('mock-claude-http-error: ' + err.message);
  process.exit(99);
});
req.write(payload);
req.end();
`;

    it('launches Claude with temp --settings, routes via ephemeral 127.0.0.1:0 gateway to direct upstream, cleans up on exit, and leaves ~/.claude/settings.json untouched', async () => {
      const s = sandbox();
      const received: Array<{ path: string; headers: http.IncomingHttpHeaders; body: any }> = [];
      const directUpstream = await startSimpleMockServer((req, body, res) => {
        received.push({ path: req.url ?? '', headers: req.headers, body: JSON.parse(body || '{}') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_direct_1', via: 'direct-upstream' }));
      });

      const secret = 'sk-ant-direct-secret-999888';
      const originalClaudeSettings =
        JSON.stringify(
          {
            env: {
              ANTHROPIC_BASE_URL: directUpstream.url,
              ANTHROPIC_API_KEY: secret,
              ANTHROPIC_MODEL: 'deepseek-v4-pro',
              NO_PROXY: 'internal.corp',
            },
            permissions: { allow: ['Read'] },
          },
          null,
          2,
        ) + '\n';
      s.homeFile('.claude/settings.json', originalClaudeSettings);
      const settingsFile = join(s.homeDir, '.claude', 'settings.json');
      const beforeBytes = readFileSync(settingsFile);

      const binDir = join(s.root, 'bin');
      createMockHostBinary(binDir, 'claude', CLAUDE_GATEWAY_HOST_SCRIPT);

      const res = await s.nbclAsync(['run', 'claude', '--', '-p', 'hello'], {
        PATH: binDir,
        MOCK_AUTH_KEY: secret,
        NO_PROXY: '10.0.0.1',
      });

      expect(res.code).toBe(0);
      expect(res.stderr).toBe('');
      const report = JSON.parse(res.stdout);

      // 1. Routed through ephemeral gateway (distinct port from directUpstream), forwarded to directUpstream
      expect(report.gatewayPort).toBeGreaterThan(0);
      expect(report.gatewayPort).not.toBe(directUpstream.port);
      expect(report.httpStatus).toBe(200);
      expect(report.httpBody.via).toBe('direct-upstream');
      expect(received).toHaveLength(1);
      expect(received[0]!.path).toBe('/v1/messages');
      // Auth header passed through intact; internal x-nbcl-* stripped
      expect(received[0]!.headers['x-api-key']).toBe(secret);
      expect(received[0]!.headers['x-nbcl-trace']).toBeUndefined();

      // 2. Temp --settings contains gateway URL, window convergence vars, NO_PROXY, and ZERO secrets
      expect(report.settingsPath).toBeTruthy();
      expect(report.settingsRaw).not.toContain(secret);
      expect(report.settingsJson.env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${report.gatewayPort}`);
      expect(report.settingsJson.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1048576');
      expect(report.settingsJson.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('80');
      expect(report.settingsJson.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('128000');
      expect(report.settingsJson.env.CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT).toBe('0');
      expect(report.settingsJson.env.CLAUDE_CODE_GATEWAY_HINT_HEADERS).toBe('1');
      expect(report.settingsJson.env.NO_PROXY).toContain('10.0.0.1');
      expect(report.settingsJson.env.NO_PROXY).toContain('internal.corp');
      expect(report.settingsJson.env.NO_PROXY).toContain('127.0.0.1');
      expect(report.settingsJson.env.NO_PROXY).toContain('localhost');
      expect(report.args.slice(-2)).toEqual(['-p', 'hello']);

      // 3. Temp --settings file deleted and ephemeral gateway closed after exit
      expect(existsSync(report.settingsPath)).toBe(false);
      expect(await probePortClosed(report.gatewayPort)).toBe(true);

      // 4. Zero writes to ~/.claude/settings.json (byte-exact identical)
      expect(Buffer.compare(readFileSync(settingsFile), beforeBytes)).toBe(0);
    });

    it('prefers chaining to running CC Switch :15721 over direct fallback, converges custom Model Profile window, and cleans up on non-zero exit', async () => {
      const s = sandbox();
      let directHits = 0;
      const directUpstream = await startSimpleMockServer((_req, _body, res) => {
        directHits++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ via: 'direct' }));
      });

      const ccRequests: Array<{ path: string; auth?: string }> = [];
      const mockCcSwitch = await startSimpleMockServer((req, _body, res) => {
        if (req.method === 'GET' && req.url === '/status') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              running: true,
              active_targets: [
                {
                  app_type: 'claude',
                  provider_name: 'DeepSeek',
                  model: 'my-compact-model',
                  base_url: 'https://api.deepseek.com/anthropic',
                },
              ],
            }),
          );
          return;
        }
        ccRequests.push({ path: req.url ?? '', auth: String(req.headers['x-api-key'] ?? '') });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_cc_1', via: 'cc-switch' }));
      });

      s.userFile(
        'models/my-compact-model.yaml',
        [
          'id: my-compact-model',
          'family: deepseek',
          'context_window: 65536',
          'max_output_tokens: 8192',
          'capabilities: {}',
          '',
        ].join('\n'),
      );
      s.homeFile(
        '.claude/settings.json',
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: directUpstream.url } }, null, 2) + '\n',
      );

      const binDir = join(s.root, 'bin');
      createMockHostBinary(binDir, 'claude', CLAUDE_GATEWAY_HOST_SCRIPT);

      const res = await s.nbclAsync(['run', 'claude'], {
        PATH: binDir,
        NBCL_CC_SWITCH_PORT: String(mockCcSwitch.port),
        MOCK_AUTH_KEY: 'PROXY_MANAGED',
        MOCK_REQ_MODEL: 'my-compact-model',
        MOCK_EXIT_CODE: '17',
      });

      expect(res.code).toBe(17);
      const report = JSON.parse(res.stdout);
      // Chained to running CC Switch, NOT directUpstream
      expect(report.httpBody.via).toBe('cc-switch');
      expect(ccRequests).toHaveLength(1);
      expect(ccRequests[0]!.auth).toBe('PROXY_MANAGED');
      expect(directHits).toBe(0);

      // Converged window & output limits match my-compact-model profile
      expect(report.settingsJson.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('65536');
      expect(report.settingsJson.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('8192');
      expect(report.settingsJson.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('80');

      // Cleaned up even on non-zero exit
      expect(existsSync(report.settingsPath)).toBe(false);
      expect(await probePortClosed(report.gatewayPort)).toBe(true);
    });
  });

  describe('Codex CLI process-level ephemeral gateway launch', () => {
    const CODEX_GATEWAY_HOST_SCRIPT = `
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

const args = process.argv.slice(2);
const overrides = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-c' && args[i + 1]) {
    const raw = args[i + 1];
    const eq = raw.indexOf('=');
    if (eq > 0) {
      const k = raw.slice(0, eq);
      let v = raw.slice(eq + 1);
      if (v.startsWith('"') && v.endsWith('"')) v = JSON.parse(v);
      overrides[k] = v;
    }
    i++;
  }
}

const codexHome = process.env.CODEX_HOME || join(process.env.HOME || process.env.USERPROFILE || '', '.codex');
const nbclTomlPath = join(codexHome, 'nbcl.config.toml');
const nbclToml = existsSync(nbclTomlPath) ? readFileSync(nbclTomlPath, 'utf8') : null;

const baseUrl =
  overrides['model_providers.custom.base_url'] ||
  overrides['openai_base_url'];
const u = new URL(baseUrl.replace(/\\/+$/, '') + '/responses');
const payload = JSON.stringify({
  model: process.env.MOCK_REQ_MODEL ?? 'deepseek-v4-pro',
  input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello codex' }] }],
});

const req = http.request(
  {
    hostname: u.hostname,
    port: Number(u.port),
    path: u.pathname,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
      authorization: 'Bearer ' + (process.env.MOCK_AUTH_KEY ?? 'sk-codex-default-0000'),
      'x-nbcl-trace': 'strip-codex-trace',
    },
  },
  (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => {
      process.stdout.write(
        JSON.stringify({
          args,
          overrides,
          nbclTomlPath,
          nbclToml,
          gatewayPort: Number(u.port),
          httpStatus: res.statusCode,
          httpBody: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          noProxy: process.env.NO_PROXY ?? null,
          noProxyLower: process.env.no_proxy ?? null,
        }),
      );
      process.exit(Number(process.env.MOCK_EXIT_CODE ?? '0'));
    });
  },
);
req.on('error', (err) => {
  process.stderr.write('mock-codex-http-error: ' + err.message);
  process.exit(99);
});
req.write(payload);
req.end();
`;

    it('ensures $CODEX_HOME/nbcl.config.toml + external model_catalog_json, mounts via --profile nbcl + -c, forwards auth, and never modifies config.toml', async () => {
      const s = sandbox();
      const received: Array<{ path: string; headers: http.IncomingHttpHeaders }> = [];
      const directUpstream = await startSimpleMockServer((req, _body, res) => {
        received.push({ path: req.url ?? '', headers: req.headers });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'resp_codex_1', via: 'codex-direct' }));
      });

      const codexHome = join(s.root, 'custom-codex-home');
      mkdirSync(codexHome, { recursive: true });
      const mainConfigPath = join(codexHome, 'config.toml');
      const originalConfigToml = [
        '# User main Codex config managed by CC Switch',
        'model = "deepseek-v4-pro"',
        'model_provider = "custom"',
        'developer_instructions = """',
        'User custom codex instruction.',
        'Line two of user instruction.',
        '"""',
        '',
        '[model_providers.custom]',
        'name = "Custom Relay"',
        `base_url = "${directUpstream.url}/v1"`,
        'wire_api = "responses"',
        'env_key = "OPENAI_API_KEY"',
        '',
      ].join('\n');
      writeFileSync(mainConfigPath, originalConfigToml, 'utf8');
      const beforeBytes = readFileSync(mainConfigPath);

      const secret = 'sk-codex-secret-777888';
      const binDir = join(s.root, 'bin');
      createMockHostBinary(binDir, 'codex', CODEX_GATEWAY_HOST_SCRIPT);

      const res = await s.nbclAsync(['run', 'codex', 'exec', '--json', 'fix bug'], {
        PATH: binDir,
        CODEX_HOME: codexHome,
        OPENAI_API_KEY: secret,
        MOCK_AUTH_KEY: secret,
        NO_PROXY: 'corp.internal',
      });

      expect(res.code).toBe(0);
      expect(res.stderr).toBe('');
      const report = JSON.parse(res.stdout);

      // 1. --profile nbcl + -c overrides + trailing host args forwarded cleanly
      expect(report.args.slice(0, 2)).toEqual(['--profile', 'nbcl']);
      expect(report.args.slice(-3)).toEqual(['exec', '--json', 'fix bug']);
      expect(report.overrides['openai_base_url']).toBe(`http://127.0.0.1:${report.gatewayPort}/v1`);
      expect(report.overrides['model_providers.custom.base_url']).toBe(`http://127.0.0.1:${report.gatewayPort}/v1`);
      expect(report.gatewayPort).toBeGreaterThan(0);
      expect(report.gatewayPort).not.toBe(directUpstream.port);

      // 2. Request flowed through gateway -> directUpstream with auth intact and x-nbcl-* stripped
      expect(report.httpStatus).toBe(200);
      expect(report.httpBody.via).toBe('codex-direct');
      expect(received).toHaveLength(1);
      expect(received[0]!.path).toBe('/v1/responses');
      expect(received[0]!.headers['authorization']).toBe(`Bearer ${secret}`);
      expect(received[0]!.headers['x-nbcl-trace']).toBeUndefined();

      // 3. NO_PROXY & no_proxy merged properly
      expect(report.noProxy).toBe('corp.internal,127.0.0.1,localhost');
      expect(report.noProxyLower).toBe('corp.internal,127.0.0.1,localhost');

      // 4. $CODEX_HOME/nbcl.config.toml contains external model_catalog_json + additive developer_instructions, zero secrets
      expect(report.nbclToml).toBeTruthy();
      expect(report.nbclToml).not.toContain(secret);
      expect(report.nbclToml).not.toContain('model_instructions_file');
      const catalogMatch = /^model_catalog_json\s*=\s*(".*")$/m.exec(report.nbclToml);
      expect(catalogMatch).toBeTruthy();
      const catalogPath = JSON.parse(catalogMatch![1]!);
      expect(existsSync(catalogPath)).toBe(true);
      const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
      const dsEntry = catalog.models.find((m: any) => m.slug === 'deepseek-v4-pro');
      expect(dsEntry).toBeTruthy();
      expect(dsEntry.apply_patch_tool_type).toBe('function');
      expect(dsEntry.shell_type).toBe('shell_command');
      expect(dsEntry.support_verbosity).toBe(false);
      expect(dsEntry.context_window).toBe(1048576);

      const devMatch = /^developer_instructions\s*=\s*(".*")$/m.exec(report.nbclToml);
      expect(devMatch).toBeTruthy();
      const devText = JSON.parse(devMatch![1]!);
      expect(devText).toContain('User custom codex instruction.');
      expect(devText).toContain('Line two of user instruction.');
      expect(devText).toContain('NBCL');

      // 5. Zero writes to $CODEX_HOME/config.toml (byte-exact identical) and gateway closed after exit
      expect(Buffer.compare(readFileSync(mainConfigPath), beforeBytes)).toBe(0);
      expect(await probePortClosed(report.gatewayPort)).toBe(true);
    });

    it('chains Codex through running CC Switch :15721 without ever creating ~/.codex/config.toml', async () => {
      const s = sandbox();
      const ccHits: string[] = [];
      const mockCcSwitch = await startSimpleMockServer((req, _body, res) => {
        if (req.method === 'GET' && req.url === '/status') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              running: true,
              active_targets: [
                {
                  app_type: 'codex',
                  provider_name: 'DeepSeek',
                  model: 'deepseek-flash',
                  base_url: 'https://api.deepseek.com/v1',
                },
              ],
            }),
          );
          return;
        }
        ccHits.push(req.url ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'resp_cc_codex', via: 'cc-switch-codex' }));
      });

      const binDir = join(s.root, 'bin');
      createMockHostBinary(binDir, 'codex', CODEX_GATEWAY_HOST_SCRIPT);

      const res = await s.nbclAsync(['run', 'codex'], {
        PATH: binDir,
        NBCL_CC_SWITCH_PORT: String(mockCcSwitch.port),
      });

      expect(res.code).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(report.httpBody.via).toBe('cc-switch-codex');
      expect(ccHits).toEqual(['/v1/responses']);
      // Main ~/.codex/config.toml was never created
      expect(existsSync(join(s.homeDir, '.codex', 'config.toml'))).toBe(false);
      // Separate ~/.codex/nbcl.config.toml exists
      expect(existsSync(join(s.homeDir, '.codex', 'nbcl.config.toml'))).toBe(true);
      expect(await probePortClosed(report.gatewayPort)).toBe(true);
    });

    it('supports relay-hosted gpt-6 via nbcl run codex with ephemeral model_catalog_json and zero config.toml writes', async () => {
      const s = sandbox();
      const received: Array<{ path: string; model?: string }> = [];
      const relayUpstream = await startSimpleMockServer((req, body, res) => {
        const parsed = JSON.parse(body || '{}');
        received.push({ path: req.url ?? '', model: parsed.model });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'resp_gpt6_relay', via: 'gpt6-relay' }));
      });

      const codexHome = join(s.root, 'codex-gpt6-home');
      mkdirSync(codexHome, { recursive: true });
      const mainConfigPath = join(codexHome, 'config.toml');
      const originalConfig = [
        'model = "gpt-6"',
        'model_provider = "my_relay"',
        '',
        '[model_providers.my_relay]',
        'name = "External GPT Relay"',
        `base_url = "${relayUpstream.url}/v1"`,
        'wire_api = "responses"',
        '',
      ].join('\n');
      writeFileSync(mainConfigPath, originalConfig, 'utf8');
      const beforeBytes = readFileSync(mainConfigPath);

      const binDir = join(s.root, 'bin');
      const relayCodexScript = CODEX_GATEWAY_HOST_SCRIPT.replace(
        "overrides['model_providers.custom.base_url']",
        "overrides['model_providers.my_relay.base_url']",
      ).replace(
        'noProxyLower: process.env.no_proxy ?? null,',
        `noProxyLower: process.env.no_proxy ?? null,
          ephemeralCatalog: overrides['model_catalog_json'] ? JSON.parse(readFileSync(overrides['model_catalog_json'], 'utf8')) : null,`,
      );
      createMockHostBinary(binDir, 'codex', relayCodexScript);

      const res = await s.nbclAsync(['run', 'codex'], {
        PATH: binDir,
        CODEX_HOME: codexHome,
        MOCK_REQ_MODEL: 'gpt-6',
      });
      expect(res.code, `stderr: ${res.stderr}`).toBe(0);
      const report = JSON.parse(res.stdout);
      expect(report.httpStatus).toBe(200);
      expect(report.httpBody.via).toBe('gpt6-relay');
      expect(received).toEqual([{ path: '/v1/responses', model: 'gpt-6' }]);
      expect(report.overrides['model_providers.my_relay.base_url']).toBe(`http://127.0.0.1:${report.gatewayPort}/v1`);
      // Ephemeral catalog includes gpt-6 with safe function apply_patch and was cleaned up after exit
      expect(report.overrides['model_catalog_json']).toBeTruthy();
      expect(existsSync(report.overrides['model_catalog_json'])).toBe(false);
      const gpt6Entry = report.ephemeralCatalog?.models?.find((m: any) => m.slug === 'gpt-6');
      expect(gpt6Entry).toBeTruthy();
      expect(gpt6Entry.apply_patch_tool_type).toBe('function');
      expect(Buffer.compare(readFileSync(mainConfigPath), beforeBytes)).toBe(0);
      expect(await probePortClosed(report.gatewayPort)).toBe(true);
    });

    it('preserves literal ccs-<key>/gpt-6 catalog slug in Codex aggregation and skips ephemeral catalog on codex-official / gpt-5.5 via CC Switch', async () => {
      const s = sandbox();
      const mockCcSwitch = await startSimpleMockServer((req, _body, res) => {
        if (req.method === 'GET' && req.url === '/status') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              running: true,
              active_targets: [
                {
                  app_type: 'codex',
                  provider_name: 'Codex Official',
                  provider_id: 'codex-official',
                  model: 'gpt-5.5',
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'resp_cc', via: 'cc-switch' }));
      });

      const binDir = join(s.root, 'bin');
      const inspectCatalogScript = CODEX_GATEWAY_HOST_SCRIPT.replace(
        'noProxyLower: process.env.no_proxy ?? null,',
        `noProxyLower: process.env.no_proxy ?? null,
          ephemeralCatalog: overrides['model_catalog_json'] ? JSON.parse(readFileSync(overrides['model_catalog_json'], 'utf8')) : null,`,
      );
      createMockHostBinary(binDir, 'codex', inspectCatalogScript);

      // 1. Official codex-official / gpt-5.5 via CC Switch :15721 -> NO ephemeral catalog override
      const officialHome = join(s.root, 'codex-official-home');
      mkdirSync(officialHome, { recursive: true });
      writeFileSync(
        join(officialHome, 'config.toml'),
        `model = "gpt-5.5"\nmodel_provider = "custom"\n\n[model_providers.custom]\nbase_url = "http://127.0.0.1:${mockCcSwitch.port}/v1"\n`,
        'utf8',
      );
      const offRes = await s.nbclAsync(['run', 'codex'], {
        PATH: binDir,
        CODEX_HOME: officialHome,
        NBCL_CC_SWITCH_PORT: String(mockCcSwitch.port),
        MOCK_REQ_MODEL: 'gpt-5.5',
      });
      expect(offRes.code, offRes.stderr).toBe(0);
      const offReport = JSON.parse(offRes.stdout);
      expect(offReport.overrides['model_catalog_json']).toBeUndefined();
      expect(offReport.ephemeralCatalog).toBeNull();

      // 2. Aggregation config.toml pinning ccs-myrelay/gpt-6 -> ephemeral catalog uses literal slug "ccs-myrelay/gpt-6"
      const aggHome = join(s.root, 'codex-agg-gpt6-home');
      mkdirSync(aggHome, { recursive: true });
      writeFileSync(
        join(aggHome, 'config.toml'),
        `model = "ccs-myrelay/gpt-6"\nmodel_provider = "custom"\n\n[model_providers.custom]\nbase_url = "http://127.0.0.1:${mockCcSwitch.port}/v1"\n`,
        'utf8',
      );
      const aggRes = await s.nbclAsync(['run', 'codex'], {
        PATH: binDir,
        CODEX_HOME: aggHome,
        NBCL_CC_SWITCH_PORT: String(mockCcSwitch.port),
        MOCK_REQ_MODEL: 'ccs-myrelay/gpt-6',
      });
      expect(aggRes.code, aggRes.stderr).toBe(0);
      const aggReport = JSON.parse(aggRes.stdout);
      expect(aggReport.overrides['model_catalog_json']).toBeTruthy();
      expect(existsSync(aggReport.overrides['model_catalog_json'])).toBe(false);
      const aggEntry = aggReport.ephemeralCatalog?.models?.find((m: any) => m.slug === 'ccs-myrelay/gpt-6');
      expect(aggEntry).toBeTruthy();
      expect(aggEntry.apply_patch_tool_type).toBe('function');
    });
  });

  describe('Concurrency, signal cleanup, and zero-secret redaction', () => {
    it('supports multiple concurrent Claude & Codex instances with distinct ephemeral ports, zero file conflicts, and full cleanup', async () => {
      const s = sandbox();
      let upstreamRequests = 0;
      const upstream = await startSimpleMockServer((req, _body, res) => {
        upstreamRequests++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: req.url, seq: upstreamRequests }));
      });

      const claudeSettingsPath = join(s.homeDir, '.claude', 'settings.json');
      const codexConfigPath = join(s.homeDir, '.codex', 'config.toml');
      s.homeFile(
        '.claude/settings.json',
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: upstream.url, ANTHROPIC_MODEL: 'deepseek-flash' } }, null, 2) +
          '\n',
      );
      s.homeFile(
        '.codex/config.toml',
        `model = "deepseek-flash"\nopenai_base_url = "${upstream.url}/v1"\n`,
      );
      const claudeBefore = readFileSync(claudeSettingsPath);
      const codexBefore = readFileSync(codexConfigPath);

      const binDir = join(s.root, 'bin');
      const delayedClaude = `
import { readFileSync } from 'node:fs';
import http from 'node:http';
const args = process.argv.slice(2);
const settingsPath = args[args.indexOf('--settings') + 1];
const baseUrl = JSON.parse(readFileSync(settingsPath, 'utf8')).env.ANTHROPIC_BASE_URL;
const u = new URL('/v1/messages', baseUrl);
setTimeout(() => {
  const payload = JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] });
  const req = http.request(
    { hostname: u.hostname, port: Number(u.port), path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } },
    (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        process.stdout.write(JSON.stringify({ host: 'claude', port: Number(u.port), settingsPath, status: res.statusCode }));
        process.exit(0);
      });
    },
  );
  req.write(payload);
  req.end();
}, 200);
`;
      const delayedCodex = `
import http from 'node:http';
const args = process.argv.slice(2);
let baseUrl = '';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-c' && args[i + 1]?.startsWith('openai_base_url=')) {
    baseUrl = JSON.parse(args[i + 1].slice('openai_base_url='.length));
  }
}
const u = new URL(baseUrl.replace(/\\/+$/, '') + '/responses');
setTimeout(() => {
  const payload = JSON.stringify({ model: 'deepseek-flash', input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] });
  const req = http.request(
    { hostname: u.hostname, port: Number(u.port), path: u.pathname, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } },
    (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        process.stdout.write(JSON.stringify({
          host: 'codex',
          port: Number(u.port),
          status: res.statusCode,
          nbclTask: process.env.NBCL_TASK ?? null,
        }));
        process.exit(0);
      });
    },
  );
  req.write(payload);
  req.end();
}, 200);
`;
      createMockHostBinary(binDir, 'claude', delayedClaude);
      createMockHostBinary(binDir, 'codex', delayedCodex);

      const results = await Promise.all([
        s.nbclAsync(['run', 'claude'], { PATH: binDir }),
        s.nbclAsync(['run', 'claude'], { PATH: binDir }),
        s.nbclAsync(['run', 'claude'], { PATH: binDir }),
        s.nbclAsync(['run', 'codex'], { PATH: binDir }),
        s.nbclAsync(['run', 'codex', '--task', 'review'], { PATH: binDir }),
      ]);

      for (const r of results) {
        expect(r.code, `stderr: ${r.stderr}`).toBe(0);
      }
      const reports = results.map((r) => JSON.parse(r.stdout));
      const ports = reports.map((r) => r.port);
      const settingsPaths = reports.filter((r) => r.host === 'claude').map((r) => r.settingsPath);

      // All 5 concurrent runs got distinct ephemeral gateway ports; all 3 Claude runs got distinct temp settings paths
      expect(new Set(ports).size).toBe(5);
      expect(new Set(settingsPaths).size).toBe(3);
      expect(upstreamRequests).toBe(5);

      // Concurrent Codex runs with different --task keep session intent isolated in NBCL_TASK without polluting nbcl.config.toml
      const codexDefault = reports[3]!;
      const codexReview = reports[4]!;
      expect(codexDefault.nbclTask).toBeNull();
      expect(codexReview.nbclTask).toBe('review');
      const sharedNbclToml = readFileSync(join(s.homeDir, '.codex', 'nbcl.config.toml'), 'utf8');
      expect(sharedNbclToml).not.toContain('findings');

      // Zero leftover temp files and all ephemeral gateways closed
      for (const sp of settingsPaths) {
        expect(existsSync(sp)).toBe(false);
      }
      const runDir = join(s.home, 'runtime', 'run');
      if (existsSync(runDir)) {
        expect(readdirSync(runDir)).toEqual([]);
      }
      for (const p of ports) {
        expect(await probePortClosed(p)).toBe(true);
      }

      // Zero writes to ~/.claude/settings.json and ~/.codex/config.toml
      expect(Buffer.compare(readFileSync(claudeSettingsPath), claudeBefore)).toBe(0);
      expect(Buffer.compare(readFileSync(codexConfigPath), codexBefore)).toBe(0);
    });

    it('cleans up temp --settings file, closes gateway, and terminates host child on SIGINT / SIGTERM', async () => {
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        const s = sandbox();
        const upstream = await startSimpleMockServer((_req, _body, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        });
        s.homeFile(
          '.claude/settings.json',
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: upstream.url } }, null, 2) + '\n',
        );

        const readyFile = join(s.root, `ready-${signal}.json`);
        const binDir = join(s.root, 'bin');
        const longRunningClaude = `
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const settingsPath = args[args.indexOf('--settings') + 1];
const baseUrl = JSON.parse(readFileSync(settingsPath, 'utf8')).env.ANTHROPIC_BASE_URL;
const u = new URL(baseUrl);
writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({ settingsPath, port: Number(u.port), pid: process.pid }));
setInterval(() => {}, 1000);
`;
        createMockHostBinary(binDir, 'claude', longRunningClaude);

        let stderr = '';
        const runPromise = runCliMain(
          ['run', 'claude'],
          {
            PATH: binDir,
            SystemRoot: process.env.SystemRoot ?? '',
            ComSpec: process.env.ComSpec,
            NBCL_HOME: s.home,
            HOME: s.homeDir,
            USERPROFILE: s.homeDir,
            NBCL_CC_SWITCH_PORT: '0',
          },
          s.repo,
          {
            isTTY: false,
            write(stream, text) {
              if (stream === 'stderr') stderr += text;
            },
          },
        );

        // Wait until mock host has started and recorded its temp settings file & gateway port
        const deadline = Date.now() + 8_000;
        while (!existsSync(readyFile) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 30));
        }
        expect(existsSync(readyFile), `mock host did not start for ${signal}; stderr=${stderr}`).toBe(true);
        const ready = JSON.parse(readFileSync(readyFile, 'utf8')) as {
          settingsPath: string;
          port: number;
          pid: number;
        };
        expect(existsSync(ready.settingsPath)).toBe(true);
        expect(await probePortClosed(ready.port)).toBe(false);

        // Emit interrupt/terminate signal to launcher
        process.emit(signal, signal);
        const exitCode = await runPromise;

        expect(exitCode).not.toBe(0);
        // Temp settings file deleted, gateway closed, and host grandchild terminated (no zombie process)
        expect(existsSync(ready.settingsPath)).toBe(false);
        expect(await probePortClosed(ready.port)).toBe(true);
        let alive = true;
        try {
          process.kill(ready.pid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      }
    });

    it('fails cleanly when host executable is missing and redacts secrets in error output', () => {
      const s = sandbox();
      const emptyBin = join(s.root, 'empty-bin');
      mkdirSync(emptyBin, { recursive: true });
      const secret = 'sk-ant-missing-host-secret-999';

      const res = s.nbcl(['run', 'claude'], {
        PATH: emptyBin,
        ANTHROPIC_API_KEY: secret,
        ANTHROPIC_BASE_URL: `https://relay.example.com?api_key=${secret}`,
      });
      expect(res.code).toBe(1);
      expect(res.stderr).toContain('Could not find "claude"');
      expect(res.stderr).not.toContain(secret);
    });

    it('prevents Hook Runner from probing NBCL own ephemeral gateway port as CC Switch when ANTHROPIC_BASE_URL is propagated', async () => {
      const s = sandbox();
      // Configure a real non-loopback upstream in ~/.claude/settings.json (no real network request is sent by mock claude)
      s.homeFile(
        '.claude/settings.json',
        JSON.stringify(
          {
            env: {
              ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
              ANTHROPIC_MODEL: 'deepseek-v4-pro',
            },
          },
          null,
          2,
        ) + '\n',
      );
      const binDir = join(s.root, 'bin');
      const claudeSpawningHook = `
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
const settingsJson = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
// Simulate Claude Code propagating settings.env (including ANTHROPIC_BASE_URL=http://127.0.0.1:<gwPort>) into hook env
const hookEnv = { ...process.env, ...settingsJson.env };
delete hookEnv.NBCL_CC_SWITCH_PORT;
const res = spawnSync(process.execPath, [${JSON.stringify(HOOK_SHIM_BUNDLE)}, '--host', 'claude', '--event', 'SessionStart'], {
  input: JSON.stringify({ model: 'deepseek-v4-pro', session_id: 'no-self-probe-1' }),
  encoding: 'utf8',
  env: hookEnv,
});
process.stdout.write(res.stdout);
process.exit(res.status ?? 1);
`;
      createMockHostBinary(binDir, 'claude', claudeSpawningHook);

      const res = await s.nbclAsync(['run', 'claude'], { PATH: binDir });
      expect(res.code).toBe(0);
      const hookOut = JSON.parse(res.stdout);
      const ctx: string = hookOut.hookSpecificOutput?.additionalContext ?? '';
      // Hook Runner saw past 127.0.0.1:<gwPort> back to settings.json's deepseek-official endpoint without self-probing
      expect(ctx).toContain('deepseek');
      expect(ctx).toContain('via endpoint deepseek-official');
    });
  });
});
