import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { detectGatewayProtocol } from './canonical-ir.js';
import { isGenericUserAgent } from './normalizer.js';
import { formatSseFrame } from './sse-framer.js';
import type { SanitizableProtocol } from './sse-sanitizer.js';

export interface RecordedFaultRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  rawBody: Buffer;
  rawText: string;
  body: Record<string, unknown> | null;
}

export type MockSseFault =
  | { kind: 'sparse-indices'; indices?: number[] }
  | { kind: 'http200-error-before-first-byte'; errorStatus?: number; errorMessage?: string }
  | { kind: 'http200-raw-json-error'; errorStatus?: number; errorMessage?: string }
  | { kind: 'http200-error-mid-stream'; errorMessage?: string }
  | { kind: 'premature-eof-before-first-byte' }
  | { kind: 'premature-eof-mid-stream' }
  | { kind: 'slow-thinking'; preHeaderDelayMs?: number; midStreamDelayMs?: number }
  | { kind: 'think-tag-pollution'; includeToolUse?: boolean }
  | { kind: 'tool-repairable-args' }
  | { kind: 'tool-truncated-json' }
  | { kind: 'tool-missing-required' };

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
  /** Layer 1 SSE Sanitizer fault injection scenario (Anthropic Messages & OpenAI Responses). */
  sseFault?: MockSseFault;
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

function writeSseEvent(res: http.ServerResponse, event: string | undefined, data: Record<string, unknown>): void {
  if (res.writableEnded) return;
  res.write(formatSseFrame(event, data));
}

function handleSseFaultScenario(
  fault: MockSseFault,
  protocol: SanitizableProtocol,
  model: string,
  res: http.ServerResponse,
  timers: Set<NodeJS.Timeout>,
): void {
  const isAnthropic = protocol === 'anthropic-messages';

  const schedule = (ms: number, fn: () => void): void => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (!res.writableEnded) fn();
    }, ms);
    timers.add(t);
  };

  if (fault.kind === 'http200-error-before-first-byte') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    writeSseEvent(res, undefined, {
      error: {
        type: 'overloaded_error',
        status: fault.errorStatus ?? 503,
        message: fault.errorMessage ?? 'Upstream relay error inside HTTP 200 stream',
      },
    });
    res.end();
    return;
  }

  if (fault.kind === 'http200-raw-json-error') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.end(
      JSON.stringify({
        error: {
          type: 'rate_limit_error',
          code: fault.errorStatus ?? 429,
          message: fault.errorMessage ?? 'Raw JSON error inside text/event-stream',
        },
      }),
    );
    return;
  }

  if (fault.kind === 'premature-eof-before-first-byte') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.end();
    return;
  }

  if (fault.kind === 'http200-error-mid-stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (isAnthropic) {
      writeSseEvent(res, 'message_start', { type: 'message_start', message: { id: 'msg_err_mid', model } });
      writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial ' } });
    } else {
      writeSseEvent(res, 'response.created', { type: 'response.created', response: { id: 'resp_err_mid', model, status: 'in_progress' } });
      writeSseEvent(res, 'response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_mid', delta: 'partial ' });
    }
    writeSseEvent(res, undefined, {
      error: { type: 'server_error', message: fault.errorMessage ?? 'Mid-stream error' },
    });
    res.end();
    return;
  }

  if (fault.kind === 'premature-eof-mid-stream') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (isAnthropic) {
      writeSseEvent(res, 'message_start', { type: 'message_start', message: { id: 'msg_eof_mid', model } });
      writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'incomplete' } });
    } else {
      writeSseEvent(res, 'response.created', { type: 'response.created', response: { id: 'resp_eof_mid', model, status: 'in_progress' } });
      writeSseEvent(res, 'response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_eof', delta: 'incomplete' });
    }
    res.end();
    return;
  }

  if (fault.kind === 'slow-thinking') {
    const preDelay = fault.preHeaderDelayMs ?? 100;
    const midDelay = fault.midStreamDelayMs ?? 100;
    schedule(preDelay, () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      if (isAnthropic) {
        writeSseEvent(res, 'message_start', { type: 'message_start', message: { id: 'msg_slow', model } });
        writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
        writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'part 1' } });
        schedule(midDelay, () => {
          writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: ' part 2' } });
          writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
          writeSseEvent(res, 'message_stop', { type: 'message_stop' });
          res.end();
        });
      } else {
        writeSseEvent(res, 'response.created', { type: 'response.created', response: { id: 'resp_slow', model, status: 'in_progress' } });
        writeSseEvent(res, 'response.reasoning_text.delta', { type: 'response.reasoning_text.delta', output_index: 0, item_id: 'rs_slow', delta: 'part 1' });
        schedule(midDelay, () => {
          writeSseEvent(res, 'response.reasoning_text.delta', { type: 'response.reasoning_text.delta', output_index: 0, item_id: 'rs_slow', delta: ' part 2' });
          writeSseEvent(res, 'response.completed', { type: 'response.completed', response: { id: 'resp_slow', model, status: 'completed', output: [] } });
          res.end();
        });
      }
    });
    return;
  }

  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });

  if (fault.kind === 'sparse-indices') {
    const idx = fault.indices ?? [0, 5, 9];
    const i0 = idx[0] ?? 0;
    const i1 = idx[1] ?? 5;
    const i2 = idx[2] ?? 9;
    if (isAnthropic) {
      writeSseEvent(res, 'message_start', { type: 'message_start', message: { id: 'msg_sparse', model } });
      writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: i0, content_block: { type: 'thinking', thinking: '' } });
      writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: i0, delta: { type: 'thinking_delta', thinking: 'plan' } });
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: i0 });
      writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: i1, content_block: { type: 'text', text: '' } });
      writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: i1, delta: { type: 'text_delta', text: 'hello' } });
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: i1 });
      writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: i2, content_block: { type: 'tool_use', id: 'toolu_sparse_1', name: 'read_file', input: {} } });
      writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: i2, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' } });
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: i2 });
      writeSseEvent(res, 'message_stop', { type: 'message_stop' });
    } else {
      const rs = { id: 'rs_sparse', type: 'reasoning', content: [{ type: 'reasoning_text', text: 'plan' }] };
      const fc = { id: 'fc_sparse', type: 'function_call', call_id: 'call_sparse', name: 'read_file', arguments: '{"path":"a.ts"}', status: 'completed' };
      writeSseEvent(res, 'response.created', { type: 'response.created', response: { id: 'resp_sparse', model, status: 'in_progress' } });
      writeSseEvent(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: i0, item: { id: 'rs_sparse', type: 'reasoning', content: [] } });
      writeSseEvent(res, 'response.reasoning_text.delta', { type: 'response.reasoning_text.delta', output_index: i0, item_id: 'rs_sparse', delta: 'plan' });
      writeSseEvent(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: i0, item: rs });
      writeSseEvent(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: i1, item: { id: 'fc_sparse', type: 'function_call', call_id: 'call_sparse', name: 'read_file', arguments: '' } });
      writeSseEvent(res, 'response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: i1, item_id: 'fc_sparse', delta: '{"path":"a.ts"}' });
      writeSseEvent(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: i1, item: fc });
      writeSseEvent(res, 'response.completed', { type: 'response.completed', response: { id: 'resp_sparse', model, status: 'completed', output: [rs, fc] } });
    }
    res.end();
    return;
  }

  if (fault.kind === 'think-tag-pollution') {
    const chunks = ['<th', 'ink>Inspecting file before calling tool.</th', 'ink>Opening src/index.ts now.'];
    const fullPolluted = chunks.join('');
    if (isAnthropic) {
      writeSseEvent(res, 'message_start', { type: 'message_start', message: { id: 'msg_think_polluted', model } });
      writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      for (const c of chunks) {
        writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: c } });
      }
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
      if (fault.includeToolUse) {
        writeSseEvent(res, 'content_block_start', {
          type: 'content_block_start',
          index: 1,
          content_block: { type: 'tool_use', id: 'toolu_think_split_1', name: 'read_file', input: {} },
        });
        writeSseEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: 1,
          delta: { type: 'input_json_delta', partial_json: '{"path":"src/index.ts"}' },
        });
        writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 1 });
      }
      writeSseEvent(res, 'message_stop', { type: 'message_stop' });
    } else {
      const msgItem = { id: 'msg_resp_think', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: fullPolluted }] };
      const fcItem = { id: 'fc_resp_think', type: 'function_call', call_id: 'call_think_split_1', name: 'read_file', arguments: '{"path":"src/index.ts"}', status: 'completed' };
      writeSseEvent(res, 'response.created', { type: 'response.created', response: { id: 'resp_think_polluted', model, status: 'in_progress' } });
      writeSseEvent(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_resp_think', type: 'message', role: 'assistant', content: [] } });
      for (const c of chunks) {
        writeSseEvent(res, 'response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_resp_think', content_index: 0, delta: c });
      }
      writeSseEvent(res, 'response.output_text.done', { type: 'response.output_text.done', output_index: 0, item_id: 'msg_resp_think', content_index: 0, text: fullPolluted });
      writeSseEvent(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: msgItem });
      const outputItems: Record<string, unknown>[] = [msgItem];
      if (fault.includeToolUse) {
        writeSseEvent(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_resp_think', type: 'function_call', call_id: 'call_think_split_1', name: 'read_file', arguments: '' } });
        writeSseEvent(res, 'response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_resp_think', delta: '{"path":"src/index.ts"}' });
        writeSseEvent(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: 1, item: fcItem });
        outputItems.push(fcItem);
      }
      writeSseEvent(res, 'response.completed', { type: 'response.completed', response: { id: 'resp_think_polluted', model, status: 'completed', output: outputItems } });
    }
    res.end();
    return;
  }

  if (fault.kind === 'tool-repairable-args') {
    const p1 = '{"path":"src/index.ts",';
    const p2 = '"limit":"10","recursive":"true",}';
    const raw = p1 + p2;
    if (isAnthropic) {
      writeSseEvent(res, 'message_start', { type: 'message_start', message: { id: 'msg_repair', model } });
      writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_repair_1', name: 'read_file', input: {} } });
      writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p1 } });
      writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p2 } });
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
      writeSseEvent(res, 'message_stop', { type: 'message_stop' });
    } else {
      const fc = { id: 'fc_repair_1', type: 'function_call', call_id: 'call_repair_1', name: 'read_file', arguments: raw, status: 'completed' };
      writeSseEvent(res, 'response.created', { type: 'response.created', response: { id: 'resp_repair', model, status: 'in_progress' } });
      writeSseEvent(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_repair_1', type: 'function_call', call_id: 'call_repair_1', name: 'read_file', arguments: '' } });
      writeSseEvent(res, 'response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_repair_1', delta: p1 });
      writeSseEvent(res, 'response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_repair_1', delta: p2 });
      writeSseEvent(res, 'response.function_call_arguments.done', { type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc_repair_1', arguments: raw });
      writeSseEvent(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: fc });
      writeSseEvent(res, 'response.completed', { type: 'response.completed', response: { id: 'resp_repair', model, status: 'completed', output: [fc] } });
    }
    res.end();
    return;
  }

  if (fault.kind === 'tool-truncated-json') {
    const truncated = '{"path":"src/index.ts';
    if (isAnthropic) {
      writeSseEvent(res, 'message_start', { type: 'message_start', message: { id: 'msg_trunc', model } });
      writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_trunc_1', name: 'read_file', input: {} } });
      writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: truncated } });
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
      writeSseEvent(res, 'message_stop', { type: 'message_stop' });
    } else {
      const fc = { id: 'fc_trunc_1', type: 'function_call', call_id: 'call_trunc_1', name: 'read_file', arguments: truncated, status: 'completed' };
      writeSseEvent(res, 'response.created', { type: 'response.created', response: { id: 'resp_trunc', model, status: 'in_progress' } });
      writeSseEvent(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_trunc_1', type: 'function_call', call_id: 'call_trunc_1', name: 'read_file', arguments: '' } });
      writeSseEvent(res, 'response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_trunc_1', delta: truncated });
      writeSseEvent(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: fc });
      writeSseEvent(res, 'response.completed', { type: 'response.completed', response: { id: 'resp_trunc', model, status: 'completed', output: [fc] } });
    }
    res.end();
    return;
  }

  if (fault.kind === 'tool-missing-required') {
    const missingReq = '{"limit":10}';
    if (isAnthropic) {
      writeSseEvent(res, 'message_start', { type: 'message_start', message: { id: 'msg_missing_req', model } });
      writeSseEvent(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_missing_req_1', name: 'read_file', input: {} } });
      writeSseEvent(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: missingReq } });
      writeSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
      writeSseEvent(res, 'message_stop', { type: 'message_stop' });
    } else {
      const fc = { id: 'fc_missing_req_1', type: 'function_call', call_id: 'call_missing_req_1', name: 'read_file', arguments: missingReq, status: 'completed' };
      writeSseEvent(res, 'response.created', { type: 'response.created', response: { id: 'resp_missing_req', model, status: 'in_progress' } });
      writeSseEvent(res, 'response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_missing_req_1', type: 'function_call', call_id: 'call_missing_req_1', name: 'read_file', arguments: '' } });
      writeSseEvent(res, 'response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_missing_req_1', delta: missingReq });
      writeSseEvent(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: fc });
      writeSseEvent(res, 'response.completed', { type: 'response.completed', response: { id: 'resp_missing_req', model, status: 'completed', output: [fc] } });
    }
    res.end();
    return;
  }
}

/**
 * Layer 1 zero-cost local Mock Fault Server for Seam 3 end-to-end Thin Gateway testing.
 * Simulates real upstream protocol validation & fault modes (zstd rejection, header leak checks,
 * OpenCode Go session/UA enforcement, DeepSeek thinking replay 400s, tool_choice/custom-tool rejections,
 * and SSE Sanitizer fault scripts).
 */
export async function startMockFaultServer(initialRules: MockFaultRules = {}): Promise<MockFaultServer> {
  const requests: RecordedFaultRequest[] = [];
  const rules: MockFaultRules = { ...initialRules };
  const activeTimers = new Set<NodeJS.Timeout>();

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

      if (rules.sseFault && (isAnthropic || isResponses)) {
        handleSseFaultScenario(
          rules.sseFault,
          isAnthropic ? 'anthropic-messages' : 'openai-responses',
          model,
          res,
          activeTimers,
        );
        return;
      }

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
      for (const t of activeTimers) clearTimeout(t);
      activeTimers.clear();
      return new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
