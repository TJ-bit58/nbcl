import { createHash } from 'node:crypto';

export type GatewayProtocol = 'anthropic-messages' | 'openai-responses' | 'passthrough';

export interface ParseRequestInput {
  method: string;
  path: string;
  headers: Record<string, string | string[]>;
  rawBody: Record<string, unknown> | null;
  rawBytes: Buffer;
}

export interface CanonicalRequestIR extends ParseRequestInput {
  /** Detected wire protocol for same-protocol lossless passthrough and future cross-protocol seams. */
  protocol: GatewayProtocol;
  /** Extracted request metadata views. */
  model?: string;
  stream: boolean;
  /** Stable conversation fingerprint derived from session header or first message content. */
  sessionFingerprint: string;
}

export interface HostProtocolAdapter {
  readonly protocol: 'anthropic-messages' | 'openai-responses';
  matchesPath(pathname: string): boolean;
  extractFirstMessageSeed(body: Record<string, unknown>): string;
  parse(input: ParseRequestInput): CanonicalRequestIR;
  serialize(ir: CanonicalRequestIR): Buffer;
}

export function detectGatewayProtocol(urlPath: string): GatewayProtocol {
  const pathname = (urlPath.split('?')[0] ?? urlPath).replace(/\/+$/, '');
  if (pathname.endsWith('/messages')) return 'anthropic-messages';
  if (pathname.endsWith('/responses')) return 'openai-responses';
  return 'passthrough';
}

export function firstHeaderValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const v = headers[name.toLowerCase()];
  if (typeof v === 'string') return v.trim() || undefined;
  if (Array.isArray(v)) {
    const joined = v.join(',').trim();
    return joined || undefined;
  }
  return undefined;
}

export function extractResponsesToolCallId(item: Record<string, unknown>): string {
  if (typeof item.call_id === 'string' && item.call_id.trim()) return item.call_id.trim();
  if (typeof item.id === 'string' && item.id.trim()) return item.id.trim();
  return '';
}

const SESSION_HEADER_CANDIDATES = [
  'x-opencode-session',
  'session_id',
  'x-session-id',
  'x-codex-session-id',
  'x-claude-session-id',
  'openai-conversation-id',
] as const;

export function computeSessionFingerprint(
  protocol: GatewayProtocol,
  headers: Record<string, string | string[]>,
  body: Record<string, unknown> | null,
  seed = '',
): string {
  for (const h of SESSION_HEADER_CANDIDATES) {
    const val = firstHeaderValue(headers, h);
    if (val) return `${h}:${val}`;
  }
  if (seed) {
    const digest = createHash('sha256').update(`${protocol}:${seed}`).digest('hex').slice(0, 24);
    return `msg:${digest}`;
  }
  const model = typeof body?.model === 'string' ? body.model : 'unknown';
  const fallback = createHash('sha256').update(`${protocol}:${model}`).digest('hex').slice(0, 16);
  return `fallback:${fallback}`;
}

function buildCanonicalIR(
  protocol: GatewayProtocol,
  input: ParseRequestInput,
  seed: string,
): CanonicalRequestIR {
  const model =
    typeof input.rawBody?.model === 'string' && input.rawBody.model.trim()
      ? input.rawBody.model.trim()
      : undefined;
  return {
    ...input,
    protocol,
    model,
    stream: input.rawBody?.stream === true,
    sessionFingerprint: computeSessionFingerprint(protocol, input.headers, input.rawBody, seed),
  };
}

function serializeCanonicalIR(ir: CanonicalRequestIR): Buffer {
  if (ir.rawBody !== null) {
    return Buffer.from(JSON.stringify(ir.rawBody), 'utf8');
  }
  return ir.rawBytes;
}

function makeProtocolAdapter(
  protocol: 'anthropic-messages' | 'openai-responses',
  extractSeed: (body: Record<string, unknown>) => string,
): HostProtocolAdapter {
  return {
    protocol,
    matchesPath: (pathname) => detectGatewayProtocol(pathname) === protocol,
    extractFirstMessageSeed: extractSeed,
    parse: (input) => buildCanonicalIR(protocol, input, input.rawBody ? extractSeed(input.rawBody) : ''),
    serialize: serializeCanonicalIR,
  };
}

export const anthropicMessagesAdapter: HostProtocolAdapter = makeProtocolAdapter('anthropic-messages', (body) => {
  const messages = body.messages;
  if (Array.isArray(messages)) {
    const firstUser = messages.find(
      (m) => m && typeof m === 'object' && (m as Record<string, unknown>).role === 'user',
    );
    if (firstUser) return JSON.stringify(firstUser);
    if (messages.length > 0) return JSON.stringify(messages[0]);
  }
  return body.system !== undefined ? JSON.stringify(body.system) : '';
});

export const openaiResponsesAdapter: HostProtocolAdapter = makeProtocolAdapter('openai-responses', (body) => {
  const input = body.input;
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) {
    const firstUser = input.find(
      (item) => item && typeof item === 'object' && (item as Record<string, unknown>).role === 'user',
    );
    if (firstUser) return JSON.stringify(firstUser);
    if (input.length > 0) return JSON.stringify(input[0]);
  }
  return typeof body.instructions === 'string' ? body.instructions : '';
});

const PROTOCOL_ADAPTERS: readonly HostProtocolAdapter[] = [
  anthropicMessagesAdapter,
  openaiResponsesAdapter,
];

export function parseRequestToIR(input: ParseRequestInput): CanonicalRequestIR {
  const adapter = PROTOCOL_ADAPTERS.find((a) => a.matchesPath(input.path));
  if (adapter) {
    return adapter.parse(input);
  }
  return buildCanonicalIR('passthrough', input, '');
}

export function serializeIR(ir: CanonicalRequestIR): Buffer {
  const adapter = PROTOCOL_ADAPTERS.find((a) => a.protocol === ir.protocol);
  return adapter ? adapter.serialize(ir) : serializeCanonicalIR(ir);
}
