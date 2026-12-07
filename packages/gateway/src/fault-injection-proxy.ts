import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { sanitizeUrl } from '@nbcl/adapters';
import { ConfigError, redact } from '@nbcl/core';
import { detectGatewayProtocol, firstHeaderValue } from './canonical-ir.js';
import {
  createEmptyFaultCounts,
  injectRepairableToolJsonFault,
  shouldTriggerOnRequest,
  type FaultInjectionScript,
  type FaultKind,
  type Http200FakeErrorFaultRule,
  type MalformedToolJsonFaultRule,
  type MissingReasoningFaultRule,
  type PrematureEofFaultRule,
  type SparseIndicesFaultRule,
} from './fault-script.js';
import { joinUpstreamPath } from './server.js';
import { formatSseFrame, isPlainObject, parseJsonObject, SseFramer, type SseFrame } from './sse-framer.js';
import { decompressZstdRequestBody } from './zstd.js';

export interface FaultInjectionEvent {
  seq: number;
  requestNum: number;
  protocol: string;
  fault: FaultKind;
  detail: string;
}

export interface FaultInjectionStats {
  scriptName: string;
  upstreamUrl: string;
  totalRequests: number;
  inferenceRequests: number;
  injections: Record<FaultKind, number>;
  events: FaultInjectionEvent[];
}

export interface FaultInjectionProxyOptions {
  /** Upstream base URL (any external provider, CC Switch :15721, or local Mock Upstream). */
  upstreamUrl: string;
  /** Deterministic fault injection script. */
  script: FaultInjectionScript;
  /** Loopback bind port on 127.0.0.1 (defaults to 0 = random free port). */
  port?: number;
}

export interface FaultInjectionProxy {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly url: string;
  readonly displayUpstreamUrl: string;
  readonly script: FaultInjectionScript;
  getStats(): FaultInjectionStats;
  reset(): void;
  close(): Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
]);

const DEFAULT_TURN1_SIGNATURE = 'sig_nbcl_fault_turn1';

function hasAnthropicToolResult(body: Record<string, unknown>): boolean {
  const messages = body.messages;
  if (!Array.isArray(messages)) return false;
  return messages.some(
    (m) =>
      isPlainObject(m) &&
      Array.isArray(m.content) &&
      m.content.some((b) => isPlainObject(b) && b.type === 'tool_result'),
  );
}

function validateAnthropicReplayReasoning(
  body: Record<string, unknown>,
  expectedSignature?: string,
): { ok: boolean; error?: string } {
  const messages = body.messages;
  if (!Array.isArray(messages)) return { ok: false, error: 'Missing messages array' };
  for (const rawMsg of messages) {
    if (!isPlainObject(rawMsg) || rawMsg.role !== 'assistant' || !Array.isArray(rawMsg.content)) continue;
    const hasToolUse = rawMsg.content.some((b) => isPlainObject(b) && b.type === 'tool_use');
    if (!hasToolUse) continue;
    const thinking = rawMsg.content.find(
      (b) => isPlainObject(b) && (b.type === 'thinking' || b.type === 'redacted_thinking'),
    ) as Record<string, unknown> | undefined;
    const hasReasoningContent =
      typeof rawMsg.reasoning_content === 'string' && rawMsg.reasoning_content.trim().length > 0;
    if (!thinking && !hasReasoningContent) {
      return { ok: false, error: 'Missing thinking / reasoning_content block in multi-turn tool replay' };
    }
    if (expectedSignature && thinking && thinking.signature !== expectedSignature) {
      return { ok: false, error: 'Thinking signature mismatch in multi-turn tool replay' };
    }
  }
  return { ok: true };
}

function hasResponsesToolOutput(body: Record<string, unknown>): boolean {
  const input = body.input;
  if (!Array.isArray(input)) return false;
  return input.some((item) => isPlainObject(item) && item.type === 'function_call_output');
}

/**
 * Validates that EVERY assistant tool-call turn in an OpenAI Responses `input` array
 * (Turn 2, Turn 3, ...) has a preceding `reasoning` item in that same turn segment.
 */
function validateResponsesReplayReasoning(body: Record<string, unknown>): { ok: boolean; error?: string } {
  const input = body.input;
  if (!Array.isArray(input)) return { ok: false, error: 'Missing input array' };

  let sawReasoningInTurn = false;
  let sawCallInTurn = false;

  for (const item of input) {
    if (!isPlainObject(item)) continue;
    if (item.type === 'reasoning') {
      sawReasoningInTurn = true;
    } else if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      if (!sawReasoningInTurn && !sawCallInTurn) {
        return { ok: false, error: 'Missing reasoning item before function_call in Responses replay' };
      }
      sawCallInTurn = true;
    } else if (item.type === 'function_call_output' || item.role === 'user') {
      // Turn boundary: reset for the next assistant tool-call turn
      sawReasoningInTurn = false;
      sawCallInTurn = false;
    }
  }
  return { ok: true };
}

function stripOutboundReasoning(protocol: 'anthropic-messages' | 'openai-responses', body: Record<string, unknown>): boolean {
  let stripped = false;
  if (protocol === 'anthropic-messages' && Array.isArray(body.messages)) {
    for (const rawMsg of body.messages) {
      if (!isPlainObject(rawMsg) || rawMsg.role !== 'assistant') continue;
      if ('reasoning_content' in rawMsg) {
        delete rawMsg.reasoning_content;
        stripped = true;
      }
      if (Array.isArray(rawMsg.content)) {
        const filtered = rawMsg.content.filter(
          (b) => !(isPlainObject(b) && (b.type === 'thinking' || b.type === 'redacted_thinking')),
        );
        if (filtered.length !== rawMsg.content.length) {
          rawMsg.content = filtered;
          stripped = true;
        }
      }
    }
  } else if (protocol === 'openai-responses' && Array.isArray(body.input)) {
    const filtered = body.input.filter((item) => !(isPlainObject(item) && item.type === 'reasoning'));
    if (filtered.length !== body.input.length) {
      body.input = filtered;
      stripped = true;
    }
  }
  return stripped;
}

function readBuffer(stream: Readable): Promise<Buffer> {
  return new Promise((resolveBuf, rejectBuf) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => resolveBuf(Buffer.concat(chunks)));
    stream.on('error', rejectBuf);
  });
}

function createDecompressedStream(res: http.IncomingMessage, encoding: string): Readable {
  if (encoding === 'gzip' || encoding === 'x-gzip') return res.pipe(zlib.createGunzip());
  if (encoding === 'deflate') return res.pipe(zlib.createInflate());
  if (encoding === 'br') return res.pipe(zlib.createBrotliDecompress());
  return res;
}

function cloneForwardHeaders(incoming: http.IncomingHttpHeaders, stripAcceptEncoding: boolean): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (stripAcceptEncoding && lower === 'accept-encoding') continue;
    out[lower] = Array.isArray(v) ? [...v] : v;
  }
  if (stripAcceptEncoding) {
    out['accept-encoding'] = 'identity';
  }
  return out;
}

/**
 * Layer 2 Transparent Fault Injection Proxy (`Synthetic Fault Fixture`).
 * Chains transparently to any external upstream endpoint (or CC Switch `:15721`),
 * deterministically injecting configurable relay/protocol faults while maintaining
 * strict zero-secret redaction across all stats, logs, and error responses.
 */
export async function createFaultInjectionProxy(options: FaultInjectionProxyOptions): Promise<FaultInjectionProxy> {
  let upstreamParsed: URL;
  try {
    upstreamParsed = new URL(options.upstreamUrl);
  } catch {
    throw new ConfigError(`Invalid upstreamUrl "${redact(options.upstreamUrl)}".`);
  }
  if (upstreamParsed.protocol !== 'http:' && upstreamParsed.protocol !== 'https:') {
    throw new ConfigError(`Unsupported upstreamUrl protocol "${upstreamParsed.protocol}".`);
  }

  const displayUpstreamUrl =
    sanitizeUrl(options.upstreamUrl) ?? `${upstreamParsed.protocol}//${upstreamParsed.host}${upstreamParsed.pathname}`;
  const isHttps = upstreamParsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const upstreamPort = upstreamParsed.port ? Number(upstreamParsed.port) : isHttps ? 443 : 80;

  const missingRule = options.script.rules.find((r): r is MissingReasoningFaultRule => r.kind === 'missing-reasoning');
  const sparseRule = options.script.rules.find((r): r is SparseIndicesFaultRule => r.kind === 'sparse-indices');
  const malformedRule = options.script.rules.find(
    (r): r is MalformedToolJsonFaultRule => r.kind === 'malformed-tool-json',
  );
  const http200Rules = options.script.rules.filter((r): r is Http200FakeErrorFaultRule => r.kind === 'http200-fake-error');
  const eofRules = options.script.rules.filter((r): r is PrematureEofFaultRule => r.kind === 'premature-eof');

  const needsResponseMutation = Boolean(
    sparseRule ||
      malformedRule ||
      http200Rules.length > 0 ||
      eofRules.length > 0 ||
      (missingRule && missingRule.mode !== 'strip-outbound' && missingRule.synthesizeTurn1Reasoning !== false),
  );

  let totalRequests = 0;
  let inferenceRequests = 0;
  let eventSeq = 0;
  let injections = createEmptyFaultCounts();
  let events: FaultInjectionEvent[] = [];
  let http200TriggerCounts = http200Rules.map(() => 0);
  let eofTriggerCounts = eofRules.map(() => 0);

  const recordFault = (requestNum: number, protocol: string, fault: FaultKind, detail: string): void => {
    injections[fault]++;
    events.push({
      seq: ++eventSeq,
      requestNum,
      protocol,
      fault,
      detail: redact(detail),
    });
  };

  const matchHttp200Rule = (
    phase: 'before-first-byte' | 'mid-stream',
    requestNum: number,
  ): { rule: Http200FakeErrorFaultRule; index: number } | null => {
    for (let i = 0; i < http200Rules.length; i++) {
      const rule = http200Rules[i]!;
      if ((rule.phase ?? 'before-first-byte') !== phase) continue;
      if (shouldTriggerOnRequest(rule, requestNum, http200TriggerCounts[i]!)) {
        return { rule, index: i };
      }
    }
    return null;
  };

  const matchEofRule = (
    phase: 'before-first-byte' | 'mid-stream',
    requestNum: number,
  ): { rule: PrematureEofFaultRule; index: number } | null => {
    for (let i = 0; i < eofRules.length; i++) {
      const rule = eofRules[i]!;
      if ((rule.phase ?? 'mid-stream') !== phase) continue;
      if (shouldTriggerOnRequest(rule, requestNum, eofTriggerCounts[i]!)) {
        return { rule, index: i };
      }
    }
    return null;
  };

  const server = http.createServer((req, clientRes) => {
    void (async () => {
      totalRequests++;
      let rawBody: Buffer;
      try {
        rawBody = await readBuffer(req);
      } catch (err) {
        clientRes.writeHead(400, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ error: { type: 'invalid_request_error', message: redact((err as Error).message) } }));
        return;
      }

      const method = req.method ?? 'POST';
      const reqUrl = req.url ?? '/';
      const protocol = detectGatewayProtocol(reqUrl);
      const isInference = protocol === 'anthropic-messages' || protocol === 'openai-responses';
      const requestNum = isInference ? ++inferenceRequests : inferenceRequests;

      // Inspect JSON body (shadow-decompressing zstd if needed so Codex Group B works seamlessly)
      const contentEncoding = firstHeaderValue(req.headers, 'content-encoding');
      let inspectBytes = rawBody;
      let wasZstd = false;
      if (contentEncoding && contentEncoding.toLowerCase().includes('zstd') && rawBody.byteLength > 0) {
        try {
          const dec = decompressZstdRequestBody(rawBody, contentEncoding);
          if (dec.decompressed) {
            inspectBytes = dec.body;
            wasZstd = true;
          }
        } catch {
          // Leave rawBytes intact if decompression fails
        }
      }

      let parsedBody: Record<string, unknown> | null = null;
      if (inspectBytes.byteLength > 0) {
        parsedBody = parseJsonObject(inspectBytes.toString('utf8'));
      }
      const clientRequestedStream = parsedBody?.stream === true;

      // 1. Pre-upstream request-level faults
      let outboundBytes = rawBody;
      const outHeaders: http.OutgoingHttpHeaders = cloneForwardHeaders(req.headers, needsResponseMutation);

      if (isInference && missingRule && parsedBody) {
        const mode = missingRule.mode ?? 'enforce-replay';
        const isReplay =
          protocol === 'anthropic-messages' ? hasAnthropicToolResult(parsedBody) : hasResponsesToolOutput(parsedBody);
        if (isReplay) {
          if (mode === 'enforce-replay') {
            const check =
              protocol === 'anthropic-messages'
                ? validateAnthropicReplayReasoning(parsedBody, missingRule.expectedSignature)
                : validateResponsesReplayReasoning(parsedBody);
            if (!check.ok) {
              recordFault(requestNum, protocol, 'missing-reasoning', check.error ?? 'Missing reasoning on replay');
              const payload = JSON.stringify({
                error: {
                  type: 'invalid_request_error',
                  code: 'missing_reasoning_content',
                  message: check.error ?? 'Missing thinking / reasoning_content block in multi-turn tool replay',
                },
              });
              clientRes.writeHead(400, {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(payload)),
              });
              clientRes.end(payload);
              return;
            }
          } else if (mode === 'strip-outbound') {
            if (stripOutboundReasoning(protocol, parsedBody)) {
              recordFault(requestNum, protocol, 'missing-reasoning', 'Stripped outbound reasoning before upstream');
              outboundBytes = Buffer.from(JSON.stringify(parsedBody), 'utf8');
              if (wasZstd) delete outHeaders['content-encoding'];
            }
          }
        }
      }

      // 2. Pre-first-byte short-circuit faults (match streaming vs JSON cleanly)
      if (isInference) {
        const preHttp200 = matchHttp200Rule('before-first-byte', requestNum);
        if (preHttp200) {
          http200TriggerCounts[preHttp200.index]!++;
          recordFault(requestNum, protocol, 'http200-fake-error', 'Injected HTTP 200 fake-success error before first byte');
          const errObj = {
            error: {
              type: 'overloaded_error',
              status: preHttp200.rule.errorStatus ?? 503,
              message: preHttp200.rule.errorMessage ?? 'Synthetic relay HTTP 200 fake-success error',
            },
          };
          if (clientRequestedStream) {
            clientRes.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
            clientRes.write(formatSseFrame(undefined, errObj));
            clientRes.end();
          } else {
            const payload = JSON.stringify(errObj);
            clientRes.writeHead(200, {
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(payload)),
            });
            clientRes.end(payload);
          }
          return;
        }

        if (clientRequestedStream) {
          const preEof = matchEofRule('before-first-byte', requestNum);
          if (preEof) {
            eofTriggerCounts[preEof.index]!++;
            recordFault(requestNum, protocol, 'premature-eof', 'Injected empty HTTP 200 premature EOF before first byte');
            clientRes.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
            clientRes.end();
            return;
          }
        }
      }

      delete outHeaders['content-length'];
      if (outboundBytes.byteLength > 0 || method === 'POST' || method === 'PUT' || method === 'PATCH') {
        outHeaders['content-length'] = String(outboundBytes.byteLength);
      }
      outHeaders.host = upstreamParsed.host;

      const targetPath = joinUpstreamPath(upstreamParsed.pathname, reqUrl, upstreamParsed.search);

      const proxyReq = transport.request(
        {
          protocol: upstreamParsed.protocol,
          hostname: upstreamParsed.hostname,
          port: upstreamPort,
          path: targetPath,
          method,
          headers: outHeaders,
        },
        (proxyRes) => {
          const statusCode = proxyRes.statusCode ?? 502;
          const resHeaders: http.OutgoingHttpHeaders = {};
          for (const [k, v] of Object.entries(proxyRes.headers)) {
            if (v === undefined) continue;
            if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
            resHeaders[k] = v;
          }

          const resContentType = (firstHeaderValue(proxyRes.headers, 'content-type') ?? '').toLowerCase();
          const resEncoding = (firstHeaderValue(proxyRes.headers, 'content-encoding') ?? '').toLowerCase();
          const is2xx = statusCode >= 200 && statusCode < 300;
          const isSse = is2xx && resContentType.includes('text/event-stream');
          const isJson = is2xx && resContentType.includes('application/json');

          if (!isInference || !is2xx || (!isSse && !isJson) || !needsResponseMutation) {
            clientRes.writeHead(statusCode, resHeaders);
            proxyRes.pipe(clientRes);
            return;
          }

          const decodedSource = createDecompressedStream(proxyRes, resEncoding);

          if (isJson) {
            const shouldSynthesizeTurn1 =
              missingRule &&
              (missingRule.mode ?? 'enforce-replay') === 'enforce-replay' &&
              missingRule.synthesizeTurn1Reasoning !== false;

            if (!shouldSynthesizeTurn1) {
              clientRes.writeHead(statusCode, resHeaders);
              proxyRes.pipe(clientRes);
              return;
            }

            void readBuffer(decodedSource)
              .then((buf) => {
                const obj = parseJsonObject(buf.toString('utf8'));
                let mutated = false;
                if (obj && protocol === 'anthropic-messages' && Array.isArray(obj.content)) {
                  const hasTool = obj.content.some((b) => isPlainObject(b) && b.type === 'tool_use');
                  const hasReason =
                    obj.content.some((b) => isPlainObject(b) && (b.type === 'thinking' || b.type === 'redacted_thinking')) ||
                    (typeof obj.reasoning_content === 'string' && obj.reasoning_content.trim().length > 0);
                  if (hasTool && !hasReason) {
                    obj.content.unshift({
                      type: 'thinking',
                      thinking: 'Synthetic turn-1 reasoning for replay validation.',
                      signature: missingRule.expectedSignature ?? DEFAULT_TURN1_SIGNATURE,
                    });
                    mutated = true;
                  }
                } else if (obj && protocol === 'openai-responses' && Array.isArray(obj.output)) {
                  const hasCall = obj.output.some(
                    (it) => isPlainObject(it) && (it.type === 'function_call' || it.type === 'custom_tool_call'),
                  );
                  const hasReason = obj.output.some((it) => isPlainObject(it) && it.type === 'reasoning');
                  if (hasCall && !hasReason) {
                    obj.output.unshift({
                      id: 'rs_nbcl_fault_1',
                      type: 'reasoning',
                      summary: [{ type: 'summary_text', text: 'Synthetic turn-1 reasoning.' }],
                      content: [{ type: 'reasoning_text', text: 'Synthetic turn-1 reasoning for replay validation.' }],
                    });
                    mutated = true;
                  }
                }

                const outBuf = mutated ? Buffer.from(JSON.stringify(obj), 'utf8') : buf;
                const cleanHeaders: http.OutgoingHttpHeaders = { ...resHeaders };
                delete cleanHeaders['content-encoding'];
                cleanHeaders['content-length'] = String(outBuf.byteLength);
                clientRes.writeHead(statusCode, cleanHeaders);
                clientRes.end(outBuf);
              })
              .catch(() => {
                if (!clientRes.writableEnded) clientRes.end();
              });
            return;
          }

          // Commit mid-stream fault triggers ONLY once upstream actually returned 2xx text/event-stream
          const activeMidHttp200 = matchHttp200Rule('mid-stream', requestNum);
          if (activeMidHttp200) http200TriggerCounts[activeMidHttp200.index]!++;

          const activeMidEof = !activeMidHttp200 ? matchEofRule('mid-stream', requestNum) : null;
          if (activeMidEof) eofTriggerCounts[activeMidEof.index]!++;

          const cleanSseHeaders: http.OutgoingHttpHeaders = {};
          for (const [k, v] of Object.entries(resHeaders)) {
            const lower = k.toLowerCase();
            if (lower === 'content-length' || lower === 'content-encoding') continue;
            cleanSseHeaders[k] = v;
          }
          if (!cleanSseHeaders['cache-control']) cleanSseHeaders['cache-control'] = 'no-cache';
          clientRes.writeHead(200, cleanSseHeaders);

          const framer = new SseFramer();
          const shouldSynthesizeTurn1 =
            missingRule !== undefined &&
            (missingRule.mode ?? 'enforce-replay') === 'enforce-replay' &&
            missingRule.synthesizeTurn1Reasoning !== false;
          const stride = sparseRule?.stride ?? 4;
          const offset = sparseRule?.offset ?? 2;

          let emittedFrames = 0;
          let streamAborted = false;
          let sparseRecorded = false;
          let sawReasoningInStream = false;
          let synthesizedShift = 0;
          let syntheticResponsesReasoning: Record<string, unknown> | null = null;

          const anthToolBuffers = new Map<number, string>();
          const respToolBuffers = new Map<string, { chunks: string[]; mutatedJson?: string }>();

          const mapIndex = (origIndex: number): number => {
            const shifted = origIndex + synthesizedShift;
            if (!sparseRule) return shifted;
            if (!sparseRecorded) {
              sparseRecorded = true;
              recordFault(requestNum, protocol, 'sparse-indices', `Remapped indices with offset=${offset}, stride=${stride}`);
            }
            return offset + shifted * stride;
          };

          const emitRawFrame = (eventName: string | undefined, payload: Record<string, unknown>): void => {
            if (streamAborted || clientRes.writableEnded) return;
            clientRes.write(formatSseFrame(eventName, payload));
            emittedFrames++;

            if (activeMidHttp200 && emittedFrames >= (activeMidHttp200.rule.afterFrames ?? 2)) {
              streamAborted = true;
              recordFault(requestNum, protocol, 'http200-fake-error', 'Injected mid-stream HTTP 200 inline error frame');
              clientRes.write(
                formatSseFrame(undefined, {
                  error: {
                    type: 'server_error',
                    status: activeMidHttp200.rule.errorStatus ?? 502,
                    message: activeMidHttp200.rule.errorMessage ?? 'Synthetic mid-stream HTTP 200 error',
                  },
                }),
              );
              clientRes.end();
              proxyRes.destroy();
              proxyReq.destroy();
              return;
            }

            if (activeMidEof && emittedFrames >= (activeMidEof.rule.afterFrames ?? 2)) {
              streamAborted = true;
              recordFault(requestNum, protocol, 'premature-eof', `Truncated SSE stream after ${emittedFrames} frame(s)`);
              clientRes.end();
              proxyRes.destroy();
              proxyReq.destroy();
            }
          };

          const ensureMutatedResponsesArgs = (
            itemId: string,
            mappedIdx: number,
            fallbackArgs: string,
          ): string | undefined => {
            if (!malformedRule) return undefined;
            const buf = respToolBuffers.get(itemId);
            if (!buf) return undefined;
            if (buf.mutatedJson === undefined) {
              const rawArgs = buf.chunks.length > 0 ? buf.chunks.join('') : fallbackArgs;
              const { mutated, changed } = injectRepairableToolJsonFault(rawArgs, malformedRule);
              buf.mutatedJson = mutated;
              if (changed) {
                recordFault(requestNum, protocol, 'malformed-tool-json', 'Injected repairable malformed function_call_arguments');
              }
              emitRawFrame('response.function_call_arguments.delta', {
                type: 'response.function_call_arguments.delta',
                output_index: mappedIdx,
                item_id: itemId,
                delta: mutated,
              });
            }
            return buf.mutatedJson;
          };

          const handleAnthropicFrame = (frame: SseFrame): void => {
            const data = frame.hasData ? parseJsonObject(frame.data) : null;
            if (!data) {
              if (!streamAborted && !clientRes.writableEnded) {
                clientRes.write(formatSseFrame(frame.event, frame.data));
              }
              return;
            }

            const type = data.type;
            if (type === 'content_block_start') {
              const origIdx = typeof data.index === 'number' ? data.index : 0;
              const cb = isPlainObject(data.content_block) ? data.content_block : null;
              if (cb && (cb.type === 'thinking' || cb.type === 'redacted_thinking')) {
                sawReasoningInStream = true;
              }
              if (shouldSynthesizeTurn1 && cb?.type === 'tool_use' && !sawReasoningInStream) {
                sawReasoningInStream = true;
                const synthIdx = mapIndex(origIdx);
                synthesizedShift++;
                emitRawFrame('content_block_start', {
                  type: 'content_block_start',
                  index: synthIdx,
                  content_block: { type: 'thinking', thinking: '' },
                });
                emitRawFrame('content_block_delta', {
                  type: 'content_block_delta',
                  index: synthIdx,
                  delta: { type: 'thinking_delta', thinking: 'Synthetic turn-1 reasoning for replay validation.' },
                });
                emitRawFrame('content_block_delta', {
                  type: 'content_block_delta',
                  index: synthIdx,
                  delta: { type: 'signature_delta', signature: missingRule!.expectedSignature ?? DEFAULT_TURN1_SIGNATURE },
                });
                emitRawFrame('content_block_stop', { type: 'content_block_stop', index: synthIdx });
                if (streamAborted) return;
              }
              if (malformedRule && cb?.type === 'tool_use') {
                anthToolBuffers.set(origIdx, '');
              }
              emitRawFrame(frame.event ?? 'content_block_start', { ...data, index: mapIndex(origIdx) });
              return;
            }

            if (type === 'content_block_delta') {
              const origIdx = typeof data.index === 'number' ? data.index : 0;
              const delta = isPlainObject(data.delta) ? data.delta : null;
              if (malformedRule && delta?.type === 'input_json_delta' && anthToolBuffers.has(origIdx)) {
                anthToolBuffers.set(origIdx, `${anthToolBuffers.get(origIdx) ?? ''}${String(delta.partial_json ?? '')}`);
                return;
              }
              emitRawFrame(frame.event ?? 'content_block_delta', { ...data, index: mapIndex(origIdx) });
              return;
            }

            if (type === 'content_block_stop') {
              const origIdx = typeof data.index === 'number' ? data.index : 0;
              const mappedIdx = mapIndex(origIdx);
              if (malformedRule && anthToolBuffers.has(origIdx)) {
                const rawJson = anthToolBuffers.get(origIdx) ?? '';
                anthToolBuffers.delete(origIdx);
                const { mutated, changed } = injectRepairableToolJsonFault(rawJson, malformedRule);
                if (changed) {
                  recordFault(requestNum, protocol, 'malformed-tool-json', 'Injected repairable malformed input_json_delta');
                }
                if (mutated.length > 0) {
                  emitRawFrame('content_block_delta', {
                    type: 'content_block_delta',
                    index: mappedIdx,
                    delta: { type: 'input_json_delta', partial_json: mutated },
                  });
                }
              }
              emitRawFrame(frame.event ?? 'content_block_stop', { ...data, index: mappedIdx });
              return;
            }

            emitRawFrame(frame.event, data);
          };

          const handleResponsesFrame = (frame: SseFrame): void => {
            const data = frame.hasData ? parseJsonObject(frame.data) : null;
            if (!data) {
              if (!streamAborted && !clientRes.writableEnded) {
                clientRes.write(formatSseFrame(frame.event, frame.data));
              }
              return;
            }

            const type = data.type;
            if (type === 'response.output_item.added') {
              const origIdx = typeof data.output_index === 'number' ? data.output_index : 0;
              const item = isPlainObject(data.item) ? data.item : null;
              if (item?.type === 'reasoning') sawReasoningInStream = true;

              if (
                shouldSynthesizeTurn1 &&
                (item?.type === 'function_call' || item?.type === 'custom_tool_call') &&
                !sawReasoningInStream
              ) {
                sawReasoningInStream = true;
                const synthIdx = mapIndex(origIdx);
                synthesizedShift++;
                syntheticResponsesReasoning = {
                  id: 'rs_nbcl_fault_1',
                  type: 'reasoning',
                  summary: [{ type: 'summary_text', text: 'Synthetic turn-1 reasoning.' }],
                  content: [{ type: 'reasoning_text', text: 'Synthetic turn-1 reasoning for replay validation.' }],
                };
                emitRawFrame('response.output_item.added', {
                  type: 'response.output_item.added',
                  output_index: synthIdx,
                  item: { id: 'rs_nbcl_fault_1', type: 'reasoning', content: [] },
                });
                emitRawFrame('response.reasoning_text.delta', {
                  type: 'response.reasoning_text.delta',
                  output_index: synthIdx,
                  item_id: 'rs_nbcl_fault_1',
                  delta: 'Synthetic turn-1 reasoning for replay validation.',
                });
                emitRawFrame('response.output_item.done', {
                  type: 'response.output_item.done',
                  output_index: synthIdx,
                  item: syntheticResponsesReasoning,
                });
                if (streamAborted) return;
              }

              if (malformedRule && item?.type === 'function_call' && typeof item.id === 'string') {
                respToolBuffers.set(item.id, { chunks: [] });
              }
              emitRawFrame(frame.event ?? 'response.output_item.added', { ...data, output_index: mapIndex(origIdx) });
              return;
            }

            if (type === 'response.function_call_arguments.delta') {
              const itemId = typeof data.item_id === 'string' ? data.item_id : '';
              if (malformedRule && itemId && respToolBuffers.has(itemId)) {
                respToolBuffers.get(itemId)!.chunks.push(String(data.delta ?? ''));
                return;
              }
              const origIdx = typeof data.output_index === 'number' ? data.output_index : 0;
              emitRawFrame(frame.event ?? 'response.function_call_arguments.delta', {
                ...data,
                output_index: mapIndex(origIdx),
              });
              return;
            }

            if (type === 'response.function_call_arguments.done') {
              const itemId = typeof data.item_id === 'string' ? data.item_id : '';
              const origIdx = typeof data.output_index === 'number' ? data.output_index : 0;
              const mappedIdx = mapIndex(origIdx);
              const mutated = itemId ? ensureMutatedResponsesArgs(itemId, mappedIdx, String(data.arguments ?? '')) : undefined;
              emitRawFrame(frame.event ?? 'response.function_call_arguments.done', {
                ...data,
                output_index: mappedIdx,
                ...(mutated !== undefined ? { arguments: mutated } : {}),
              });
              return;
            }

            if (type === 'response.output_item.done') {
              const origIdx = typeof data.output_index === 'number' ? data.output_index : 0;
              const mappedIdx = mapIndex(origIdx);
              const item = isPlainObject(data.item) ? { ...data.item } : null;
              if (item && item.type === 'function_call' && typeof item.id === 'string') {
                const mutated = ensureMutatedResponsesArgs(item.id, mappedIdx, String(item.arguments ?? ''));
                if (mutated !== undefined) item.arguments = mutated;
              }
              emitRawFrame(frame.event ?? 'response.output_item.done', {
                ...data,
                output_index: mappedIdx,
                ...(item ? { item } : {}),
              });
              return;
            }

            if (type === 'response.completed') {
              const respObj = isPlainObject(data.response) ? { ...data.response } : null;
              if (respObj && Array.isArray(respObj.output)) {
                let nextOutput = respObj.output.map((el) => {
                  if (
                    malformedRule &&
                    isPlainObject(el) &&
                    el.type === 'function_call' &&
                    typeof el.id === 'string' &&
                    respToolBuffers.get(el.id)?.mutatedJson !== undefined
                  ) {
                    return { ...el, arguments: respToolBuffers.get(el.id)!.mutatedJson };
                  }
                  return el;
                });
                if (syntheticResponsesReasoning && !nextOutput.some((el) => isPlainObject(el) && el.type === 'reasoning')) {
                  nextOutput = [syntheticResponsesReasoning, ...nextOutput];
                }
                respObj.output = nextOutput;
              }
              emitRawFrame(frame.event ?? 'response.completed', {
                ...data,
                ...(respObj ? { response: respObj } : {}),
              });
              return;
            }

            if (typeof data.output_index === 'number') {
              emitRawFrame(frame.event, { ...data, output_index: mapIndex(data.output_index) });
              return;
            }
            emitRawFrame(frame.event, data);
          };

          const processFrames = (frames: SseFrame[]): void => {
            for (const f of frames) {
              if (streamAborted) break;
              if (protocol === 'anthropic-messages') handleAnthropicFrame(f);
              else handleResponsesFrame(f);
            }
          };

          decodedSource.on('data', (chunk: Buffer) => {
            if (streamAborted) return;
            processFrames(framer.push(chunk));
          });
          decodedSource.on('end', () => {
            if (!streamAborted) processFrames(framer.flush());
            if (!clientRes.writableEnded) clientRes.end();
          });
          decodedSource.on('error', () => {
            if (!clientRes.writableEnded) clientRes.end();
          });
        },
      );

      proxyReq.on('error', (err) => {
        if (!clientRes.headersSent) {
          const payload = JSON.stringify({
            error: { type: 'nbcl_fault_proxy_error', message: redact(`Upstream request failed: ${err.message}`) },
          });
          clientRes.writeHead(502, {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(payload)),
          });
          clientRes.end(payload);
        } else if (!clientRes.writableEnded) {
          clientRes.end();
        }
      });

      clientRes.on('close', () => {
        if (!clientRes.writableEnded) {
          proxyReq.destroy();
        }
      });

      if (outboundBytes.byteLength > 0) proxyReq.write(outboundBytes);
      proxyReq.end();
    })();
  });

  const bindPort = options.port ?? 0;
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(bindPort, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address() as AddressInfo;
  let closed = false;

  return {
    host: '127.0.0.1',
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    displayUpstreamUrl,
    script: options.script,
    getStats(): FaultInjectionStats {
      return {
        scriptName: options.script.name,
        upstreamUrl: displayUpstreamUrl,
        totalRequests,
        inferenceRequests,
        injections: { ...injections },
        events: events.map((e) => ({ ...e })),
      };
    },
    reset(): void {
      totalRequests = 0;
      inferenceRequests = 0;
      eventSeq = 0;
      injections = createEmptyFaultCounts();
      events = [];
      http200TriggerCounts = http200Rules.map(() => 0);
      eofTriggerCounts = eofRules.map(() => 0);
    },
    close(): Promise<void> {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise<void>((resolveClose, rejectClose) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      });
    },
  };
}
