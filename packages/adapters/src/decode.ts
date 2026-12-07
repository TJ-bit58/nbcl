export type HostId = 'claude' | 'codex';

export interface DecodedModel {
  raw: string | undefined;
  canonical: string | undefined;
  providerKey: string | undefined;
  contextSuffix: string | undefined;
  viaAggregation: boolean;
  hostPrefix: string | undefined;
}

export interface ParsedModelDescription {
  providerName: string;
  model: string;
}

export interface KnownEndpointHint {
  endpoint: string;
  provider: string;
  base_url?: string;
}

/** Normalize config/env values: Claude hot-switch empty-string tombstones ("") are treated as unset. */
export function cleanValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stripContextSuffix(modelPart: string): { model: string | undefined; suffix: string | undefined } {
  const m = /^(.*?)\[([^\]]+)\]$/.exec(modelPart.trim());
  if (m) {
    return {
      model: cleanValue(m[1]),
      suffix: cleanValue(m[2]),
    };
  }
  return { model: cleanValue(modelPart), suffix: undefined };
}

function emptyDecoded(raw?: string): DecodedModel {
  return {
    raw,
    canonical: undefined,
    providerKey: undefined,
    contextSuffix: undefined,
    viaAggregation: false,
    hostPrefix: undefined,
  };
}

function makeAggDecoded(
  raw: string,
  providerKey: string,
  modelPart: string,
  hostPrefix: string | undefined,
): DecodedModel {
  const { model, suffix } = stripContextSuffix(modelPart);
  if (!model) return emptyDecoded(raw);
  return {
    raw,
    canonical: model,
    providerKey,
    contextSuffix: suffix,
    viaAggregation: true,
    hostPrefix,
  };
}

/**
 * Decode CC Switch aggregation prefixes:
 * - Claude Code: `ccs-claude-<key>--<model>[1m]` (or `ccs-<key>--<model>[1m]`)
 * - Codex CLI:   `ccs-<key>/<model>`
 * Also strips trailing context window suffixes like `[1m]` on plain model IDs.
 */
export function decodeModelId(rawInput: unknown): DecodedModel {
  const raw = cleanValue(rawInput);
  if (!raw) return emptyDecoded();

  const claudeAgg = /^ccs-claude-([a-z0-9_-]+?)--(.*)$/i.exec(raw);
  if (claudeAgg) return makeAggDecoded(raw, claudeAgg[1]!, claudeAgg[2] ?? '', 'claude');

  const dashAgg = /^ccs-([a-z0-9_-]+?)--(.*)$/i.exec(raw);
  if (dashAgg) return makeAggDecoded(raw, dashAgg[1]!, dashAgg[2] ?? '', undefined);

  const slashAgg = /^ccs-([a-z0-9_-]+)\/(.*)$/i.exec(raw);
  if (slashAgg) return makeAggDecoded(raw, slashAgg[1]!, slashAgg[2] ?? '', undefined);

  const { model, suffix } = stripContextSuffix(raw);
  return {
    raw,
    canonical: model,
    providerKey: undefined,
    contextSuffix: suffix,
    viaAggregation: false,
    hostPrefix: undefined,
  };
}

/**
 * Parse CC Switch Claude routing description metadata:
 * e.g. `"DeepSeek · deepseek-v4-pro"` or `"OpenCode Go · deepseek-v4.1-flash · 1M"`.
 */
export function parseModelDescription(rawDesc: unknown): ParsedModelDescription | undefined {
  const cleaned = cleanValue(rawDesc);
  if (!cleaned) return undefined;
  const parts = cleaned
    .split(/\s*[·•]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return undefined;
  const providerName = parts[0];
  const model = parts[1];
  if (!providerName || !model) return undefined;
  return { providerName, model };
}

/** Parse and sanitize an HTTP(S) URL, stripping userinfo, query parameters, and fragments. */
export function sanitizeUrl(rawUrl: unknown): string | undefined {
  const cleaned = cleanValue(rawUrl);
  if (!cleaned) return undefined;
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    const pathname = u.pathname === '/' ? '' : u.pathname;
    return `${u.protocol}//${u.host}${pathname}`;
  } catch {
    return undefined;
  }
}

function parseLoopbackUrl(rawUrl: unknown): URL | undefined {
  const cleaned = cleanValue(rawUrl);
  if (!cleaned) return undefined;
  try {
    const u = new URL(cleaned);
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
      ? u
      : undefined;
  } catch {
    return undefined;
  }
}

export function isLoopbackUrl(rawUrl: unknown): boolean {
  return parseLoopbackUrl(rawUrl) !== undefined;
}

export function extractLoopbackPort(rawUrl: unknown): number | undefined {
  const u = parseLoopbackUrl(rawUrl);
  if (!u || !u.port) return undefined;
  const port = Number.parseInt(u.port, 10);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

export function isOfficialUrl(host: HostId, rawUrl: unknown): boolean {
  const cleaned = cleanValue(rawUrl);
  if (!cleaned) return false;
  try {
    const u = new URL(cleaned);
    const hostname = u.hostname.toLowerCase();
    if (host === 'claude') {
      return hostname === 'api.anthropic.com' || hostname.endsWith('.anthropic.com');
    }
    return (
      hostname === 'api.openai.com' ||
      hostname === 'chatgpt.com' ||
      hostname.endsWith('.openai.com')
    );
  } catch {
    return false;
  }
}

export function isNativeModelId(host: HostId, canonicalModel: unknown): boolean {
  const model = cleanValue(canonicalModel);
  if (!model) return false;
  if (host === 'claude') {
    return /^(claude-|sonnet$|opus$|haiku$|fable$|opusplan$|best$|default$)/i.test(model);
  }
  return /^(gpt-|o1($|-)|o3($|-)|o4($|-)|codex-)/i.test(model);
}

export function isOfficialProviderName(host: HostId, providerName: unknown): boolean {
  const name = cleanValue(providerName);
  if (!name) return false;
  if (host === 'claude') {
    return /^(anthropic([-_\s]+official)?|claude([-_\s]+(official|code))?)$/i.test(name);
  }
  return /^(openai([-_\s]+official)?|chatgpt|codex([-_\s]+(official|cli))?)$/i.test(name);
}

function urlHostname(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function inferEndpointName(opts: {
  host: HostId;
  baseUrl?: string;
  providerName?: string;
  providerId?: string;
  providerKey?: string;
  knownEndpoints?: KnownEndpointHint[];
}): string | undefined {
  const hostname = urlHostname(opts.baseUrl);
  const tokens = [opts.providerId, opts.providerKey, opts.providerName]
    .map((s) => cleanValue(s)?.toLowerCase())
    .filter((s): s is string => !!s);

  if (opts.knownEndpoints && opts.knownEndpoints.length > 0) {
    if (hostname) {
      const byHost = opts.knownEndpoints.find((e) => {
        const eh = urlHostname(e.base_url);
        return eh && (hostname === eh || hostname.endsWith(`.${eh}`));
      });
      if (byHost) return byHost.endpoint;
    }
    for (const token of tokens) {
      const exact = opts.knownEndpoints.find(
        (e) => e.endpoint.toLowerCase() === token || e.provider.toLowerCase() === token,
      );
      if (exact) return exact.endpoint;
    }
  }

  if (hostname === 'api.deepseek.com' || hostname?.endsWith('.deepseek.com')) {
    return 'deepseek-official';
  }
  if (hostname === 'opencode.ai' || hostname?.endsWith('.opencode.ai')) {
    return 'opencode-go';
  }

  for (const token of tokens) {
    if (token.includes('opencode')) return 'opencode-go';
    if (token.includes('deepseek')) return 'deepseek-official';
    if (token.includes('relay') || token.includes('oneapi') || token.includes('newapi')) {
      return 'generic-relay';
    }
  }

  if (opts.baseUrl && !isLoopbackUrl(opts.baseUrl) && !isOfficialUrl(opts.host, opts.baseUrl)) {
    return 'generic-relay';
  }

  return undefined;
}
