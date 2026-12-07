import { existsSync, readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import Ajv from 'ajv';
import { parse as parseYaml } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalCapabilities, schemasDir } from '../packages/core/dist/index.js';
import { ruleIds, sandbox } from './helpers.js';

const servers: http.Server[] = [];

afterEach(async () => {
  while (servers.length) {
    const srv = servers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

interface RecordedReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  json?: Record<string, unknown>;
}

async function startMockServer(
  handler: (req: RecordedReq, res: http.ServerResponse) => void,
): Promise<{ port: number; url: string; requests: RecordedReq[] }> {
  const requests: RecordedReq[] = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      let json: Record<string, unknown> | undefined;
      try {
        const p: unknown = JSON.parse(body);
        if (p && typeof p === 'object' && !Array.isArray(p)) json = p as Record<string, unknown>;
      } catch {
        // non-JSON body (e.g. GET /status)
      }
      const rec: RecordedReq = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
        json,
      };
      requests.push(rec);
      handler(rec, res);
    });
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as { port: number }).port;
  return { port, url: `http://127.0.0.1:${port}`, requests };
}

function sendJson(res: http.ServerResponse, status: number, payload: Record<string, unknown>): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function validateLocalCapabilitiesFile(filePath: string) {
  const raw = readFileSync(filePath, 'utf8');
  const parsed = parseYaml(raw);
  const zodRes = LocalCapabilities.safeParse(parsed);
  expect(zodRes.success, zodRes.success ? '' : zodRes.error.message).toBe(true);
  const ajv = new Ajv({ allErrors: true, strict: false });
  const schema = JSON.parse(readFileSync(join(schemasDir(), 'local-capabilities.schema.json'), 'utf8'));
  const validate = ajv.compile(schema);
  expect(validate(parsed), JSON.stringify(validate.errors)).toBe(true);
  return { raw, data: zodRes.success ? zodRes.data : { entries: [] } };
}

describe('nbcl probe (Seam 1: CLI subprocess + local mock upstream)', () => {
  describe('CLI surface, validation, and --dry-run safety', () => {
    it('lists probe under Core commands in --help and supports probe --help', () => {
      const s = sandbox();
      const rootHelp = s.nbcl(['--help']);
      expect(rootHelp.code).toBe(0);
      expect(rootHelp.stdout).toMatch(/Core commands:[\s\S]*probe[\s\S]*Advanced commands:/);

      const help = s.nbcl(['probe', '--help']);
      expect(help.code).toBe(0);
      expect(help.stdout).toContain('--host');
      expect(help.stdout).toContain('--endpoint');
      expect(help.stdout).toContain('--model');
      expect(help.stdout).toContain('--dry-run');
      expect(help.stdout).not.toContain('show-secrets');
    });

    it('rejects unknown flags, --show-secrets, invalid --host, and malformed --endpoint with exit 2', () => {
      const s = sandbox();
      expect(s.nbcl(['probe', '--show-secrets']).code).toBe(2);
      expect(s.nbcl(['probe', '--host', 'vim']).code).toBe(2);
      expect(s.nbcl(['probe', '--endpoint', 'ftp://bad.example.com']).code).toBe(2);
      expect(s.nbcl(['probe', '--endpoint', 'not-a-known-preset']).code).toBe(2);
    });

    it('--dry-run previews target, protocol path, and 4 micro-probes (<500 tokens) with zero network requests and zero file writes', async () => {
      const mock = await startMockServer((_req, res) => {
        res.writeHead(500);
        res.end('should never be called during dry-run');
      });

      const s = sandbox();
      const secret = 'sk-dryrun-secret-1234567890';
      const r = await s.nbclAsync(
        ['probe', '--host', 'claude', '--endpoint', mock.url, '--model', 'my-relay-model', '--dry-run', '--json'],
        { ANTHROPIC_API_KEY: secret },
      );

      expect(r.code).toBe(0);
      expect(mock.requests).toHaveLength(0);
      expect(existsSync(join(s.home, 'capabilities.local.yaml'))).toBe(false);
      expect(r.stdout).not.toContain(secret);
      expect(r.stderr).not.toContain(secret);

      const rep = JSON.parse(r.stdout);
      expect(rep.dry_run).toBe(true);
      expect(rep.target).toMatchObject({
        host: 'claude',
        model_id: 'my-relay-model',
        protocol: 'anthropic-messages',
        request_url: `${mock.url}/v1/messages`,
      });
      expect(rep.probes).toHaveLength(4);
      expect(rep.token_budget.limit).toBe(500);
      expect(rep.token_budget.estimated_total).toBeLessThan(500);

      // Plain text ASCII output works cleanly too
      const txt = await s.nbclAsync(
        ['probe', '--host', 'codex', '--endpoint', mock.url, '--model', 'my-codex-model', '--dry-run'],
        { OPENAI_API_KEY: secret },
      );
      expect(txt.code).toBe(0);
      expect(txt.stdout).toMatch(/^[\x00-\x7f]*$/);
      expect(txt.stdout).toContain('/v1/responses');
      expect(txt.stdout).toContain('dry-run');
      expect(txt.stdout).not.toContain(secret);
      expect(mock.requests).toHaveLength(0);
      expect(existsSync(join(s.home, 'capabilities.local.yaml'))).toBe(false);
    });

    it('resolves opencode.ai/zen/go directly to /v1/messages while keeping /anthropic/v1/messages for opencode.ai/inference/go', async () => {
      const s = sandbox();
      const zenClaude = await s.nbclAsync([
        'probe',
        '--host',
        'claude',
        '--endpoint',
        'https://opencode.ai/zen/go',
        '--model',
        'deepseek-v4.1-flash',
        '--dry-run',
        '--json',
      ]);
      expect(zenClaude.code).toBe(0);
      expect(JSON.parse(zenClaude.stdout).target.request_url).toBe('https://opencode.ai/zen/go/v1/messages');

      const infClaude = await s.nbclAsync([
        'probe',
        '--host',
        'claude',
        '--endpoint',
        'https://opencode.ai/inference/go',
        '--model',
        'deepseek-v4.1-flash',
        '--dry-run',
        '--json',
      ]);
      expect(infClaude.code).toBe(0);
      expect(JSON.parse(infClaude.stdout).target.request_url).toBe(
        'https://opencode.ai/inference/go/anthropic/v1/messages',
      );
    });

    it('never triggers background probing when running nbcl explain on an unprobed external endpoint', async () => {
      const mock = await startMockServer((_req, res) => {
        sendJson(res, 500, { error: { message: 'explain must never call upstream' } });
      });

      const s = sandbox();
      const rep = await s.jsonAsync([], {
        ANTHROPIC_BASE_URL: mock.url,
        ANTHROPIC_MODEL: 'unprobed-relay-model',
      });
      expect(mock.requests).toHaveLength(0);
      expect(rep.model.profile.id).toBe('generic-external');
      expect(rep.capabilities.tool_schema_strict.status).toBe('unknown');
      expect(ruleIds(rep)).toContain('conservative-tool-args');
    });
  });

  describe('4 micro-probes execution, budget <500 tokens, and atomic incremental persistence', () => {
    it('executes all 4 Anthropic Messages micro-probes, enforces <500 tokens, writes valid capabilities.local.yaml atomically, and merges incrementally', async () => {
      const mockA = await startMockServer((req, res) => {
        expect(req.url).toBe('/v1/messages');
        expect(req.headers['anthropic-version']).toBe('2023-06-01');
        const body = req.json!;
        const msgs = (body.messages as Array<Record<string, unknown>>) ?? [];
        if (body.tool_choice) {
          sendJson(res, 200, {
            id: 'msg_4',
            model: 'relay-clean-model',
            content: [{ type: 'tool_use', id: 'toolu_4', name: 'nbcl_ping', input: { n: 2 } }],
            usage: { input_tokens: 35, output_tokens: 15 },
          });
        } else if (msgs.length >= 3) {
          sendJson(res, 200, {
            id: 'msg_3',
            model: 'relay-clean-model',
            content: [{ type: 'text', text: 'done' }],
            usage: { input_tokens: 45, output_tokens: 10 },
          });
        } else if (Array.isArray(body.tools)) {
          sendJson(res, 200, {
            id: 'msg_2',
            model: 'relay-clean-model',
            content: [{ type: 'tool_use', id: 'toolu_2', name: 'nbcl_ping', input: { n: 1 } }],
            usage: { input_tokens: 35, output_tokens: 15 },
          });
        } else {
          sendJson(res, 200, {
            id: 'msg_1',
            model: 'relay-clean-model',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 15, output_tokens: 5 },
          });
        }
      });

      const mockB = await startMockServer((req, res) => {
        expect(req.url).toBe('/v1/responses');
        const body = req.json!;
        const input = (body.input as Array<Record<string, unknown>>) ?? [];
        if (body.tool_choice) {
          sendJson(res, 200, {
            id: 'resp_4',
            model: 'codex-relay-model',
            output: [{ type: 'function_call', call_id: 'call_4', name: 'nbcl_ping', arguments: '{"n":2}' }],
            usage: { input_tokens: 30, output_tokens: 12 },
          });
        } else if (input.length >= 3) {
          sendJson(res, 200, {
            id: 'resp_3',
            model: 'codex-relay-model',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }],
            usage: { input_tokens: 40, output_tokens: 8 },
          });
        } else if (Array.isArray(body.tools)) {
          sendJson(res, 200, {
            id: 'resp_2',
            model: 'codex-relay-model',
            output: [{ type: 'function_call', call_id: 'call_2', name: 'nbcl_ping', arguments: '{"n":1}' }],
            usage: { input_tokens: 30, output_tokens: 12 },
          });
        } else {
          sendJson(res, 200, {
            id: 'resp_1',
            model: 'codex-relay-model',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
            usage: { input_tokens: 12, output_tokens: 4 },
          });
        }
      });

      const s = sandbox();
      // Seed an existing entry for another endpoint to verify incremental merge preserves it
      s.userFile(
        'capabilities.local.yaml',
        [
          'entries:',
          '  - provider: opencode',
          '    endpoint: opencode-go',
          '    model_id: glm-5.4',
          '    capabilities:',
          '      tool_choice_required:',
          '        status: unsupported',
          '        observed_at: "2026-12-01T00:00:00Z"',
          '        evidence: "existing entry"',
          '',
        ].join('\n'),
      );

      // Run 1: Claude host against mockA
      const r1 = await s.nbclAsync([
        'probe',
        '--host',
        'claude',
        '--endpoint',
        mockA.url,
        '--model',
        'relay-clean-model',
        '--json',
      ]);
      expect(r1.code).toBe(0);
      expect(mockA.requests).toHaveLength(4);
      const rep1 = JSON.parse(r1.stdout);
      expect(rep1.token_budget.limit).toBe(500);
      expect(rep1.token_budget.estimated_total).toBeLessThan(500);
      expect(rep1.token_budget.actual_total).toBe(175);
      expect(rep1.token_budget.within_budget).toBe(true);
      expect(rep1.capabilities.tool_schema_strict.status).toBe('supported');
      expect(rep1.capabilities.reasoning_replay.status).toBe('supported');
      expect(rep1.capabilities.tool_choice_required.status).toBe('supported');
      expect(rep1.capabilities.tool_choice_named.status).toBe('supported');

      // Run 2: Codex host against mockB (incremental merge preserves opencode-go AND mockA)
      const r2 = await s.nbclAsync([
        'probe',
        '--host',
        'codex',
        '--endpoint',
        mockB.url,
        '--model',
        'codex-relay-model',
        '--json',
      ]);
      expect(r2.code).toBe(0);
      expect(mockB.requests).toHaveLength(4);
      const rep2 = JSON.parse(r2.stdout);
      expect(rep2.target.protocol).toBe('openai-responses');
      expect(rep2.capabilities.tool_schema_strict.status).toBe('supported');
      expect(rep2.total_entries).toBe(3);

      // Run 3: Re-probe mockA updates in place instead of duplicating
      const r3 = await s.nbclAsync([
        'probe',
        '--host',
        'claude',
        '--endpoint',
        mockA.url,
        '--model',
        'relay-clean-model',
      ]);
      expect(r3.code).toBe(0);
      expect(r3.stdout).toMatch(/^[\x00-\x7f]*$/);
      expect(r3.stdout).toContain('Micro-Probes (4)');

      const localPath = join(s.home, 'capabilities.local.yaml');
      const { data } = validateLocalCapabilitiesFile(localPath);
      expect(data.entries).toHaveLength(3);
      expect(data.entries.map((e) => e.model_id).sort()).toEqual([
        'codex-relay-model',
        'glm-5.4',
        'relay-clean-model',
      ]);

      // No leftover .tmp files in ~/.nbcl/
      const leftovers = readdirSync(s.home).filter((f) => f.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
    });
  });

  describe('alias redirection, degraded JSON, HTTP 400 reasoning replay & tool_choice branches', () => {
    it('detects alias redirect, HTTP 400 strict reasoning replay, and HTTP 400 tool_choice rejection, then activates immediately in nbcl explain', async () => {
      const mock = await startMockServer((req, res) => {
        const body = req.json!;
        const msgs = (body.messages as Array<Record<string, unknown>>) ?? [];
        if (body.tool_choice) {
          sendJson(res, 400, {
            error: { message: 'Thinking mode does not support tool_choice=required or named tool' },
          });
        } else if (msgs.length >= 3) {
          sendJson(res, 400, {
            error: { message: 'Missing reasoning_content or thinking block in multi-turn tool call history' },
          });
        } else if (Array.isArray(body.tools)) {
          sendJson(res, 200, {
            id: 'msg_2',
            model: 'deepseek-v4.1-flash',
            content: [
              { type: 'thinking', thinking: 'call ping' },
              { type: 'tool_use', id: 'toolu_2', name: 'nbcl_ping', input: { n: 1 } },
            ],
            usage: { input_tokens: 40, output_tokens: 20 },
          });
        } else {
          sendJson(res, 200, {
            id: 'msg_1',
            model: 'deepseek-v4.1-flash',
            content: [
              { type: 'thinking', thinking: 'reply ok' },
              { type: 'text', text: 'ok' },
            ],
            usage: { input_tokens: 18, output_tokens: 8 },
          });
        }
      });

      const s = sandbox();

      // BEFORE probe: live explain degrades to generic-external and enables conservative-tool-args
      const beforeExplain = await s.jsonAsync([], {
        ANTHROPIC_BASE_URL: mock.url,
        ANTHROPIC_MODEL: 'my-relay-sonnet-alias',
      });
      expect(beforeExplain.model.profile.id).toBe('generic-external');
      expect(ruleIds(beforeExplain)).toContain('conservative-tool-args');
      expect(mock.requests).toHaveLength(0);

      // Run probe (reusing live detection from env without passing --endpoint or --model)
      const probeRes = await s.nbclAsync(['probe', '--json'], {
        ANTHROPIC_BASE_URL: mock.url,
        ANTHROPIC_MODEL: 'my-relay-sonnet-alias',
      });
      expect(probeRes.code).toBe(0);
      expect(mock.requests).toHaveLength(4);
      const probeRep = JSON.parse(probeRes.stdout);

      expect(probeRep.alias_redirect).toEqual({
        requested_model: 'my-relay-sonnet-alias',
        observed_model: 'deepseek-v4.1-flash',
        canonical_model: 'deepseek',
        redirected: true,
      });
      expect(probeRep.capabilities.tool_schema_strict.status).toBe('supported');
      expect(probeRep.capabilities.reasoning_replay.status).toBe('partial');
      expect(probeRep.capabilities.tool_choice_required.status).toBe('unsupported');
      expect(probeRep.capabilities.tool_choice_named.status).toBe('unsupported');
      expect(probeRep.capabilities.thinking.status).toBe('supported');
      expect(probeRep.quirks.reasoning_replay_required).toBe(true);

      // Validate saved YAML
      const { data } = validateLocalCapabilitiesFile(join(s.home, 'capabilities.local.yaml'));
      expect(data.entries).toHaveLength(1);
      expect(data.entries[0]).toMatchObject({
        provider: 'relay',
        endpoint: 'generic-relay',
        model_id: 'my-relay-sonnet-alias',
        observed_model: 'deepseek-v4.1-flash',
        canonical_model: 'deepseek',
      });

      // AFTER probe: immediate live `nbcl explain` picks up alias redirect + measured capability overlay!
      const afterLive = await s.jsonAsync([], {
        ANTHROPIC_BASE_URL: mock.url,
        ANTHROPIC_MODEL: 'my-relay-sonnet-alias',
      });
      expect(afterLive.model.profile.id).toBe('deepseek');
      expect(afterLive.detection.suggest_probe).toBe(false);
      expect(afterLive.capabilities.tool_schema_strict).toEqual({ status: 'supported', source: 'local-probe' });
      expect(afterLive.capabilities.reasoning_replay).toEqual({ status: 'partial', source: 'local-probe' });
      expect(afterLive.capabilities.tool_choice_required).toEqual({ status: 'unsupported', source: 'local-probe' });
      expect(afterLive.capabilities.tool_choice_named).toEqual({ status: 'unsupported', source: 'local-probe' });
      expect(ruleIds(afterLive)).not.toContain('conservative-tool-args');
      expect(ruleIds(afterLive)).toContain('thinking-model-convergence');
      expect(afterLive.diagnostics.join('\n')).toMatch(/Alias mapping.*deepseek-v4\.1-flash/);

      // Unprobed OTHER relay sharing the same model_id must stay conservative and NOT inherit mock's overlay!
      const unprobedOtherRelay = await s.jsonAsync([], {
        ANTHROPIC_BASE_URL: 'https://unprobed-other-relay.example.com',
        ANTHROPIC_MODEL: 'my-relay-sonnet-alias',
      });
      expect(unprobedOtherRelay.model.profile.id).toBe('generic-external');
      expect(unprobedOtherRelay.capabilities.tool_schema_strict.status).toBe('unknown');
      expect(ruleIds(unprobedOtherRelay)).toContain('conservative-tool-args');

      // Offline `nbcl explain --endpoint generic-relay --model my-relay-sonnet-alias` also activates the overlay
      const afterOffline = s.json(['--endpoint', 'generic-relay', '--model', 'my-relay-sonnet-alias']);
      expect(afterOffline.model.profile.id).toBe('deepseek');
      expect(afterOffline.capabilities.tool_choice_required).toEqual({ status: 'unsupported', source: 'local-probe' });

      // Offline `nbcl explain --endpoint <url> --model my-relay-sonnet-alias` also activates the overlay
      const afterUrl = s.json(['--endpoint', mock.url, '--model', 'my-relay-sonnet-alias']);
      expect(afterUrl.model.profile.id).toBe('deepseek');
      expect(afterUrl.capabilities.tool_schema_strict).toEqual({ status: 'supported', source: 'local-probe' });
    });

    it('classifies degraded tool JSON (truncated/wrong-type) and ignored tool_choice as partial, and fails cleanly without writing when Probe 1 returns 401', async () => {
      const degradedMock = await startMockServer((req, res) => {
        const body = req.json!;
        const input = (body.input as Array<Record<string, unknown>>) ?? [];
        if (body.tool_choice) {
          // Accepted HTTP 200 but ignored forced tool call
          sendJson(res, 200, {
            id: 'r_4',
            model: 'flaky-relay-model',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'nope' }] }],
          });
        } else if (input.length >= 3) {
          sendJson(res, 400, { error: { message: 'multi-turn function_call_output not supported' } });
        } else if (Array.isArray(body.tools)) {
          // Truncated / malformed JSON arguments
          sendJson(res, 200, {
            id: 'r_2',
            model: 'flaky-relay-model',
            output: [{ type: 'function_call', call_id: 'call_2', name: 'nbcl_ping', arguments: '{"n": 1' }],
          });
        } else {
          sendJson(res, 200, {
            id: 'r_1',
            model: 'flaky-relay-model',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<think>hi</think>ok' }] }],
          });
        }
      });

      const s = sandbox();
      const degRes = await s.nbclAsync([
        'probe',
        '--host',
        'codex',
        '--endpoint',
        degradedMock.url,
        '--model',
        'flaky-relay-model',
        '--json',
      ]);
      expect(degRes.code).toBe(0);
      const rep = JSON.parse(degRes.stdout);
      expect(rep.capabilities.tool_schema_strict.status).toBe('partial');
      expect(rep.capabilities.reasoning_replay.status).toBe('unsupported');
      expect(rep.capabilities.tool_choice_required.status).toBe('partial');
      expect(rep.capabilities.tool_choice_named.status).toBe('partial');
      expect(rep.quirks.thinking_to_content).toBe(true);

      // Auth failure (401) in Probe 1 exits 1 and does not create/corrupt capabilities.local.yaml
      const authFailMock = await startMockServer((_req, res) => {
        sendJson(res, 401, { error: { message: 'Invalid API key' } });
      });
      const s2 = sandbox();
      const failRes = await s2.nbclAsync([
        'probe',
        '--host',
        'claude',
        '--endpoint',
        authFailMock.url,
        '--model',
        'bad-key-model',
      ]);
      expect(failRes.code).toBe(1);
      expect(failRes.stderr).toContain('HTTP 401');
      expect(existsSync(join(s2.home, 'capabilities.local.yaml'))).toBe(false);
    });
  });

  describe('ephemeral credential borrowing, direct loopback proxy bypass, and zero-secret redaction', () => {
    it('borrows runtime credentials from settings.json/CC Switch, bypasses dead HTTP_PROXY on loopback, and leaks zero secrets anywhere', async () => {
      const settingsSecret = 'custom-settings-opaque-secret-987654321';
      const envSecret = 'sk-env-leak-guard-ABCDEF123456';
      const urlSecret = 'urlpass-secret-777888';
      let sawAuthHeader: string | undefined;

      const mock = await startMockServer((req, res) => {
        if (req.url === '/status') {
          sendJson(res, 200, {
            running: true,
            active_targets: [
              {
                app_type: 'claude',
                provider_name: 'MyRelay',
                provider_id: 'my-relay',
                model: 'relay-secret-test',
                base_url: `http://127.0.0.1:${mock.port}`,
              },
            ],
          });
          return;
        }
        sawAuthHeader = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '');
        const body = req.json!;
        const msgs = (body.messages as Array<Record<string, unknown>>) ?? [];
        if (body.tool_choice) {
          // Deliberately echo secrets inside upstream HTTP 400 error body to test zero-secret scrubbing!
          sendJson(res, 400, {
            error: {
              message: `tool_choice rejected for key=${settingsSecret} env=${envSecret} Bearer ${settingsSecret}`,
            },
          });
        } else if (msgs.length >= 3) {
          sendJson(res, 400, {
            error: { message: `Missing thinking block (debug token=${settingsSecret})` },
          });
        } else if (Array.isArray(body.tools)) {
          sendJson(res, 200, {
            id: 'm2',
            model: 'relay-secret-test',
            content: [{ type: 'tool_use', id: 't2', name: 'nbcl_ping', input: { n: 1 } }],
          });
        } else {
          sendJson(res, 200, {
            id: 'm1',
            model: 'relay-secret-test',
            content: [{ type: 'text', text: 'ok' }],
          });
        }
      });

      const s = sandbox();
      // Store credential ONLY in ~/.claude/settings.json (not in env) + set a dead HTTP_PROXY to prove direct loopback bypass!
      s.homeFile(
        '.claude/settings.json',
        JSON.stringify({
          env: {
            ANTHROPIC_API_KEY: settingsSecret,
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`,
          },
        }),
      );

      const r = await s.nbclAsync(['probe', '--json'], {
        NBCL_CC_SWITCH_PORT: String(mock.port),
        HTTP_PROXY: 'http://127.0.0.1:1',
        HTTPS_PROXY: 'http://127.0.0.1:1',
        MY_EXTRA_TOKEN: envSecret,
      });

      expect(r.code).toBe(0);
      // Verify the credential WAS ephemerally borrowed for the upstream request
      expect(sawAuthHeader).toBe(settingsSecret);

      // Verify ZERO secrets appear in stdout, stderr, or saved capabilities.local.yaml
      const localPath = join(s.home, 'capabilities.local.yaml');
      const { raw } = validateLocalCapabilitiesFile(localPath);
      for (const surface of [r.stdout, r.stderr, raw]) {
        expect(surface).not.toContain(settingsSecret);
        expect(surface).not.toContain(envSecret);
        expect(surface).not.toContain(urlSecret);
      }

      // Also test URL userinfo & query param stripping when passed via --endpoint
      const rUrl = await s.nbclAsync([
        'probe',
        '--host',
        'claude',
        '--endpoint',
        `http://user:${urlSecret}@127.0.0.1:${mock.port}?api_key=${envSecret}`,
        '--model',
        'relay-url-secret-test',
        '--json',
      ]);
      expect(rUrl.code).toBe(0);
      const rawAfter = readFileSync(localPath, 'utf8');
      for (const surface of [rUrl.stdout, rUrl.stderr, rawAfter]) {
        expect(surface).not.toContain(urlSecret);
        expect(surface).not.toContain(envSecret);
        expect(surface).not.toContain(settingsSecret);
      }
      expect(JSON.parse(rUrl.stdout).target.base_url).toBe(`http://127.0.0.1:${mock.port}`);
    });

    it('routes via CC Switch local proxy when active target has remote base_url and preserves/scrubs Codex # bearer tokens', async () => {
      const proxyMock = await startMockServer((req, res) => {
        if (req.url === '/status') {
          sendJson(res, 200, {
            running: true,
            active_targets: [
              {
                app_type: 'claude',
                provider_name: 'RemoteRelay',
                provider_id: 'remote-relay',
                model: 'remote-alias',
                base_url: 'https://remote-relay.invalid',
              },
            ],
          });
          return;
        }
        const body = req.json!;
        const msgs = (body.messages as Array<Record<string, unknown>>) ?? [];
        if (body.tool_choice) {
          sendJson(res, 200, {
            id: 'p4',
            model: 'remote-alias',
            content: [{ type: 'tool_use', id: 't4', name: 'nbcl_ping', input: { n: 2 } }],
          });
        } else if (msgs.length >= 3) {
          sendJson(res, 200, { id: 'p3', model: 'remote-alias', content: [{ type: 'text', text: 'ok' }] });
        } else if (Array.isArray(body.tools)) {
          sendJson(res, 200, {
            id: 'p2',
            model: 'remote-alias',
            content: [{ type: 'tool_use', id: 't2', name: 'nbcl_ping', input: { n: 1 } }],
          });
        } else {
          sendJson(res, 200, { id: 'p1', model: 'remote-alias', content: [{ type: 'text', text: 'ok' }] });
        }
      });

      const s = sandbox();
      s.homeFile(
        '.claude/settings.json',
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${proxyMock.port}` } }),
      );
      const rProxy = await s.nbclAsync(['probe', '--json'], {
        NBCL_CC_SWITCH_PORT: String(proxyMock.port),
      });
      expect(rProxy.code).toBe(0);
      const proxyRep = JSON.parse(rProxy.stdout);
      expect(proxyRep.target.request_url).toBe(`http://127.0.0.1:${proxyMock.port}/v1/messages`);
      expect(proxyRep.target.base_url).toBe('https://remote-relay.invalid');
      expect(proxyRep.target.auth_source).toContain('cc-switch-proxy');

      // Codex bearer token containing '#' in TOML must not be truncated and must be scrubbed everywhere
      const hashToken = 'codex-tok#with-hash-998877';
      let sawCodexAuth = '';
      const codexMock = await startMockServer((req, res) => {
        sawCodexAuth = String(req.headers.authorization ?? '');
        const body = req.json!;
        const input = (body.input as Array<Record<string, unknown>>) ?? [];
        if (body.tool_choice) {
          sendJson(res, 400, { error: { message: `rejected ${hashToken}` } });
        } else if (input.length >= 3) {
          sendJson(res, 200, { id: 'c3', model: `echo-${hashToken}`, output: [] });
        } else if (Array.isArray(body.tools)) {
          sendJson(res, 200, {
            id: 'c2',
            model: 'codex-hash-model',
            output: [{ type: 'function_call', call_id: 'f2', name: 'nbcl_ping', arguments: '{"n":1}' }],
          });
        } else {
          sendJson(res, 200, { id: 'c1', model: `codex-hash-model`, output: [] });
        }
      });

      const s2 = sandbox();
      s2.homeFile(
        '.codex/config.toml',
        [
          'model = "codex-hash-model"',
          'model_provider = "custom"',
          '',
          '[model_providers.custom]',
          `base_url = "${codexMock.url}"`,
          `experimental_bearer_token = "${hashToken}" # inline comment`,
          '',
        ].join('\n'),
      );
      const rCodex = await s2.nbclAsync(['probe', '--host', 'codex', '--json']);
      expect(rCodex.code).toBe(0);
      expect(sawCodexAuth).toBe(`Bearer ${hashToken}`);
      const codexYaml = readFileSync(join(s2.home, 'capabilities.local.yaml'), 'utf8');
      for (const surface of [rCodex.stdout, rCodex.stderr, codexYaml]) {
        expect(surface).not.toContain(hashToken);
      }
    });

    it('probes tool_choice required/any independently when named tool_choice is rejected without rejecting required', async () => {
      const seenToolChoices: unknown[] = [];
      const mock = await startMockServer((req, res) => {
        const body = req.json!;
        const msgs = (body.messages as Array<Record<string, unknown>>) ?? [];
        if (body.tool_choice) {
          seenToolChoices.push(body.tool_choice);
          const tc = body.tool_choice as { type?: string };
          if (tc.type === 'tool') {
            sendJson(res, 400, { error: { message: 'Invalid tool_choice parameter' } });
            return;
          }
          if (tc.type === 'any') {
            sendJson(res, 200, {
              id: 'msg_tc_any',
              model: 'kimi-k3.1-pro',
              content: [{ type: 'tool_use', id: 'toolu_any', name: 'nbcl_ping', input: { n: 2 } }],
              usage: { input_tokens: 28, output_tokens: 14 },
            });
            return;
          }
        }
        if (msgs.length >= 3) {
          sendJson(res, 200, {
            id: 'msg_3',
            model: 'kimi-k3.1-pro',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 25, output_tokens: 6 },
          });
        } else if (Array.isArray(body.tools)) {
          sendJson(res, 200, {
            id: 'msg_2',
            model: 'kimi-k3.1-pro',
            content: [{ type: 'tool_use', id: 'toolu_2', name: 'nbcl_ping', input: { n: 1 } }],
            usage: { input_tokens: 30, output_tokens: 14 },
          });
        } else {
          sendJson(res, 200, {
            id: 'msg_1',
            model: 'kimi-k3.1-pro',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input_tokens: 16, output_tokens: 6 },
          });
        }
      });

      const s = sandbox();
      const res = await s.nbclAsync(
        ['probe', '--host', 'claude', '--endpoint', mock.url, '--model', 'kimi-k3.1-pro', '--json'],
        { ANTHROPIC_API_KEY: 'sk-probe-kimi-test-1234' },
      );
      expect(res.code, res.stderr).toBe(0);
      const rep = JSON.parse(res.stdout);
      expect(seenToolChoices).toEqual([
        { type: 'tool', name: 'nbcl_ping' },
        { type: 'any' },
      ]);
      expect(rep.capabilities.tool_choice_named.status).toBe('unsupported');
      expect(rep.capabilities.tool_choice_required.status).toBe('supported');
      expect(rep.token_budget.actual_total).toBeLessThan(500);
    });

    it('disables thinking on Probe 2 after observing a thinking model so all 4 probes finish <500 tokens, and falls back if thinking=disabled is rejected', async () => {
      // Case 1: DeepSeek-like thinking model supporting thinking.type="disabled" on Probe 2
      const seenBodies: Array<Record<string, unknown>> = [];
      const thinkingMock = await startMockServer((req, res) => {
        const body = req.json!;
        seenBodies.push(body);
        const msgs = (body.messages as Array<Record<string, unknown>>) ?? [];
        if (body.tool_choice) {
          sendJson(res, 400, { error: { message: 'Thinking mode does not support forced tool_choice=required or named' } });
          return;
        }
        if (msgs.length >= 3) {
          sendJson(res, 400, { error: { message: 'Missing reasoning_content in multi-turn history' } });
          return;
        }
        if (Array.isArray(body.tools)) {
          const disabled = (body.thinking as { type?: string } | undefined)?.type === 'disabled';
          sendJson(res, 200, {
            id: 'm2',
            model: 'deepseek-v4.1-flash',
            content: disabled
              ? [{ type: 'tool_use', id: 't2', name: 'nbcl_ping', input: { n: 1 } }]
              : [{ type: 'thinking', thinking: 'long chain...' }, { type: 'tool_use', id: 't2', name: 'nbcl_ping', input: {} }],
            usage: { input_tokens: 180, output_tokens: disabled ? 18 : 160 },
          });
          return;
        }
        sendJson(res, 200, {
          id: 'm1',
          model: 'deepseek-v4.1-flash',
          content: [
            { type: 'thinking', thinking: 'short' },
            { type: 'text', text: 'ok' },
          ],
          usage: { input_tokens: 20, output_tokens: 12 },
        });
      });

      const s1 = sandbox();
      const r1 = await s1.nbclAsync(
        ['probe', '--host', 'claude', '--endpoint', thinkingMock.url, '--model', 'deepseek-v4.1-flash', '--json'],
        { ANTHROPIC_API_KEY: 'sk-probe-thinking-test' },
      );
      expect(r1.code, r1.stderr).toBe(0);
      const rep1 = JSON.parse(r1.stdout);
      expect(seenBodies).toHaveLength(4);
      // Probe 1: default thinking; Probe 2: thinking disabled; Probes 3 & 4: default thinking preserved
      expect(seenBodies[0]!.thinking).toBeUndefined();
      expect(seenBodies[1]!.thinking).toEqual({ type: 'disabled' });
      expect(seenBodies[2]!.thinking).toBeUndefined();
      expect(seenBodies[3]!.thinking).toBeUndefined();
      expect(rep1.probes.every((p: { status: string }) => p.status !== 'skipped')).toBe(true);
      expect(rep1.capabilities.thinking.status).toBe('supported');
      expect(rep1.capabilities.tool_schema_strict.status).toBe('supported');
      expect(rep1.capabilities.reasoning_replay.status).toBe('partial');
      expect(rep1.capabilities.tool_choice_named.status).toBe('unsupported');
      expect(rep1.token_budget.actual_total).toBeLessThan(500);

      // Case 2: Always-on thinking model rejecting thinking.type="disabled" falls back once with max_tokens=64
      let probe2Attempts = 0;
      const alwaysOnMock = await startMockServer((req, res) => {
        const body = req.json!;
        const msgs = (body.messages as Array<Record<string, unknown>>) ?? [];
        if (body.tool_choice) {
          sendJson(res, 400, { error: { message: 'Only auto tool_choice is supported' } });
          return;
        }
        if (msgs.length >= 3) {
          sendJson(res, 200, { id: 'a3', model: 'minimax-m4', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 30, output_tokens: 8 } });
          return;
        }
        if (Array.isArray(body.tools)) {
          probe2Attempts++;
          if ((body.thinking as { type?: string } | undefined)?.type === 'disabled') {
            sendJson(res, 400, { error: { message: 'thinking type disabled is not supported on this model' } });
            return;
          }
          expect(body.max_tokens).toBe(64);
          sendJson(res, 200, {
            id: 'a2',
            model: 'minimax-m4',
            content: [
              { type: 'thinking', thinking: 'call tool' },
              { type: 'tool_use', id: 't2', name: 'nbcl_ping', input: { n: 1 } },
            ],
            usage: { input_tokens: 40, output_tokens: 25 },
          });
          return;
        }
        sendJson(res, 200, {
          id: 'a1',
          model: 'minimax-m4',
          content: [
            { type: 'thinking', thinking: 'ok' },
            { type: 'text', text: 'ok' },
          ],
          usage: { input_tokens: 15, output_tokens: 8 },
        });
      });

      const s2 = sandbox();
      const r2 = await s2.nbclAsync(
        ['probe', '--host', 'claude', '--endpoint', alwaysOnMock.url, '--model', 'minimax-m4', '--json'],
        { ANTHROPIC_API_KEY: 'sk-probe-minimax-test' },
      );
      expect(r2.code, r2.stderr).toBe(0);
      expect(probe2Attempts).toBe(2);
      const rep2 = JSON.parse(r2.stdout);
      expect(rep2.capabilities.tool_schema_strict.status).toBe('supported');
      expect(rep2.capabilities.reasoning_replay.status).toBe('supported');
      expect(rep2.token_budget.actual_total).toBeLessThan(500);
    });
  });
});
