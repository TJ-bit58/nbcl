import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import {
  ConfigError,
  estimateTokens,
  EXIT_RUNTIME,
  NbclError,
  redact,
  type CapabilityStatus,
  type LocalCapabilityEntry,
  type ProfileSet,
} from '@nbcl/core/runtime';
import { resolveClaudeDir, resolveCodexDir, resolveHomeDir } from './atomic-fs.js';
import {
  cleanValue,
  decodeModelId,
  inferEndpointName,
  isLoopbackUrl,
  sanitizeUrl,
  type HostId,
} from './decode.js';
import {
  collectKnownModelIds,
  detectRuntimeModel,
  extractEndpointHints,
  safeReadJson,
  type DetectionResult,
} from './detect.js';
import { stripTomlComment, unquoteTomlString } from './toml-lite.js';

export const MAX_PROBE_BUDGET_TOKENS = 500;
export const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 262_144;

export type ProbeProtocol = 'anthropic-messages' | 'openai-responses' | 'openai-chat-completions';
export type ProbeId = 'connectivity_and_alias' | 'tool_schema_strict' | 'reasoning_replay' | 'tool_choice';

export interface ProbeTarget {
  host: HostId;
  provider: string;
  endpoint: string;
  base_url: string;
  request_url: string;
  protocol: ProbeProtocol;
  model_id: string;
  upstream_model: string;
  auth_source: string;
  detection_source: string;
}

export interface ProbeCapabilityMeasurement {
  status: CapabilityStatus;
  evidence: string;
}

export interface ProbeStepResult {
  id: ProbeId;
  title: string;
  status: 'planned' | 'ok' | 'degraded' | 'rejected' | 'error' | 'skipped';
  http_status: number | null;
  estimated_tokens: number;
  actual_tokens: number | null;
  observed_model?: string;
  capabilities: Record<string, ProbeCapabilityMeasurement>;
  evidence: string;
}

export interface ProbeAliasRedirect {
  requested_model: string;
  observed_model: string;
  canonical_model: string | null;
  redirected: boolean;
}

export interface ProbeReport {
  dry_run: boolean;
  probed_at: string;
  target: ProbeTarget;
  alias_redirect: ProbeAliasRedirect | null;
  probes: ProbeStepResult[];
  token_budget: {
    limit: number;
    estimated_total: number;
    actual_total: number | null;
    within_budget: boolean;
  };
  capabilities: Record<string, { status: CapabilityStatus; observed_at?: string; evidence?: string }>;
  quirks: Record<string, boolean>;
  saved_to: string | null;
  total_entries: number | null;
  diagnostics: string[];
}

export interface ProbeSaveResult {
  filePath: string;
  totalEntries: number;
  replaced: boolean;
}

export interface ExecuteProbeOptions {
  host: HostId;
  endpoint?: string;
  model?: string;
  dryRun?: boolean;
  profiles: ProfileSet;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  timeoutMs?: number;
  now?: () => Date;
  saveEntry?: (entry: LocalCapabilityEntry, extraSecrets: readonly string[]) => ProbeSaveResult;
}

interface EphemeralAuth {
  headers: Record<string, string>;
  authSource: string;
  secretsToScrub: string[];
}

interface HttpPostResult {
  ok: boolean;
  statusCode: number | null;
  contentType: string;
  rawBody: string;
  json?: Record<string, unknown>;
  networkError?: string;
}

interface ExtractedResponse {
  model?: string;
  text: string;
  hasStructuredThinking: boolean;
  hasThinkTagPollution: boolean;
  toolCall?: {
    name?: string;
    rawArgs?: string;
    parsedArgs?: Record<string, unknown>;
    parseError?: string;
  };
  inlineError?: string;
  usageTokens: number | null;
}

function scrubText(text: string, env: NodeJS.ProcessEnv, extraSecrets: readonly string[]): string {
  let out = redact(text, env);
  const sorted = extraSecrets.filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    out = out.split(secret).join('[redacted]');
  }
  return out;
}

function extractUrlSecrets(rawUrl: string | undefined): string[] {
  if (!rawUrl) return [];
  const out: string[] = [];
  try {
    const u = new URL(rawUrl);
    if (u.password && u.password.length >= 4) out.push(decodeURIComponent(u.password), u.password);
    for (const [k, v] of u.searchParams.entries()) {
      if (/(key|token|secret|auth|pass|sig)/i.test(k) && v.length >= 4) {
        out.push(v);
      }
    }
  } catch {
    // ignore invalid URL here; handled elsewhere
  }
  return [...new Set(out)];
}

function isOpencodeUrl(rawUrl: string): boolean {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return h === 'opencode.ai' || h.endsWith('.opencode.ai');
  } catch {
    return false;
  }
}

function readCodexProviderAuthHint(configPath: string): {
  envKey?: string;
  bearerToken?: string;
} {
  let text: string;
  try {
    if (!existsSync(configPath)) return {};
    text = readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return {};
  }

  let activeProvider: string | undefined;
  const providers: Record<string, { envKey?: string; bearerToken?: string }> = {};
  let section = '';

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) {
      section = sec[1]!.trim();
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const val = unquoteTomlString(kv[2]!);
    if (!val) continue;
    if (section === '' && key === 'model_provider') {
      activeProvider = val;
    } else {
      const m = /^model_providers\.([A-Za-z0-9_-]+)$/.exec(section);
      if (m) {
        const entry = (providers[m[1]!] ??= {});
        if (key === 'env_key') entry.envKey = val;
        else if (key === 'experimental_bearer_token') entry.bearerToken = val;
      }
    }
  }

  return activeProvider ? (providers[activeProvider] ?? {}) : {};
}

/**
 * Ephemerally borrows runtime credentials in memory from env or host config files.
 * Secrets are NEVER returned in ProbeReport, logs, or capabilities.local.yaml.
 */
function borrowEphemeralAuth(
  host: HostId,
  protocol: ProbeProtocol,
  endpointName: string,
  baseUrl: string,
  env: NodeJS.ProcessEnv,
  homeDir: string,
  extraSecrets: string[],
): EphemeralAuth {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': 'nbcl-probe/0.1',
  };
  const secretsToScrub = [...extraSecrets];
  let authSource = 'none';

  if (protocol === 'anthropic-messages') {
    headers['anthropic-version'] = '2023-06-01';
  }

  const isOpencode = endpointName === 'opencode-go' || isOpencodeUrl(baseUrl);
  if (isOpencode) {
    headers['x-opencode-session'] = `ses_nbcl_probe_${randomBytes(6).toString('hex')}`;
  }

  if (host === 'claude') {
    const envApiKey = cleanValue(env.ANTHROPIC_API_KEY);
    const envAuthToken = cleanValue(env.ANTHROPIC_AUTH_TOKEN);
    if (envApiKey) {
      headers['x-api-key'] = envApiKey;
      secretsToScrub.push(envApiKey);
      authSource = 'env:ANTHROPIC_API_KEY';
    } else if (envAuthToken) {
      headers.authorization = `Bearer ${envAuthToken}`;
      secretsToScrub.push(envAuthToken);
      authSource = 'env:ANTHROPIC_AUTH_TOKEN';
    } else {
      const settings = safeReadJson(join(resolveClaudeDir(env, homeDir), 'settings.json'));
      const sEnv =
        settings && settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
          ? (settings.env as Record<string, unknown>)
          : {};
      const sApiKey = cleanValue(sEnv.ANTHROPIC_API_KEY);
      const sAuthToken = cleanValue(sEnv.ANTHROPIC_AUTH_TOKEN);
      if (sApiKey) {
        headers['x-api-key'] = sApiKey;
        secretsToScrub.push(sApiKey);
        authSource = 'claude-settings:ANTHROPIC_API_KEY';
      } else if (sAuthToken) {
        headers.authorization = `Bearer ${sAuthToken}`;
        secretsToScrub.push(sAuthToken);
        authSource = 'claude-settings:ANTHROPIC_AUTH_TOKEN';
      }
    }
    return { headers, authSource, secretsToScrub };
  }

  // Codex host credentials
  const codexDir = resolveCodexDir(env, homeDir);
  const tomlAuth = readCodexProviderAuthHint(join(codexDir, 'config.toml'));
  const envFromProvider = tomlAuth.envKey ? cleanValue(env[tomlAuth.envKey]) : undefined;
  const envOpenAi = cleanValue(env.OPENAI_API_KEY);
  const envCodexKey = cleanValue(env.CODEX_API_KEY);
  const envCodexToken = cleanValue(env.CODEX_ACCESS_TOKEN);

  if (envFromProvider && tomlAuth.envKey) {
    headers.authorization = `Bearer ${envFromProvider}`;
    secretsToScrub.push(envFromProvider);
    authSource = `env:${tomlAuth.envKey}`;
  } else if (envOpenAi) {
    headers.authorization = `Bearer ${envOpenAi}`;
    secretsToScrub.push(envOpenAi);
    authSource = 'env:OPENAI_API_KEY';
  } else if (envCodexKey) {
    headers.authorization = `Bearer ${envCodexKey}`;
    secretsToScrub.push(envCodexKey);
    authSource = 'env:CODEX_API_KEY';
  } else if (envCodexToken) {
    headers.authorization = `Bearer ${envCodexToken}`;
    secretsToScrub.push(envCodexToken);
    authSource = 'env:CODEX_ACCESS_TOKEN';
  } else {
    const authJson = safeReadJson(join(codexDir, 'auth.json'));
    const authApiKey = cleanValue(authJson?.OPENAI_API_KEY);
    const tokens =
      authJson && authJson.tokens && typeof authJson.tokens === 'object' && !Array.isArray(authJson.tokens)
        ? (authJson.tokens as Record<string, unknown>)
        : undefined;
    const accessToken = cleanValue(tokens?.access_token);
    if (authApiKey) {
      headers.authorization = `Bearer ${authApiKey}`;
      secretsToScrub.push(authApiKey);
      authSource = 'codex-auth:OPENAI_API_KEY';
    } else if (accessToken) {
      headers.authorization = `Bearer ${accessToken}`;
      secretsToScrub.push(accessToken);
      authSource = 'codex-auth:access_token';
    } else if (tomlAuth.bearerToken) {
      headers.authorization = `Bearer ${tomlAuth.bearerToken}`;
      secretsToScrub.push(tomlAuth.bearerToken);
      authSource = 'codex-config:bearer_token';
    }
  }

  return { headers, authSource, secretsToScrub };
}

export function resolveProtocolAndRequestUrl(
  host: HostId,
  sanitizedBaseUrl: string,
): { protocol: ProbeProtocol; requestUrl: string } {
  const u = new URL(sanitizedBaseUrl);
  const path = u.pathname.replace(/\/+$/, '');
  const isOpencodeInference = isOpencodeUrl(sanitizedBaseUrl) && /^\/inference(\/|$)/i.test(path);

  if (host === 'claude') {
    let targetPath: string;
    if (path.endsWith('/v1/messages') || path.endsWith('/messages')) {
      targetPath = path;
    } else if (path.endsWith('/v1')) {
      targetPath = `${path}/messages`;
    } else if (path.endsWith('/anthropic')) {
      targetPath = `${path}/v1/messages`;
    } else if (isOpencodeInference && !path.includes('/anthropic')) {
      targetPath = `${path}/anthropic/v1/messages`;
    } else {
      targetPath = `${path}/v1/messages`;
    }
    return { protocol: 'anthropic-messages', requestUrl: `${u.protocol}//${u.host}${targetPath}` };
  }

  // Codex host defaults to OpenAI Responses API, honoring explicit /chat/completions endpoints
  if (path.endsWith('/chat/completions')) {
    return { protocol: 'openai-chat-completions', requestUrl: `${u.protocol}//${u.host}${path}` };
  }
  let targetPath: string;
  if (path.endsWith('/responses')) {
    targetPath = path;
  } else if (path.endsWith('/v1')) {
    targetPath = `${path}/responses`;
  } else if (isOpencodeInference && !path.includes('/openai')) {
    targetPath = `${path}/openai/v1/responses`;
  } else {
    targetPath = `${path}/v1/responses`;
  }
  return { protocol: 'openai-responses', requestUrl: `${u.protocol}//${u.host}${targetPath}` };
}

function resolveCanonicalModelId(profiles: ProfileSet, modelName: string | undefined): string | null {
  const cleaned = cleanValue(modelName);
  if (!cleaned) return null;
  const decoded = decodeModelId(cleaned).canonical ?? cleaned;
  const lower = decoded.toLowerCase();

  if (profiles.models.has(decoded)) return decoded;
  for (const m of profiles.models.values()) {
    if (m.id.toLowerCase() === lower) return m.id;
    if (m.aliases.some((a) => a.toLowerCase() === lower)) return m.id;
  }
  for (const ep of profiles.endpoints.values()) {
    for (const [k, ov] of Object.entries(ep.model_overrides)) {
      if (k.toLowerCase() === lower || ov.aliases.some((a) => a.toLowerCase() === lower)) {
        if (profiles.models.has(ov.canonical_model)) return ov.canonical_model;
      }
    }
  }

  const familyPrefixes: Array<[RegExp, string]> = [
    [/^deepseek[-_/.]?/i, 'deepseek'],
    [/^glm[-_/.]?/i, 'glm'],
    [/^kimi[-_/.]?/i, 'kimi'],
    [/^qwen[-_/.]?/i, 'qwen'],
    [/^minimax[-_/.]?/i, 'minimax'],
  ];
  for (const [re, id] of familyPrefixes) {
    if (re.test(decoded) && profiles.models.has(id)) return id;
  }
  return null;
}

function resolveEndpointIdentity(
  profiles: ProfileSet,
  host: HostId,
  sanitizedBaseUrl: string,
  live?: DetectionResult,
  explicitPresetName?: string,
): { provider: string; endpoint: string } {
  const endpointHints = extractEndpointHints(profiles);
  const candidateName =
    explicitPresetName ??
    live?.endpoint ??
    inferEndpointName({
      host,
      baseUrl: sanitizedBaseUrl,
      providerName: live?.providerName,
      providerId: live?.providerId,
      providerKey: live?.providerKey,
      knownEndpoints: endpointHints,
    });

  if (candidateName) {
    const matched = [...profiles.endpoints.values()].find((e) => e.endpoint === candidateName);
    if (matched) {
      return { provider: matched.provider, endpoint: matched.endpoint };
    }
  }

  return { provider: 'relay', endpoint: 'generic-relay' };
}

function buildProbePayloads(
  protocol: ProbeProtocol,
  upstreamModel: string,
): Array<{ id: ProbeId; title: string; maxOutputTokens: number; body: Record<string, unknown> }> {
  if (protocol === 'anthropic-messages') {
    const tool = {
      name: 'nbcl_ping',
      description: 'Ping',
      input_schema: {
        type: 'object',
        properties: { n: { type: 'integer' } },
        required: ['n'],
        additionalProperties: false,
      },
    };
    return [
      {
        id: 'connectivity_and_alias',
        title: 'Connectivity & real model ID',
        maxOutputTokens: 8,
        body: {
          model: upstreamModel,
          max_tokens: 8,
          stream: false,
          messages: [{ role: 'user', content: 'ok' }],
        },
      },
      {
        id: 'tool_schema_strict',
        title: 'Minimal tool call JSON closure',
        maxOutputTokens: 32,
        body: {
          model: upstreamModel,
          max_tokens: 32,
          stream: false,
          tools: [tool],
          messages: [{ role: 'user', content: 'nbcl_ping(n=1)' }],
        },
      },
      {
        id: 'reasoning_replay',
        title: 'Multi-turn tool replay without reasoning block',
        maxOutputTokens: 12,
        body: {
          model: upstreamModel,
          max_tokens: 12,
          stream: false,
          tools: [tool],
          messages: [
            { role: 'user', content: 'nbcl_ping(n=1)' },
            {
              role: 'assistant',
              content: [{ type: 'tool_use', id: 't1', name: 'nbcl_ping', input: { n: 1 } }],
            },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
            },
          ],
        },
      },
      {
        id: 'tool_choice',
        title: 'Forced/named tool_choice constraint',
        maxOutputTokens: 20,
        body: {
          model: upstreamModel,
          max_tokens: 20,
          stream: false,
          tools: [tool],
          tool_choice: { type: 'tool', name: 'nbcl_ping' },
          messages: [{ role: 'user', content: 'nbcl_ping(n=2)' }],
        },
      },
    ];
  }

  if (protocol === 'openai-responses') {
    const tool = {
      type: 'function',
      name: 'nbcl_ping',
      description: 'Ping',
      parameters: {
        type: 'object',
        properties: { n: { type: 'integer' } },
        required: ['n'],
        additionalProperties: false,
      },
    };
    return [
      {
        id: 'connectivity_and_alias',
        title: 'Connectivity & real model ID',
        maxOutputTokens: 8,
        body: {
          model: upstreamModel,
          max_output_tokens: 8,
          stream: false,
          input: [{ role: 'user', content: 'ok' }],
        },
      },
      {
        id: 'tool_schema_strict',
        title: 'Minimal tool call JSON closure',
        maxOutputTokens: 32,
        body: {
          model: upstreamModel,
          max_output_tokens: 32,
          stream: false,
          tools: [tool],
          input: [{ role: 'user', content: 'nbcl_ping(n=1)' }],
        },
      },
      {
        id: 'reasoning_replay',
        title: 'Multi-turn tool replay without reasoning block',
        maxOutputTokens: 12,
        body: {
          model: upstreamModel,
          max_output_tokens: 12,
          stream: false,
          tools: [tool],
          input: [
            { role: 'user', content: 'nbcl_ping(n=1)' },
            {
              type: 'function_call',
              call_id: 'c1',
              name: 'nbcl_ping',
              arguments: '{"n":1}',
            },
            {
              type: 'function_call_output',
              call_id: 'c1',
              output: 'ok',
            },
          ],
        },
      },
      {
        id: 'tool_choice',
        title: 'Forced/named tool_choice constraint',
        maxOutputTokens: 20,
        body: {
          model: upstreamModel,
          max_output_tokens: 20,
          stream: false,
          tools: [tool],
          tool_choice: { type: 'function', name: 'nbcl_ping' },
          input: [{ role: 'user', content: 'nbcl_ping(n=2)' }],
        },
      },
    ];
  }

  // OpenAI Chat Completions
  const tool = {
    type: 'function',
    function: {
      name: 'nbcl_ping',
      description: 'Ping',
      parameters: {
        type: 'object',
        properties: { n: { type: 'integer' } },
        required: ['n'],
        additionalProperties: false,
      },
    },
  };
  return [
    {
      id: 'connectivity_and_alias',
      title: 'Connectivity & real model ID',
      maxOutputTokens: 8,
      body: {
        model: upstreamModel,
        max_tokens: 8,
        stream: false,
        messages: [{ role: 'user', content: 'ok' }],
      },
    },
    {
      id: 'tool_schema_strict',
      title: 'Minimal tool call JSON closure',
      maxOutputTokens: 32,
      body: {
        model: upstreamModel,
        max_tokens: 32,
        stream: false,
        tools: [tool],
        messages: [{ role: 'user', content: 'nbcl_ping(n=1)' }],
      },
    },
    {
      id: 'reasoning_replay',
      title: 'Multi-turn tool replay without reasoning block',
      maxOutputTokens: 12,
      body: {
        model: upstreamModel,
        max_tokens: 12,
        stream: false,
        tools: [tool],
        messages: [
          { role: 'user', content: 'nbcl_ping(n=1)' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'c1',
                type: 'function',
                function: { name: 'nbcl_ping', arguments: '{"n":1}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'c1', content: 'ok' },
        ],
      },
    },
    {
      id: 'tool_choice',
      title: 'Forced/named tool_choice constraint',
      maxOutputTokens: 20,
      body: {
        model: upstreamModel,
        max_tokens: 20,
        stream: false,
        tools: [tool],
        tool_choice: { type: 'function', function: { name: 'nbcl_ping' } },
        messages: [{ role: 'user', content: 'nbcl_ping(n=2)' }],
      },
    },
  ];
}

/**
 * Direct node:http / node:https POST request (bypasses system proxy / WinINET for loopback and direct calls).
 */
function postJsonDirect(
  requestUrl: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<HttpPostResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (res: HttpPostResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(res);
    };

    const u = new URL(requestUrl);
    const bodyText = JSON.stringify(payload);
    const bodyBuf = Buffer.from(bodyText, 'utf8');
    const isHttps = u.protocol === 'https:';
    const transport = isHttps ? https : http;

    const req = transport.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port ? Number(u.port) : isHttps ? 443 : 80,
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'content-length': String(bodyBuf.byteLength),
          connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes <= MAX_RESPONSE_BYTES) {
            chunks.push(chunk);
          } else {
            req.destroy();
          }
        });
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          const contentType = String(res.headers['content-type'] ?? '');
          let json: Record<string, unknown> | undefined;
          try {
            const parsed: unknown = JSON.parse(rawBody);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              json = parsed as Record<string, unknown>;
            }
          } catch {
            // May be SSE or plain text error
          }
          finish({
            ok: true,
            statusCode: res.statusCode ?? null,
            contentType,
            rawBody,
            json,
          });
        });
        res.on('error', (err: NodeJS.ErrnoException) => {
          finish({
            ok: false,
            statusCode: res.statusCode ?? null,
            contentType: '',
            rawBody: '',
            networkError: err.code ?? err.message,
          });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({
        ok: false,
        statusCode: null,
        contentType: '',
        rawBody: '',
        networkError: `timeout after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref?.();

    req.on('error', (err: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        statusCode: null,
        contentType: '',
        rawBody: '',
        networkError: err.code ?? err.message,
      });
    });

    req.write(bodyBuf);
    req.end();
  });
}

function extractErrorMessage(res: HttpPostResult): string {
  if (res.networkError) return res.networkError;
  if (res.json) {
    const errObj = res.json.error;
    if (typeof errObj === 'string') return errObj;
    if (errObj && typeof errObj === 'object') {
      const msg = cleanValue((errObj as Record<string, unknown>).message);
      if (msg) return msg;
    }
    const msg = cleanValue(res.json.message);
    if (msg) return msg;
  }
  const snippet = res.rawBody.replace(/\s+/g, ' ').trim();
  return snippet.slice(0, 180) || `HTTP ${res.statusCode ?? 'error'}`;
}

function extractUsageTokens(obj: Record<string, unknown> | undefined): number | null {
  if (!obj) return null;
  const usage =
    obj.usage && typeof obj.usage === 'object' && !Array.isArray(obj.usage)
      ? (obj.usage as Record<string, unknown>)
      : undefined;
  if (!usage) return null;
  if (typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)) {
    return Math.max(0, Math.round(usage.total_tokens));
  }
  const input =
    typeof usage.input_tokens === 'number'
      ? usage.input_tokens
      : typeof usage.prompt_tokens === 'number'
        ? usage.prompt_tokens
        : null;
  const output =
    typeof usage.output_tokens === 'number'
      ? usage.output_tokens
      : typeof usage.completion_tokens === 'number'
        ? usage.completion_tokens
        : null;
  if (input !== null || output !== null) {
    return Math.max(0, Math.round((input ?? 0) + (output ?? 0)));
  }
  return null;
}

function parseToolArgs(raw: unknown): {
  rawArgs?: string;
  parsedArgs?: Record<string, unknown>;
  parseError?: string;
} {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      rawArgs: JSON.stringify(raw),
      parsedArgs: raw as Record<string, unknown>,
    };
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { rawArgs: raw, parsedArgs: parsed as Record<string, unknown> };
      }
      return { rawArgs: raw, parseError: 'tool arguments JSON is not an object' };
    } catch (err) {
      return { rawArgs: raw, parseError: (err as Error).message };
    }
  }
  return { parseError: 'missing tool arguments' };
}

function extractFromSse(rawBody: string): ExtractedResponse {
  let model: string | undefined;
  let text = '';
  let hasStructuredThinking = false;
  let inlineError: string | undefined;
  let toolName: string | undefined;
  let toolRawArgs = '';
  let usageTokens: number | null = null;

  for (const line of rawBody.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const ev = JSON.parse(data) as Record<string, unknown>;
      if (ev.error) {
        const msg =
          typeof ev.error === 'string'
            ? ev.error
            : cleanValue((ev.error as Record<string, unknown>).message) ?? 'in-stream error';
        inlineError = msg;
      }
      const msgObj = ev.message as Record<string, unknown> | undefined;
      const respObj = ev.response as Record<string, unknown> | undefined;
      model ??= cleanValue(ev.model) ?? cleanValue(msgObj?.model) ?? cleanValue(respObj?.model);
      usageTokens ??= extractUsageTokens(ev) ?? extractUsageTokens(msgObj) ?? extractUsageTokens(respObj);

      const cb = ev.content_block as Record<string, unknown> | undefined;
      if (cb?.type === 'thinking') hasStructuredThinking = true;
      if (cb?.type === 'tool_use') {
        toolName = cleanValue(cb.name);
        if (cb.input && typeof cb.input === 'object' && Object.keys(cb.input as object).length > 0) {
          toolRawArgs = JSON.stringify(cb.input);
        }
      }
      const delta = ev.delta as Record<string, unknown> | undefined;
      if (delta?.type === 'thinking_delta') hasStructuredThinking = true;
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') text += delta.text;
      if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        toolRawArgs += delta.partial_json;
      }
      if (ev.type === 'response.function_call_arguments.delta' && typeof ev.delta === 'string') {
        toolRawArgs += ev.delta;
      }
      const item = ev.item as Record<string, unknown> | undefined;
      if (item?.type === 'function_call') {
        toolName = cleanValue(item.name);
        if (typeof item.arguments === 'string' && item.arguments) toolRawArgs = item.arguments;
      }
      if (item?.type === 'reasoning') hasStructuredThinking = true;
    } catch {
      // ignore malformed SSE data line
    }
  }

  return {
    model,
    text,
    hasStructuredThinking,
    hasThinkTagPollution: /<think>[\s\S]*?<\/think>/i.test(text),
    toolCall: toolName ? { name: toolName, ...parseToolArgs(toolRawArgs) } : undefined,
    inlineError,
    usageTokens,
  };
}

function extractResponse(protocol: ProbeProtocol, res: HttpPostResult): ExtractedResponse {
  if (!res.json) {
    if (res.contentType.includes('text/event-stream') || res.rawBody.includes('\ndata:') || res.rawBody.startsWith('data:')) {
      return extractFromSse(res.rawBody);
    }
    return {
      text: res.rawBody,
      hasStructuredThinking: false,
      hasThinkTagPollution: /<think>[\s\S]*?<\/think>/i.test(res.rawBody),
      inlineError: 'response is not valid JSON',
      usageTokens: null,
    };
  }

  const j = res.json;
  if (j.error) {
    return {
      model: cleanValue(j.model),
      text: '',
      hasStructuredThinking: false,
      hasThinkTagPollution: false,
      inlineError: extractErrorMessage(res),
      usageTokens: extractUsageTokens(j),
    };
  }

  const model = cleanValue(j.model);
  const usageTokens = extractUsageTokens(j);
  let text = '';
  let hasStructuredThinking = false;
  let toolCall: ExtractedResponse['toolCall'];

  if (protocol === 'anthropic-messages') {
    const blocks = Array.isArray(j.content) ? j.content : [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'thinking' || b.type === 'redacted_thinking') {
        hasStructuredThinking = true;
      } else if (b.type === 'text' && typeof b.text === 'string') {
        text += b.text;
      } else if (b.type === 'tool_use' && !toolCall) {
        toolCall = {
          name: cleanValue(b.name),
          ...parseToolArgs(b.input),
        };
      }
    }
  } else if (protocol === 'openai-responses') {
    const outputs = Array.isArray(j.output) ? j.output : [];
    for (const item of outputs) {
      if (!item || typeof item !== 'object') continue;
      const it = item as Record<string, unknown>;
      if (it.type === 'reasoning') {
        hasStructuredThinking = true;
      } else if (it.type === 'function_call' && !toolCall) {
        toolCall = {
          name: cleanValue(it.name),
          ...parseToolArgs(it.arguments),
        };
      } else if (it.type === 'message' && Array.isArray(it.content)) {
        for (const part of it.content) {
          if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
            text += (part as Record<string, unknown>).text as string;
          }
        }
      }
    }
    if (!text && typeof j.output_text === 'string') text = j.output_text;
  } else {
    const choices = Array.isArray(j.choices) ? j.choices : [];
    const first = choices[0] && typeof choices[0] === 'object' ? (choices[0] as Record<string, unknown>) : undefined;
    const msg = first?.message && typeof first.message === 'object' ? (first.message as Record<string, unknown>) : undefined;
    if (msg) {
      if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim()) {
        hasStructuredThinking = true;
      }
      if (typeof msg.content === 'string') text = msg.content;
      const tcs = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      const tc = tcs[0] && typeof tcs[0] === 'object' ? (tcs[0] as Record<string, unknown>) : undefined;
      const fn = tc?.function && typeof tc.function === 'object' ? (tc.function as Record<string, unknown>) : undefined;
      if (fn) {
        toolCall = {
          name: cleanValue(fn.name),
          ...parseToolArgs(fn.arguments),
        };
      }
    }
  }

  return {
    model,
    text,
    hasStructuredThinking,
    hasThinkTagPollution: /<think>[\s\S]*?<\/think>/i.test(text),
    toolCall,
    usageTokens,
  };
}

function resolveProbeTimeoutMs(opts: ExecuteProbeOptions, env: NodeJS.ProcessEnv): number {
  if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) return opts.timeoutMs;
  const raw = cleanValue(env.NBCL_PROBE_TIMEOUT_MS);
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_PROBE_TIMEOUT_MS;
}

/**
 * Executes (or previews under --dry-run) the 4 on-demand micro-probes (< 500 tokens total).
 */
export async function executeCapabilityProbe(opts: ExecuteProbeOptions): Promise<ProbeReport> {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? resolveHomeDir(env);
  const nowDate = (opts.now ?? (() => new Date()))();
  const probedAt = nowDate.toISOString();
  const timeoutMs = resolveProbeTimeoutMs(opts, env);

  const diagnostics: string[] = [];
  const urlSecrets = extractUrlSecrets(opts.endpoint);

  // 1. Validate explicit --endpoint override if provided
  let explicitBaseUrl: string | undefined;
  let explicitPresetName: string | undefined;
  if (opts.endpoint !== undefined) {
    const trimmed = cleanValue(opts.endpoint);
    if (!trimmed) {
      throw new ConfigError('Invalid --endpoint: value cannot be empty.');
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
      const cleaned = sanitizeUrl(trimmed);
      if (!cleaned) {
        throw new ConfigError(`Invalid --endpoint URL "${scrubText(trimmed, env, urlSecrets)}". Only http:// and https:// URLs are supported.`);
      }
      explicitBaseUrl = cleaned;
    } else {
      const preset = [...opts.profiles.endpoints.values()].find((e) => e.endpoint === trimmed);
      if (!preset) {
        const known = [...new Set([...opts.profiles.endpoints.values()].map((e) => e.endpoint))].sort().join(', ');
        throw new ConfigError(
          `Invalid --endpoint "${trimmed}": pass an http(s):// URL or a known endpoint preset with base_url (${known}).`,
        );
      }
      if (!preset.base_url) {
        throw new ConfigError(
          `Endpoint preset "${trimmed}" has no fixed base_url; pass the concrete http(s):// URL with --endpoint <url>.`,
        );
      }
      explicitBaseUrl = sanitizeUrl(preset.base_url);
      explicitPresetName = preset.endpoint;
    }
  }

  // 2. Reuse 4-tier zero-secret detection whenever endpoint or model is omitted
  let live: DetectionResult | undefined;
  const needLive = !explicitBaseUrl || !cleanValue(opts.model);
  if (needLive) {
    live = await detectRuntimeModel({
      host: opts.host,
      env,
      homeDir,
      knownModelIds: collectKnownModelIds(opts.profiles),
      knownEndpoints: extractEndpointHints(opts.profiles),
    });
  }

  const baseUrl = explicitBaseUrl ?? live?.baseUrl;
  if (!baseUrl) {
    throw new NbclError(
      `No active endpoint URL detected for host "${opts.host}". Pass --endpoint <url> or configure your host / CC Switch active provider.`,
      EXIT_RUNTIME,
    );
  }
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');

  // When CC Switch local loopback proxy is active (host configured loopback + Tier 2 /status hit),
  // send probe traffic through the local CC Switch proxy so its live runtime credentials are borrowed transparently.
  const viaCcSwitchProxy =
    !explicitBaseUrl &&
    !!live?.hostBaseUrl &&
    isLoopbackUrl(live.hostBaseUrl) &&
    live.tiers.some((t) => t.tier === 2 && t.status === 'hit');
  const transportBaseUrl = viaCcSwitchProxy ? live!.hostBaseUrl!.replace(/\/+$/, '') : normalizedBaseUrl;

  const rawFromLive = live?.rawModel ? decodeModelId(live.rawModel).canonical : undefined;
  const detectedModel =
    live?.decision === 'degraded-generic'
      ? rawFromLive
      : (live?.canonicalModel && live.canonicalModel !== 'generic-external' ? live.canonicalModel : rawFromLive);

  const modelId = cleanValue(opts.model) ?? detectedModel;
  if (!modelId) {
    throw new NbclError(
      `No active model ID detected for host "${opts.host}". Pass --model <id> to specify the model to probe.`,
      EXIT_RUNTIME,
    );
  }

  const upstreamModel =
    cleanValue(opts.model) ??
    (live?.viaAggregation && isLoopbackUrl(transportBaseUrl) && live.rawModel ? live.rawModel : modelId);

  const { provider, endpoint } = resolveEndpointIdentity(
    opts.profiles,
    opts.host,
    normalizedBaseUrl,
    live,
    explicitPresetName,
  );
  const { protocol, requestUrl } = resolveProtocolAndRequestUrl(opts.host, transportBaseUrl);

  const auth = borrowEphemeralAuth(opts.host, protocol, endpoint, normalizedBaseUrl, env, homeDir, urlSecrets);
  const effectiveAuthSource =
    viaCcSwitchProxy && auth.authSource === 'none'
      ? 'cc-switch-proxy'
      : viaCcSwitchProxy
        ? `cc-switch-proxy+${auth.authSource}`
        : auth.authSource;
  const scrub = (text: string): string => scrubText(text, env, auth.secretsToScrub);

  const detectionSource =
    explicitBaseUrl && cleanValue(opts.model)
      ? 'cli-override'
      : live && live.tier
        ? `tier-${live.tier}:${live.source}`
        : explicitBaseUrl || cleanValue(opts.model)
          ? 'cli-partial-override'
          : 'runtime';

  const target: ProbeTarget = {
    host: opts.host,
    provider,
    endpoint,
    base_url: normalizedBaseUrl,
    request_url: requestUrl,
    protocol,
    model_id: modelId,
    upstream_model: upstreamModel,
    auth_source: effectiveAuthSource,
    detection_source: detectionSource,
  };

  const plannedPayloads = buildProbePayloads(protocol, upstreamModel);
  const estimatedPerProbe = plannedPayloads.map(
    (p) => estimateTokens(JSON.stringify(p.body)) + p.maxOutputTokens,
  );
  const estimatedTotal = estimatedPerProbe.reduce((a, b) => a + b, 0);

  if (estimatedTotal >= MAX_PROBE_BUDGET_TOKENS) {
    throw new NbclError(
      `Probe payload estimate (${estimatedTotal} tokens) exceeds the ${MAX_PROBE_BUDGET_TOKENS}-token safety budget.`,
      EXIT_RUNTIME,
    );
  }

  // --dry-run: preview target, protocol path, and 4 probes with ZERO network requests and ZERO file writes
  if (opts.dryRun) {
    const plannedSteps: ProbeStepResult[] = plannedPayloads.map((p, idx) => ({
      id: p.id,
      title: p.title,
      status: 'planned',
      http_status: null,
      estimated_tokens: estimatedPerProbe[idx]!,
      actual_tokens: null,
      capabilities: {},
      evidence: `dry-run: would POST ${requestUrl} (est. ~${estimatedPerProbe[idx]!} tokens)`,
    }));
    diagnostics.push('Dry-run mode: no network requests sent and ~/.nbcl/capabilities.local.yaml was not modified.');
    return {
      dry_run: true,
      probed_at: probedAt,
      target,
      alias_redirect: null,
      probes: plannedSteps,
      token_budget: {
        limit: MAX_PROBE_BUDGET_TOKENS,
        estimated_total: estimatedTotal,
        actual_total: null,
        within_budget: estimatedTotal < MAX_PROBE_BUDGET_TOKENS,
      },
      capabilities: {},
      quirks: {},
      saved_to: null,
      total_entries: null,
      diagnostics,
    };
  }

  // Execute the 4 micro-probes sequentially while enforcing the < 500 token budget
  const steps: ProbeStepResult[] = [];
  const measuredCaps: Record<string, { status: CapabilityStatus; observed_at?: string; evidence?: string }> = {};
  const quirks: Record<string, boolean> = {};
  let observedModel: string | undefined;
  let observedStructuredThinking = false;
  let observedThinkPollution = false;
  let cumulativeActualTokens = 0;
  let sawAnyActualUsage = false;

  const recordCap = (name: string, status: CapabilityStatus, evidence: string): void => {
    measuredCaps[name] = {
      status,
      observed_at: probedAt,
      evidence: scrub(evidence),
    };
  };

  for (let i = 0; i < plannedPayloads.length; i++) {
    const spec = plannedPayloads[i]!;
    const est = estimatedPerProbe[i]!;

    if (sawAnyActualUsage && cumulativeActualTokens + est >= MAX_PROBE_BUDGET_TOKENS) {
      const msg = `Skipped to stay within ${MAX_PROBE_BUDGET_TOKENS}-token budget (already used ${cumulativeActualTokens} tokens, next est. ${est}).`;
      steps.push({
        id: spec.id,
        title: spec.title,
        status: 'skipped',
        http_status: null,
        estimated_tokens: est,
        actual_tokens: null,
        capabilities: {},
        evidence: msg,
      });
      diagnostics.push(`${spec.id}: ${msg}`);
      continue;
    }

    // On thinking models observed in Probe 1, disable thinking for Probe 2 (tool_schema_strict)
    // so reasoning tokens do not exhaust the <500-token budget or truncate tool_use JSON arguments.
    // Probes 3 (reasoning_replay) and 4 (tool_choice) intentionally keep default thinking active.
    let requestBody = spec.body;
    let disabledThinkingForProbe = false;
    if (spec.id === 'tool_schema_strict' && observedStructuredThinking) {
      if (protocol === 'anthropic-messages') {
        requestBody = { ...spec.body, thinking: { type: 'disabled' } };
        disabledThinkingForProbe = true;
      } else if (protocol === 'openai-responses') {
        requestBody = { ...spec.body, reasoning: { effort: 'none' } };
        disabledThinkingForProbe = true;
      }
    }

    let res = await postJsonDirect(requestUrl, auth.headers, requestBody, timeoutMs);

    if (
      disabledThinkingForProbe &&
      res.ok &&
      (res.statusCode === 400 || res.statusCode === 422) &&
      /(thinking|reasoning|effort|unknown|unrecognized|extra_forbidden|not\s+supported)/i.test(extractErrorMessage(res))
    ) {
      const fallbackBody =
        protocol === 'openai-responses'
          ? { ...spec.body, max_output_tokens: 64 }
          : { ...spec.body, max_tokens: 64 };
      res = await postJsonDirect(requestUrl, auth.headers, fallbackBody, timeoutMs);
    }

    if (spec.id === 'connectivity_and_alias') {
      if (!res.ok) {
        const cleanErr = scrub(res.networkError ?? 'connection failed');
        throw new NbclError(
          `Probe 1 (connectivity) failed to reach ${requestUrl}: ${cleanErr}`,
          EXIT_RUNTIME,
        );
      }
      if (res.statusCode === null || res.statusCode < 200 || res.statusCode >= 300) {
        const errMsg = scrub(extractErrorMessage(res));
        throw new NbclError(
          `Probe 1 (connectivity) rejected by ${requestUrl} with HTTP ${res.statusCode ?? 'unknown'}: ${errMsg}`,
          EXIT_RUNTIME,
        );
      }
      const parsed = extractResponse(protocol, res);
      if (parsed.inlineError) {
        const errMsg = scrub(parsed.inlineError);
        throw new NbclError(
          `Probe 1 (connectivity) returned HTTP 200 inline error from ${requestUrl}: ${errMsg}`,
          EXIT_RUNTIME,
        );
      }
      if (parsed.usageTokens !== null) {
        sawAnyActualUsage = true;
        cumulativeActualTokens += parsed.usageTokens;
      }
      if (parsed.hasStructuredThinking) observedStructuredThinking = true;
      if (parsed.hasThinkTagPollution) observedThinkPollution = true;

      observedModel = scrub(parsed.model ?? modelId);
      const redirected = observedModel.toLowerCase() !== modelId.toLowerCase();
      const evText = redirected
        ? `HTTP ${res.statusCode}: alias redirect detected (${modelId} -> ${observedModel})`
        : `HTTP ${res.statusCode}: reachable, model confirmed as ${observedModel}`;
      steps.push({
        id: spec.id,
        title: spec.title,
        status: 'ok',
        http_status: res.statusCode,
        estimated_tokens: est,
        actual_tokens: parsed.usageTokens,
        observed_model: observedModel,
        capabilities: {},
        evidence: scrub(evText),
      });
      if (redirected) {
        quirks.model_alias_redirected = true;
      }
      continue;
    }

    // Probes 2, 3, 4: never crash the whole probe run on HTTP 4xx/5xx; classify accurately
    if (!res.ok) {
      const cleanErr = scrub(res.networkError ?? 'network error');
      const capName =
        spec.id === 'tool_schema_strict'
          ? 'tool_schema_strict'
          : spec.id === 'reasoning_replay'
            ? 'reasoning_replay'
            : 'tool_choice_required';
      const ev = `Network failure (${cleanErr}); capability left unknown`;
      recordCap(capName, 'unknown', ev);
      if (spec.id === 'tool_choice') recordCap('tool_choice_named', 'unknown', ev);
      steps.push({
        id: spec.id,
        title: spec.title,
        status: 'error',
        http_status: res.statusCode,
        estimated_tokens: est,
        actual_tokens: null,
        capabilities: { [capName]: { status: 'unknown', evidence: ev } },
        evidence: ev,
      });
      continue;
    }

    const parsed = res.statusCode && res.statusCode >= 200 && res.statusCode < 300 ? extractResponse(protocol, res) : undefined;
    if (parsed?.usageTokens !== null && parsed?.usageTokens !== undefined) {
      sawAnyActualUsage = true;
      cumulativeActualTokens += parsed.usageTokens;
    }
    if (parsed?.hasStructuredThinking) observedStructuredThinking = true;
    if (parsed?.hasThinkTagPollution) observedThinkPollution = true;

    if (spec.id === 'tool_schema_strict') {
      if (res.statusCode === 400 || res.statusCode === 422) {
        const errSummary = scrub(extractErrorMessage(res));
        const ev = `HTTP ${res.statusCode}: endpoint rejected tool definitions (${errSummary})`;
        recordCap('tool_schema_strict', 'unsupported', ev);
        steps.push({
          id: spec.id,
          title: spec.title,
          status: 'rejected',
          http_status: res.statusCode,
          estimated_tokens: est,
          actual_tokens: null,
          capabilities: { tool_schema_strict: { status: 'unsupported', evidence: ev } },
          evidence: ev,
        });
      } else if (!parsed || res.statusCode! >= 300 || parsed.inlineError) {
        const errSummary = scrub(parsed?.inlineError ?? extractErrorMessage(res));
        const ev = `HTTP ${res.statusCode}: inconclusive tool probe (${errSummary})`;
        recordCap('tool_schema_strict', 'unknown', ev);
        steps.push({
          id: spec.id,
          title: spec.title,
          status: 'error',
          http_status: res.statusCode,
          estimated_tokens: est,
          actual_tokens: parsed?.usageTokens ?? null,
          capabilities: { tool_schema_strict: { status: 'unknown', evidence: ev } },
          evidence: ev,
        });
      } else if (!parsed.toolCall) {
        const ev = `HTTP ${res.statusCode}: model replied without invoking nbcl_ping tool`;
        recordCap('tool_schema_strict', 'partial', ev);
        steps.push({
          id: spec.id,
          title: spec.title,
          status: 'degraded',
          http_status: res.statusCode,
          estimated_tokens: est,
          actual_tokens: parsed.usageTokens,
          capabilities: { tool_schema_strict: { status: 'partial', evidence: ev } },
          evidence: ev,
        });
      } else if (parsed.toolCall.parseError || !parsed.toolCall.parsedArgs) {
        const errDetail = scrub(parsed.toolCall.parseError ?? 'malformed JSON');
        const ev = `HTTP ${res.statusCode}: tool call arguments failed JSON closure (${errDetail})`;
        recordCap('tool_schema_strict', 'partial', ev);
        steps.push({
          id: spec.id,
          title: spec.title,
          status: 'degraded',
          http_status: res.statusCode,
          estimated_tokens: est,
          actual_tokens: parsed.usageTokens,
          capabilities: { tool_schema_strict: { status: 'partial', evidence: ev } },
          evidence: ev,
        });
      } else {
        const nVal = parsed.toolCall.parsedArgs.n;
        if (typeof nVal === 'number' && Number.isInteger(nVal)) {
          const ev = `HTTP ${res.statusCode}: tool call nbcl_ping closed valid JSON with integer n=${nVal}`;
          recordCap('tool_schema_strict', 'supported', ev);
          steps.push({
            id: spec.id,
            title: spec.title,
            status: 'ok',
            http_status: res.statusCode,
            estimated_tokens: est,
            actual_tokens: parsed.usageTokens,
            capabilities: { tool_schema_strict: { status: 'supported', evidence: ev } },
            evidence: ev,
          });
        } else {
          const ev = `HTTP ${res.statusCode}: tool call JSON closed but schema type drifted (expected integer n, got ${typeof nVal})`;
          recordCap('tool_schema_strict', 'partial', ev);
          steps.push({
            id: spec.id,
            title: spec.title,
            status: 'degraded',
            http_status: res.statusCode,
            estimated_tokens: est,
            actual_tokens: parsed.usageTokens,
            capabilities: { tool_schema_strict: { status: 'partial', evidence: ev } },
            evidence: ev,
          });
        }
      }
      continue;
    }

    if (spec.id === 'reasoning_replay') {
      if (res.statusCode === 400 || res.statusCode === 422) {
        const errSummary = scrub(extractErrorMessage(res));
        const isReasoningEnforcement = /(reasoning|thinking|thought_signature|reasoning_content)/i.test(errSummary);
        if (isReasoningEnforcement) {
          const ev = `HTTP ${res.statusCode}: strict reasoning replay required when omitting thinking/reasoning_content (${errSummary})`;
          quirks.reasoning_replay_required = true;
          recordCap('reasoning_replay', 'partial', ev);
          steps.push({
            id: spec.id,
            title: spec.title,
            status: 'degraded',
            http_status: res.statusCode,
            estimated_tokens: est,
            actual_tokens: null,
            capabilities: { reasoning_replay: { status: 'partial', evidence: ev } },
            evidence: ev,
          });
        } else {
          const ev = `HTTP ${res.statusCode}: multi-turn tool continuation rejected (${errSummary})`;
          recordCap('reasoning_replay', 'unsupported', ev);
          steps.push({
            id: spec.id,
            title: spec.title,
            status: 'rejected',
            http_status: res.statusCode,
            estimated_tokens: est,
            actual_tokens: null,
            capabilities: { reasoning_replay: { status: 'unsupported', evidence: ev } },
            evidence: ev,
          });
        }
      } else if (!parsed || res.statusCode! >= 300 || parsed.inlineError) {
        const errSummary = scrub(parsed?.inlineError ?? extractErrorMessage(res));
        const ev = `HTTP ${res.statusCode}: inconclusive multi-turn replay probe (${errSummary})`;
        recordCap('reasoning_replay', 'unknown', ev);
        steps.push({
          id: spec.id,
          title: spec.title,
          status: 'error',
          http_status: res.statusCode,
          estimated_tokens: est,
          actual_tokens: parsed?.usageTokens ?? null,
          capabilities: { reasoning_replay: { status: 'unknown', evidence: ev } },
          evidence: ev,
        });
      } else {
        const ev = `HTTP ${res.statusCode}: multi-turn tool continuation accepted without prior reasoning block`;
        recordCap('reasoning_replay', 'supported', ev);
        steps.push({
          id: spec.id,
          title: spec.title,
          status: 'ok',
          http_status: res.statusCode,
          estimated_tokens: est,
          actual_tokens: parsed.usageTokens,
          capabilities: { reasoning_replay: { status: 'supported', evidence: ev } },
          evidence: ev,
        });
      }
      continue;
    }

    // Probe 4: tool_choice (named first; if rejected without explicitly ruling out required/any, follow up with required/any)
    if (res.statusCode === 400 || res.statusCode === 422) {
      const errSummary = scrub(extractErrorMessage(res));
      const namedStatus: CapabilityStatus = 'unsupported';
      const explicitlyRejectsRequired = /\brequired\b|\bany\b|\bonly\s+auto\b/i.test(errSummary);
      let reqStatus: CapabilityStatus = 'unsupported';
      let reqEvidence = `HTTP ${res.statusCode}: forced/named tool_choice rejected (${errSummary})`;
      let combinedActualTokens: number | null = null;
      let combinedEst = est;

      if (!explicitlyRejectsRequired) {
        const requiredChoice = protocol === 'anthropic-messages' ? { type: 'any' } : 'required';
        const reqBody = { ...spec.body, tool_choice: requiredChoice };
        const reqEst = estimateTokens(JSON.stringify(reqBody)) + spec.maxOutputTokens;
        if (!sawAnyActualUsage || cumulativeActualTokens + reqEst < MAX_PROBE_BUDGET_TOKENS) {
          combinedEst += reqEst;
          const reqRes = await postJsonDirect(requestUrl, auth.headers, reqBody, timeoutMs);
          if (!reqRes.ok) {
            reqStatus = 'unknown';
            reqEvidence = `HTTP ${res.statusCode}: named tool_choice rejected (${errSummary}); required/any follow-up network error (${scrub(reqRes.networkError ?? 'network error')})`;
          } else if (reqRes.statusCode === 400 || reqRes.statusCode === 422) {
            const reqErr = scrub(extractErrorMessage(reqRes));
            reqStatus = 'unsupported';
            reqEvidence = `HTTP ${res.statusCode}: named tool_choice rejected (${errSummary}); HTTP ${reqRes.statusCode}: required/any also rejected (${reqErr})`;
          } else {
            const reqParsed =
              reqRes.statusCode && reqRes.statusCode >= 200 && reqRes.statusCode < 300
                ? extractResponse(protocol, reqRes)
                : undefined;
            if (reqParsed?.usageTokens !== null && reqParsed?.usageTokens !== undefined) {
              sawAnyActualUsage = true;
              cumulativeActualTokens += reqParsed.usageTokens;
              combinedActualTokens = reqParsed.usageTokens;
            }
            if (reqParsed?.hasStructuredThinking) observedStructuredThinking = true;
            if (reqParsed?.hasThinkTagPollution) observedThinkPollution = true;
            if (!reqParsed || reqRes.statusCode! >= 300 || reqParsed.inlineError) {
              reqStatus = 'unknown';
              reqEvidence = `HTTP ${res.statusCode}: named tool_choice rejected (${errSummary}); required/any follow-up inconclusive (${scrub(reqParsed?.inlineError ?? extractErrorMessage(reqRes))})`;
            } else if (reqParsed.toolCall && reqParsed.toolCall.name === 'nbcl_ping') {
              reqStatus = 'supported';
              reqEvidence = `HTTP ${res.statusCode}: named tool_choice rejected (${errSummary}); HTTP ${reqRes.statusCode}: required/any honored (invoked nbcl_ping)`;
            } else {
              reqStatus = 'partial';
              reqEvidence = `HTTP ${res.statusCode}: named tool_choice rejected (${errSummary}); HTTP ${reqRes.statusCode}: required/any accepted but model did not invoke nbcl_ping`;
            }
          }
        } else {
          reqStatus = 'unknown';
          reqEvidence = `HTTP ${res.statusCode}: named tool_choice rejected (${errSummary}); required/any follow-up skipped to stay within token budget`;
        }
      }

      const namedEvidence = `HTTP ${res.statusCode}: named tool_choice rejected (${errSummary})`;
      recordCap('tool_choice_required', reqStatus, reqEvidence);
      recordCap('tool_choice_named', namedStatus, namedEvidence);
      steps.push({
        id: spec.id,
        title: spec.title,
        status: reqStatus === 'supported' || reqStatus === 'partial' ? 'degraded' : 'rejected',
        http_status: res.statusCode,
        estimated_tokens: combinedEst,
        actual_tokens: combinedActualTokens,
        capabilities: {
          tool_choice_required: { status: reqStatus, evidence: reqEvidence },
          tool_choice_named: { status: namedStatus, evidence: namedEvidence },
        },
        evidence: reqEvidence,
      });
    } else if (!parsed || res.statusCode! >= 300 || parsed.inlineError) {
      const errSummary = scrub(parsed?.inlineError ?? extractErrorMessage(res));
      const ev = `HTTP ${res.statusCode}: inconclusive tool_choice probe (${errSummary})`;
      recordCap('tool_choice_required', 'unknown', ev);
      recordCap('tool_choice_named', 'unknown', ev);
      steps.push({
        id: spec.id,
        title: spec.title,
        status: 'error',
        http_status: res.statusCode,
        estimated_tokens: est,
        actual_tokens: parsed?.usageTokens ?? null,
        capabilities: {
          tool_choice_required: { status: 'unknown', evidence: ev },
          tool_choice_named: { status: 'unknown', evidence: ev },
        },
        evidence: ev,
      });
    } else if (parsed.toolCall && parsed.toolCall.name === 'nbcl_ping') {
      const ev = `HTTP ${res.statusCode}: forced named tool_choice honored (invoked nbcl_ping)`;
      recordCap('tool_choice_required', 'supported', ev);
      recordCap('tool_choice_named', 'supported', ev);
      steps.push({
        id: spec.id,
        title: spec.title,
        status: 'ok',
        http_status: res.statusCode,
        estimated_tokens: est,
        actual_tokens: parsed.usageTokens,
        capabilities: {
          tool_choice_required: { status: 'supported', evidence: ev },
          tool_choice_named: { status: 'supported', evidence: ev },
        },
        evidence: ev,
      });
    } else {
      const ev = `HTTP ${res.statusCode}: forced tool_choice accepted without error but model did not invoke nbcl_ping`;
      recordCap('tool_choice_required', 'partial', ev);
      recordCap('tool_choice_named', 'partial', ev);
      steps.push({
        id: spec.id,
        title: spec.title,
        status: 'degraded',
        http_status: res.statusCode,
        estimated_tokens: est,
        actual_tokens: parsed.usageTokens,
        capabilities: {
          tool_choice_required: { status: 'partial', evidence: ev },
          tool_choice_named: { status: 'partial', evidence: ev },
        },
        evidence: ev,
      });
    }
  }

  if (observedStructuredThinking) {
    recordCap('thinking', 'supported', 'Observed structured thinking/reasoning block in probe response');
  } else if (observedThinkPollution) {
    quirks.thinking_to_content = true;
    recordCap('thinking', 'partial', 'Observed <think>...</think> pollution in plain text response');
  }

  const finalObservedModel = scrub(observedModel ?? modelId);
  const canonicalModel = resolveCanonicalModelId(opts.profiles, finalObservedModel);
  const redirected = finalObservedModel.toLowerCase() !== modelId.toLowerCase();
  const aliasRedirect: ProbeAliasRedirect = {
    requested_model: modelId,
    observed_model: finalObservedModel,
    canonical_model: canonicalModel,
    redirected,
  };

  if (redirected) {
    diagnostics.push(
      `Detected model alias redirection: ${modelId} -> ${finalObservedModel}${canonicalModel ? ` (canonical profile: ${canonicalModel})` : ''}`,
    );
  }

  const actualTotal = sawAnyActualUsage ? cumulativeActualTokens : null;
  const tokenUsageToSave = actualTotal ?? estimatedTotal;

  const entry: LocalCapabilityEntry = {
    provider,
    endpoint,
    model_id: modelId,
    base_url: normalizedBaseUrl,
    observed_model: finalObservedModel,
    ...(canonicalModel ? { canonical_model: canonicalModel } : {}),
    protocol,
    probed_at: probedAt,
    token_usage: tokenUsageToSave,
    ...(Object.keys(quirks).length > 0 ? { quirks } : {}),
    capabilities: measuredCaps,
  };

  let savedTo: string | null = null;
  let totalEntries: number | null = null;
  if (opts.saveEntry) {
    const saved = opts.saveEntry(entry, auth.secretsToScrub);
    savedTo = saved.filePath;
    totalEntries = saved.totalEntries;
  }

  return {
    dry_run: false,
    probed_at: probedAt,
    target,
    alias_redirect: aliasRedirect,
    probes: steps,
    token_budget: {
      limit: MAX_PROBE_BUDGET_TOKENS,
      estimated_total: estimatedTotal,
      actual_total: actualTotal,
      within_budget: (actualTotal ?? estimatedTotal) < MAX_PROBE_BUDGET_TOKENS,
    },
    capabilities: measuredCaps,
    quirks,
    saved_to: savedTo,
    total_entries: totalEntries,
    diagnostics: diagnostics.map(scrub),
  };
}
