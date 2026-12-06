import { describe, expect, it } from 'vitest';
import {
  extractToolSchemas,
  formatSseFrame,
  resolveSseSanitizationConfig,
  sanitizeToolArguments,
  SseFramer,
  ThinkTagSplitter,
  type SseFrame,
  type ThinkSegment,
} from '../packages/gateway/src/index.js';

describe('Pure SSE Framer boundary tests', () => {
  it('parses frames across arbitrary chunk splits, CRLF/LF delimiters, multi-line data, and split UTF-8 bytes', () => {
    const framer = new SseFramer();
    const frames: SseFrame[] = [];

    // Split a 3-byte UTF-8 Chinese char "思" (0xe6 0x80 0x9d) across two Buffer chunks
    const raw =
      'event: content_block_delta\r\n' +
      'data: {"type":"content_block_delta",\r\n' +
      'data: "delta":{"type":"text_delta","text":"思"}}\r\n\r\n' +
      ': keep-alive\n\n' +
      'data: [DONE]\n\n';
    const fullBuf = Buffer.from(raw, 'utf8');

    // Feed 1 byte at a time to stress-test multi-byte UTF-8 + delimiter boundaries
    for (let i = 0; i < fullBuf.byteLength; i++) {
      frames.push(...framer.push(fullBuf.subarray(i, i + 1)));
    }
    frames.push(...framer.flush());

    expect(frames).toHaveLength(3);
    expect(frames[0]!.event).toBe('content_block_delta');
    expect(JSON.parse(frames[0]!.data)).toEqual({
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: '思' },
    });
    expect(frames[1]!.isCommentOnly).toBe(true);
    expect(frames[1]!.comments).toEqual(['keep-alive']);
    expect(frames[2]!.data).toBe('[DONE]');
  });

  it('captures raw JSON error bodies dumped without data: prefix into text/event-stream', () => {
    const framer = new SseFramer();
    const out = [
      ...framer.push(Buffer.from('{"error":{"type":"server_error","message":"upstream overloaded","code":503}}', 'utf8')),
      ...framer.flush(),
    ];
    expect(out).toHaveLength(1);
    expect(out[0]!.rawJsonFallback).toEqual({
      error: { type: 'server_error', message: 'upstream overloaded', code: 503 },
    });
  });

  it('formats SSE frames cleanly with optional event line', () => {
    expect(formatSseFrame('ping', { type: 'ping' })).toBe('event: ping\ndata: {"type":"ping"}\n\n');
    expect(formatSseFrame(undefined, { type: 'response.completed' })).toBe('data: {"type":"response.completed"}\n\n');
  });
});

describe('Pure <think> streaming splitter boundary tests', () => {
  function runChunks(chunks: string[]): ThinkSegment[] {
    const splitter = new ThinkTagSplitter();
    const out: ThinkSegment[] = [];
    for (const c of chunks) {
      out.push(...splitter.push(c));
    }
    out.push(...splitter.flush());
    return out;
  }

  function mergeAdjacent(segments: ThinkSegment[]): ThinkSegment[] {
    const merged: ThinkSegment[] = [];
    for (const seg of segments) {
      if (!seg.text) continue;
      const last = merged.at(-1);
      if (last && last.kind === seg.kind) {
        last.text += seg.text;
      } else {
        merged.push({ ...seg });
      }
    }
    return merged;
  }

  it('splits <think> and </think> cleanly when tags are split across single-character chunks', () => {
    const input = '<think>Step 1: read file.</think>Final answer.';
    const raw = runChunks([...input]);
    expect(mergeAdjacent(raw)).toEqual([
      { kind: 'thinking', text: 'Step 1: read file.' },
      { kind: 'text', text: 'Final answer.' },
    ]);
  });

  it('streams text and thinking tokens immediately with zero full-block buffering', () => {
    const splitter = new ThinkTagSplitter();
    // Normal text without '<' flushes immediately on every push
    expect(splitter.push('Hello world')).toEqual([{ kind: 'text', text: 'Hello world' }]);
    // Partial '<th' is held until resolved
    expect(splitter.push('<th')).toEqual([]);
    // False alarm '<table' immediately releases '<table' as text
    expect(splitter.push('able>')).toEqual([{ kind: 'text', text: '<thable>' }]);

    // Entering <think> streams thinking content immediately
    expect(splitter.push('<think>reasoning now')).toEqual([{ kind: 'thinking', text: 'reasoning now' }]);
    expect(splitter.push(' more thought')).toEqual([{ kind: 'thinking', text: ' more thought' }]);
    // Partial '</th' held until closing tag completes
    expect(splitter.push('</th')).toEqual([]);
    expect(splitter.push('ink>Done')).toEqual([{ kind: 'text', text: 'Done' }]);
    expect(splitter.flush()).toEqual([]);
  });

  it('handles false-alarm partial tag immediately followed by real <think> tag', () => {
    const out = mergeAdjacent(runChunks(['prefix <th', '<think>inner</think>', ' suffix']));
    expect(out).toEqual([
      { kind: 'text', text: 'prefix <th' },
      { kind: 'thinking', text: 'inner' },
      { kind: 'text', text: ' suffix' },
    ]);
  });

  it('handles multiple <think> blocks, empty <think></think>, unmatched </think>, and unclosed <think> on flush', () => {
    expect(mergeAdjacent(runChunks(['<think>a</think>mid<think>b</think>end']))).toEqual([
      { kind: 'thinking', text: 'a' },
      { kind: 'text', text: 'mid' },
      { kind: 'thinking', text: 'b' },
      { kind: 'text', text: 'end' },
    ]);

    expect(mergeAdjacent(runChunks(['<think></think>only text']))).toEqual([{ kind: 'text', text: 'only text' }]);

    expect(mergeAdjacent(runChunks(['plain </think> text']))).toEqual([{ kind: 'text', text: 'plain </think> text' }]);

    expect(mergeAdjacent(runChunks(['<think>unclosed thought</th']))).toEqual([
      { kind: 'thinking', text: 'unclosed thought</th' },
    ]);
  });
});

describe('Pure tool JSON syntax repair, Schema type normalization, and safety redlines', () => {
  const readFileSchema = {
    type: 'object',
    properties: {
      path: { type: 'string' },
      limit: { type: 'integer' },
      ratio: { type: 'number' },
      recursive: { type: 'boolean' },
      tags: { type: 'array', items: { type: 'string' } },
      meta: {
        type: 'object',
        properties: {
          depth: { type: 'integer' },
          label: { type: 'string' },
        },
        required: ['depth'],
      },
      flexible: { type: ['string', 'integer'] },
    },
    required: ['path'],
  };

  it('extracts tool schemas from both Anthropic and OpenAI Responses request bodies', () => {
    const anth = extractToolSchemas('anthropic-messages', {
      tools: [
        { name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
      ],
    });
    expect(anth.get('read_file')).toBeDefined();

    const resp = extractToolSchemas('openai-responses', {
      tools: [
        { type: 'function', name: 'edit_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
        {
          type: 'function',
          function: {
            name: 'nested_tool',
            parameters: { type: 'object', properties: { count: { type: 'integer' } } },
          },
        },
      ],
    });
    expect(resp.get('edit_file')).toBeDefined();
    expect(resp.get('nested_tool')).toBeDefined();
  });

  it('repairs harmless trailing commas and string escapes without corrupting commas inside strings', () => {
    const raw = '{"path":"D:\\Users\\dev\\a, }.ts","limit":10,"tags":["a","b",],}';
    const res = sanitizeToolArguments(raw, readFileSchema, { repairSyntax: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.repaired).toBe(true);
    expect(res.parsed).toEqual({
      path: 'D:\\Users\\dev\\a, }.ts',
      limit: 10,
      tags: ['a', 'b'],
    });
  });

  it('repairs unescaped literal newlines/tabs inside JSON strings', () => {
    const raw = '{"path":"src/a.ts","content":"line1\nline2\tend"}';
    const res = sanitizeToolArguments(raw, { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path'] }, { repairSyntax: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.parsed).toEqual({ path: 'src/a.ts', content: 'line1\nline2\tend' });
  });

  it('normalizes explicit Schema types ("10" -> 10, "3.5" -> 3.5, "true" -> true, nested object) while leaving union string types untouched', () => {
    const raw =
      '{"path":"src/index.ts","limit":"10","ratio":"3.5","recursive":"true","tags":"[\\"a\\",\\"b\\"]","meta":{"depth":"2","label":"ok"},"flexible":"42"}';
    const res = sanitizeToolArguments(raw, readFileSchema, { repairSyntax: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.parsed).toEqual({
      path: 'src/index.ts',
      limit: 10,
      ratio: 3.5,
      recursive: true,
      tags: ['a', 'b'],
      meta: { depth: 2, label: 'ok' },
      flexible: '42', // string is allowed by ["string", "integer"] -> do not coerce
    });
  });

  it('does NOT coerce invalid numeric/boolean strings like "10.5" for integer or "yes" for boolean', () => {
    const raw = '{"path":"src/index.ts","limit":"10.5","recursive":"yes"}';
    const res = sanitizeToolArguments(raw, readFileSchema, { repairSyntax: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.parsed).toEqual({
      path: 'src/index.ts',
      limit: '10.5',
      recursive: 'yes',
    });
  });

  it('SAFETY REDLINE: strictly rejects truncated/unclosed JSON and NEVER guess-closes braces or quotes', () => {
    const truncatedCases = [
      '{"path":"src/a.ts',
      '{"path":"src/a.ts"',
      '{"path":"src/a.ts","tags":["a","b"',
      '{"path":"src/a.ts","content":"hello\\',
      '{"path":',
      '{',
    ];
    for (const raw of truncatedCases) {
      const res = sanitizeToolArguments(raw, readFileSchema, { repairSyntax: true });
      expect(res.ok, `Expected rejection for truncated payload: ${raw}`).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('truncated_json');
      }
    }
  });

  it('SAFETY REDLINE: strictly rejects missing required fields (root and nested) and NEVER fabricates defaults', () => {
    const missingRoot = sanitizeToolArguments('{"limit":10}', readFileSchema, { repairSyntax: true });
    expect(missingRoot.ok).toBe(false);
    if (!missingRoot.ok) {
      expect(missingRoot.reason).toBe('missing_required_fields');
      expect(missingRoot.missingFields).toEqual(['path']);
    }

    const emptyForRequired = sanitizeToolArguments('', readFileSchema, { repairSyntax: true });
    expect(emptyForRequired.ok).toBe(false);
    if (!emptyForRequired.ok) {
      expect(emptyForRequired.reason).toBe('missing_required_fields');
      expect(emptyForRequired.missingFields).toEqual(['path']);
    }

    const missingNested = sanitizeToolArguments('{"path":"src/a.ts","meta":{"label":"x"}}', readFileSchema, {
      repairSyntax: true,
    });
    expect(missingNested.ok).toBe(false);
    if (!missingNested.ok) {
      expect(missingNested.reason).toBe('missing_required_fields');
      expect(missingNested.missingFields).toEqual(['meta.depth']);
    }

    // Zero-required-field tool accepts empty string as {}
    const zeroReq = sanitizeToolArguments('', { type: 'object', properties: {} }, { repairSyntax: true });
    expect(zeroReq.ok).toBe(true);
    if (zeroReq.ok) {
      expect(zeroReq.parsed).toEqual({});
    }
  });

  it('respects repairSyntax: false (rejects trailing comma, still enforces required fields)', () => {
    const trailing = sanitizeToolArguments('{"path":"src/a.ts",}', readFileSchema, { repairSyntax: false });
    expect(trailing.ok).toBe(false);

    const missing = sanitizeToolArguments('{"limit":10}', readFileSchema, { repairSyntax: false });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.reason).toBe('missing_required_fields');
    }

    // Valid JSON with no syntax errors passes untouched when repairSyntax: false
    const valid = sanitizeToolArguments('{"path":"src/a.ts","limit":"10"}', readFileSchema, { repairSyntax: false });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.parsed).toEqual({ path: 'src/a.ts', limit: '10' });
    }
  });

  it('repairs Windows \\users (non-4-hex \\u) escapes while preserving valid \\uXXXX escapes', () => {
    const raw = '{"path":"C:\\users\\dev\\app.ts","label":"\\u0041"}';
    const res = sanitizeToolArguments(
      raw,
      { type: 'object', properties: { path: { type: 'string' }, label: { type: 'string' } }, required: ['path'] },
      { repairSyntax: true },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.parsed).toEqual({ path: 'C:\\users\\dev\\app.ts', label: 'A' });
  });

  it('defaults resolveSseSanitizationConfig to 15000ms heartbeat and thinking_to_content=false', () => {
    const cfg = resolveSseSanitizationConfig(undefined);
    expect(cfg).toEqual({
      reindexContentBlocks: true,
      interceptHttp200Errors: true,
      keepaliveHeartbeatMs: 15000,
      thinkingToContent: false,
      repairToolJsonSyntax: true,
    });
  });
});
