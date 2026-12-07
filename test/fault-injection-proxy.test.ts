import { writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFaultInjectionProxy,
  createThinGateway,
  formatSseFrame,
  parseFaultScriptSpec,
  SseFramer,
  type FaultInjectionProxy,
  type ThinGateway,
} from '../packages/gateway/src/index.js';
import { sandbox } from './helpers.js';

const cleanupCallbacks: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanupCallbacks.length) {
    await cleanupCallbacks.pop()!();
  }
});

interface RawHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendHttp(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<RawHttpResponse> {
  const u = new URL(urlStr);
  const bodyBuf = opts.body ? Buffer.from(opts.body, 'utf8') : Buffer.alloc(0);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method: opts.method ?? 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(bodyBuf.byteLength),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf.byteLength > 0) req.write(bodyBuf);
    req.end();
  });
}

function parseSseFrames(raw: string): Array<{ event?: string; data: Record<string, unknown> | null; rawData: string }> {
  const framer = new SseFramer();
  const frames = [...framer.push(Buffer.from(raw, 'utf8')), ...framer.flush()];
  return frames.map((f) => {
    let parsed: Record<string, unknown> | null = null;
    try {
      const val = JSON.parse(f.data);
      if (val && typeof val === 'object' && !Array.isArray(val)) parsed = val as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    return { event: f.event, data: parsed, rawData: f.data };
  });
}

/**
 * Healthy local Mock Upstream simulating a clean real upstream model (Anthropic Messages & OpenAI Responses).
 */
async function startHealthyMockUpstream(opts: { requireReasoningOnReplay?: boolean } = {}): Promise<{
  url: string;
  requests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> | null }>;
}> {
  const requests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> | null }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawText = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> | null = null;
      try {
        body = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
      } catch {
        body = null;
      }
      const reqUrl = req.url ?? '/';
      requests.push({ url: reqUrl, headers: { ...req.headers }, body });

      const model = typeof body?.model === 'string' ? body.model : 'deepseek-v4.1-flash';

      // Anthropic Messages healthy streaming/JSON response
      if (reqUrl.includes('/messages')) {
        const messages = Array.isArray(body?.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
        const hasToolResult = messages.some(
          (m) => Array.isArray(m.content) && (m.content as Array<Record<string, unknown>>).some((b) => b?.type === 'tool_result'),
        );
        if (opts.requireReasoningOnReplay && hasToolResult) {
          const assistantToolMsg = messages.find(
            (m) => m.role === 'assistant' && Array.isArray(m.content) && (m.content as Array<Record<string, unknown>>).some((b) => b?.type === 'tool_use'),
          );
          const hasThinking =
            assistantToolMsg &&
            (typeof assistantToolMsg.reasoning_content === 'string' ||
              (Array.isArray(assistantToolMsg.content) &&
                (assistantToolMsg.content as Array<Record<string, unknown>>).some((b) => b?.type === 'thinking')));
          if (!hasThinking) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'Upstream requires thinking on replay' } }));
            return;
          }
        }

        if (body?.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          if (hasToolResult) {
            res.write(formatSseFrame('message_start', { type: 'message_start', message: { id: 'msg_clean_2', role: 'assistant', model } }));
            res.write(formatSseFrame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
            res.write(formatSseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Turn 2 succeeded.' } }));
            res.write(formatSseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }));
            res.write(formatSseFrame('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' } }));
            res.write(formatSseFrame('message_stop', { type: 'message_stop' }));
            res.end();
            return;
          }
          res.write(formatSseFrame('message_start', { type: 'message_start', message: { id: 'msg_clean_1', role: 'assistant', model } }));
          res.write(formatSseFrame('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
          res.write(formatSseFrame('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Reading file.' } }));
          res.write(formatSseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }));
          res.write(formatSseFrame('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_clean_1', name: 'read_file', input: {} } }));
          res.write(formatSseFrame('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"src/index.ts","limit":10}' } }));
          res.write(formatSseFrame('content_block_stop', { type: 'content_block_stop', index: 1 }));
          res.write(formatSseFrame('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }));
          res.write(formatSseFrame('message_stop', { type: 'message_stop' }));
          res.end();
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: hasToolResult ? 'msg_clean_2' : 'msg_clean_1',
            type: 'message',
            role: 'assistant',
            model,
            content: hasToolResult
              ? [{ type: 'text', text: 'Turn 2 JSON succeeded.' }]
              : [{ type: 'tool_use', id: 'toolu_clean_1', name: 'read_file', input: { path: 'src/index.ts', limit: 10 } }],
            stop_reason: hasToolResult ? 'end_turn' : 'tool_use',
          }),
        );
        return;
      }

      // OpenAI Responses healthy streaming/JSON response
      if (reqUrl.includes('/responses')) {
        const input = Array.isArray(body?.input) ? (body.input as Array<Record<string, unknown>>) : [];
        const hasToolOutput = input.some((it) => it?.type === 'function_call_output');
        if (body?.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          if (hasToolOutput) {
            const msgItem = { id: 'msg_r2', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Turn 2 ok' }] };
            res.write(formatSseFrame('response.created', { type: 'response.created', response: { id: 'resp_clean_2', model, status: 'in_progress' } }));
            res.write(formatSseFrame('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_r2', type: 'message', role: 'assistant', content: [] } }));
            res.write(formatSseFrame('response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_r2', delta: 'Turn 2 ok' }));
            res.write(formatSseFrame('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: msgItem }));
            res.write(formatSseFrame('response.completed', { type: 'response.completed', response: { id: 'resp_clean_2', model, status: 'completed', output: [msgItem] } }));
            res.end();
            return;
          }
          const msgItem = { id: 'msg_r1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Inspecting.' }] };
          const fcItem = { id: 'fc_r1', type: 'function_call', call_id: 'call_clean_1', name: 'read_file', arguments: '{"path":"src/index.ts","limit":10}', status: 'completed' };
          res.write(formatSseFrame('response.created', { type: 'response.created', response: { id: 'resp_clean_1', model, status: 'in_progress' } }));
          res.write(formatSseFrame('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_r1', type: 'message', role: 'assistant', content: [] } }));
          res.write(formatSseFrame('response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_r1', delta: 'Inspecting.' }));
          res.write(formatSseFrame('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: msgItem }));
          res.write(formatSseFrame('response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_r1', type: 'function_call', call_id: 'call_clean_1', name: 'read_file', arguments: '' } }));
          res.write(formatSseFrame('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_r1', delta: '{"path":"src/index.ts","limit":10}' }));
          res.write(formatSseFrame('response.function_call_arguments.done', { type: 'response.function_call_arguments.done', output_index: 1, item_id: 'fc_r1', arguments: '{"path":"src/index.ts","limit":10}' }));
          res.write(formatSseFrame('response.output_item.done', { type: 'response.output_item.done', output_index: 1, item: fcItem }));
          res.write(formatSseFrame('response.completed', { type: 'response.completed', response: { id: 'resp_clean_1', model, status: 'completed', output: [msgItem, fcItem] } }));
          res.end();
          return;
        }
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanupCallbacks.push(() => new Promise<void>((r) => server.close(() => r())));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests };
}

async function startProxyAndGateway(upstreamUrl: string, scriptSpec: string | ReturnType<typeof parseFaultScriptSpec>): Promise<{
  proxy: FaultInjectionProxy;
  gateway: ThinGateway;
}> {
  const script = typeof scriptSpec === 'string' ? parseFaultScriptSpec(scriptSpec) : scriptSpec;
  const proxy = await createFaultInjectionProxy({ upstreamUrl, script });
  cleanupCallbacks.push(() => proxy.close());
  const gateway = await createThinGateway({ upstreamUrl: proxy.url, endpoint: 'generic-relay' });
  cleanupCallbacks.push(() => gateway.close());
  return { proxy, gateway };
}

describe('Layer 2 Transparent Fault Injection Proxy (Seam 3: B direct vs C-gateway via Thin Gateway)', () => {
  it('parses built-in presets, comma-separated scripts, and JSON files, rejecting invalid specs with ConfigError', () => {
    expect(parseFaultScriptSpec('relay-default').rules.map((r) => r.kind)).toEqual([
      'missing-reasoning',
      'sparse-indices',
      'malformed-tool-json',
    ]);
    expect(parseFaultScriptSpec('all').rules.map((r) => r.kind)).toEqual([
      'missing-reasoning',
      'sparse-indices',
      'malformed-tool-json',
      'http200-fake-error',
      'premature-eof',
    ]);
    expect(parseFaultScriptSpec('sparse-indices,malformed-tool-json').rules.map((r) => r.kind)).toEqual([
      'sparse-indices',
      'malformed-tool-json',
    ]);

    const s = sandbox();
    const jsonFile = join(s.repo, 'custom-faults.json');
    writeFileSync(
      jsonFile,
      JSON.stringify({
        name: 'custom-ci',
        rules: [{ kind: 'sparse-indices', stride: 3, offset: 1 }],
      }),
      'utf8',
    );
    const loaded = parseFaultScriptSpec(jsonFile, s.repo);
    expect(loaded.name).toBe('custom-ci');
    expect(loaded.rules).toEqual([{ kind: 'sparse-indices', stride: 3, offset: 1 }]);

    expect(() => parseFaultScriptSpec('nonexistent-fault-preset')).toThrow(/Unknown fault preset/);
  });

  it('missing-reasoning strip-outbound mode strips reasoning before reaching a strict upstream', async () => {
    const strictUpstream = await startHealthyMockUpstream({ requireReasoningOnReplay: true });
    const proxy = await createFaultInjectionProxy({
      upstreamUrl: strictUpstream.url,
      script: { name: 'strip-test', rules: [{ kind: 'missing-reasoning', mode: 'strip-outbound' }] },
    });
    cleanupCallbacks.push(() => proxy.close());

    const turn2WithThinking = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'user', content: 'Read file' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'internal thought', signature: 'sig_1' },
            { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
      ],
    });

    const res = await sendHttp(`${proxy.url}/v1/messages`, { body: turn2WithThinking });
    expect(res.status).toBe(400);
    expect(proxy.getStats().injections['missing-reasoning']).toBe(1);
  });

  it('missing-reasoning enforces reasoning on Turn 3+ in OpenAI Responses replay', async () => {
    const upstream = await startHealthyMockUpstream();
    const proxy = await createFaultInjectionProxy({
      upstreamUrl: upstream.url,
      script: parseFaultScriptSpec('missing-reasoning'),
    });
    cleanupCallbacks.push(() => proxy.close());

    // Turn 1 had reasoning, Turn 2 had function_call WITHOUT a new reasoning item
    const turn3MissingSecondReasoning = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: [
        { role: 'user', content: 'step 1' },
        { id: 'rs_1', type: 'reasoning', content: [{ type: 'reasoning_text', text: 't1' }] },
        { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
        { type: 'function_call', call_id: 'call_2', name: 'read_file', arguments: '{"path":"b.ts"}' },
        { type: 'function_call_output', call_id: 'call_2', output: 'ok2' },
      ],
    });
    const res = await sendHttp(`${proxy.url}/v1/responses`, { body: turn3MissingSecondReasoning });
    expect(res.status).toBe(400);
    expect(proxy.getStats().injections['missing-reasoning']).toBe(1);
  });

  it('missing-reasoning: Group B direct hits HTTP 400 on tool replay, while C-gateway backfills reasoning and succeeds (Anthropic & Responses)', async () => {
    const upstream = await startHealthyMockUpstream();
    const { proxy, gateway } = await startProxyAndGateway(upstream.url, 'missing-reasoning');

    // Anthropic Messages: Turn 1 -> Turn 2 with host stripping thinking block
    const anthTurn1 = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      max_tokens: 128,
      messages: [{ role: 'user', content: 'Read src/index.ts' }],
    });
    const anthTurn2Stripped = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      max_tokens: 128,
      messages: [
        { role: 'user', content: 'Read src/index.ts' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_clean_1', name: 'read_file', input: { path: 'src/index.ts', limit: 10 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_clean_1', content: 'export const x = 1;' }] },
      ],
    });

    // B direct to Fault Proxy: Turn 1 OK, Turn 2 fails HTTP 400
    expect((await sendHttp(`${proxy.url}/v1/messages`, { body: anthTurn1 })).status).toBe(200);
    const bAnth2 = await sendHttp(`${proxy.url}/v1/messages`, { body: anthTurn2Stripped });
    expect(bAnth2.status).toBe(400);
    expect(bAnth2.body).toMatch(/thinking|reasoning/i);

    // C-gateway via Thin Gateway -> Fault Proxy: Turn 1 captures thinking, Turn 2 backfills & returns HTTP 200
    expect((await sendHttp(`${gateway.url}/v1/messages`, { body: anthTurn1 })).status).toBe(200);
    const cAnth2 = await sendHttp(`${gateway.url}/v1/messages`, { body: anthTurn2Stripped });
    expect(cAnth2.status).toBe(200);
    expect(cAnth2.body).toContain('Turn 2 succeeded.');

    // OpenAI Responses: Turn 1 -> Turn 2 with stripped reasoning item
    const respTurn1 = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: [{ role: 'user', content: 'Read src/index.ts' }],
    });
    const respTurn2Stripped = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: [
        { role: 'user', content: 'Read src/index.ts' },
        { type: 'function_call', call_id: 'call_clean_1', name: 'read_file', arguments: '{"path":"src/index.ts","limit":10}' },
        { type: 'function_call_output', call_id: 'call_clean_1', output: 'export const x = 1;' },
      ],
    });

    expect((await sendHttp(`${proxy.url}/v1/responses`, { body: respTurn1 })).status).toBe(200);
    const bResp2 = await sendHttp(`${proxy.url}/v1/responses`, { body: respTurn2Stripped });
    expect(bResp2.status).toBe(400);

    expect((await sendHttp(`${gateway.url}/v1/responses`, { body: respTurn1 })).status).toBe(200);
    const cResp2 = await sendHttp(`${gateway.url}/v1/responses`, { body: respTurn2Stripped });
    expect(cResp2.status).toBe(200);
    expect(cResp2.body).toContain('Turn 2 ok');
  });

  it('sparse-indices: Group B sees jumping indices (2, 6) while C-gateway reindexes contiguously (0, 1) on both protocols', async () => {
    const upstream = await startHealthyMockUpstream();
    const { proxy, gateway } = await startProxyAndGateway(upstream.url, 'sparse-indices');

    const anthBody = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const bAnth = await sendHttp(`${proxy.url}/v1/messages`, { body: anthBody });
    const bStartIdx = parseSseFrames(bAnth.body)
      .filter((f) => f.data?.type === 'content_block_start')
      .map((f) => f.data?.index);
    expect(bStartIdx).toEqual([2, 6]);

    const cAnth = await sendHttp(`${gateway.url}/v1/messages`, { body: anthBody });
    const cStartIdx = parseSseFrames(cAnth.body)
      .filter((f) => f.data?.type === 'content_block_start')
      .map((f) => f.data?.index);
    expect(cStartIdx).toEqual([0, 1]);

    const respBody = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      input: 'hi',
    });
    const bResp = await sendHttp(`${proxy.url}/v1/responses`, { body: respBody });
    const bOutIdx = parseSseFrames(bResp.body)
      .filter((f) => f.data?.type === 'response.output_item.added')
      .map((f) => f.data?.output_index);
    expect(bOutIdx).toEqual([2, 6]);

    const cResp = await sendHttp(`${gateway.url}/v1/responses`, { body: respBody });
    const cOutIdx = parseSseFrames(cResp.body)
      .filter((f) => f.data?.type === 'response.output_item.added')
      .map((f) => f.data?.output_index);
    expect(cOutIdx).toEqual([0, 1]);
  });

  it('malformed-tool-json: Group B receives invalid trailing-comma JSON while C-gateway repairs and normalizes schema types', async () => {
    const upstream = await startHealthyMockUpstream();
    const { proxy, gateway } = await startProxyAndGateway(upstream.url, {
      name: 'malformed-tool-strict',
      rules: [{ kind: 'malformed-tool-json', trailingComma: true, stringifyPrimitives: true }],
    });

    const anthBody = JSON.stringify({
      model: 'deepseek-v4.1-flash',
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
      messages: [{ role: 'user', content: 'read file' }],
    });

    const bAnth = await sendHttp(`${proxy.url}/v1/messages`, { body: anthBody });
    const bPartial = parseSseFrames(bAnth.body)
      .filter((f) => f.data?.type === 'content_block_delta' && (f.data?.delta as Record<string, unknown>)?.type === 'input_json_delta')
      .map((f) => String((f.data?.delta as Record<string, unknown>).partial_json ?? ''))
      .join('');
    expect(bPartial).toContain(',}');
    expect(() => JSON.parse(bPartial)).toThrow();

    const cAnth = await sendHttp(`${gateway.url}/v1/messages`, { body: anthBody });
    const cPartial = parseSseFrames(cAnth.body)
      .filter((f) => f.data?.type === 'content_block_delta' && (f.data?.delta as Record<string, unknown>)?.type === 'input_json_delta')
      .map((f) => String((f.data?.delta as Record<string, unknown>).partial_json ?? ''))
      .join('');
    expect(JSON.parse(cPartial)).toEqual({ path: 'src/index.ts', limit: 10 });

    // OpenAI Responses
    const respBody = JSON.stringify({
      model: 'deepseek-v4.1-flash',
      stream: true,
      tools: [
        {
          type: 'function',
          name: 'read_file',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' }, limit: { type: 'integer' } },
            required: ['path'],
          },
        },
      ],
      input: 'read file',
    });

    const bResp = await sendHttp(`${proxy.url}/v1/responses`, { body: respBody });
    const bArgs = parseSseFrames(bResp.body)
      .filter((f) => f.data?.type === 'response.function_call_arguments.delta')
      .map((f) => String(f.data?.delta ?? ''))
      .join('');
    expect(() => JSON.parse(bArgs)).toThrow();

    const cResp = await sendHttp(`${gateway.url}/v1/responses`, { body: respBody });
    const cArgs = parseSseFrames(cResp.body)
      .filter((f) => f.data?.type === 'response.function_call_arguments.delta')
      .map((f) => String(f.data?.delta ?? ''))
      .join('');
    expect(JSON.parse(cArgs)).toEqual({ path: 'src/index.ts', limit: 10 });
  });

  it('http200-fake-error: Group B receives HTTP 200 fake success while C-gateway converts to HTTP 503 (pre-first-byte) or standard SSE error (mid-stream)', async () => {
    const upstream = await startHealthyMockUpstream();

    // 1. before-first-byte
    const pre = await startProxyAndGateway(upstream.url, {
      name: 'http200-pre',
      rules: [{ kind: 'http200-fake-error', phase: 'before-first-byte', errorStatus: 503, onRequest: 'every' }],
    });
    const reqBody = JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    const bPre = await sendHttp(`${pre.proxy.url}/v1/messages`, { body: reqBody });
    expect(bPre.status).toBe(200);
    expect(bPre.body).toContain('overloaded_error');

    const cPre = await sendHttp(`${pre.gateway.url}/v1/messages`, { body: reqBody });
    expect(cPre.status).toBe(503);
    expect(JSON.parse(cPre.body).error).toBeDefined();

    // 2. mid-stream
    const mid = await startProxyAndGateway(upstream.url, {
      name: 'http200-mid',
      rules: [{ kind: 'http200-fake-error', phase: 'mid-stream', afterFrames: 2, onRequest: 'every' }],
    });
    const bMid = await sendHttp(`${mid.proxy.url}/v1/messages`, { body: reqBody });
    expect(bMid.status).toBe(200);
    const bMidFrames = parseSseFrames(bMid.body);
    // Raw non-standard error frame (no `event: error`)
    expect(bMidFrames.some((f) => f.event === 'error')).toBe(false);
    expect(bMid.body).toContain('"error"');

    const cMid = await sendHttp(`${mid.gateway.url}/v1/messages`, { body: reqBody });
    expect(cMid.status).toBe(200);
    const cMidFrames = parseSseFrames(cMid.body);
    expect(cMidFrames.some((f) => f.event === 'error' && f.data?.type === 'error')).toBe(true);
  });

  it('premature-eof: Group B sees silent truncation with no error while C-gateway emits standard error (Anthropic & Responses)', async () => {
    const upstream = await startHealthyMockUpstream();
    const { proxy, gateway } = await startProxyAndGateway(upstream.url, {
      name: 'eof-mid',
      rules: [{ kind: 'premature-eof', phase: 'mid-stream', afterFrames: 2, onRequest: 'every' }],
    });

    // Anthropic
    const anthBody = JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] });
    const bAnth = await sendHttp(`${proxy.url}/v1/messages`, { body: anthBody });
    expect(bAnth.status).toBe(200);
    const bAnthFrames = parseSseFrames(bAnth.body);
    expect(bAnthFrames.some((f) => f.data?.type === 'message_stop')).toBe(false);
    expect(bAnthFrames.some((f) => f.event === 'error')).toBe(false);

    const cAnth = await sendHttp(`${gateway.url}/v1/messages`, { body: anthBody });
    const cAnthFrames = parseSseFrames(cAnth.body);
    expect(cAnthFrames.some((f) => f.event === 'error' && f.data?.type === 'error')).toBe(true);

    // OpenAI Responses
    const respBody = JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, input: 'hi' });
    const bResp = await sendHttp(`${proxy.url}/v1/responses`, { body: respBody });
    const bRespFrames = parseSseFrames(bResp.body);
    expect(bRespFrames.some((f) => f.data?.type === 'response.completed')).toBe(false);
    expect(bRespFrames.some((f) => f.event === 'response.failed' || f.event === 'error')).toBe(false);

    const cResp = await sendHttp(`${gateway.url}/v1/responses`, { body: respBody });
    const cRespFrames = parseSseFrames(cResp.body);
    expect(cRespFrames.some((f) => f.event === 'response.failed' || f.event === 'error')).toBe(true);
  });

  it('forwards auth headers in memory to upstream with zero secret leakage in stats or display URL', async () => {
    const upstream = await startHealthyMockUpstream();
    const secretUrl = `${upstream.url.replace('http://', 'http://alice:supersecretpass@')}/v1?api_key=sk-query-secret-999`;
    const proxy = await createFaultInjectionProxy({
      upstreamUrl: secretUrl,
      script: parseFaultScriptSpec('sparse-indices'),
    });
    cleanupCallbacks.push(() => proxy.close());

    const res = await sendHttp(`${proxy.url}/v1/messages`, {
      headers: {
        'x-api-key': 'sk-ant-header-secret-777',
        authorization: 'Bearer sk-bearer-secret-888',
      },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    // Auth header reached upstream in memory
    expect(upstream.requests[0]?.headers['x-api-key']).toBe('sk-ant-header-secret-777');

    // Stats and displayUpstreamUrl MUST contain zero secrets
    const statsJson = JSON.stringify({ display: proxy.displayUpstreamUrl, stats: proxy.getStats() });
    expect(statsJson).not.toContain('supersecretpass');
    expect(statsJson).not.toContain('sk-query-secret-999');
    expect(statsJson).not.toContain('sk-ant-header-secret-777');
    expect(statsJson).not.toContain('sk-bearer-secret-888');
  });
});
