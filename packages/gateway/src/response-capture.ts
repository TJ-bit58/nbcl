import zlib from 'node:zlib';
import { extractResponsesToolCallId, type GatewayProtocol } from './canonical-ir.js';
import type { ReasoningArtifact, ReasoningStateStore } from './reasoning-store.js';
import { decompressZstd } from './zstd.js';

export interface ResponseCapture {
  onChunk(chunk: Buffer): void;
  onEnd(): void;
}

const NOOP_CAPTURE: ResponseCapture = {
  onChunk() {
    // noop
  },
  onEnd() {
    // noop
  },
};

const MAX_CAPTURE_BUFFER_BYTES = 8 * 1024 * 1024;

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function createSseFrameCapture(
  onEventData: (data: Record<string, unknown>) => void,
  onFinalize: () => void,
): ResponseCapture {
  let buffer = '';

  const processFrame = (frame: string): void => {
    const dataLines: string[] = [];
    for (const rawLine of frame.split(/\r?\n/)) {
      if (rawLine.startsWith('data:')) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const dataStr = dataLines.join('\n');
    if (!dataStr || dataStr === '[DONE]') return;
    const data = parseJsonObject(dataStr);
    if (data) onEventData(data);
  };

  return {
    onChunk(chunk: Buffer) {
      buffer += chunk.toString('utf8');
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        if (part.trim()) processFrame(part);
      }
    },
    onEnd() {
      if (buffer.trim()) processFrame(buffer);
      buffer = '';
      onFinalize();
    },
  };
}

function captureAnthropicJson(
  obj: Record<string, unknown>,
  sessionKey: string,
  store: ReasoningStateStore,
): void {
  const toolCallIds: string[] = [];
  const thinkingBlocks: Array<Record<string, unknown>> = [];

  if (Array.isArray(obj.content)) {
    for (const block of obj.content) {
      if (!block || typeof block !== 'object') continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === 'thinking' || rec.type === 'redacted_thinking') {
        thinkingBlocks.push(rec);
      } else if (rec.type === 'tool_use' && typeof rec.id === 'string' && rec.id.trim()) {
        toolCallIds.push(rec.id.trim());
      }
    }
  }

  if (thinkingBlocks.length > 0) {
    store.record({
      sessionKey,
      toolCallIds,
      artifact: { kind: 'anthropic-thinking', blocks: thinkingBlocks },
    });
    return;
  }

  if (typeof obj.reasoning_content === 'string' && obj.reasoning_content.trim().length > 0) {
    store.record({
      sessionKey,
      toolCallIds,
      artifact: { kind: 'reasoning-content', reasoningContent: obj.reasoning_content },
    });
  }
}

function captureResponsesJson(
  obj: Record<string, unknown>,
  sessionKey: string,
  store: ReasoningStateStore,
): void {
  const output = obj.output;
  if (!Array.isArray(output)) return;

  const reasoningItems: Array<Record<string, unknown>> = [];
  const toolCallIds: string[] = [];

  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === 'reasoning') {
      reasoningItems.push(rec);
    } else if (rec.type === 'function_call' || rec.type === 'custom_tool_call') {
      const callId = extractResponsesToolCallId(rec);
      if (callId) toolCallIds.push(callId);
    }
  }

  if (reasoningItems.length > 0) {
    store.record({
      sessionKey,
      toolCallIds,
      artifact: { kind: 'responses-reasoning', items: reasoningItems },
    });
  }
}

function createAnthropicSseCapture(sessionKey: string, store: ReasoningStateStore): ResponseCapture {
  const activeThinking = new Map<number, Record<string, unknown>>();
  const completedThinking: Array<Record<string, unknown>> = [];
  const toolCallIds: string[] = [];
  let recorded = false;

  const flush = (): void => {
    if (recorded) return;
    for (const [idx, block] of activeThinking) {
      completedThinking.push(block);
      activeThinking.delete(idx);
    }
    if (completedThinking.length > 0) {
      recorded = true;
      store.record({
        sessionKey,
        toolCallIds,
        artifact: { kind: 'anthropic-thinking', blocks: completedThinking },
      });
    }
  };

  return createSseFrameCapture((data) => {
    const type = data.type;
    if (type === 'content_block_start') {
      const idx = typeof data.index === 'number' ? data.index : -1;
      const cb = data.content_block;
      if (cb && typeof cb === 'object') {
        const block = cb as Record<string, unknown>;
        if (block.type === 'thinking') {
          activeThinking.set(idx, {
            ...block,
            type: 'thinking',
            thinking: typeof block.thinking === 'string' ? block.thinking : '',
          });
        } else if (block.type === 'redacted_thinking') {
          activeThinking.set(idx, { ...block });
        } else if (block.type === 'tool_use' && typeof block.id === 'string' && block.id.trim()) {
          toolCallIds.push(block.id.trim());
        }
      }
      return;
    }

    if (type === 'content_block_delta') {
      const idx = typeof data.index === 'number' ? data.index : -1;
      const block = activeThinking.get(idx);
      const delta = data.delta;
      if (block && delta && typeof delta === 'object') {
        const d = delta as Record<string, unknown>;
        if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
          block.thinking = `${typeof block.thinking === 'string' ? block.thinking : ''}${d.thinking}`;
        } else if (d.type === 'signature_delta' && typeof d.signature === 'string') {
          block.signature = `${typeof block.signature === 'string' ? block.signature : ''}${d.signature}`;
        }
      }
      return;
    }

    if (type === 'content_block_stop') {
      const idx = typeof data.index === 'number' ? data.index : -1;
      const block = activeThinking.get(idx);
      if (block) {
        completedThinking.push(block);
        activeThinking.delete(idx);
      }
      return;
    }

    if (type === 'message_stop') {
      flush();
    }
  }, flush);
}

function createResponsesSseCapture(sessionKey: string, store: ReasoningStateStore): ResponseCapture {
  const reasoningByKey = new Map<string, Record<string, unknown>>();
  const reasoningOrder: string[] = [];
  const toolCallIds: string[] = [];
  let recorded = false;

  const ensureReasoning = (key: string, seed?: Record<string, unknown>): Record<string, unknown> => {
    let item = reasoningByKey.get(key);
    if (!item) {
      item = seed ? { ...seed } : { type: 'reasoning', content: [] };
      reasoningByKey.set(key, item);
      reasoningOrder.push(key);
    }
    return item;
  };

  const resolveItemKey = (rec: Record<string, unknown>, data: Record<string, unknown>): string => {
    if (typeof rec.id === 'string' && rec.id.trim()) return rec.id.trim();
    if (typeof data.output_index === 'number') return `rs_out_${data.output_index}`;
    return 'rs_default';
  };

  const flush = (authoritativeOutput?: unknown[]): void => {
    if (recorded) return;
    if (Array.isArray(authoritativeOutput)) {
      const items: Array<Record<string, unknown>> = [];
      const calls: string[] = [...toolCallIds];
      for (const el of authoritativeOutput) {
        if (!el || typeof el !== 'object') continue;
        const rec = el as Record<string, unknown>;
        if (rec.type === 'reasoning') items.push(rec);
        else if (rec.type === 'function_call' || rec.type === 'custom_tool_call') {
          const cid = extractResponsesToolCallId(rec);
          if (cid) calls.push(cid);
        }
      }
      if (items.length > 0) {
        recorded = true;
        store.record({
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
      recorded = true;
      store.record({
        sessionKey,
        toolCallIds,
        artifact: { kind: 'responses-reasoning', items },
      });
    }
  };

  return createSseFrameCapture((data) => {
    const type = data.type;
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const item = data.item;
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (rec.type === 'reasoning') {
          const key = resolveItemKey(rec, data);
          if (type === 'response.output_item.done') {
            if (!reasoningByKey.has(key)) reasoningOrder.push(key);
            reasoningByKey.set(key, { ...rec });
          } else {
            ensureReasoning(key, rec);
          }
        } else if (rec.type === 'function_call' || rec.type === 'custom_tool_call') {
          const cid = extractResponsesToolCallId(rec);
          if (cid) toolCallIds.push(cid);
        }
      }
      return;
    }

    if (type === 'response.reasoning_text.delta' && typeof data.delta === 'string') {
      const key =
        typeof data.item_id === 'string' && data.item_id.trim()
          ? data.item_id.trim()
          : typeof data.output_index === 'number'
            ? `rs_out_${data.output_index}`
            : 'rs_default';
      const item = ensureReasoning(key);
      if (!Array.isArray(item.content)) item.content = [];
      const content = item.content as Array<Record<string, unknown>>;
      if (content.length === 0) {
        content.push({ type: 'reasoning_text', text: data.delta });
      } else {
        const last = content[content.length - 1]!;
        last.text = `${typeof last.text === 'string' ? last.text : ''}${data.delta}`;
      }
      return;
    }

    if (type === 'response.completed') {
      const resp = data.response;
      const out = resp && typeof resp === 'object' ? (resp as Record<string, unknown>).output : undefined;
      flush(Array.isArray(out) ? out : undefined);
    }
  }, () => flush());
}

function createJsonCapture(
  protocol: 'anthropic-messages' | 'openai-responses',
  sessionKey: string,
  store: ReasoningStateStore,
): ResponseCapture {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let overflow = false;
  return {
    onChunk(chunk: Buffer) {
      if (overflow) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_CAPTURE_BUFFER_BYTES) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    },
    onEnd() {
      if (overflow || chunks.length === 0) return;
      const obj = parseJsonObject(Buffer.concat(chunks).toString('utf8'));
      if (!obj) return;
      if (protocol === 'anthropic-messages') {
        captureAnthropicJson(obj, sessionKey, store);
      } else {
        captureResponsesJson(obj, sessionKey, store);
      }
    },
  };
}

function decompressResponseBuffer(raw: Buffer, encoding: string): Buffer | null {
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.gunzipSync(raw);
    if (encoding === 'deflate') return zlib.inflateSync(raw);
    if (encoding === 'br') return zlib.brotliDecompressSync(raw);
    if (encoding === 'zstd' || encoding === 'x-zstd') return decompressZstd(raw).buffer;
    return null;
  } catch {
    return null;
  }
}

function wrapCompressedCapture(inner: ResponseCapture, encoding: string): ResponseCapture {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let overflow = false;
  return {
    onChunk(chunk: Buffer) {
      if (overflow) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_CAPTURE_BUFFER_BYTES) {
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    },
    onEnd() {
      if (overflow || chunks.length === 0) return;
      const decoded = decompressResponseBuffer(Buffer.concat(chunks), encoding);
      if (!decoded) return;
      inner.onChunk(decoded);
      inner.onEnd();
    },
  };
}

/**
 * Creates a passive response observer that captures upstream reasoning artifacts
 * (Anthropic thinking+signature, reasoning_content, OpenAI Responses reasoning items)
 * into the pure-memory ReasoningStateStore without buffering or delaying streaming chunks.
 * Transparently decodes compressed upstream responses (gzip/deflate/br/zstd) for capture
 * while leaving the wire response forwarded to the Host untouched.
 */
export function createResponseCapture(opts: {
  protocol: GatewayProtocol;
  statusCode: number;
  contentType: string;
  contentEncoding?: string;
  sessionKey: string;
  store: ReasoningStateStore;
}): ResponseCapture {
  if (opts.statusCode < 200 || opts.statusCode >= 300) return NOOP_CAPTURE;
  if (opts.protocol === 'passthrough') return NOOP_CAPTURE;

  const ct = opts.contentType.toLowerCase();
  let inner: ResponseCapture;
  if (ct.includes('text/event-stream')) {
    inner =
      opts.protocol === 'anthropic-messages'
        ? createAnthropicSseCapture(opts.sessionKey, opts.store)
        : createResponsesSseCapture(opts.sessionKey, opts.store);
  } else if (ct.includes('application/json') || ct === '') {
    inner = createJsonCapture(opts.protocol, opts.sessionKey, opts.store);
  } else {
    return NOOP_CAPTURE;
  }

  const enc = opts.contentEncoding?.trim().toLowerCase();
  if (enc && enc !== 'identity') {
    return wrapCompressedCapture(inner, enc);
  }
  return inner;
}

export function extractReasoningPlainText(artifact: ReasoningArtifact): string {
  if (artifact.kind === 'reasoning-content') {
    return artifact.reasoningContent;
  }
  if (artifact.kind === 'anthropic-thinking') {
    return artifact.blocks
      .map((b) => (typeof b.thinking === 'string' ? b.thinking : ''))
      .filter(Boolean)
      .join('\n');
  }
  const parts: string[] = [];
  for (const item of artifact.items) {
    if (Array.isArray(item.content)) {
      for (const c of item.content) {
        if (c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string') {
          parts.push((c as Record<string, unknown>).text as string);
        }
      }
    }
  }
  return parts.join('\n');
}
