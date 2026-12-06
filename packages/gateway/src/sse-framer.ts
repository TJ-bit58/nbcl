import { StringDecoder } from 'node:string_decoder';

export interface SseFrame {
  /** Optional SSE `event:` field. */
  event?: string;
  /** Joined `data:` payload lines (empty string if frame had no `data:` field). */
  data: string;
  /** Whether this frame contained at least one `data:` line. */
  hasData: boolean;
  /** Optional SSE `id:` field. */
  id?: string;
  /** Optional SSE `retry:` field. */
  retry?: string;
  /** SSE comment lines (leading `:` stripped). */
  comments: string[];
  /** True when the frame only contained SSE comments (e.g. `: keep-alive`). */
  isCommentOnly: boolean;
  /**
   * Non-null when an upstream returned a raw JSON object inside a `text/event-stream`
   * response without SSE `data:` framing (a common third-party relay failure mode).
   */
  rawJsonFallback?: Record<string, unknown>;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function tryParseRawJsonBlock(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  return parseJsonObject(trimmed);
}

function parseSingleFrame(rawBlock: string): SseFrame | null {
  if (!rawBlock || rawBlock.trim().length === 0) return null;

  let event: string | undefined;
  let id: string | undefined;
  let retry: string | undefined;
  const dataLines: string[] = [];
  const comments: string[] = [];
  let hasField = false;

  const lines = rawBlock.split(/\r?\n/);
  for (const rawLine of lines) {
    if (rawLine.length === 0) continue;
    if (rawLine.startsWith(':')) {
      comments.push(rawLine.slice(1).trimStart());
      continue;
    }
    const colonIdx = rawLine.indexOf(':');
    const field = colonIdx === -1 ? rawLine : rawLine.slice(0, colonIdx);
    const rawVal = colonIdx === -1 ? '' : rawLine.slice(colonIdx + 1);
    const value = rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal;

    if (field === 'event') {
      event = value.trim();
      hasField = true;
    } else if (field === 'data') {
      dataLines.push(value);
      hasField = true;
    } else if (field === 'id') {
      id = value;
      hasField = true;
    } else if (field === 'retry') {
      retry = value;
      hasField = true;
    }
  }

  if (!hasField && comments.length > 0) {
    return {
      data: '',
      hasData: false,
      comments,
      isCommentOnly: true,
    };
  }

  if (!hasField) {
    const fallback = tryParseRawJsonBlock(rawBlock);
    if (fallback) {
      return {
        data: rawBlock.trim(),
        hasData: false,
        comments: [],
        isCommentOnly: false,
        rawJsonFallback: fallback,
      };
    }
    return null;
  }

  return {
    ...(event !== undefined ? { event } : {}),
    data: dataLines.join('\n'),
    hasData: dataLines.length > 0,
    ...(id !== undefined ? { id } : {}),
    ...(retry !== undefined ? { retry } : {}),
    comments,
    isCommentOnly: false,
  };
}

/**
 * Pure streaming SSE frame parser.
 * Uses UTF-8 StringDecoder so multi-byte characters split across Buffer chunks decode losslessly,
 * and handles both LF (`\n\n`) and CRLF (`\r\n\r\n`) frame delimiters.
 */
export class SseFramer {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';

  push(chunk: Buffer | string): SseFrame[] {
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (!text) return [];
    this.buffer += text;

    const frames: SseFrame[] = [];
    const delimiter = /\r?\n\r?\n/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = delimiter.exec(this.buffer)) !== null) {
      const block = this.buffer.slice(lastIndex, match.index);
      lastIndex = match.index + match[0].length;
      const parsed = parseSingleFrame(block);
      if (parsed) frames.push(parsed);
    }
    if (lastIndex > 0) {
      this.buffer = this.buffer.slice(lastIndex);
    }
    return frames;
  }

  flush(): SseFrame[] {
    const tail = this.decoder.end();
    if (tail) this.buffer += tail;
    const remaining = this.buffer;
    this.buffer = '';
    if (!remaining.trim()) return [];
    const parsed = parseSingleFrame(remaining);
    return parsed ? [parsed] : [];
  }
}

export function formatSseFrame(event: string | undefined, data: unknown): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  const dataLines = payload
    .split('\n')
    .map((line) => `data: ${line}`)
    .join('\n');
  return event ? `event: ${event}\n${dataLines}\n\n` : `${dataLines}\n\n`;
}

export function formatSseComment(comment: string): string {
  return `: ${comment}\n\n`;
}
