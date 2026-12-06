import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { detectGatewayProtocol } from './canonical-ir.js';
import { isGenericUserAgent } from './normalizer.js';

export interface RecordedFaultRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
  rawText: string;
  body: Record<string, unknown> | null;
}

export interface MockFaultRules {
  /** Return 400 if upstream receives Content-Encoding: zstd (gateway failed to decompress/strip). */
  rejectCompressedEncoding?: boolean;
  /** Return 400 if any x-nbcl-* header leaks to upstream. */
  rejectNbclHeaders?: boolean;
  /** Return 400 if any _-prefixed private key is injected into non-tool-input body fields. */
  rejectUnderscoreBodyKeys?: boolean;
  /** Require non-empty x-opencode-session header (and optionally verify stability across turns). */
  requireOpencodeSession?: boolean;
  /** Require compliant Coding Agent User-Agent (reject missing or generic HTTP library UAs). */
  requireCodingAgentUserAgent?: boolean;
  /** Return 400 when multi-turn tool replay omits thinking/reasoning_content/reasoning block. */
  requireReasoningOnToolReplay?: boolean;
  /** Expected Anthropic thinking signature when requireReasoningOnToolReplay is active. */
  expectedThinkingSignature?: string;
  /** Return 400 when forced/named tool_choice is sent. */
  rejectForcedToolChoice?: boolean;
  /** Return 422 (Anthropic) or 400 (Responses) when tools[].type === "custom" is sent. */
  rejectCustomTools?: boolean | 'except-apply-patch';
  /** Force a fixed HTTP error status (e.g. 400, 429, 500) to verify zero retry amplification. */
  forceStatus?: { status: number; body: Record<string, unknown> | string; headers?: Record<string, string> };
  /** Force Turn 1 response mode for tool-call + reasoning scenarios. */
  turn1Mode?: 'json' | 'sse';
  /** Emit reasoning_content field on Turn 1 Anthropic/hybrid JSON responses instead of thinking block. */
  emitReasoningContentField?: boolean;
  /** Custom handler hook for future Layer 1 fault scenarios (e.g. Ticket 07 SSE sanitizer faults). */
  customHandler?: (
    req: RecordedFaultRequest,
    res: http.ServerResponse,
    requests: readonly RecordedFaultRequest[],
  ) => boolean;
}

export interface MockFaultServer {
  url: string;
  port: number;
  requests: RecordedFaultRequest[];
  rules: MockFaultRules;
  reset(): void;
  close(): Promise<void>;
}

function findLeakedUnderscoreKeys(value: unknown, path = '', insideExempt = false): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (let i = 0; i < value.length; i++) {
      out.push(...findLeakedUnderscoreKeys(value[i], `${path}[${i}]`, insideExempt));
    }
    return out;
  }
  const obj = value as Record<string, unknown>;
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const nextPath = path ? `${path}.${k}` : k;
    if (!insideExempt && k.startsWith('_')) {
      out.push(nextPath);
    }
    const nextExempt =
      insideExempt ||
      k === 'properties' ||
      k === '$defs' ||
      k === 'input' && obj.type === 'tool_use' ||
      k === 'arguments';
    out.push(...findLeakedUnderscoreKeys(v, nextPath, nextExempt));
  }
  return out;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

function hasAnthropicToolResult(body: Record<string, unknown>): boolean {
  const messages = body.messages;
  if (!Array.isArray(messages)) return false;
  return messages.some(
    (m) =>
      m &&
      typeof m === 'object' &&
      Array.isArray((m as Record<string, unknown>).content) &&
      ((m as Record<string, unknown>).content as unknown[]).some(
        (b) => b && typeof b === 'object' && (b as Record<string, unknown>).type === 'tool_result',
      ),
  );
}

function hasResponsesToolOutput(body: Record<string, unknown>): boolean {
  const input = body.input;
  if (!Array.isArray(input)) return false;
  return input.some(
    (item) => item && typeof item === 'object' && (item as Record<string, unknown>).type === 'function_call_output',
  );
}

function validateAnthropicReasoning(
  body: Record<string, unknown>,
  expectedSig?: string,
): { ok: boolean; error?: string } {
  const messages = body.messages;
  if (!Array.isArray(messages)) return { ok: false, error: 'Missing messages array' };
  const assistantToolMsgs = messages.filter(
    (m) =>
      m &&
      typeof m === 'object' &&
      (m as Record<string, unknown>).role === 'assistant' &&
      Array.isArray((m as Record<string, unknown>).content) &&
      ((m as Record<string, unknown>).content as unknown[]).some(
        (b) => b && typeof b === 'object' && (b as Record<string, unknown>).type === 'tool_use',
      ),
  ) as Array<Record<string, unknown>>;

  if (assistantToolMsgs.length === 0) return { ok: true };

  for (const msg of assistantToolMsgs) {
    const content = msg.content as Array<Record<string, unknown>>;
    const thinking = content.find((b) => b && (b.type === 'thinking' || b.type === 'redacted_thinking'));
    const hasReasoningContent =
      typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim().length > 0;
    if (!thinking && !hasReasoningContent) {
      return { ok: false, error: 'Missing thinking block for assistant tool_use turn' };
    }
    if (expectedSig && thinking && thinking.signature !== expectedSig) {
      return {
        ok: false,
        error: `Thinking signature mismatch: expected ${expectedSig}, got ${String(thinking.signature ?? '')}`,
      };
    }
  }
  return { ok: true };
}

function validateResponsesReasoning(body: Record<string, unknown>): { ok: boolean; error?: string } {
  const input = body.input;
  if (!Array.isArray(input)) return { ok: false, error: 'Missing input array' };
  const firstCallIdx = input.findIndex(
    (item) =>
      item &&
      typeof item === 'object' &&
      ((item as Record<string, unknown>).type === 'function_call' ||
        (item as Record<string, unknown>).type === 'custom_tool_call'),
  );
  if (firstCallIdx === -1) return { ok: true };

  const precedingReasoning = input
    .slice(0, firstCallIdx)
    .some((item) => item && typeof item === 'object' && (item as Record<string, unknown>).type === 'reasoning');
  if (!precedingReasoning) {
    return { ok: false, error: 'Missing reasoning item before function_call in Responses input' };
  }
  return { ok: true };
}

function writeAnthropicTurn1Sse(res: http.ServerResponse, model: string, signature: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const frames: Array<[string, Record<string, unknown>]> = [
    [
      'message_start',
      { type: 'message_start', message: { id: 'msg_fault_1', type: 'message', role: 'assistant', model } },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Inspecting workspace file first.' } },
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature } },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_fault_01', name: 'read_file', input: {} },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"path":"src/index.ts"}' },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 1 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  for (const [ev, data] of frames) {
    res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  res.end();
}

function writeResponsesTurn1Sse(res: http.ServerResponse, model: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const reasoningItem = {
    id: 'rs_fault_01',
    type: 'reasoning',
    summary: [{ type: 'summary_text', text: 'Plan file read' }],
    content: [{ type: 'reasoning_text', text: 'Let me inspect the repository before editing.' }],
  };
  const fnCallItem = {
    id: 'fc_fault_01',
    type: 'function_call',
    call_id: 'call_fault_01',
    name: 'read_file',
    arguments: '{"path":"src/index.ts"}',
    status: 'completed',
  };
  const frames: Array<[string, Record<string, unknown>]> = [
    ['response.created', { type: 'response.created', response: { id: 'resp_fault_01', model, status: 'in_progress' } }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_fault_01', type: 'reasoning', content: [] } }],
    ['response.reasoning_text.delta', { type: 'response.reasoning_text.delta', item_id: 'rs_fault_01', delta: 'Let me inspect the repository before editing.' }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: reasoningItem }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_fault_01', type: 'function_call', call_id: 'call_fault_01', name: 'read_file', arguments: '' } }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 1, item: fnCallItem }],
    [
      'response.completed',
      {
        type: 'response.completed',
        response: { id: 'resp_fault_01', model, status: 'completed', output: [reasoningItem, fnCallItem] },
      },
    ],
  ];
  for (const [ev, data] of frames) {
    res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  res.end();
}

/**
 * Layer 1 zero-cost local Mock Fault Server for Seam 3 end-to-end Thin Gateway testing.
 * Simulates real upstream protocol validation & fault modes (zstd rejection, header leak checks,
 * OpenCode Go session/UA enforcement, DeepSeek thinking replay 400s, tool_choice/custom-tool rejections).
 */
export async function startMockFaultServer(initialRules: MockFaultRules = {}): Promise<MockFaultServer> {
  const requests: RecordedFaultRequest[] = [];
  const rules: MockFaultRules = { ...initialRules };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const rawText = rawBody.toString('utf8');
      let body: Record<string, unknown> | null = null;
      if (rawText.trim().length > 0) {
        try {
          const parsed: unknown = JSON.parse(rawText);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            body = parsed as Record<string, unknown>;
          }
        } catch {
          body = null;
        }
      }

      const recorded: RecordedFaultRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: { ...req.headers },
        rawBody,
        rawText,
        body,
      };
      requests.push(recorded);

      if (rules.customHandler?.(recorded, res, requests)) {
        return;
      }

      if (rules.forceStatus) {
        const { status, body: forcedBody, headers: forcedHeaders } = rules.forceStatus;
        if (typeof forcedBody === 'string') {
          res.writeHead(status, {
            'content-type': 'text/plain',
            'content-length': String(Buffer.byteLength(forcedBody)),
            ...forcedHeaders,
          });
          res.end(forcedBody);
        } else {
          sendJson(res, status, forcedBody, forcedHeaders);
        }
        return;
      }

      if (rules.rejectCompressedEncoding) {
        const ce = String(req.headers['content-encoding'] ?? '').toLowerCase();
        if (ce.includes('zstd')) {
          sendJson(res, 400, { error: { type: 'invalid_request_error', message: `Unsupported content-encoding: ${ce}` } });
          return;
        }
      }

      if (rules.rejectNbclHeaders) {
        const leaked = Object.keys(req.headers).filter((h) => h.toLowerCase().startsWith('x-nbcl-'));
        if (leaked.length > 0) {
          sendJson(res, 400, { error: { type: 'invalid_request_error', message: `Leaked internal headers: ${leaked.join(', ')}` } });
          return;
        }
      }

      if (rules.rejectUnderscoreBodyKeys && body) {
        const leakedKeys = findLeakedUnderscoreKeys(body);
        if (leakedKeys.length > 0) {
          sendJson(res, 400, { error: { type: 'invalid_request_error', message: `Injected underscore keys: ${leakedKeys.join(', ')}` } });
          return;
        }
      }

      if (rules.requireOpencodeSession) {
        const session = req.headers['x-opencode-session'];
        if (typeof session !== 'string' || session.trim().length === 0) {
          sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Missing required x-opencode-session header' } });
          return;
        }
      }

      if (rules.requireCodingAgentUserAgent) {
        const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].trim() : '';
        if (isGenericUserAgent(ua)) {
          sendJson(res, 403, { error: { type: 'permission_error', message: `Non-compliant User-Agent: "${ua}"` } });
          return;
        }
      }

      const detectedProtocol = detectGatewayProtocol(recorded.url);
      const isAnthropic = detectedProtocol === 'anthropic-messages';
      const isResponses = detectedProtocol === 'openai-responses';

      if (rules.rejectForcedToolChoice && body && body.tool_choice !== undefined) {
        const tc = body.tool_choice;
        if (isAnthropic && tc && typeof tc === 'object') {
          const tcType = (tc as Record<string, unknown>).type;
          if (tcType === 'any' || tcType === 'tool') {
            sendJson(res, 400, { error: { type: 'invalid_request_error', message: `Unsupported tool_choice type "${String(tcType)}" in thinking mode` } });
            return;
          }
        }
        if (isResponses) {
          const isForcedString = tc === 'required';
          const isNamedObj =
            tc && typeof tc === 'object' && ((tc as Record<string, unknown>).type === 'function' || (tc as Record<string, unknown>).type === 'custom');
          if (isForcedString || isNamedObj) {
            sendJson(res, 400, { error: { type: 'invalid_request_error', message: 'Forced/named tool_choice is unsupported on this endpoint' } });
            return;
          }
        }
      }

      if (rules.rejectCustomTools && body && Array.isArray(body.tools)) {
        const customTools = (body.tools as Array<Record<string, unknown>>).filter(
          (t) => t && typeof t === 'object' && t.type === 'custom',
        );
        const illegal =
          rules.rejectCustomTools === 'except-apply-patch'
            ? customTools.filter((t) => t.name !== 'apply_patch')
            : customTools;
        if (illegal.length > 0) {
          sendJson(res, isAnthropic ? 422 : 400, {
            error: { type: 'invalid_request_error', message: `Unsupported custom tool type: ${illegal.map((t) => String(t.name ?? 'unnamed')).join(', ')}` },
          });
          return;
        }
      }

      const model = typeof body?.model === 'string' ? body.model : 'mock-model';
      const sig = rules.expectedThinkingSignature ?? 'sig_fault_abc123';

      if (isAnthropic && body) {
        if (rules.requireReasoningOnToolReplay && hasAnthropicToolResult(body)) {
          const check = validateAnthropicReasoning(body, rules.expectedThinkingSignature);
          if (!check.ok) {
            sendJson(res, 400, { error: { type: 'invalid_request_error', message: check.error ?? 'Missing reasoning' } });
            return;
          }
          sendJson(res, 200, {
            id: 'msg_fault_2',
            type: 'message',
            role: 'assistant',
            model,
            content: [{ type: 'text', text: 'Tool replay verified with reasoning block.' }],
            stop_reason: 'end_turn',
          });
          return;
        }

        if (rules.turn1Mode === 'sse' || body.stream === true) {
          writeAnthropicTurn1Sse(res, model, sig);
          return;
        }

        const resp: Record<string, unknown> = {
          id: 'msg_fault_1',
          type: 'message',
          role: 'assistant',
          model,
          content: rules.emitReasoningContentField
            ? [{ type: 'tool_use', id: 'toolu_fault_01', name: 'read_file', input: { path: 'src/index.ts' } }]
            : [
                { type: 'thinking', thinking: 'Inspecting workspace file first.', signature: sig },
                { type: 'tool_use', id: 'toolu_fault_01', name: 'read_file', input: { path: 'src/index.ts' } },
              ],
          stop_reason: 'tool_use',
        };
        if (rules.emitReasoningContentField) {
          resp.reasoning_content = 'Inspecting workspace file via reasoning_content.';
        }
        sendJson(res, 200, resp);
        return;
      }

      if (isResponses && body) {
        if (rules.requireReasoningOnToolReplay && hasResponsesToolOutput(body)) {
          const check = validateResponsesReasoning(body);
          if (!check.ok) {
            sendJson(res, 400, { error: { type: 'invalid_request_error', message: check.error ?? 'Missing reasoning' } });
            return;
          }
          sendJson(res, 200, {
            id: 'resp_fault_2',
            object: 'response',
            model,
            status: 'completed',
            output: [
              {
                id: 'msg_resp_2',
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'Responses tool replay verified.' }],
              },
            ],
          });
          return;
        }

        if (rules.turn1Mode === 'sse' || body.stream === true) {
          writeResponsesTurn1Sse(res, model);
          return;
        }

        sendJson(res, 200, {
          id: 'resp_fault_1',
          object: 'response',
          model,
          status: 'completed',
          output: [
            {
              id: 'rs_fault_01',
              type: 'reasoning',
              summary: [{ type: 'summary_text', text: 'Plan file read' }],
              content: [{ type: 'reasoning_text', text: 'Let me inspect the repository before editing.' }],
            },
            {
              id: 'fc_fault_01',
              type: 'function_call',
              call_id: 'call_fault_01',
              name: 'read_file',
              arguments: '{"path":"src/index.ts"}',
              status: 'completed',
            },
          ],
        });
        return;
      }

      // Generic passthrough echo for non-inference routes (e.g. GET /v1/models)
      sendJson(res, 200, {
        ok: true,
        method: recorded.method,
        url: recorded.url,
        echoedBody: body,
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    requests,
    rules,
    reset() {
      requests.length = 0;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
