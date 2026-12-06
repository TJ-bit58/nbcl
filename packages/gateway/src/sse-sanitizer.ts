import type { Resolved } from '@nbcl/core';
import { extractResponsesToolCallId, type GatewayProtocol } from './canonical-ir.js';
import type { ReasoningStateStore } from './reasoning-store.js';
import {
  formatSseComment,
  formatSseFrame,
  isPlainObject,
  parseJsonObject,
  SseFramer,
  type SseFrame,
} from './sse-framer.js';
import { ThinkTagSplitter } from './think-splitter.js';
import { sanitizeToolArguments, type ToolSchemaMap } from './tool-json-repair.js';

export type SanitizableProtocol = 'anthropic-messages' | 'openai-responses';

export interface SseSanitizerOverrides {
  reindexContentBlocks?: boolean;
  interceptHttp200Errors?: boolean;
  keepaliveHeartbeatMs?: number;
  thinkingToContent?: boolean;
  repairToolJsonSyntax?: boolean;
}

export interface EffectiveSseSanitizationConfig {
  reindexContentBlocks: boolean;
  interceptHttp200Errors: boolean;
  keepaliveHeartbeatMs: number;
  thinkingToContent: boolean;
  repairToolJsonSyntax: boolean;
}

export interface SseSanitizerSink {
  ensureStreamOpen(): void;
  isStreamOpen(): boolean;
  writeSse(chunk: string): void;
  sendHttpError(status: number, body: Record<string, unknown>): void;
  endStream(): void;
  abortUpstream?(): void;
}

export interface SseSanitizer {
  onChunk(chunk: Buffer): void;
  onEnd(): void;
  onUpstreamError(message?: string): void;
  readonly terminated: boolean;
}

export interface CreateSseSanitizerOptions {
  protocol: SanitizableProtocol;
  config: EffectiveSseSanitizationConfig;
  toolSchemas: ToolSchemaMap;
  sessionKey: string;
  reasoningStore: ReasoningStateStore;
  sink: SseSanitizerSink;
}

export function resolveSseSanitizationConfig(
  resolved: Resolved | undefined,
  overrides?: SseSanitizerOverrides,
): EffectiveSseSanitizationConfig {
  const overlaySse = resolved?.overlay?.sse_sanitization;
  const overlayQuirks = resolved?.overlay?.quirks;
  return {
    reindexContentBlocks: overrides?.reindexContentBlocks ?? overlaySse?.reindex_content_blocks ?? true,
    interceptHttp200Errors: overrides?.interceptHttp200Errors ?? overlaySse?.intercept_http200_errors ?? true,
    keepaliveHeartbeatMs: Math.max(0, overrides?.keepaliveHeartbeatMs ?? overlaySse?.keepalive_heartbeat_ms ?? 15000),
    thinkingToContent:
      overrides?.thinkingToContent ??
      Boolean(overlaySse?.thinking_to_content === true || overlayQuirks?.thinking_to_content === true),
    repairToolJsonSyntax: overrides?.repairToolJsonSyntax ?? overlaySse?.repair_tool_json_syntax ?? true,
  };
}

export function keepaliveWireFrame(protocol: SanitizableProtocol): string {
  return protocol === 'anthropic-messages'
    ? formatSseFrame('ping', { type: 'ping' })
    : formatSseComment('keep-alive');
}

export function isSanitizableProtocol(protocol: GatewayProtocol): protocol is SanitizableProtocol {
  return protocol === 'anthropic-messages' || protocol === 'openai-responses';
}

interface ExtractedError {
  status: number;
  type: string;
  code: string;
  message: string;
}

function inferHttpStatus(rawStatus: unknown, errType: string, errCode: string): number {
  if (typeof rawStatus === 'number' && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599) {
    return rawStatus;
  }
  if (typeof rawStatus === 'string' && /^\d{3}$/.test(rawStatus)) {
    const n = Number(rawStatus);
    if (n >= 400 && n <= 599) return n;
  }
  const combined = `${errType} ${errCode}`.toLowerCase();
  if (combined.includes('rate_limit') || combined.includes('429')) return 429;
  if (combined.includes('overload') || combined.includes('unavailable') || combined.includes('503')) return 503;
  if (combined.includes('auth') || combined.includes('401')) return 401;
  if (combined.includes('permission') || combined.includes('403')) return 403;
  if (combined.includes('invalid_request') || combined.includes('400')) return 400;
  return 502;
}

function extractErrorDetails(frame: SseFrame, parsedData: Record<string, unknown> | null): ExtractedError | null {
  const obj = frame.rawJsonFallback ?? parsedData;
  const isErrorEvent = frame.event === 'error' || obj?.type === 'error';
  const isResponseFailed = obj?.type === 'response.failed';
  const hasTopLevelError = obj !== null && obj.error !== undefined && obj.error !== null;

  if (!isErrorEvent && !isResponseFailed && !hasTopLevelError) return null;

  const nestedResponse = isResponseFailed && obj && isPlainObject(obj.response) ? obj.response : null;
  const rawErrField = obj?.error ?? nestedResponse?.error;
  const errObj = isPlainObject(rawErrField) ? rawErrField : null;

  const rawMessage =
    (errObj && typeof errObj.message === 'string' && errObj.message) ||
    (obj && typeof obj.message === 'string' && obj.message) ||
    (typeof rawErrField === 'string' && rawErrField.trim()) ||
    (frame.data && frame.data.trim()) ||
    (isResponseFailed ? 'Upstream response failed' : 'Upstream stream returned an error');

  const errType =
    (errObj && typeof errObj.type === 'string' && errObj.type) ||
    (obj && typeof obj.type === 'string' && obj.type !== 'error' && obj.type !== 'response.failed' && obj.type) ||
    (isResponseFailed ? 'server_error' : 'api_error');

  const errCode =
    (errObj && (typeof errObj.code === 'string' || typeof errObj.code === 'number') && String(errObj.code)) ||
    (obj && (typeof obj.code === 'string' || typeof obj.code === 'number') && String(obj.code)) ||
    errType;

  const status = inferHttpStatus(
    errObj?.status ?? errObj?.status_code ?? errObj?.code ?? obj?.status ?? obj?.code,
    errType,
    errCode,
  );

  return {
    status,
    type: errType,
    code: errCode,
    message: rawMessage,
  };
}

export function buildErrorPayload(
  protocol: SanitizableProtocol,
  err: { type: string; code?: string; message: string },
): { httpBody: Record<string, unknown>; sseFrame: string } {
  if (protocol === 'anthropic-messages') {
    const payload = {
      type: 'error',
      error: {
        type: err.type,
        message: err.message,
      },
    };
    return {
      httpBody: payload,
      sseFrame: formatSseFrame('error', payload),
    };
  }
  const code = err.code ?? err.type;
  const httpBody = {
    error: {
      type: err.type,
      code,
      message: err.message,
    },
  };
  const ssePayload = {
    type: 'error',
    code,
    message: err.message,
    error: {
      type: err.type,
      code,
      message: err.message,
    },
  };
  return {
    httpBody,
    sseFrame: formatSseFrame('error', ssePayload),
  };
}

type FramePreludeResult =
  | { action: 'skip' }
  | { action: 'failed' }
  | { action: 'event'; eventName: string | undefined; type: string | undefined; data: Record<string, unknown> };

interface StreamController {
  readonly terminated: boolean;
  emitFrame(event: string | undefined, data: Record<string, unknown>): void;
  failStream(err: { status: number; type: string; code?: string; message: string }): void;
  handlePrelude(frame: SseFrame): FramePreludeResult;
}

function createStreamController(
  protocol: SanitizableProtocol,
  sink: SseSanitizerSink,
  interceptHttp200Errors: boolean,
  onClearState: () => void,
): StreamController {
  let terminated = false;

  const emitFrame = (event: string | undefined, data: Record<string, unknown>): void => {
    if (terminated) return;
    sink.ensureStreamOpen();
    sink.writeSse(formatSseFrame(event, data));
  };

  const failStream = (err: { status: number; type: string; code?: string; message: string }): void => {
    if (terminated) return;
    terminated = true;
    onClearState();
    const { httpBody, sseFrame } = buildErrorPayload(protocol, err);
    if (!sink.isStreamOpen()) {
      sink.sendHttpError(err.status, httpBody);
    } else {
      sink.writeSse(sseFrame);
      sink.endStream();
    }
    sink.abortUpstream?.();
  };

  const handlePrelude = (frame: SseFrame): FramePreludeResult => {
    if (terminated) return { action: 'failed' };

    if (frame.isCommentOnly) {
      if (sink.isStreamOpen()) {
        for (const c of frame.comments) {
          sink.writeSse(formatSseComment(c));
        }
      }
      return { action: 'skip' };
    }

    if (frame.rawJsonFallback) {
      const err = extractErrorDetails(frame, frame.rawJsonFallback);
      if (err && interceptHttp200Errors) {
        failStream(err);
        return { action: 'failed' };
      }
      return { action: 'skip' };
    }

    // Intercept non-JSON or dataless `event: error` frames BEFORE discarding non-JSON payloads
    if (frame.event === 'error') {
      const parsedErrData = frame.hasData ? parseJsonObject(frame.data) : null;
      const err = extractErrorDetails(frame, parsedErrData);
      if (err && interceptHttp200Errors) {
        failStream(err);
        return { action: 'failed' };
      }
      if (!parsedErrData) return { action: 'skip' };
      return {
        action: 'event',
        eventName: frame.event,
        type: typeof parsedErrData.type === 'string' ? parsedErrData.type : frame.event,
        data: parsedErrData,
      };
    }

    if (!frame.hasData || frame.data === '[DONE]') return { action: 'skip' };
    const data = parseJsonObject(frame.data);
    if (!data) return { action: 'skip' };

    const err = extractErrorDetails(frame, data);
    if (err && interceptHttp200Errors) {
      failStream(err);
      return { action: 'failed' };
    }

    const type = typeof data.type === 'string' ? data.type : frame.event;
    const eventName = frame.event ?? type;
    return { action: 'event', eventName, type, data };
  };

  return {
    get terminated() {
      return terminated;
    },
    emitFrame,
    failStream,
    handlePrelude,
  };
}

// ---------------------------------------------------------------------------
// Anthropic Messages SSE Sanitizer
// ---------------------------------------------------------------------------

type ActiveAnthropicBlock =
  | {
      kind: 'passthrough';
      outIndex: number;
      blockType: string;
      thinkingAccum?: Record<string, unknown>;
    }
  | {
      kind: 'tool_use';
      startEvent: string;
      startData: Record<string, unknown>;
      toolId: string;
      toolName: string;
      chunks: string[];
      initialInput?: Record<string, unknown>;
    }
  | {
      kind: 'think_split_text';
      splitter: ThinkTagSplitter;
      currentOpenKind: 'thinking' | 'text' | null;
      currentOutIndex: number;
      currentThinkingBuf: string;
      emittedAnyBlock: boolean;
    };

function createAnthropicSanitizer(opts: CreateSseSanitizerOptions): SseSanitizer {
  const { config, toolSchemas, sessionKey, reasoningStore, sink } = opts;
  const framer = new SseFramer();

  let sawMessageStop = false;
  let recordedReasoning = false;
  let nextOutputIndex = 0;
  let hasSplitAnyBlock = false;

  const activeBlocks = new Map<number, ActiveAnthropicBlock>();
  const lastOutIndexByRaw = new Map<number, number>();
  const completedThinking: Array<Record<string, unknown>> = [];
  const toolCallIds: string[] = [];

  const ctrl = createStreamController(
    'anthropic-messages',
    sink,
    config.interceptHttp200Errors,
    () => activeBlocks.clear(),
  );

  const allocIndex = (rawIndex?: number): number => {
    if (config.reindexContentBlocks || hasSplitAnyBlock || rawIndex === undefined) {
      return nextOutputIndex++;
    }
    nextOutputIndex = Math.max(nextOutputIndex, rawIndex + 1);
    return rawIndex;
  };

  const flushReasoning = (): void => {
    if (recordedReasoning) return;
    for (const block of activeBlocks.values()) {
      if (block.kind === 'passthrough' && block.thinkingAccum) {
        completedThinking.push(block.thinkingAccum);
      } else if (block.kind === 'think_split_text' && block.currentThinkingBuf.length > 0) {
        completedThinking.push({ type: 'thinking', thinking: block.currentThinkingBuf });
        block.currentThinkingBuf = '';
      }
    }
    if (completedThinking.length > 0) {
      recordedReasoning = true;
      reasoningStore.record({
        sessionKey,
        toolCallIds,
        artifact: { kind: 'anthropic-thinking', blocks: completedThinking },
      });
    }
  };

  const emitThinkSplitSegments = (
    state: Extract<ActiveAnthropicBlock, { kind: 'think_split_text' }>,
    segments: ReadonlyArray<{ kind: 'thinking' | 'text'; text: string }>,
  ): void => {
    for (const seg of segments) {
      if (!seg.text) continue;
      if (seg.kind !== state.currentOpenKind) {
        if (state.currentOpenKind !== null) {
          ctrl.emitFrame('content_block_stop', { type: 'content_block_stop', index: state.currentOutIndex });
          if (state.currentOpenKind === 'thinking' && state.currentThinkingBuf.length > 0) {
            completedThinking.push({ type: 'thinking', thinking: state.currentThinkingBuf });
            state.currentThinkingBuf = '';
          }
          hasSplitAnyBlock = true;
        }
        state.currentOutIndex = allocIndex();
        state.currentOpenKind = seg.kind;
        state.emittedAnyBlock = true;
        ctrl.emitFrame('content_block_start', {
          type: 'content_block_start',
          index: state.currentOutIndex,
          content_block: seg.kind === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' },
        });
      }

      if (seg.kind === 'thinking') {
        state.currentThinkingBuf += seg.text;
        ctrl.emitFrame('content_block_delta', {
          type: 'content_block_delta',
          index: state.currentOutIndex,
          delta: { type: 'thinking_delta', thinking: seg.text },
        });
      } else {
        ctrl.emitFrame('content_block_delta', {
          type: 'content_block_delta',
          index: state.currentOutIndex,
          delta: { type: 'text_delta', text: seg.text },
        });
      }
    }
  };

  const closeThinkSplitBlock = (state: Extract<ActiveAnthropicBlock, { kind: 'think_split_text' }>): void => {
    emitThinkSplitSegments(state, state.splitter.flush());
    if (state.currentOpenKind !== null) {
      ctrl.emitFrame('content_block_stop', { type: 'content_block_stop', index: state.currentOutIndex });
      if (state.currentOpenKind === 'thinking' && state.currentThinkingBuf.length > 0) {
        completedThinking.push({ type: 'thinking', thinking: state.currentThinkingBuf });
        state.currentThinkingBuf = '';
      }
      state.currentOpenKind = null;
    } else if (!state.emittedAnyBlock) {
      const idx = allocIndex();
      ctrl.emitFrame('content_block_start', {
        type: 'content_block_start',
        index: idx,
        content_block: { type: 'text', text: '' },
      });
      ctrl.emitFrame('content_block_stop', { type: 'content_block_stop', index: idx });
    }
  };

  const processFrame = (frame: SseFrame): void => {
    const prelude = ctrl.handlePrelude(frame);
    if (prelude.action !== 'event') return;
    const { eventName, type, data } = prelude;

    if (type === 'content_block_start') {
      const rawIdx = typeof data.index === 'number' ? data.index : nextOutputIndex;
      const cb = isPlainObject(data.content_block) ? data.content_block : {};
      const blockType = typeof cb.type === 'string' ? cb.type : 'unknown';

      if (blockType === 'tool_use') {
        const toolId = typeof cb.id === 'string' ? cb.id.trim() : '';
        const toolName = typeof cb.name === 'string' ? cb.name.trim() : '';
        const initialInput = isPlainObject(cb.input) ? cb.input : undefined;
        activeBlocks.set(rawIdx, {
          kind: 'tool_use',
          startEvent: eventName ?? 'content_block_start',
          startData: data,
          toolId,
          toolName,
          chunks: [],
          initialInput,
        });
        return;
      }

      if (blockType === 'text' && config.thinkingToContent) {
        const state: Extract<ActiveAnthropicBlock, { kind: 'think_split_text' }> = {
          kind: 'think_split_text',
          splitter: new ThinkTagSplitter(),
          currentOpenKind: null,
          currentOutIndex: -1,
          currentThinkingBuf: '',
          emittedAnyBlock: false,
        };
        activeBlocks.set(rawIdx, state);
        if (typeof cb.text === 'string' && cb.text.length > 0) {
          emitThinkSplitSegments(state, state.splitter.push(cb.text));
        }
        return;
      }

      const outIndex = allocIndex(rawIdx);
      lastOutIndexByRaw.set(rawIdx, outIndex);
      let thinkingAccum: Record<string, unknown> | undefined;
      if (blockType === 'thinking') {
        thinkingAccum = {
          ...cb,
          type: 'thinking',
          thinking: typeof cb.thinking === 'string' ? cb.thinking : '',
        };
      } else if (blockType === 'redacted_thinking') {
        thinkingAccum = { ...cb };
      }

      activeBlocks.set(rawIdx, {
        kind: 'passthrough',
        outIndex,
        blockType,
        thinkingAccum,
      });
      ctrl.emitFrame(eventName, { ...data, index: outIndex });
      return;
    }

    if (type === 'content_block_delta') {
      const rawIdx = typeof data.index === 'number' ? data.index : -1;
      const active = activeBlocks.get(rawIdx);
      const delta = isPlainObject(data.delta) ? data.delta : null;

      if (active?.kind === 'tool_use') {
        if (delta && delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
          active.chunks.push(delta.partial_json);
        }
        return;
      }

      if (active?.kind === 'think_split_text') {
        if (delta && delta.type === 'text_delta' && typeof delta.text === 'string') {
          emitThinkSplitSegments(active, active.splitter.push(delta.text));
        }
        return;
      }

      if (active?.kind === 'passthrough') {
        if (active.thinkingAccum && delta) {
          if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            active.thinkingAccum.thinking = `${typeof active.thinkingAccum.thinking === 'string' ? active.thinkingAccum.thinking : ''}${delta.thinking}`;
          } else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') {
            active.thinkingAccum.signature = `${typeof active.thinkingAccum.signature === 'string' ? active.thinkingAccum.signature : ''}${delta.signature}`;
          }
        }
        ctrl.emitFrame(eventName, { ...data, index: active.outIndex });
        return;
      }

      const mapped = lastOutIndexByRaw.get(rawIdx) ?? rawIdx;
      ctrl.emitFrame(eventName, typeof data.index === 'number' ? { ...data, index: mapped } : data);
      return;
    }

    if (type === 'content_block_stop') {
      const rawIdx = typeof data.index === 'number' ? data.index : -1;
      const active = activeBlocks.get(rawIdx);
      activeBlocks.delete(rawIdx);

      if (active?.kind === 'tool_use') {
        const joined = active.chunks.join('');
        const rawJson =
          joined.trim().length > 0
            ? joined
            : active.initialInput && Object.keys(active.initialInput).length > 0
              ? JSON.stringify(active.initialInput)
              : joined;

        const schema = toolSchemas.get(active.toolName);
        const result = sanitizeToolArguments(rawJson, schema, {
          repairSyntax: config.repairToolJsonSyntax,
        });
        if (!result.ok) {
          ctrl.failStream({
            status: 502,
            type: 'api_error',
            code: result.reason,
            message: `Tool "${active.toolName || 'unknown'}" argument validation failed: ${result.message}`,
          });
          return;
        }

        const outIndex = allocIndex(rawIdx);
        lastOutIndexByRaw.set(rawIdx, outIndex);
        if (active.toolId) toolCallIds.push(active.toolId);

        const startCb = isPlainObject(active.startData.content_block)
          ? { ...active.startData.content_block, input: {} }
          : { type: 'tool_use', id: active.toolId, name: active.toolName, input: {} };

        ctrl.emitFrame(active.startEvent, {
          ...active.startData,
          index: outIndex,
          content_block: startCb,
        });
        ctrl.emitFrame('content_block_delta', {
          type: 'content_block_delta',
          index: outIndex,
          delta: {
            type: 'input_json_delta',
            partial_json: result.normalizedJson,
          },
        });
        ctrl.emitFrame(eventName, { ...data, index: outIndex });
        return;
      }

      if (active?.kind === 'think_split_text') {
        closeThinkSplitBlock(active);
        return;
      }

      if (active?.kind === 'passthrough') {
        if (active.thinkingAccum) {
          completedThinking.push(active.thinkingAccum);
        }
        ctrl.emitFrame(eventName, { ...data, index: active.outIndex });
        return;
      }

      const mapped = lastOutIndexByRaw.get(rawIdx) ?? rawIdx;
      ctrl.emitFrame(eventName, typeof data.index === 'number' ? { ...data, index: mapped } : data);
      return;
    }

    if (type === 'message_stop') {
      for (const block of activeBlocks.values()) {
        if (block.kind === 'tool_use') {
          ctrl.failStream({
            status: 502,
            type: 'api_error',
            code: 'truncated_tool_block',
            message: `Tool "${block.toolName || 'unknown'}" block was not closed before message_stop`,
          });
          return;
        }
      }
      for (const [rawIdx, block] of activeBlocks.entries()) {
        if (block.kind === 'think_split_text') {
          closeThinkSplitBlock(block);
          activeBlocks.delete(rawIdx);
        }
      }
      sawMessageStop = true;
      flushReasoning();
      ctrl.emitFrame(eventName, data);
      return;
    }

    ctrl.emitFrame(eventName, data);
  };

  return {
    get terminated() {
      return ctrl.terminated;
    },
    onChunk(chunk: Buffer) {
      if (ctrl.terminated) return;
      for (const frame of framer.push(chunk)) {
        processFrame(frame);
        if (ctrl.terminated) return;
      }
    },
    onEnd() {
      if (ctrl.terminated) return;
      for (const frame of framer.flush()) {
        processFrame(frame);
        if (ctrl.terminated) return;
      }
      for (const block of activeBlocks.values()) {
        if (block.kind === 'tool_use') {
          ctrl.failStream({
            status: 502,
            type: 'api_error',
            code: 'truncated_json',
            message: `Upstream stream ended before tool "${block.toolName || 'unknown'}" completed`,
          });
          return;
        }
      }
      if (config.interceptHttp200Errors && !sawMessageStop) {
        ctrl.failStream({
          status: 502,
          type: 'api_error',
          code: 'premature_eof',
          message: 'Upstream Anthropic SSE stream closed prematurely before message_stop',
        });
        return;
      }
      flushReasoning();
      sink.endStream();
    },
    onUpstreamError(message = 'Upstream stream error') {
      ctrl.failStream({
        status: 502,
        type: 'api_error',
        code: 'upstream_stream_error',
        message,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// OpenAI Responses SSE Sanitizer
// ---------------------------------------------------------------------------

interface BufferedResponsesCall {
  key: string;
  itemId?: string;
  callId?: string;
  name: string;
  upstreamOutputIndex?: number;
  addedEvent?: string;
  addedData?: Record<string, unknown>;
  deltas: string[];
  argsDoneEvent?: string;
  argsDoneData?: Record<string, unknown>;
}

class BufferedResponsesCallRegistry {
  private readonly all = new Set<BufferedResponsesCall>();
  private readonly byItemId = new Map<string, BufferedResponsesCall>();
  private readonly byUpstreamIdx = new Map<number, BufferedResponsesCall>();

  get size(): number {
    return this.all.size;
  }

  add(call: BufferedResponsesCall): void {
    this.all.add(call);
    if (call.itemId) this.byItemId.set(call.itemId, call);
    if (call.upstreamOutputIndex !== undefined) this.byUpstreamIdx.set(call.upstreamOutputIndex, call);
  }

  find(itemId?: string, upstreamIdx?: number): BufferedResponsesCall | undefined {
    if (itemId) {
      const byId = this.byItemId.get(itemId);
      if (byId) return byId;
    }
    if (upstreamIdx !== undefined) {
      return this.byUpstreamIdx.get(upstreamIdx);
    }
    return undefined;
  }

  delete(call: BufferedResponsesCall): void {
    this.all.delete(call);
    if (call.itemId && this.byItemId.get(call.itemId) === call) {
      this.byItemId.delete(call.itemId);
    }
    if (call.upstreamOutputIndex !== undefined && this.byUpstreamIdx.get(call.upstreamOutputIndex) === call) {
      this.byUpstreamIdx.delete(call.upstreamOutputIndex);
    }
  }

  first(): BufferedResponsesCall | undefined {
    return this.all.values().next().value;
  }

  clear(): void {
    this.all.clear();
    this.byItemId.clear();
    this.byUpstreamIdx.clear();
  }
}

interface ThinkSplitResponsesTextState {
  itemId: string;
  splitter: ThinkTagSplitter;
  cleanText: string;
  activeReasoningItemId?: string;
  activeReasoningOutputIndex?: number;
  activeThinkingText: string;
}

function resolveResponsesTextItemId(data: Record<string, unknown>): string {
  if (typeof data.item_id === 'string' && data.item_id.trim()) return data.item_id.trim();
  return `msg_${typeof data.output_index === 'number' ? data.output_index : 0}`;
}

function createResponsesSanitizer(opts: CreateSseSanitizerOptions): SseSanitizer {
  const { config, toolSchemas, sessionKey, reasoningStore, sink } = opts;
  const framer = new SseFramer();

  let sawTerminalEvent = false;
  let recordedReasoning = false;
  let nextOutputIndex = 0;
  let syntheticReasoningSeq = 0;
  let hasInsertedSyntheticItem = false;

  const outputIndexMap = new Map<number, number>();
  const bufferedCalls = new BufferedResponsesCallRegistry();
  const sanitizedArgsByCallKey = new Map<string, string>();

  const thinkSplitByItemId = new Map<string, ThinkSplitResponsesTextState>();
  const cleanTextByItemId = new Map<string, string>();

  const reasoningByKey = new Map<string, Record<string, unknown>>();
  const reasoningOrder: string[] = [];
  const syntheticReasoningKeys = new Set<string>();
  const toolCallIds: string[] = [];

  const ctrl = createStreamController(
    'openai-responses',
    sink,
    config.interceptHttp200Errors,
    () => bufferedCalls.clear(),
  );

  const mapOutputIndex = (rawIdx: unknown): number | undefined => {
    if (typeof rawIdx !== 'number') return undefined;
    if (!config.reindexContentBlocks && !hasInsertedSyntheticItem) {
      nextOutputIndex = Math.max(nextOutputIndex, rawIdx + 1);
      return rawIdx;
    }
    let mapped = outputIndexMap.get(rawIdx);
    if (mapped === undefined) {
      mapped = nextOutputIndex++;
      outputIndexMap.set(rawIdx, mapped);
    }
    return mapped;
  };

  const withMappedOutputIndex = (data: Record<string, unknown>): Record<string, unknown> => {
    if (typeof data.output_index !== 'number') return data;
    const mapped = mapOutputIndex(data.output_index);
    return mapped === data.output_index ? data : { ...data, output_index: mapped };
  };

  const ensureReasoningItem = (key: string, seed?: Record<string, unknown>): Record<string, unknown> => {
    let item = reasoningByKey.get(key);
    if (!item) {
      item = seed ? { ...seed } : { type: 'reasoning', content: [] };
      reasoningByKey.set(key, item);
      reasoningOrder.push(key);
    }
    return item;
  };

  const resolveReasoningKey = (rec: Record<string, unknown>, data: Record<string, unknown>): string => {
    if (typeof rec.id === 'string' && rec.id.trim()) return rec.id.trim();
    if (typeof data.output_index === 'number') return `rs_out_${data.output_index}`;
    return 'rs_default';
  };

  const closeActiveSyntheticReasoning = (state: ThinkSplitResponsesTextState): void => {
    if (!state.activeReasoningItemId) return;
    const itemId = state.activeReasoningItemId;
    const outIdx = state.activeReasoningOutputIndex;
    const doneItem: Record<string, unknown> = {
      id: itemId,
      type: 'reasoning',
      content: [{ type: 'reasoning_text', text: state.activeThinkingText }],
    };
    state.activeReasoningItemId = undefined;
    state.activeReasoningOutputIndex = undefined;
    state.activeThinkingText = '';

    ctrl.emitFrame('response.output_item.done', {
      type: 'response.output_item.done',
      output_index: outIdx,
      item: doneItem,
    });
    if (!reasoningByKey.has(itemId)) {
      reasoningOrder.push(itemId);
    }
    reasoningByKey.set(itemId, doneItem);
    syntheticReasoningKeys.add(itemId);
  };

  const emitResponsesThinkSegments = (
    state: ThinkSplitResponsesTextState,
    segments: ReadonlyArray<{ kind: 'thinking' | 'text'; text: string }>,
    templateData: Record<string, unknown>,
  ): void => {
    for (const seg of segments) {
      if (!seg.text) continue;
      if (seg.kind === 'thinking') {
        if (!state.activeReasoningItemId) {
          state.activeReasoningItemId = `rs_nbcl_think_${syntheticReasoningSeq++}`;
          state.activeReasoningOutputIndex = nextOutputIndex++;
          state.activeThinkingText = '';
          hasInsertedSyntheticItem = true;
          ctrl.emitFrame('response.output_item.added', {
            type: 'response.output_item.added',
            output_index: state.activeReasoningOutputIndex,
            item: { id: state.activeReasoningItemId, type: 'reasoning', content: [] },
          });
        }
        state.activeThinkingText += seg.text;
        ctrl.emitFrame('response.reasoning_text.delta', {
          type: 'response.reasoning_text.delta',
          output_index: state.activeReasoningOutputIndex,
          item_id: state.activeReasoningItemId,
          content_index: 0,
          delta: seg.text,
        });
      } else {
        // Close any open synthetic reasoning item cleanly as soon as </think> transitions back to text
        closeActiveSyntheticReasoning(state);
        state.cleanText += seg.text;
        cleanTextByItemId.set(state.itemId, state.cleanText);
        ctrl.emitFrame('response.output_text.delta', {
          ...withMappedOutputIndex(templateData),
          delta: seg.text,
        });
      }
    }
  };

  const finalizeThinkState = (state: ThinkSplitResponsesTextState, templateData: Record<string, unknown>): void => {
    emitResponsesThinkSegments(state, state.splitter.flush(), templateData);
    closeActiveSyntheticReasoning(state);
    cleanTextByItemId.set(state.itemId, state.cleanText);
  };

  const flushReasoning = (authoritativeOutput?: unknown[]): void => {
    if (recordedReasoning) return;
    if (Array.isArray(authoritativeOutput)) {
      const items: Array<Record<string, unknown>> = [];
      const calls: string[] = [...toolCallIds];
      const seenIds = new Set<string>();
      for (const el of authoritativeOutput) {
        if (!isPlainObject(el)) continue;
        if (el.type === 'reasoning') {
          items.push(el);
          if (typeof el.id === 'string') seenIds.add(el.id);
        } else if (el.type === 'function_call' || el.type === 'custom_tool_call') {
          const cid = extractResponsesToolCallId(el);
          if (cid) calls.push(cid);
        }
      }
      for (const key of reasoningOrder) {
        const item = reasoningByKey.get(key);
        if (!item) continue;
        const id = typeof item.id === 'string' ? item.id : '';
        if (id && seenIds.has(id)) continue;
        if (syntheticReasoningKeys.has(key) || items.length === 0) {
          items.push(item);
        }
      }
      if (items.length > 0) {
        recordedReasoning = true;
        reasoningStore.record({
          sessionKey,
          toolCallIds: calls,
          artifact: { kind: 'responses-reasoning', items },
        });
        return;
      }
    }

    const items = reasoningOrder
      .map((k) => reasoningByKey.get(k))
      .filter((x): x is Record<string, unknown> => x !== undefined);
    if (items.length > 0) {
      recordedReasoning = true;
      reasoningStore.record({
        sessionKey,
        toolCallIds,
        artifact: { kind: 'responses-reasoning', items },
      });
    }
  };

  const processFrame = (frame: SseFrame): void => {
    const prelude = ctrl.handlePrelude(frame);
    if (prelude.action !== 'event') return;
    const { eventName, type, data } = prelude;

    if (type === 'response.output_item.added') {
      const item = isPlainObject(data.item) ? data.item : null;
      const upstreamIdx = typeof data.output_index === 'number' ? data.output_index : undefined;

      if (item && item.type === 'function_call') {
        const itemId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined;
        const callId = extractResponsesToolCallId(item) || undefined;
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        bufferedCalls.add({
          key: itemId ?? callId ?? `fc_${upstreamIdx ?? bufferedCalls.size}`,
          itemId,
          callId,
          name,
          upstreamOutputIndex: upstreamIdx,
          addedEvent: eventName ?? 'response.output_item.added',
          addedData: data,
          deltas: [],
        });
        return;
      }

      if (item && item.type === 'reasoning') {
        ensureReasoningItem(resolveReasoningKey(item, data), item);
      } else if (item && item.type === 'custom_tool_call') {
        const cid = extractResponsesToolCallId(item);
        if (cid) toolCallIds.push(cid);
      }

      ctrl.emitFrame(eventName, withMappedOutputIndex(data));
      return;
    }

    if (type === 'response.function_call_arguments.delta') {
      const itemId = typeof data.item_id === 'string' && data.item_id.trim() ? data.item_id.trim() : undefined;
      const upstreamIdx = typeof data.output_index === 'number' ? data.output_index : undefined;
      const call = bufferedCalls.find(itemId, upstreamIdx);
      if (call) {
        if (typeof data.delta === 'string') call.deltas.push(data.delta);
        return;
      }
      bufferedCalls.add({
        key: itemId ?? `fc_${upstreamIdx ?? bufferedCalls.size}`,
        itemId,
        name: '',
        upstreamOutputIndex: upstreamIdx,
        deltas: typeof data.delta === 'string' ? [data.delta] : [],
      });
      return;
    }

    if (type === 'response.function_call_arguments.done') {
      const itemId = typeof data.item_id === 'string' && data.item_id.trim() ? data.item_id.trim() : undefined;
      const upstreamIdx = typeof data.output_index === 'number' ? data.output_index : undefined;
      const call = bufferedCalls.find(itemId, upstreamIdx);
      if (call) {
        call.argsDoneEvent = eventName ?? 'response.function_call_arguments.done';
        call.argsDoneData = data;
        return;
      }
      ctrl.emitFrame(eventName, withMappedOutputIndex(data));
      return;
    }

    if (type === 'response.output_item.done') {
      const item = isPlainObject(data.item) ? data.item : null;
      const upstreamIdx = typeof data.output_index === 'number' ? data.output_index : undefined;

      if (item && item.type === 'function_call') {
        const itemId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined;
        const callId = extractResponsesToolCallId(item) || undefined;
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : '';
        const call = bufferedCalls.find(itemId, upstreamIdx);
        if (call) bufferedCalls.delete(call);

        const effectiveName = name || call?.name || '';
        const joinedDeltas = call ? call.deltas.join('') : '';
        const rawArgs =
          joinedDeltas.trim().length > 0
            ? joinedDeltas
            : call?.argsDoneData && typeof call.argsDoneData.arguments === 'string'
              ? call.argsDoneData.arguments
              : typeof item.arguments === 'string'
                ? item.arguments
                : '';

        const result = sanitizeToolArguments(rawArgs, toolSchemas.get(effectiveName), {
          repairSyntax: config.repairToolJsonSyntax,
        });
        if (!result.ok) {
          ctrl.failStream({
            status: 502,
            type: 'server_error',
            code: result.reason,
            message: `Tool "${effectiveName || 'unknown'}" argument validation failed: ${result.message}`,
          });
          return;
        }

        const effectiveCallId = callId ?? call?.callId;
        if (effectiveCallId) {
          toolCallIds.push(effectiveCallId);
          sanitizedArgsByCallKey.set(effectiveCallId, result.normalizedJson);
        }
        if (itemId) {
          sanitizedArgsByCallKey.set(itemId, result.normalizedJson);
        }

        const mappedIdx = mapOutputIndex(upstreamIdx ?? call?.upstreamOutputIndex);

        if (call?.addedData) {
          const addedItem = isPlainObject(call.addedData.item)
            ? { ...call.addedData.item, arguments: '' }
            : call.addedData.item;
          ctrl.emitFrame(call.addedEvent, {
            ...call.addedData,
            ...(mappedIdx !== undefined ? { output_index: mappedIdx } : {}),
            item: addedItem,
          });
        }

        ctrl.emitFrame('response.function_call_arguments.delta', {
          type: 'response.function_call_arguments.delta',
          ...(itemId ? { item_id: itemId } : {}),
          ...(mappedIdx !== undefined ? { output_index: mappedIdx } : {}),
          delta: result.normalizedJson,
        });

        if (call?.argsDoneData) {
          ctrl.emitFrame(call.argsDoneEvent, {
            ...call.argsDoneData,
            ...(mappedIdx !== undefined ? { output_index: mappedIdx } : {}),
            arguments: result.normalizedJson,
          });
        }

        ctrl.emitFrame(eventName, {
          ...data,
          ...(mappedIdx !== undefined ? { output_index: mappedIdx } : {}),
          item: { ...item, arguments: result.normalizedJson },
        });
        return;
      }

      if (item && item.type === 'reasoning') {
        const key = resolveReasoningKey(item, data);
        if (!reasoningByKey.has(key)) reasoningOrder.push(key);
        reasoningByKey.set(key, { ...item });
      } else if (item && item.type === 'custom_tool_call') {
        const cid = extractResponsesToolCallId(item);
        if (cid) toolCallIds.push(cid);
      } else if (item && item.type === 'message' && config.thinkingToContent) {
        const itemId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `msg_${upstreamIdx ?? 0}`;
        const splitState = thinkSplitByItemId.get(itemId);
        if (splitState) {
          finalizeThinkState(splitState, data);
          thinkSplitByItemId.delete(itemId);
        }
        const cleanText = cleanTextByItemId.get(itemId);
        if (cleanText !== undefined && Array.isArray(item.content)) {
          const updatedContent = item.content.map((part) =>
            isPlainObject(part) && part.type === 'output_text' ? { ...part, text: cleanText } : part,
          );
          ctrl.emitFrame(eventName, withMappedOutputIndex({ ...data, item: { ...item, content: updatedContent } }));
          return;
        }
      }

      ctrl.emitFrame(eventName, withMappedOutputIndex(data));
      return;
    }

    if (type === 'response.reasoning_text.delta' && typeof data.delta === 'string') {
      const key =
        typeof data.item_id === 'string' && data.item_id.trim()
          ? data.item_id.trim()
          : typeof data.output_index === 'number'
            ? `rs_out_${data.output_index}`
            : 'rs_default';
      const item = ensureReasoningItem(key);
      if (!Array.isArray(item.content)) item.content = [];
      const content = item.content as Array<Record<string, unknown>>;
      if (content.length === 0) {
        content.push({ type: 'reasoning_text', text: data.delta });
      } else {
        const last = content[content.length - 1]!;
        last.text = `${typeof last.text === 'string' ? last.text : ''}${data.delta}`;
      }
      ctrl.emitFrame(eventName, withMappedOutputIndex(data));
      return;
    }

    if (type === 'response.output_text.delta' && typeof data.delta === 'string' && config.thinkingToContent) {
      const itemId = resolveResponsesTextItemId(data);
      let state = thinkSplitByItemId.get(itemId);
      if (!state) {
        state = {
          itemId,
          splitter: new ThinkTagSplitter(),
          cleanText: '',
          activeThinkingText: '',
        };
        thinkSplitByItemId.set(itemId, state);
      }
      emitResponsesThinkSegments(state, state.splitter.push(data.delta), data);
      return;
    }

    if (type === 'response.output_text.done' && config.thinkingToContent) {
      const itemId = resolveResponsesTextItemId(data);
      const state = thinkSplitByItemId.get(itemId);
      if (state) {
        finalizeThinkState(state, data);
      }
      const cleanText = cleanTextByItemId.get(itemId);
      ctrl.emitFrame(
        eventName,
        withMappedOutputIndex(cleanText !== undefined ? { ...data, text: cleanText } : data),
      );
      return;
    }

    if (type === 'response.content_part.done' && config.thinkingToContent) {
      const itemId = resolveResponsesTextItemId(data);
      const state = thinkSplitByItemId.get(itemId);
      if (state) {
        finalizeThinkState(state, data);
      }
      const cleanText = cleanTextByItemId.get(itemId);
      if (cleanText !== undefined && isPlainObject(data.part) && data.part.type === 'output_text') {
        ctrl.emitFrame(eventName, withMappedOutputIndex({ ...data, part: { ...data.part, text: cleanText } }));
        return;
      }
      ctrl.emitFrame(eventName, withMappedOutputIndex(data));
      return;
    }

    if (type === 'response.completed' || type === 'response.incomplete') {
      if (bufferedCalls.size > 0) {
        const first = bufferedCalls.first()!;
        ctrl.failStream({
          status: 502,
          type: 'server_error',
          code: 'truncated_tool_block',
          message: `Tool "${first.name || 'unknown'}" block was not completed before ${type}`,
        });
        return;
      }

      for (const state of thinkSplitByItemId.values()) {
        finalizeThinkState(state, data);
      }
      thinkSplitByItemId.clear();

      let outData = data;
      const respObj = isPlainObject(data.response) ? data.response : null;
      if (respObj && Array.isArray(respObj.output)) {
        const patchedOutput: unknown[] = respObj.output.map((el) => {
          if (!isPlainObject(el)) return el;
          if (el.type === 'function_call') {
            const cid = extractResponsesToolCallId(el);
            const id = typeof el.id === 'string' ? el.id : '';
            const repaired = (cid && sanitizedArgsByCallKey.get(cid)) || (id && sanitizedArgsByCallKey.get(id));
            if (repaired !== undefined) {
              return { ...el, arguments: repaired };
            }
          }
          if (el.type === 'message' && config.thinkingToContent && typeof el.id === 'string') {
            const cleanText = cleanTextByItemId.get(el.id);
            if (cleanText !== undefined && Array.isArray(el.content)) {
              return {
                ...el,
                content: el.content.map((part) =>
                  isPlainObject(part) && part.type === 'output_text' ? { ...part, text: cleanText } : part,
                ),
              };
            }
          }
          return el;
        });

        // Include synthetic <think>-extracted reasoning items in response.completed.response.output
        if (syntheticReasoningKeys.size > 0) {
          const existingIds = new Set(
            patchedOutput
              .filter(isPlainObject)
              .map((el) => (typeof el.id === 'string' ? el.id : ''))
              .filter(Boolean),
          );
          const syntheticItems: Array<Record<string, unknown>> = [];
          for (const key of reasoningOrder) {
            if (!syntheticReasoningKeys.has(key)) continue;
            const item = reasoningByKey.get(key);
            if (item && (!existingIds.has(key))) {
              syntheticItems.push(item);
            }
          }
          if (syntheticItems.length > 0) {
            patchedOutput.unshift(...syntheticItems);
          }
        }

        outData = { ...data, response: { ...respObj, output: patchedOutput } };
        flushReasoning(patchedOutput);
      } else {
        flushReasoning();
      }

      sawTerminalEvent = true;
      ctrl.emitFrame(eventName, outData);
      return;
    }

    if (type === 'response.failed') {
      // Only reached when interceptHttp200Errors is false; mark terminal to avoid duplicate premature_eof
      sawTerminalEvent = true;
      ctrl.emitFrame(eventName, data);
      return;
    }

    ctrl.emitFrame(eventName, withMappedOutputIndex(data));
  };

  return {
    get terminated() {
      return ctrl.terminated;
    },
    onChunk(chunk: Buffer) {
      if (ctrl.terminated) return;
      for (const frame of framer.push(chunk)) {
        processFrame(frame);
        if (ctrl.terminated) return;
      }
    },
    onEnd() {
      if (ctrl.terminated) return;
      for (const frame of framer.flush()) {
        processFrame(frame);
        if (ctrl.terminated) return;
      }
      if (bufferedCalls.size > 0) {
        const first = bufferedCalls.first()!;
        ctrl.failStream({
          status: 502,
          type: 'server_error',
          code: 'truncated_json',
          message: `Upstream stream ended before tool "${first.name || 'unknown'}" completed`,
        });
        return;
      }
      if (config.interceptHttp200Errors && !sawTerminalEvent) {
        ctrl.failStream({
          status: 502,
          type: 'server_error',
          code: 'premature_eof',
          message: 'Upstream OpenAI Responses SSE stream closed prematurely before response.completed',
        });
        return;
      }
      flushReasoning();
      sink.endStream();
    },
    onUpstreamError(message = 'Upstream stream error') {
      ctrl.failStream({
        status: 502,
        type: 'server_error',
        code: 'upstream_stream_error',
        message,
      });
    },
  };
}

export function createSseSanitizer(opts: CreateSseSanitizerOptions): SseSanitizer {
  return opts.protocol === 'anthropic-messages'
    ? createAnthropicSanitizer(opts)
    : createResponsesSanitizer(opts);
}
