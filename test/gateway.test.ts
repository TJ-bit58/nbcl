import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createThinGateway,
  decompressZstd,
  detectZstdCodec,
  startMockFaultServer,
  type MockFaultServer,
  type ThinGateway,
} from '../packages/gateway/src/index.js';
import { sandbox } from './helpers.js';

const CLI_BIN = resolve(__dirname, '../packages/cli/dist/bin.js');

/** Encodes bytes into a valid RFC 8878 Zstandard frame using raw blocks (works on Node 20 without native zstd). */
function encodeZstdRawFrame(input: Buffer): Buffer {
  const MAX_BLOCK = 128 * 1024;
  const parts: Buffer[] = [Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00])];
  let offset = 0;
  do {
    const end = Math.min(offset + MAX_BLOCK, input.byteLength);
    const slice = input.subarray(offset, end);
    const isLast = end >= input.byteLength ? 1 : 0;
    const header24 = isLast | (0 << 1) | (slice.byteLength << 3);
    parts.push(Buffer.from([header24 & 0xff, (header24 >> 8) & 0xff, (header24 >> 16) & 0xff]));
    parts.push(slice);
    offset = end;
  } while (offset < input.byteLength);
  return Buffer.concat(parts);
}

const servers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
});

async function track<T extends { close(): Promise<void> }>(s: T): Promise<T> {
  servers.push(s);
  return s;
}

function sendHttpRequest(opts: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; rawBody: Buffer; text: string; json: any }> {
  return new Promise((resolve, reject) => {
    const payload =
      opts.body === undefined
        ? undefined
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(opts.body, 'utf8');
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (payload !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(payload.byteLength);
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: opts.method ?? 'POST',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks);
          const text = rawBody.toString('utf8');
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody,
            text,
            json,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe('Thin Gateway Seam 3 (node:http -> 127.0.0.1:0 Thin Gateway -> Mock Fault Server)', () => {
  describe('ephemeral 127.0.0.1:0 lifecycle and same-protocol lossless passthrough', () => {
    it('binds to 127.0.0.1:0, forwards Anthropic Messages & OpenAI Responses losslessly preserving field order, and stops cleanly', async () => {
      const upstream: MockFaultServer = await track(await startMockFaultServer());
      const gw: ThinGateway = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      expect(gw.port).toBeGreaterThan(0);
      expect(gw.url).toBe(`http://127.0.0.1:${gw.port}`);

      // 1. Anthropic Messages (/v1/messages) preserving unknown fields and key order
      const anthropicBody = {
        metadata: { user_id: 'dev-1' },
        model: 'deepseek-flash',
        max_tokens: 256,
        custom_extension_field: { keep: true, order: [3, 2, 1] },
        messages: [{ role: 'user', content: 'Inspect src/index.ts' }],
      };
      const r1 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'sk-test-passthrough-only',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(anthropicBody),
      });

      expect(r1.status).toBe(200);
      expect(r1.json.type).toBe('message');
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]!.url).toBe('/v1/messages');
      expect(upstream.requests[0]!.headers['x-api-key']).toBe('sk-test-passthrough-only');
      expect(upstream.requests[0]!.body).toEqual(anthropicBody);
      expect(Object.keys(upstream.requests[0]!.body!)).toEqual(Object.keys(anthropicBody));

      // 2. OpenAI Responses (/responses and /v1/responses) preserving field order
      const responsesBody = {
        instructions: 'Follow repo conventions.',
        model: 'deepseek-v4-pro',
        store: false,
        extra_passthrough: 'preserved',
        input: [{ role: 'user', content: 'Check tests' }],
      };
      const r2 = await sendHttpRequest({
        port: gw.port,
        path: '/responses',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer sk-openai-test',
        },
        body: JSON.stringify(responsesBody),
      });

      expect(r2.status).toBe(200);
      expect(r2.json.object).toBe('response');
      expect(upstream.requests[1]!.url).toBe('/responses');
      expect(upstream.requests[1]!.headers.authorization).toBe('Bearer sk-openai-test');
      expect(upstream.requests[1]!.body).toEqual(responsesBody);
      expect(Object.keys(upstream.requests[1]!.body!)).toEqual(Object.keys(responsesBody));

      const r3 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(responsesBody),
      });
      expect(r3.status).toBe(200);
      expect(upstream.requests[2]!.url).toBe('/v1/responses');
    });

    it('never retries or fails over on upstream 400, 429, or 500 errors (orthogonal to CC Switch :15721)', async () => {
      const upstream = await track(await startMockFaultServer());
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      for (const status of [400, 429, 500] as const) {
        upstream.reset();
        upstream.rules.forceStatus = {
          status,
          body: { error: { type: 'upstream_error', code: status, message: `Simulated ${status}` } },
          headers: status === 429 ? { 'retry-after': '3' } : undefined,
        };

        const res = await sendHttpRequest({
          port: gw.port,
          path: '/v1/messages',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'hi' }] }),
        });

        expect(res.status).toBe(status);
        expect(res.json).toEqual({ error: { type: 'upstream_error', code: status, message: `Simulated ${status}` } });
        if (status === 429) {
          expect(res.headers['retry-after']).toBe('3');
        }
        // Strictly 1 upstream request: zero retry amplification!
        expect(upstream.requests).toHaveLength(1);
      }
    });
  });

  describe('Request Normalizer: zstd decompression, x-nbcl-* stripping, and OpenCode Go headers', () => {
    it('decompresses Codex CLI Content-Encoding: zstd via runtime capability detection and strips content-encoding', async () => {
      const codec = detectZstdCodec();
      expect(['native', 'fzstd']).toContain(codec);

      // Explicitly exercise BOTH Node < 22.15 pure-JS fzstd fallback AND Node >= 22.15 native zlib dispatch
      const sampleBytes = Buffer.from(JSON.stringify({ hello: 'zstd' }), 'utf8');
      const sampleFrame = encodeZstdRawFrame(sampleBytes);
      expect(detectZstdCodec({})).toBe('fzstd');
      const fzstdDecoded = decompressZstd(sampleFrame, {});
      expect(fzstdDecoded.codec).toBe('fzstd');
      expect(fzstdDecoded.buffer.toString('utf8')).toBe(sampleBytes.toString('utf8'));

      const nativeMock = { zstdDecompressSync: () => sampleBytes };
      expect(detectZstdCodec(nativeMock)).toBe('native');
      const nativeDecoded = decompressZstd(sampleFrame, nativeMock);
      expect(nativeDecoded.codec).toBe('native');
      expect(nativeDecoded.buffer.toString('utf8')).toBe(sampleBytes.toString('utf8'));

      const upstream = await track(
        await startMockFaultServer({
          rejectCompressedEncoding: true,
          rejectNbclHeaders: true,
          rejectUnderscoreBodyKeys: true,
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      const payloadObj = {
        model: 'deepseek-v4-pro',
        input: [{ role: 'user', content: 'Run tests via Responses API over zstd' }],
        store: false,
      };
      const compressed = encodeZstdRawFrame(Buffer.from(JSON.stringify(payloadObj), 'utf8'));

      const res = await sendHttpRequest({
        port: gw.port,
        path: '/v1/responses',
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'zstd',
          authorization: 'Bearer sk-codex-zstd',
        },
        body: compressed,
      });

      expect(res.status).toBe(200);
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]!.headers['content-encoding']).toBeUndefined();
      expect(upstream.requests[0]!.body).toEqual(payloadObj);
      expect(Number(upstream.requests[0]!.headers['content-length'])).toBe(
        Buffer.byteLength(JSON.stringify(payloadObj)),
      );

      // Corrupt zstd frame returns clean HTTP 400 without crashing gateway
      const badRes = await sendHttpRequest({
        port: gw.port,
        path: '/v1/responses',
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'zstd',
        },
        body: Buffer.from([0x00, 0x01, 0x02, 0x03]),
      });
      expect(badRes.status).toBe(400);
      expect(badRes.json?.error?.type).toBe('nbcl_gateway_error');
    });

    it('strips all x-nbcl-* headers on egress and never injects _-prefixed body keys', async () => {
      const upstream = await track(
        await startMockFaultServer({
          rejectNbclHeaders: true,
          rejectUnderscoreBodyKeys: true,
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'deepseek-official',
        }),
      );

      const res = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'sk-keep-me',
          'x-nbcl-trace': 'trace-123',
          'X-NBCL-Host': 'claude',
          'x-nbcl-debug-session': 'dbg-9',
        },
        body: JSON.stringify({
          model: 'deepseek-flash',
          max_tokens: 128,
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });

      expect(res.status).toBe(200);
      expect(upstream.requests).toHaveLength(1);
      const sentHeaders = Object.keys(upstream.requests[0]!.headers);
      expect(sentHeaders.some((h) => h.toLowerCase().startsWith('x-nbcl-'))).toBe(false);
      expect(upstream.requests[0]!.headers['x-api-key']).toBe('sk-keep-me');
    });

    it('preserves or synthesizes stable x-opencode-session and compliant Coding Agent User-Agent on OpenCode Go', async () => {
      const upstream = await track(
        await startMockFaultServer({
          requireOpencodeSession: true,
          requireCodingAgentUserAgent: true,
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'opencode-go',
        }),
      );

      // Turn 1 & Turn 2 without x-opencode-session and with generic library UA ("undici")
      const turn1 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'undici',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 128,
          messages: [{ role: 'user', content: 'Fix bug in parser.ts' }],
        }),
      });
      const turn2 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'axios/1.7.0',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 128,
          messages: [
            { role: 'user', content: 'Fix bug in parser.ts' },
            { role: 'assistant', content: [{ type: 'text', text: 'Checking file.' }] },
            { role: 'user', content: 'Proceed' },
          ],
        }),
      });

      expect(turn1.status).toBe(200);
      expect(turn2.status).toBe(200);
      const sess1 = upstream.requests[0]!.headers['x-opencode-session'];
      const sess2 = upstream.requests[1]!.headers['x-opencode-session'];
      expect(typeof sess1).toBe('string');
      expect(sess1).toMatch(/^ses_nbcl_/);
      expect(sess2).toBe(sess1);
      expect(upstream.requests[0]!.headers['user-agent']).toMatch(/^nbcl-coding-agent\//);

      // Explicit valid session header & Coding Agent User-Agent are preserved verbatim
      const turn3 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'x-opencode-session': 'ses_explicit_host_42',
          'user-agent': 'claude-code/2.1.0',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 128,
          messages: [{ role: 'user', content: 'Another chat' }],
        }),
      });
      expect(turn3.status).toBe(200);
      expect(upstream.requests[2]!.headers['x-opencode-session']).toBe('ses_explicit_host_42');
      expect(upstream.requests[2]!.headers['user-agent']).toBe('claude-code/2.1.0');
    });
  });

  describe('Pure-memory LRU Reasoning State Store (capture + multi-turn backfill)', () => {
    it('captures Anthropic thinking+signature from SSE stream and backfills Turn 2 tool loop without duplicating existing blocks', async () => {
      const s = sandbox();
      const upstream = await track(
        await startMockFaultServer({
          requireReasoningOnToolReplay: true,
          expectedThinkingSignature: 'sig_fault_abc123',
          turn1Mode: 'sse',
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'deepseek-official',
          cwd: s.repo,
          env: { NBCL_HOME: s.home, HOME: s.homeDir, USERPROFILE: s.homeDir },
        }),
      );

      // Turn 1: SSE stream returns thinking+signature + tool_use(toolu_fault_01)
      const turn1 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-flash',
          max_tokens: 256,
          stream: true,
          messages: [{ role: 'user', content: 'Inspect src/index.ts' }],
        }),
      });
      expect(turn1.status).toBe(200);
      expect(turn1.text).toContain('signature_delta');
      expect(turn1.text).toContain('toolu_fault_01');

      // Turn 2: client omits thinking block -> gateway backfills by tool_use_id -> upstream accepts (200)
      const turn2 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-flash',
          max_tokens: 256,
          messages: [
            { role: 'user', content: 'Inspect src/index.ts' },
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'toolu_fault_01', name: 'read_file', input: { path: 'src/index.ts' } }],
            },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'toolu_fault_01', content: 'export const x = 1;' }],
            },
          ],
        }),
      });
      expect(turn2.status).toBe(200);
      const sentMessages = upstream.requests[1]!.body!.messages as Array<Record<string, unknown>>;
      const sentAssistantContent = sentMessages[1]!.content as Array<Record<string, unknown>>;
      expect(sentAssistantContent[0]).toEqual({
        type: 'thinking',
        thinking: 'Inspecting workspace file first.',
        signature: 'sig_fault_abc123',
      });
      expect(sentAssistantContent[1]!.type).toBe('tool_use');

      // Turn 3: if client ALREADY includes thinking block, gateway must NOT duplicate it
      const turn3 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-flash',
          max_tokens: 256,
          messages: [
            { role: 'user', content: 'Inspect src/index.ts' },
            {
              role: 'assistant',
              content: [
                { type: 'thinking', thinking: 'Client kept thinking.', signature: 'sig_fault_abc123' },
                { type: 'tool_use', id: 'toolu_fault_01', name: 'read_file', input: { path: 'src/index.ts' } },
              ],
            },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'toolu_fault_01', content: 'export const x = 1;' }],
            },
          ],
        }),
      });
      expect(turn3.status).toBe(200);
      const sentContent3 = (upstream.requests[2]!.body!.messages as Array<Record<string, unknown>>)[1]!
        .content as Array<Record<string, unknown>>;
      expect(sentContent3.filter((b) => b.type === 'thinking')).toHaveLength(1);

      // Strictly pure-memory: zero files written to NBCL_HOME
      expect(readdirSync(s.home)).toEqual([]);
    });

    it('captures OpenAI Responses reasoning items (SSE and JSON) and backfills Turn 2 before function_call', async () => {
      const upstream = await track(
        await startMockFaultServer({
          requireReasoningOnToolReplay: true,
          turn1Mode: 'sse',
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'deepseek-official',
        }),
      );

      // Turn 1 SSE
      const t1 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-v4-pro',
          stream: true,
          input: [{ role: 'user', content: 'Check repo files' }],
        }),
      });
      expect(t1.status).toBe(200);
      expect(t1.text).toContain('response.completed');

      // Turn 2 omits reasoning item before function_call(call_fault_01)
      const t2 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-v4-pro',
          input: [
            { role: 'user', content: 'Check repo files' },
            {
              type: 'function_call',
              call_id: 'call_fault_01',
              name: 'read_file',
              arguments: '{"path":"src/index.ts"}',
            },
            {
              type: 'function_call_output',
              call_id: 'call_fault_01',
              output: 'export const ok = true;',
            },
          ],
        }),
      });
      expect(t2.status).toBe(200);
      const sentInput = upstream.requests[1]!.body!.input as Array<Record<string, unknown>>;
      expect(sentInput[1]!.type).toBe('reasoning');
      expect(sentInput[1]!.id).toBe('rs_fault_01');
      expect(sentInput[2]!.type).toBe('function_call');
    });

    it('falls back to session fingerprint (x-opencode-session) when tool_use_id changes and supports reasoning_content', async () => {
      const upstream = await track(
        await startMockFaultServer({
          requireReasoningOnToolReplay: true,
          turn1Mode: 'json',
          emitReasoningContentField: true,
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'opencode-go',
        }),
      );

      const t1 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'x-opencode-session': 'ses_fallback_test_1',
          'user-agent': 'claude-code/2.1.0',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 128,
          messages: [{ role: 'user', content: 'Read file' }],
        }),
      });
      expect(t1.status).toBe(200);

      // Turn 2 uses a different/synthesized tool_use_id in the SAME x-opencode-session
      const t2 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: {
          'content-type': 'application/json',
          'x-opencode-session': 'ses_fallback_test_1',
          'user-agent': 'claude-code/2.1.0',
        },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 128,
          messages: [
            { role: 'user', content: 'Read file' },
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'toolu_rewritten_999', name: 'read_file', input: { path: 'src/index.ts' } }],
            },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'toolu_rewritten_999', content: 'ok' }],
            },
          ],
        }),
      });
      expect(t2.status).toBe(200);
      const sentMsg = (upstream.requests[1]!.body!.messages as Array<Record<string, unknown>>)[1]!;
      expect(sentMsg.reasoning_content).toBe('Inspecting workspace file via reasoning_content.');
    });

    it('enforces TTL expiration, per-session LRU capacity cap, and clears all reasoning state on gateway.close()', async () => {
      let currentTime = 1_000_000;
      const upstream = await track(
        await startMockFaultServer({
          requireReasoningOnToolReplay: true,
          turn1Mode: 'json',
        }),
      );
      const gw = await createThinGateway({
        upstreamUrl: upstream.url,
        endpoint: 'deepseek-official',
        reasoningStore: {
          ttlMs: 5_000,
          maxEntriesPerSession: 2,
          now: () => currentTime,
        },
      });
      servers.push(gw);

      // Capture 3 distinct tool_use turns in the same session (capacity cap = 2 -> oldest evicted!)
      for (let i = 1; i <= 3; i++) {
        upstream.rules.customHandler = (req, res) => {
          if (req.url === '/v1/messages' && !JSON.stringify(req.body).includes('tool_result')) {
            const payload = JSON.stringify({
              id: `msg_${i}`,
              type: 'message',
              role: 'assistant',
              model: 'deepseek-flash',
              content: [
                { type: 'thinking', thinking: `thought-${i}`, signature: `sig_${i}` },
                { type: 'tool_use', id: `toolu_cap_${i}`, name: 'read_file', input: { path: `f${i}.ts` } },
              ],
            });
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) });
            res.end(payload);
            return true;
          }
          return false;
        };

        const r = await sendHttpRequest({
          port: gw.port,
          path: '/v1/messages',
          headers: { 'content-type': 'application/json', 'x-opencode-session': 'ses_lru_cap' },
          body: JSON.stringify({
            model: 'deepseek-flash',
            messages: [{ role: 'user', content: `step ${i}` }],
          }),
        });
        expect(r.status).toBe(200);
        currentTime += 100;
      }
      upstream.rules.customHandler = undefined;

      // Primary index check: toolu_cap_1 was evicted from session cap=2, while toolu_cap_3 is retained
      expect(gw.reasoningStore.hasToolCall('toolu_cap_1')).toBe(false);
      expect(gw.reasoningStore.hasToolCall('toolu_cap_2')).toBe(true);
      expect(gw.reasoningStore.hasToolCall('toolu_cap_3')).toBe(true);

      // Advance clock past TTL -> stored entries expire and Turn 2 without thinking gets 400 from upstream
      currentTime += 10_000;
      const expiredTurn2 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json', 'x-opencode-session': 'ses_lru_cap' },
        body: JSON.stringify({
          model: 'deepseek-flash',
          messages: [
            { role: 'user', content: 'step 3' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_cap_3', name: 'read_file', input: { path: 'f3.ts' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_cap_3', content: 'ok' }] },
          ],
        }),
      });
      expect(expiredTurn2.status).toBe(400);

      // Closing gateway destroys all in-memory reasoning state
      await gw.close();
      expect(gw.reasoningStore.size).toBe(0);
    });

    it('captures reasoning from gzip-compressed upstream responses, avoids duplicate anonymous Responses items, and prevents cross-turn fallback contamination', async () => {
      const upstream = await track(
        await startMockFaultServer({
          requireReasoningOnToolReplay: true,
        }),
      );

      // 1. Gzip-compressed Turn 1 Anthropic JSON response
      upstream.rules.customHandler = (req, res) => {
        if (req.url.startsWith('/v1/messages') && !JSON.stringify(req.body).includes('tool_result')) {
          const gz = zlib.gzipSync(
            Buffer.from(
              JSON.stringify({
                id: 'msg_gz_1',
                type: 'message',
                role: 'assistant',
                model: 'deepseek-flash',
                content: [
                  { type: 'thinking', thinking: 'Compressed thought', signature: 'sig_gz_1' },
                  { type: 'tool_use', id: 'toolu_gz_1', name: 'read_file', input: { path: 'a.ts' } },
                ],
              }),
              'utf8',
            ),
          );
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
            'content-length': String(gz.byteLength),
          });
          res.end(gz);
          return true;
        }
        return false;
      };

      const gw = await track(
        await createThinGateway({
          upstreamUrl: `${upstream.url}?api-version=2025-01-01`,
          endpoint: 'deepseek-official',
        }),
      );

      const gzTurn1 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
        body: JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'user', content: 'gz test' }] }),
      });
      expect(gzTurn1.status).toBe(200);
      expect(gzTurn1.headers['content-encoding']).toBe('gzip');
      // Non-secret upstream query param preserved on wire
      expect(upstream.requests[0]!.url).toBe('/v1/messages?api-version=2025-01-01');

      upstream.rules.customHandler = undefined;
      upstream.rules.expectedThinkingSignature = 'sig_gz_1';
      const gzTurn2 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-flash',
          messages: [
            { role: 'user', content: 'gz test' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_gz_1', name: 'read_file', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_gz_1', content: 'ok' }] },
          ],
        }),
      });
      expect(gzTurn2.status).toBe(200);

      // 2. Cross-turn fallback isolation: older uncaptured turn must NOT get newer turn's reasoning via session fallback
      upstream.rules.requireReasoningOnToolReplay = false;
      const multiTurn = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-flash',
          messages: [
            { role: 'user', content: 'gz test' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_old_unknown', name: 'read_file', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_old_unknown', content: 'old' }] },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_gz_1', name: 'read_file', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_gz_1', content: 'new' }] },
          ],
        }),
      });
      expect(multiTurn.status).toBe(200);
      const sentMsgs = upstream.requests.at(-1)!.body!.messages as Array<Record<string, unknown>>;
      const olderAssistant = sentMsgs[1]!.content as Array<Record<string, unknown>>;
      const newerAssistant = sentMsgs[3]!.content as Array<Record<string, unknown>>;
      expect(olderAssistant.some((b) => b.type === 'thinking')).toBe(false);
      expect(newerAssistant[0]!.type).toBe('thinking');

      // 3. Anonymous Responses SSE reasoning item (no id) must not duplicate across added + done
      upstream.rules.customHandler = (req, res) => {
        if (req.url.startsWith('/v1/responses') && req.body?.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            `event: response.output_item.added\ndata: ${JSON.stringify({
              type: 'response.output_item.added',
              output_index: 0,
              item: { type: 'reasoning', content: [] },
            })}\n\n`,
          );
          res.write(
            `event: response.output_item.done\ndata: ${JSON.stringify({
              type: 'response.output_item.done',
              output_index: 0,
              item: { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'Anon thought' }] },
            })}\n\n`,
          );
          res.write(
            `event: response.output_item.done\ndata: ${JSON.stringify({
              type: 'response.output_item.done',
              output_index: 1,
              item: { type: 'function_call', call_id: 'call_anon_1', name: 'read_file', arguments: '{}' },
            })}\n\n`,
          );
          res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_anon' } })}\n\n`);
          res.end();
          return true;
        }
        return false;
      };

      const anonT1 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'deepseek-v4-pro', stream: true, input: [{ role: 'user', content: 'anon' }] }),
      });
      expect(anonT1.status).toBe(200);
      upstream.rules.customHandler = undefined;

      const anonT2 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-v4-pro',
          input: [
            { role: 'user', content: 'anon' },
            { type: 'function_call', call_id: 'call_anon_1', name: 'read_file', arguments: '{}' },
            { type: 'function_call_output', call_id: 'call_anon_1', output: 'ok' },
          ],
        }),
      });
      expect(anonT2.status).toBe(200);
      const anonInput = upstream.requests.at(-1)!.body!.input as Array<Record<string, unknown>>;
      expect(anonInput.filter((it) => it.type === 'reasoning')).toHaveLength(1);
    });
  });

  describe('Request Normalizer: conservative capability downgrade (unsupported vs unknown)', () => {
    it('downgrades thinking-mode tool_choice (any/required/named -> auto) ONLY when explicitly unsupported', async () => {
      // 1. deepseek-official marks tool_choice_required & tool_choice_named as unsupported in thinking mode
      const upstream = await track(
        await startMockFaultServer({
          rejectForcedToolChoice: true,
        }),
      );
      const gwDeepseek = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'deepseek-official',
        }),
      );

      // Anthropic { type: 'any' } with thinking enabled -> downgraded to { type: 'auto' }
      const r1 = await sendHttpRequest({
        port: gwDeepseek.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-flash',
          thinking: { type: 'enabled' },
          tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
          tool_choice: { type: 'any' },
          messages: [{ role: 'user', content: 'read file' }],
        }),
      });
      expect(r1.status).toBe(200);
      expect(upstream.requests[0]!.body!.tool_choice).toEqual({ type: 'auto' });

      // Anthropic { type: 'tool', name: 'read_file' } with default-on thinking -> downgraded to { type: 'auto' }
      const r2 = await sendHttpRequest({
        port: gwDeepseek.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-flash',
          tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
          tool_choice: { type: 'tool', name: 'read_file' },
          messages: [{ role: 'user', content: 'read file' }],
        }),
      });
      expect(r2.status).toBe(200);
      expect(upstream.requests[1]!.body!.tool_choice).toEqual({ type: 'auto' });

      // Explicit thinking: { type: 'disabled' } on deepseek-official preserves tool_choice (not thinking mode)
      upstream.rules.rejectForcedToolChoice = false;
      const r3 = await sendHttpRequest({
        port: gwDeepseek.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-flash',
          thinking: { type: 'disabled' },
          tools: [{ name: 'read_file', input_schema: { type: 'object', properties: {} } }],
          tool_choice: { type: 'any' },
          messages: [{ role: 'user', content: 'read file' }],
        }),
      });
      expect(r3.status).toBe(200);
      expect(upstream.requests[2]!.body!.tool_choice).toEqual({ type: 'any' });

      // 2. OpenAI Responses on opencode-go + glm-5.4 (tool_choice_required & named unsupported)
      upstream.reset();
      upstream.rules.rejectForcedToolChoice = true;
      const gwOpencode = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'opencode-go',
        }),
      );

      const r4 = await sendHttpRequest({
        port: gwOpencode.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'glm-5.4',
          tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } }],
          tool_choice: 'required',
          input: [{ role: 'user', content: 'read file' }],
        }),
      });
      expect(r4.status).toBe(200);
      expect(upstream.requests[0]!.body!.tool_choice).toBe('auto');

      const r5 = await sendHttpRequest({
        port: gwOpencode.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'glm-5.4',
          tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } }],
          tool_choice: { type: 'function', name: 'read_file' },
          input: [{ role: 'user', content: 'read file' }],
        }),
      });
      expect(r5.status).toBe(200);
      expect(upstream.requests[1]!.body!.tool_choice).toBe('auto');

      // tool_choice_none: unsupported on opencode-go + glm-5.4 -> downgraded to 'auto'
      const r6 = await sendHttpRequest({
        port: gwOpencode.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'glm-5.4',
          tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } }],
          tool_choice: 'none',
          input: [{ role: 'user', content: 'read file' }],
        }),
      });
      expect(r6.status).toBe(200);
      expect(upstream.requests[2]!.body!.tool_choice).toBe('auto');
    });

    it('downgrades illegal tools[].type="custom" when unsupported or restricted by endpoint overlay', async () => {
      const upstream = await track(
        await startMockFaultServer({
          rejectCustomTools: true,
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'deepseek-official',
        }),
      );

      // Anthropic: deepseek-official rejects type: "custom" -> strip type on schema tool, drop schema-less custom
      const r1 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-flash',
          tools: [
            {
              type: 'custom',
              name: 'read_file',
              description: 'Read a file',
              input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
            },
            { type: 'custom', name: 'freeform_only' },
          ],
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(r1.status).toBe(200);
      expect(upstream.requests[0]!.body!.tools).toEqual([
        {
          name: 'read_file',
          description: 'Read a file',
          input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      ]);

      // Responses: deepseek-official allows custom apply_patch only
      upstream.reset();
      upstream.rules.rejectCustomTools = 'except-apply-patch';
      const r2 = await sendHttpRequest({
        port: gw.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-v4-pro',
          tools: [
            { type: 'custom', name: 'apply_patch', description: 'Apply patch' },
            { type: 'custom', name: 'custom_shell', description: 'Illegal custom tool' },
            { type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } },
          ],
          input: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(r2.status).toBe(200);
      expect(upstream.requests[0]!.body!.tools).toEqual([
        { type: 'custom', name: 'apply_patch', description: 'Apply patch' },
        { type: 'function', name: 'read_file', parameters: { type: 'object', properties: {} } },
      ]);
    });

    it('passes tool_choice and tools[].type="custom" through untouched on unknown endpoints, and honors local probe overlays', async () => {
      const s = sandbox();
      const upstream = await track(await startMockFaultServer());

      // 1. Unprobed generic-relay (all capabilities unknown) -> strictly passthrough untouched!
      const gwUnknown = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
          cwd: s.repo,
          env: { NBCL_HOME: s.home, HOME: s.homeDir, USERPROFILE: s.homeDir },
        }),
      );

      const anthropicUnknown = await sendHttpRequest({
        port: gwUnknown.port,
        path: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'unprobed-custom-model',
          thinking: { type: 'enabled' },
          tools: [
            {
              type: 'custom',
              name: 'read_file',
              input_schema: { type: 'object', properties: {} },
            },
          ],
          tool_choice: { type: 'any' },
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(anthropicUnknown.status).toBe(200);
      expect(upstream.requests[0]!.body!.tool_choice).toEqual({ type: 'any' });
      expect((upstream.requests[0]!.body!.tools as Array<Record<string, unknown>>)[0]!.type).toBe('custom');

      const responsesUnknown = await sendHttpRequest({
        port: gwUnknown.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'unprobed-custom-model',
          tools: [{ type: 'custom', name: 'custom_exec' }],
          tool_choice: 'required',
          input: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(responsesUnknown.status).toBe(200);
      expect(upstream.requests[1]!.body!.tool_choice).toBe('required');
      expect((upstream.requests[1]!.body!.tools as Array<Record<string, unknown>>)[0]!.type).toBe('custom');

      // 2. Once nbcl probe writes unsupported evidence into capabilities.local.yaml, downgrade activates!
      s.userFile(
        'capabilities.local.yaml',
        `entries:\n` +
          `  - provider: relay\n` +
          `    endpoint: generic-relay\n` +
          `    model_id: probed-relay-model\n` +
          `    base_url: ${upstream.url}\n` +
          `    capabilities:\n` +
          `      tool_choice_required:\n` +
          `        status: unsupported\n` +
          `        evidence: probe-400\n` +
          `      custom_tools:\n` +
          `        status: unsupported\n` +
          `        evidence: probe-422\n`,
      );

      upstream.reset();
      upstream.rules.rejectForcedToolChoice = true;
      upstream.rules.rejectCustomTools = true;

      const gwProbed = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
          cwd: s.repo,
          env: { NBCL_HOME: s.home, HOME: s.homeDir, USERPROFILE: s.homeDir },
        }),
      );

      const probedRes = await sendHttpRequest({
        port: gwProbed.port,
        path: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'probed-relay-model',
          tools: [
            { type: 'custom', name: 'tool_with_schema', parameters: { type: 'object', properties: {} } },
            { type: 'custom', name: 'tool_no_schema' },
          ],
          tool_choice: 'required',
          input: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(probedRes.status).toBe(200);
      expect(upstream.requests[0]!.body!.tool_choice).toBe('auto');
      expect(upstream.requests[0]!.body!.tools).toEqual([
        { type: 'function', name: 'tool_with_schema', parameters: { type: 'object', properties: {} } },
      ]);
    });
  });

  describe('nbcl gateway start (Seam 1: CLI subprocess)', () => {
    it('lists gateway under Advanced commands in --help and supports gateway --help / start --help', () => {
      const s = sandbox();
      const rootHelp = s.nbcl(['--help']);
      expect(rootHelp.code).toBe(0);
      expect(rootHelp.stdout).toMatch(/Advanced commands:[\s\S]*^\s+gateway\s+/m);
      expect(rootHelp.stdout).not.toMatch(/^\s+gateway\s+.*\(planned\)/m);

      const gwHelp = s.nbcl(['gateway', '--help']);
      expect(gwHelp.code).toBe(0);
      expect(gwHelp.stdout).toContain('nbcl gateway start');
      expect(gwHelp.stdout).toContain('--port');
      expect(gwHelp.stdout).toContain('--host');

      const startHelp = s.nbcl(['gateway', 'start', '--help']);
      expect(startHelp.code).toBe(0);
      expect(startHelp.stdout).toContain('--port');
    });

    it('rejects invalid subcommands, invalid --port, invalid --host, and --show-secrets with exit 2', () => {
      const s = sandbox();
      expect(s.nbcl(['gateway']).code).toBe(2);
      expect(s.nbcl(['gateway', 'bogus']).code).toBe(2);
      expect(s.nbcl(['gateway', 'start', '--port', '99999']).code).toBe(2);
      expect(s.nbcl(['gateway', 'start', '--port', 'abc']).code).toBe(2);
      expect(s.nbcl(['gateway', 'start', '--host', 'vim']).code).toBe(2);
      expect(s.nbcl(['gateway', 'start', '--show-secrets']).code).toBe(2);
    });

    it('starts on 127.0.0.1:0 via CLI, redacts secrets in output, and proxies live requests to mock upstream', async () => {
      const s = sandbox();
      const upstream = await track(
        await startMockFaultServer({
          rejectNbclHeaders: true,
          requireReasoningOnToolReplay: true,
          turn1Mode: 'json',
        }),
      );

      s.projectFile('config.yaml', 'endpoint: deepseek-official\n');
      const secret = 'sk-ant-cli-secret-999999999';
      const child = spawn(
        process.execPath,
        [CLI_BIN, 'gateway', 'start', '--port', '0', '--host', 'claude'],
        {
          cwd: s.repo,
          env: {
            PATH: process.env.PATH ?? '',
            SystemRoot: process.env.SystemRoot ?? '',
            NBCL_HOME: s.home,
            HOME: s.homeDir,
            USERPROFILE: s.homeDir,
            NBCL_CC_SWITCH_PORT: '0',
            ANTHROPIC_BASE_URL: `${upstream.url}?api_key=${secret}`,
            ANTHROPIC_API_KEY: secret,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      try {
        const boundPort = await new Promise<number>((resolvePort, rejectPort) => {
          const timer = setTimeout(() => {
            rejectPort(new Error(`Timed out waiting for gateway startup. stdout=${stdout} stderr=${stderr}`));
          }, 10_000);
          child.stdout.on('data', (chunk: string) => {
            stdout += chunk;
            const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
            if (m) {
              clearTimeout(timer);
              resolvePort(Number(m[1]));
            }
          });
          child.stderr.on('data', (chunk: string) => {
            stderr += chunk;
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            rejectPort(new Error(`Gateway exited prematurely (${code}). stdout=${stdout} stderr=${stderr}`));
          });
        });

        expect(boundPort).toBeGreaterThan(0);
        // Zero-secret redaction redline
        expect(stdout).not.toContain(secret);
        expect(stderr).not.toContain(secret);

        // Turn 1 through CLI-started gateway
        const t1 = await sendHttpRequest({
          port: boundPort,
          path: '/v1/messages',
          headers: { 'content-type': 'application/json', 'x-nbcl-trace': 'cli-1' },
          body: JSON.stringify({
            model: 'deepseek-flash',
            messages: [{ role: 'user', content: 'Inspect repo' }],
          }),
        });
        expect(t1.status).toBe(200);

        // Turn 2 omitting thinking block -> CLI-started gateway backfills and succeeds!
        const t2 = await sendHttpRequest({
          port: boundPort,
          path: '/v1/messages',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'deepseek-flash',
            messages: [
              { role: 'user', content: 'Inspect repo' },
              {
                role: 'assistant',
                content: [{ type: 'tool_use', id: 'toolu_fault_01', name: 'read_file', input: { path: 'src/index.ts' } }],
              },
              {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'toolu_fault_01', content: 'ok' }],
              },
            ],
          }),
        });
        expect(t2.status).toBe(200);
      } finally {
        child.kill();
        await new Promise<void>((resolveExit) => {
          if (child.exitCode !== null || child.killed) {
            child.once('close', () => resolveExit());
            setTimeout(resolveExit, 500);
          } else {
            resolveExit();
          }
        });
      }
    });
  });
});
