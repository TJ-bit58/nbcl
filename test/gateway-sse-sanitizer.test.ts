import http from 'node:http';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createThinGateway,
  SseFramer,
  startMockFaultServer,
  type SseFrame,
} from '../packages/gateway/src/index.js';
import { sandbox } from './helpers.js';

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

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
  frames: SseFrame[];
}

function sendRequest(opts: {
  port: number;
  path: string;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
}): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(opts.body), 'utf8');
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        path: opts.path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(payload.byteLength),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          const framer = new SseFramer();
          const frames = [...framer.push(buf), ...framer.flush()];
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json,
            frames,
          });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function parseJsonEvents(frames: SseFrame[]): Array<{ event?: string; data: Record<string, unknown> }> {
  const out: Array<{ event?: string; data: Record<string, unknown> }> = [];
  for (const f of frames) {
    if (!f.hasData || !f.data || f.data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(f.data) as Record<string, unknown>;
      out.push({ event: f.event, data: parsed });
    } catch {
      // ignore non-JSON frames
    }
  }
  return out;
}

describe('Thin Gateway SSE Sanitizer (Seam 3: node:http -> Thin Gateway -> Mock Fault Server)', () => {
  describe('zero-TTFT streaming and single-tool-block short-time buffering', () => {
    it('flushes thinking and text deltas immediately while buffering a single tool_use block until content_block_stop', async () => {
      let releaseToolPart2!: () => void;
      let releaseToolStart!: () => void;
      const toolStartGate = new Promise<void>((r) => {
        releaseToolStart = r;
      });
      const toolPart2Gate = new Promise<void>((r) => {
        releaseToolPart2 = r;
      });

      const upstream = await track(
        await startMockFaultServer({
          customHandler: (_req, res) => {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
            res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_rt' } })}\n\n`);
            res.write(
              `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`,
            );
            res.write(
              `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'fast thought' } })}\n\n`,
            );
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
            res.write(
              `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })}\n\n`,
            );
            res.write(
              `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'fast text' } })}\n\n`,
            );
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`);

            void toolStartGate.then(async () => {
              res.write(
                `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_buf_1', name: 'read_file', input: {} } })}\n\n`,
              );
              res.write(
                `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts",' } })}\n\n`,
              );
              await toolPart2Gate;
              res.write(
                `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"limit":"5",}' } })}\n\n`,
              );
              res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 2 })}\n\n`);
              res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
              res.end();
            });
            return true;
          },
        }),
      );

      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      const body = JSON.stringify({
        model: 'deepseek-flash',
        stream: true,
        tools: [
          {
            name: 'read_file',
            input_schema: {
              type: 'object',
              properties: { path: { type: 'string' }, limit: { type: 'integer' } },
              required: ['path'],
            },
          },
        ],
        messages: [{ role: 'user', content: 'read' }],
      });

      const observedBeforeToolStop: string[] = [];
      let sawTextBeforeToolGate = false;
      let sawToolBeforePart2 = false;

      const finalData = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: gw.port,
            path: '/v1/messages',
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
          },
          (res) => {
            let acc = '';
            res.on('data', (chunk: Buffer) => {
              const s = chunk.toString('utf8');
              acc += s;
              if (!sawTextBeforeToolGate && acc.includes('fast thought') && acc.includes('fast text')) {
                sawTextBeforeToolGate = true;
                releaseToolStart();
                setTimeout(() => {
                  observedBeforeToolStop.push(acc);
                  sawToolBeforePart2 = acc.includes('toolu_buf_1');
                  releaseToolPart2();
                }, 40);
              }
            });
            res.on('end', () => resolve(acc));
          },
        );
        req.on('error', reject);
        req.end(body);
      });

      expect(sawTextBeforeToolGate).toBe(true);
      expect(sawToolBeforePart2).toBe(false);
      expect(finalData).toContain('toolu_buf_1');
      expect(finalData).toContain('{\\"path\\":\\"a.ts\\",\\"limit\\":5}');
    });
  });

  describe('sparse content_block index continuous renumbering', () => {
    it('renumbers jumping Anthropic content_block indices (0, 5, 9 -> 0, 1, 2) consistently across start/delta/stop', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'sparse-indices', indices: [0, 5, 9] },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      const res = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: {
          model: 'deepseek-flash',
          stream: true,
          tools: [{ name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
          messages: [{ role: 'user', content: 'hi' }],
        },
      });

      expect(res.status).toBe(200);
      const events = parseJsonEvents(res.frames);
      const indexed = events.filter((e) => typeof e.data.index === 'number');
      const seenIndices = [...new Set(indexed.map((e) => e.data.index as number))];
      expect(seenIndices).toEqual([0, 1, 2]);

      // Verify start/delta/stop match for every block
      for (const idx of [0, 1, 2]) {
        expect(events.some((e) => e.data.type === 'content_block_start' && e.data.index === idx)).toBe(true);
        expect(events.some((e) => e.data.type === 'content_block_delta' && e.data.index === idx)).toBe(true);
        expect(events.some((e) => e.data.type === 'content_block_stop' && e.data.index === idx)).toBe(true);
      }
      expect(events.at(-1)!.data.type).toBe('message_stop');
    });

    it('renumbers jumping OpenAI Responses output_index (0, 5 -> 0, 1)', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'sparse-indices', indices: [0, 5] },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      const res = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: {
          model: 'deepseek-v4-pro',
          stream: true,
          tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
          input: [{ role: 'user', content: 'hi' }],
        },
      });

      expect(res.status).toBe(200);
      const events = parseJsonEvents(res.frames);
      const outputIndices = [
        ...new Set(events.filter((e) => typeof e.data.output_index === 'number').map((e) => e.data.output_index as number)),
      ];
      expect(outputIndices).toEqual([0, 1]);
      expect(events.at(-1)!.data.type).toBe('response.completed');
    });
  });

  describe('HTTP 200 in-stream bare errors and premature disconnect conversion', () => {
    it('converts pre-first-byte HTTP 200 bare error frame into standard HTTP error status', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'http200-error-before-first-byte', errorStatus: 503, errorMessage: 'Relay upstream overloaded' },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      const res = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });

      expect(res.status).toBe(503);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.json?.error?.message).toContain('Relay upstream overloaded');
    });

    it('converts pre-first-byte raw JSON error dumped into text/event-stream into HTTP error status', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'http200-raw-json-error', errorStatus: 429, errorMessage: 'Rate limit exceeded on relay' },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      const res = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: { model: 'deepseek-v4-pro', stream: true, input: [{ role: 'user', content: 'hi' }] },
      });

      expect(res.status).toBe(429);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.json?.error?.message).toContain('Rate limit exceeded on relay');
    });

    it('converts mid-stream HTTP 200 bare error frame into standard SSE error event (Anthropic & Responses)', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'http200-error-mid-stream', errorMessage: 'Mid-stream channel reset' },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      const anth = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(anth.status).toBe(200);
      const anthEvents = parseJsonEvents(anth.frames);
      expect(anthEvents.some((e) => e.event === 'error' && e.data.type === 'error')).toBe(true);
      expect(anth.text).toContain('Mid-stream channel reset');
      expect(anthEvents.some((e) => e.data.type === 'message_stop')).toBe(false);

      const resp = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: { model: 'deepseek-v4-pro', stream: true, input: [{ role: 'user', content: 'hi' }] },
      });
      expect(resp.status).toBe(200);
      const respEvents = parseJsonEvents(resp.frames);
      expect(respEvents.some((e) => e.event === 'error' && e.data.type === 'error')).toBe(true);
      expect(resp.text).toContain('Mid-stream channel reset');
      expect(respEvents.some((e) => e.data.type === 'response.completed')).toBe(false);
    });

    it('converts premature disconnect missing message_stop / response.completed into HTTP 502 (pre-byte) or SSE error (mid-stream)', async () => {
      const upstream = await track(await startMockFaultServer());
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      // 1. Pre-first-byte EOF -> HTTP 502
      upstream.rules.sseFault = { kind: 'premature-eof-before-first-byte' };
      const preEof = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(preEof.status).toBe(502);
      expect(preEof.headers['content-type']).toContain('application/json');

      // 2. Mid-stream EOF missing Anthropic message_stop -> SSE error
      upstream.rules.sseFault = { kind: 'premature-eof-mid-stream' };
      const anthEof = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(anthEof.status).toBe(200);
      expect(parseJsonEvents(anthEof.frames).at(-1)).toMatchObject({
        event: 'error',
        data: { type: 'error' },
      });

      // 3. Mid-stream EOF missing OpenAI Responses response.completed -> SSE error
      const respEof = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: { model: 'deepseek-v4-pro', stream: true, input: [{ role: 'user', content: 'hi' }] },
      });
      expect(respEof.status).toBe(200);
      expect(parseJsonEvents(respEof.frames).at(-1)).toMatchObject({
        event: 'error',
        data: { type: 'error' },
      });
    });
  });

  describe('slow-thinking keepalive heartbeat (configurable threshold)', () => {
    it('injects Anthropic event: ping during pre-header TTFB wait and mid-stream silence, then completes normally', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'slow-thinking', preHeaderDelayMs: 110, midStreamDelayMs: 110 },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
          sseSanitizer: { keepaliveHeartbeatMs: 40 },
        }),
      );

      const res = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'think deeply' }] },
      });

      expect(res.status).toBe(200);
      const events = parseJsonEvents(res.frames);
      const pings = events.filter((e) => e.event === 'ping' && e.data.type === 'ping');
      expect(pings.length).toBeGreaterThanOrEqual(2);
      expect(events.at(-1)!.data.type).toBe('message_stop');
    });

    it('injects OpenAI Responses : keep-alive comments during slow thinking wait and mid-stream silence', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'slow-thinking', preHeaderDelayMs: 110, midStreamDelayMs: 110 },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
          sseSanitizer: { keepaliveHeartbeatMs: 40 },
        }),
      );

      const res = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: { model: 'deepseek-v4-pro', stream: true, input: [{ role: 'user', content: 'think deeply' }] },
      });

      expect(res.status).toBe(200);
      const keepAlives = res.frames.filter((f) => f.isCommentOnly && f.comments.includes('keep-alive'));
      expect(keepAlives.length).toBeGreaterThanOrEqual(2);
      expect(parseJsonEvents(res.frames).at(-1)!.data.type).toBe('response.completed');
    });
  });

  describe('feature-gated <think>...</think> pollution splitting and Reasoning State Store integration', () => {
    it('leaves <think> tags in text 100% untouched when thinking_to_content is OFF (protects code snippets)', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'think-tag-pollution' },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay', // thinking_to_content defaults to false
        }),
      );

      const res = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'show tag example' }] },
      });

      expect(res.status).toBe(200);
      const events = parseJsonEvents(res.frames);
      expect(events.some((e) => e.data.type === 'content_block_start' && (e.data.content_block as any)?.type === 'thinking')).toBe(
        false,
      );
      const combinedText = events
        .filter((e) => e.data.type === 'content_block_delta' && (e.data.delta as any)?.type === 'text_delta')
        .map((e) => String((e.data.delta as any).text))
        .join('');
      expect(combinedText).toContain('<think>Inspecting file before calling tool.</think>');
    });

    it('splits <think>...</think> into structured thinking blocks and records to Reasoning State Store when enabled via local probe quirk', async () => {
      const s = sandbox();
      const upstream = await track(
        await startMockFaultServer({
          requireReasoningOnToolReplay: true,
          sseFault: { kind: 'think-tag-pollution', includeToolUse: true },
        }),
      );

      // Local probe evidence enables thinking_to_content for this endpoint/model
      s.userFile(
        'capabilities.local.yaml',
        `entries:\n` +
          `  - provider: relay\n` +
          `    endpoint: generic-relay\n` +
          `    model_id: polluted-relay-model\n` +
          `    base_url: ${upstream.url}\n` +
          `    quirks:\n` +
          `      thinking_to_content: true\n` +
          `    capabilities:\n` +
          `      reasoning_replay:\n` +
          `        status: partial\n`,
      );

      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
          cwd: s.repo,
          env: { NBCL_HOME: s.home, HOME: s.homeDir, USERPROFILE: s.homeDir },
        }),
      );

      // Turn 1: polluted <think>...</think> in text deltas + tool_use
      const t1 = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: {
          model: 'polluted-relay-model',
          stream: true,
          tools: [{ name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
          messages: [{ role: 'user', content: 'read file' }],
        },
      });
      expect(t1.status).toBe(200);
      const events = parseJsonEvents(t1.frames);

      const thinkingText = events
        .filter((e) => e.data.type === 'content_block_delta' && (e.data.delta as any)?.type === 'thinking_delta')
        .map((e) => String((e.data.delta as any).thinking))
        .join('');
      const plainText = events
        .filter((e) => e.data.type === 'content_block_delta' && (e.data.delta as any)?.type === 'text_delta')
        .map((e) => String((e.data.delta as any).text))
        .join('');

      expect(thinkingText).toBe('Inspecting file before calling tool.');
      expect(plainText).toBe('Opening src/index.ts now.');
      expect(plainText).not.toContain('<think>');

      // Indices are continuous 0 (thinking), 1 (text), 2 (tool_use)
      const startBlocks = events
        .filter((e) => e.data.type === 'content_block_start')
        .map((e) => ({ index: e.data.index, type: (e.data.content_block as any).type }));
      expect(startBlocks).toEqual([
        { index: 0, type: 'thinking' },
        { index: 1, type: 'text' },
        { index: 2, type: 'tool_use' },
      ]);

      // Turn 2: Host omits thinking block -> gateway backfills split thinking from Reasoning State Store -> upstream 200!
      upstream.rules.sseFault = undefined;
      const t2 = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: {
          model: 'polluted-relay-model',
          messages: [
            { role: 'user', content: 'read file' },
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'toolu_think_split_1', name: 'read_file', input: { path: 'src/index.ts' } }],
            },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'toolu_think_split_1', content: 'export const ok = true;' }],
            },
          ],
        },
      });
      expect(t2.status).toBe(200);
      const sentAssistant = (upstream.requests[1]!.body!.messages as Array<Record<string, unknown>>)[1]!;
      expect((sentAssistant.content as Array<Record<string, unknown>>)[0]).toEqual({
        type: 'thinking',
        thinking: 'Inspecting file before calling tool.',
      });
    });

    it('splits <think>...</think> in OpenAI Responses output_text.delta when thinking_to_content is enabled and backfills Turn 2', async () => {
      const upstream = await track(
        await startMockFaultServer({
          requireReasoningOnToolReplay: true,
          sseFault: { kind: 'think-tag-pollution', includeToolUse: true },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
          sseSanitizer: { thinkingToContent: true },
        }),
      );

      const t1 = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: {
          model: 'deepseek-v4-pro',
          stream: true,
          tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
          input: [{ role: 'user', content: 'read file' }],
        },
      });
      expect(t1.status).toBe(200);
      const events = parseJsonEvents(t1.frames);
      const reasoningDeltas = events
        .filter((e) => e.data.type === 'response.reasoning_text.delta')
        .map((e) => String(e.data.delta))
        .join('');
      const outputDeltas = events
        .filter((e) => e.data.type === 'response.output_text.delta')
        .map((e) => String(e.data.delta))
        .join('');
      expect(reasoningDeltas).toBe('Inspecting file before calling tool.');
      expect(outputDeltas).toBe('Opening src/index.ts now.');
      expect(outputDeltas).not.toContain('<think>');

      // Turn 2 omitting reasoning item -> backfilled from ReasoningStateStore
      upstream.rules.sseFault = undefined;
      const t2 = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: {
          model: 'deepseek-v4-pro',
          input: [
            { role: 'user', content: 'read file' },
            { type: 'function_call', call_id: 'call_think_split_1', name: 'read_file', arguments: '{"path":"src/index.ts"}' },
            { type: 'function_call_output', call_id: 'call_think_split_1', output: 'ok' },
          ],
        },
      });
      expect(t2.status).toBe(200);
      const sentInput = upstream.requests[1]!.body!.input as Array<Record<string, unknown>>;
      expect(sentInput[1]!.type).toBe('reasoning');
    });
  });

  describe('tool argument lossless repair, Schema normalization, and truncated/missing-required redlines', () => {
    const toolsAnthropic = [
      {
        name: 'read_file',
        input_schema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            limit: { type: 'integer' },
            recursive: { type: 'boolean' },
          },
          required: ['path'],
        },
      },
    ];
    const toolsResponses = [
      {
        type: 'function',
        name: 'read_file',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            limit: { type: 'integer' },
            recursive: { type: 'boolean' },
          },
          required: ['path'],
        },
      },
    ];

    it('repairs trailing comma and normalizes Schema types ("10" -> 10, "true" -> true) on both Anthropic and Responses', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'tool-repairable-args' },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      // Anthropic
      const anth = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, tools: toolsAnthropic, messages: [{ role: 'user', content: 'read' }] },
      });
      expect(anth.status).toBe(200);
      const anthEvents = parseJsonEvents(anth.frames);
      const inputDelta = anthEvents.find(
        (e) => e.data.type === 'content_block_delta' && (e.data.delta as any)?.type === 'input_json_delta',
      );
      expect(inputDelta).toBeDefined();
      expect(JSON.parse(String((inputDelta!.data.delta as any).partial_json))).toEqual({
        path: 'src/index.ts',
        limit: 10,
        recursive: true,
      });

      // OpenAI Responses
      const resp = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: { model: 'deepseek-v4-pro', stream: true, tools: toolsResponses, input: [{ role: 'user', content: 'read' }] },
      });
      expect(resp.status).toBe(200);
      const respEvents = parseJsonEvents(resp.frames);
      const doneCall = respEvents.find(
        (e) => e.data.type === 'response.output_item.done' && (e.data.item as any)?.type === 'function_call',
      );
      expect(doneCall).toBeDefined();
      expect(JSON.parse(String((doneCall!.data.item as any).arguments))).toEqual({
        path: 'src/index.ts',
        limit: 10,
        recursive: true,
      });
      const completed = respEvents.find((e) => e.data.type === 'response.completed');
      const completedCall = ((completed?.data.response as any)?.output ?? []).find((x: any) => x.type === 'function_call');
      expect(JSON.parse(String(completedCall.arguments))).toEqual({
        path: 'src/index.ts',
        limit: 10,
        recursive: true,
      });
    });

    it('SAFETY REDLINE: rejects truncated tool JSON without guess-closing and emits standard SSE error (Anthropic & Responses)', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'tool-truncated-json' },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      const anth = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, tools: toolsAnthropic, messages: [{ role: 'user', content: 'read' }] },
      });
      expect(anth.status).toBe(200);
      const anthEvents = parseJsonEvents(anth.frames);
      expect(anth.text).not.toContain('toolu_trunc_1');
      expect(anthEvents.some((e) => e.event === 'error' && e.data.type === 'error')).toBe(true);
      expect(anthEvents.some((e) => e.data.type === 'message_stop')).toBe(false);

      const resp = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: { model: 'deepseek-v4-pro', stream: true, tools: toolsResponses, input: [{ role: 'user', content: 'read' }] },
      });
      expect(resp.status).toBe(200);
      const respEvents = parseJsonEvents(resp.frames);
      expect(resp.text).not.toContain('call_trunc_1');
      expect(respEvents.some((e) => e.event === 'error' && e.data.type === 'error')).toBe(true);
      expect(respEvents.some((e) => e.data.type === 'response.completed')).toBe(false);
    });

    it('SAFETY REDLINE: rejects tool call missing required schema field without fabricating defaults and emits SSE error', async () => {
      const upstream = await track(
        await startMockFaultServer({
          sseFault: { kind: 'tool-missing-required' },
        }),
      );
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
        }),
      );

      const anth = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, tools: toolsAnthropic, messages: [{ role: 'user', content: 'read' }] },
      });
      expect(anth.status).toBe(200);
      const anthEvents = parseJsonEvents(anth.frames);
      expect(anth.text).not.toContain('toolu_missing_req_1');
      expect(anthEvents.some((e) => e.event === 'error' && e.data.type === 'error')).toBe(true);

      const resp = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: { model: 'deepseek-v4-pro', stream: true, tools: toolsResponses, input: [{ role: 'user', content: 'read' }] },
      });
      expect(resp.status).toBe(200);
      const respEvents = parseJsonEvents(resp.frames);
      expect(resp.text).not.toContain('call_missing_req_1');
      expect(respEvents.some((e) => e.event === 'error' && e.data.type === 'error')).toBe(true);
    });

    it('rejects abrupt EOF mid-tool-block (without content_block_stop), handles overlay thinking_to_content, pre-header keepalive + HTTP 500, and gzipped SSE', async () => {
      const s = sandbox();
      // Custom project-level Endpoint Capability Overlay enabling thinking_to_content: true
      s.projectFile(
        'endpoints/polluted-overlay.yaml',
        `provider: relay\n` +
          `endpoint: polluted-overlay\n` +
          `protocols:\n` +
          `  - anthropic-messages\n` +
          `model_id: "*"\n` +
          `canonical_model: "*"\n` +
          `sse_sanitization:\n` +
          `  reindex_content_blocks: true\n` +
          `  intercept_http200_errors: true\n` +
          `  keepalive_heartbeat_ms: 40\n` +
          `  thinking_to_content: true\n` +
          `  repair_tool_json_syntax: true\n`,
      );

      const upstream = await track(await startMockFaultServer());
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'polluted-overlay',
          cwd: s.repo,
          env: { NBCL_HOME: s.home, HOME: s.homeDir, USERPROFILE: s.homeDir },
        }),
      );

      // 1. Endpoint Overlay sse_sanitization.thinking_to_content: true activates <think> splitting
      upstream.rules.sseFault = { kind: 'think-tag-pollution' };
      const overlayRes = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(overlayRes.status).toBe(200);
      const overlayEvents = parseJsonEvents(overlayRes.frames);
      expect(
        overlayEvents.some(
          (e) => e.data.type === 'content_block_delta' && (e.data.delta as any)?.type === 'thinking_delta',
        ),
      ).toBe(true);
      upstream.rules.sseFault = undefined;

      // 2. Abrupt EOF while tool_use block is still buffered (no content_block_stop) -> SSE error, tool never emitted
      upstream.rules.customHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_abrupt' } })}\n\n`);
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_abrupt_eof', name: 'read_file', input: {} } })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts' } })}\n\n`,
        );
        res.end();
        return true;
      };
      const abruptRes = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, tools: toolsAnthropic, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(abruptRes.status).toBe(200);
      expect(abruptRes.text).not.toContain('toolu_abrupt_eof');
      expect(parseJsonEvents(abruptRes.frames).some((e) => e.event === 'error')).toBe(true);

      // 3. Pre-header keepalive fires (>40ms), then upstream returns HTTP 500 -> converted to SSE error on open stream
      upstream.rules.customHandler = (_req, res) => {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Delayed 500 failure' } }));
          }
        }, 90);
        return true;
      };
      const delayedErr = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(delayedErr.status).toBe(200);
      const delayedEvents = parseJsonEvents(delayedErr.frames);
      expect(delayedEvents.some((e) => e.event === 'ping')).toBe(true);
      expect(delayedEvents.some((e) => e.event === 'error')).toBe(true);
      expect(delayedErr.text).toContain('Delayed 500 failure');

      // 4. Gzip-compressed upstream SSE stream is transparently decompressed and sanitized
      upstream.rules.customHandler = (_req, res) => {
        const ssePayload =
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_gz_sse' } })}\n\n` +
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 4, content_block: { type: 'text', text: '' } })}\n\n` +
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 4, delta: { type: 'text_delta', text: '<think>gz plan</think>gz answer' } })}\n\n` +
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 4 })}\n\n` +
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`;
        const gz = zlib.gzipSync(Buffer.from(ssePayload, 'utf8'));
        res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' });
        res.end(gz);
        return true;
      };
      const gzSseRes = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(gzSseRes.status).toBe(200);
      expect(gzSseRes.headers['content-encoding']).toBeUndefined();
      const gzEvents = parseJsonEvents(gzSseRes.frames);
      expect(
        gzEvents
          .filter((e) => e.data.type === 'content_block_delta' && (e.data.delta as any)?.type === 'thinking_delta')
          .map((e) => (e.data.delta as any).thinking)
          .join(''),
      ).toBe('gz plan');
      expect(
        gzEvents
          .filter((e) => e.data.type === 'content_block_delta' && (e.data.delta as any)?.type === 'text_delta')
          .map((e) => (e.data.delta as any).text)
          .join(''),
      ).toBe('gz answer');
    });

    it('handles non-JSON event: error, keepalive during slow buffered tool_use, multi-segment Responses <think> output, and response.failed/incomplete', async () => {
      const upstream = await track(await startMockFaultServer());
      const gw = await track(
        await createThinGateway({
          upstreamUrl: upstream.url,
          endpoint: 'generic-relay',
          sseSanitizer: { keepaliveHeartbeatMs: 40, thinkingToContent: true },
        }),
      );

      // 1. Plain-text non-JSON `event: error` before first byte -> HTTP 502 preserving message
      upstream.rules.customHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('event: error\ndata: upstream timeout\n\n');
        return true;
      };
      const plainErrPre = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(plainErrPre.status).toBe(502);
      expect(plainErrPre.json?.error?.message).toBe('upstream timeout');

      // 2. Plain-text non-JSON `event: error` mid-stream -> SSE error preserving message (not premature_eof)
      upstream.rules.customHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm1' } })}\n\n`);
        res.end('event: error\ndata: gateway timeout mid-stream\n\n');
        return true;
      };
      const plainErrMid = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(plainErrMid.status).toBe(200);
      const midEvents = parseJsonEvents(plainErrMid.frames);
      const midErrEvents = midEvents.filter((e) => e.event === 'error');
      expect(midErrEvents).toHaveLength(1);
      expect((midErrEvents[0]!.data.error as any).message).toBe('gateway timeout mid-stream');

      // 3. Keepalive fires while a single buffered tool_use streams chunks slowly (>40ms) with 0 downstream writes
      upstream.rules.customHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm_slow_tool' } })}\n\n`);
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_slow_1', name: 'read_file', input: {} } })}\n\n`,
        );
        const parts = ['{"pa', 'th":', '"src/', 'a.ts', '"}'];
        parts.forEach((p, i) => {
          setTimeout(() => {
            if (res.writableEnded) return;
            res.write(
              `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p } })}\n\n`,
            );
            if (i === parts.length - 1) {
              res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
              res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
              res.end();
            }
          }, (i + 1) * 22);
        });
        return true;
      };
      const slowToolRes = await sendRequest({
        port: gw.port,
        path: '/v1/messages',
        body: { model: 'deepseek-flash', stream: true, tools: toolsAnthropic, messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(slowToolRes.status).toBe(200);
      const slowToolEvents = parseJsonEvents(slowToolRes.frames);
      expect(slowToolEvents.some((e) => e.event === 'ping')).toBe(true);
      expect(slowToolEvents.at(-1)!.data.type).toBe('message_stop');

      // 4. Responses multi-segment <think> closes synthetic reasoning at </think> and includes it in response.completed.response.output
      upstream.rules.customHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_multi_think', status: 'in_progress' } })}\n\n`);
        res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_mt', type: 'message', role: 'assistant', content: [] } })}\n\n`);
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, item_id: 'msg_mt', delta: '<think>first</think>mid<think>second</think>end' })}\n\n`);
        res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_mt', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<think>first</think>mid<think>second</think>end' }] } })}\n\n`);
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_multi_think', status: 'completed', output: [{ id: 'msg_mt', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<think>first</think>mid<think>second</think>end' }] }] } })}\n\n`);
        res.end();
        return true;
      };
      const multiThinkRes = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: { model: 'deepseek-v4-pro', stream: true, input: [{ role: 'user', content: 'hi' }] },
      });
      expect(multiThinkRes.status).toBe(200);
      const mtEvents = parseJsonEvents(multiThinkRes.frames);
      const reasoningDoneItems = mtEvents.filter(
        (e) => e.data.type === 'response.output_item.done' && (e.data.item as any)?.type === 'reasoning',
      );
      expect(reasoningDoneItems).toHaveLength(2);
      const completedOutput = ((mtEvents.at(-1)!.data.response as any)?.output ?? []) as Array<Record<string, unknown>>;
      expect(completedOutput.filter((x) => x.type === 'reasoning')).toHaveLength(2);
      const completedMsg = completedOutput.find((x) => x.type === 'message') as any;
      expect(completedMsg.content[0].text).toBe('midend');

      // 5. Responses response.failed (mid-stream -> single SSE error with nested message) & response.incomplete (no bogus premature_eof)
      upstream.rules.customHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_fail', status: 'in_progress' } })}\n\n`);
        res.write(`event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { id: 'resp_fail', status: 'failed', error: { code: 'rate_limit_exceeded', message: 'Quota hit' } } })}\n\n`);
        res.end();
        return true;
      };
      const failedResp = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: { model: 'deepseek-v4-pro', stream: true, input: [{ role: 'user', content: 'hi' }] },
      });
      expect(failedResp.status).toBe(200);
      const failedErrs = parseJsonEvents(failedResp.frames).filter((e) => e.event === 'error');
      expect(failedErrs).toHaveLength(1);
      expect(failedErrs[0]!.data.message).toBe('Quota hit');

      upstream.rules.customHandler = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_inc', status: 'in_progress' } })}\n\n`);
        res.write(`event: response.incomplete\ndata: ${JSON.stringify({ type: 'response.incomplete', response: { id: 'resp_inc', status: 'incomplete', output: [] } })}\n\n`);
        res.end();
        return true;
      };
      const incompleteResp = await sendRequest({
        port: gw.port,
        path: '/v1/responses',
        body: { model: 'deepseek-v4-pro', stream: true, input: [{ role: 'user', content: 'hi' }] },
      });
      expect(incompleteResp.status).toBe(200);
      const incEvents = parseJsonEvents(incompleteResp.frames);
      expect(incEvents.some((e) => e.event === 'error')).toBe(false);
      expect(incEvents.at(-1)!.data.type).toBe('response.incomplete');
    });
  });
});
