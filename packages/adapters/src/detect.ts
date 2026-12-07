import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProfileSet } from '@nbcl/core/runtime';
import {
  cleanValue,
  decodeModelId,
  extractLoopbackPort,
  inferEndpointName,
  isLoopbackUrl,
  isNativeModelId,
  isOfficialProviderName,
  isOfficialUrl,
  parseModelDescription,
  sanitizeUrl,
  type DecodedModel,
  type HostId,
  type KnownEndpointHint,
  type ParsedModelDescription,
} from './decode.js';
import { stripTomlComment, unquoteTomlString } from './toml-lite.js';

export { stripTomlComment, unquoteTomlString };

export type DetectionDecision =
  | 'apply'
  | 'degraded-generic'
  | 'auto-bypass'
  | 'no-signal-bypass';

export interface TierTrace {
  tier: 1 | 2 | 3 | 4;
  name: 'stdin-model' | 'cc-switch-status' | 'host-metadata' | 'cc-switch-live-state';
  status: 'hit' | 'miss' | 'skipped' | 'timeout' | 'unreachable';
  detail?: string;
}

export interface DetectOptions {
  host: HostId;
  stdinModel?: unknown;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  ccSwitchPort?: number;
  /** Hard timeout in ms for GET http://127.0.0.1:<port>/status (default 180ms; spec 150-200ms). */
  statusTimeoutMs?: number;
  knownModelIds?: ReadonlySet<string>;
  knownEndpoints?: KnownEndpointHint[];
  forceOnNative?: boolean;
}

export interface DetectionResult {
  decision: DetectionDecision;
  reason: string;
  tier: 1 | 2 | 3 | 4 | null;
  source: string;
  rawModel?: string;
  canonicalModel?: string;
  endpoint?: string;
  baseUrl?: string;
  /** Host-configured local/proxy base URL when distinct from upstream baseUrl (e.g. CC Switch :15721). */
  hostBaseUrl?: string;
  providerName?: string;
  providerId?: string;
  providerKey?: string;
  viaAggregation: boolean;
  suggestProbe: boolean;
  tiers: TierTrace[];
}

export const DEFAULT_CC_SWITCH_PORT = 15721;
export const DEFAULT_STATUS_TIMEOUT_MS = 180;

interface CcSwitchTarget {
  providerName?: string;
  providerId?: string;
  model?: string;
  endpoint?: string;
  baseUrl?: string;
}

interface StatusProbeResult {
  status: 'hit' | 'miss' | 'timeout' | 'unreachable';
  target?: CcSwitchTarget;
  detail?: string;
}

interface HostMetadata {
  baseUrl?: string;
  model?: string;
  providerName?: string;
  providerId?: string;
  slotModels: Partial<Record<'sonnet' | 'opus' | 'haiku' | 'fable', string>>;
  slotDescriptions: Partial<Record<'sonnet' | 'opus' | 'haiku' | 'fable', ParsedModelDescription>>;
}

interface LiveStateHostEntry {
  mode?: 'direct' | 'proxy';
  attached?: boolean;
  proxyRoute?: string;
  providerId?: string;
  providerName?: string;
  model?: string;
  baseUrl?: string;
  stackKeys: Record<string, string>;
}

export function safeReadJson(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whitelist-only reader for ~/.codex/config.toml.
 * Strictly ignores all credential fields (experimental_bearer_token, env_key, auth, http_headers).
 */
function readCodexConfigMetadata(configPath: string): {
  model?: string;
  modelProvider?: string;
  openaiBaseUrl?: string;
  providers: Record<string, { name?: string; baseUrl?: string }>;
} {
  const out: {
    model?: string;
    modelProvider?: string;
    openaiBaseUrl?: string;
    providers: Record<string, { name?: string; baseUrl?: string }>;
  } = { providers: {} };

  let text: string;
  try {
    if (!existsSync(configPath)) return out;
    text = readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return out;
  }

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

    if (section === '') {
      if (key === 'model') out.model = val;
      else if (key === 'model_provider') out.modelProvider = val;
      else if (key === 'openai_base_url') out.openaiBaseUrl = sanitizeUrl(val);
    } else {
      const provMatch = /^model_providers\.([A-Za-z0-9_-]+)$/.exec(section);
      if (provMatch) {
        const pid = provMatch[1]!;
        const entry = (out.providers[pid] ??= {});
        if (key === 'name') entry.name = val;
        else if (key === 'base_url') entry.baseUrl = sanitizeUrl(val);
      }
    }
  }
  return out;
}

function parseNbclGatewayPortEnv(env: NodeJS.ProcessEnv): number | undefined {
  const raw = cleanValue(env.NBCL_GATEWAY_PORT);
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : undefined;
}

function isNbclOwnGatewayUrl(url: string | undefined, gatewayPort: number | undefined): boolean {
  if (!url || gatewayPort === undefined) return false;
  return extractLoopbackPort(url) === gatewayPort;
}

/**
 * Tier 3: Whitelist-only extraction of non-secret host metadata.
 * Empty-string tombstones ("") are uniformly treated as unset.
 * Never reads or returns any API key, bearer token, or auth secret.
 * Ignores NBCL's own ephemeral Thin Gateway URL (NBCL_GATEWAY_PORT) when propagated into host hooks
 * so the underlying upstream URL remains visible to detection.
 */
function readHostMetadata(host: HostId, env: NodeJS.ProcessEnv, homeDir: string): HostMetadata {
  const meta: HostMetadata = { slotModels: {}, slotDescriptions: {} };
  const ownGatewayPort = parseNbclGatewayPortEnv(env);

  if (host === 'claude') {
    const claudeDir = cleanValue(env.CLAUDE_CONFIG_DIR) ?? join(homeDir, '.claude');
    const settings = safeReadJson(join(claudeDir, 'settings.json'));
    const sEnv =
      settings && settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)
        ? (settings.env as Record<string, unknown>)
        : {};

    const pick = (key: string): string | undefined => cleanValue(env[key]) ?? cleanValue(sEnv[key]);
    const envBase = sanitizeUrl(cleanValue(env.ANTHROPIC_BASE_URL));
    const settingsBase = sanitizeUrl(cleanValue(sEnv.ANTHROPIC_BASE_URL));

    meta.baseUrl = isNbclOwnGatewayUrl(envBase, ownGatewayPort) ? settingsBase : (envBase ?? settingsBase);
    meta.model =
      pick('ANTHROPIC_MODEL') ??
      cleanValue(settings?.model) ??
      pick('ANTHROPIC_DEFAULT_MODEL');

    const slots = [
      ['sonnet', 'SONNET'],
      ['opus', 'OPUS'],
      ['haiku', 'HAIKU'],
      ['fable', 'FABLE'],
    ] as const;

    for (const [slot, upper] of slots) {
      const slotModel = pick(`ANTHROPIC_DEFAULT_${upper}_MODEL`);
      if (slotModel) meta.slotModels[slot] = slotModel;
      const parsed = parseModelDescription(pick(`ANTHROPIC_DEFAULT_${upper}_MODEL_DESCRIPTION`));
      if (parsed) meta.slotDescriptions[slot] = parsed;
    }
    return meta;
  }

  // Codex CLI non-secret metadata
  const codexDir = cleanValue(env.CODEX_HOME) ?? join(homeDir, '.codex');
  const toml = readCodexConfigMetadata(join(codexDir, 'config.toml'));
  const activeProvider = toml.modelProvider ? toml.providers[toml.modelProvider] : undefined;
  const envCodexBase = sanitizeUrl(cleanValue(env.OPENAI_BASE_URL));

  meta.baseUrl =
    (isNbclOwnGatewayUrl(envCodexBase, ownGatewayPort) ? undefined : envCodexBase) ??
    activeProvider?.baseUrl ??
    toml.openaiBaseUrl;
  meta.model = cleanValue(env.CODEX_MODEL) ?? toml.model;
  meta.providerId = toml.modelProvider;
  meta.providerName = activeProvider?.name;
  return meta;
}

function claudeSlotForModel(model: string | undefined): 'sonnet' | 'opus' | 'haiku' | 'fable' | undefined {
  if (!model) return undefined;
  const lower = model.toLowerCase();
  if (lower === 'sonnet' || lower.startsWith('claude-sonnet')) return 'sonnet';
  if (lower === 'opus' || lower === 'best' || lower === 'opusplan' || lower.startsWith('claude-opus')) return 'opus';
  if (lower === 'haiku' || lower.startsWith('claude-haiku')) return 'haiku';
  if (lower === 'fable' || lower.startsWith('claude-fable')) return 'fable';
  return undefined;
}

function pickClaudeSlot<T>(
  slots: Partial<Record<'sonnet' | 'opus' | 'haiku' | 'fable', T>>,
  activeSlot: 'sonnet' | 'opus' | 'haiku' | 'fable' | undefined,
  allowFallback: boolean,
): T | undefined {
  if (activeSlot) return slots[activeSlot];
  if (!allowFallback) return undefined;
  return slots.sonnet ?? slots.opus ?? slots.haiku ?? slots.fable;
}

interface RouteSignals {
  viaAggregation: boolean;
  providerKey?: string;
  baseUrl?: string;
  providerName?: string;
  providerId?: string;
  statusEndpoint?: string;
  officialProvider: boolean;
  confirmedExternal: boolean;
}

function resolveRouteSignals(params: {
  host: HostId;
  activeAgg?: DecodedModel;
  chosenModel?: string;
  meta: HostMetadata;
  matchedDesc?: ParsedModelDescription;
  statusProbe?: StatusProbeResult;
  liveState?: LiveStateHostEntry;
}): RouteSignals {
  const { host, activeAgg, chosenModel, meta, matchedDesc, statusProbe, liveState } = params;
  const providerKey = activeAgg?.providerKey;
  const stackProviderId = providerKey ? liveState?.stackKeys[providerKey] : undefined;

  if (activeAgg) {
    // In CC Switch aggregation mode (ccs-* from Tier 1 stdin or Tier 3 config), route identity comes
    // from the aggregation prefix + stackKeys mapping rather than the host's default provider metadata.
    const providerId = stackProviderId ?? providerKey;
    const baseUrl = isLoopbackUrl(meta.baseUrl) ? meta.baseUrl : undefined;
    const officialProvider = isOfficialProviderName(host, providerId);
    const confirmedExternal = !officialProvider || (!!chosenModel && !isNativeModelId(host, chosenModel));
    return {
      viaAggregation: true,
      providerKey,
      baseUrl,
      providerName: undefined,
      providerId,
      statusEndpoint: undefined,
      officialProvider,
      confirmedExternal,
    };
  }

  const baseUrl = statusProbe?.target?.baseUrl ?? meta.baseUrl ?? liveState?.baseUrl;
  const providerName =
    statusProbe?.target?.providerName ??
    matchedDesc?.providerName ??
    meta.providerName ??
    liveState?.providerName;
  const providerId =
    statusProbe?.target?.providerId ??
    liveState?.proxyRoute ??
    liveState?.providerId ??
    meta.providerId;
  const officialProvider =
    isOfficialProviderName(host, providerName) || isOfficialProviderName(host, providerId);
  const hasOfficialBase = !!baseUrl && isOfficialUrl(host, baseUrl);
  const hasExternalRemoteBase = !!baseUrl && !isLoopbackUrl(baseUrl) && !hasOfficialBase;
  const hasLoopbackBase = isLoopbackUrl(baseUrl);
  const proxyViaStatus = statusProbe?.status === 'hit' && !officialProvider;
  const proxyViaLiveState =
    !!liveState &&
    ((liveState.mode === 'proxy' && liveState.attached !== false) || !!liveState.proxyRoute) &&
    !officialProvider;

  const confirmedExternal =
    hasExternalRemoteBase ||
    (hasLoopbackBase && !officialProvider) ||
    proxyViaStatus ||
    proxyViaLiveState ||
    ((!!providerName || !!providerId) && !officialProvider && !hasOfficialBase) ||
    (!!chosenModel && !isNativeModelId(host, chosenModel));

  return {
    viaAggregation: false,
    providerKey: undefined,
    baseUrl,
    providerName,
    providerId,
    statusEndpoint: statusProbe?.target?.endpoint,
    officialProvider,
    confirmedExternal,
  };
}

export function appTypeMatchesHost(appType: unknown, host: HostId): boolean {
  const s = cleanValue(appType)?.toLowerCase();
  if (!s) return false;
  if (host === 'claude') return s === 'claude' || s === 'claude_code' || s === 'claude-code';
  return s === 'codex' || s === 'codex_cli' || s === 'codex-cli';
}

export interface RawCcSwitchStatusResponse {
  ok: true;
  running: boolean;
  activeTargets: Array<{
    appType?: string;
    providerName?: string;
    providerId?: string;
    model?: string;
    endpoint?: string;
    baseUrl?: string;
  }>;
}

export interface RawCcSwitchStatusFailure {
  ok: false;
  reason: 'timeout' | 'unreachable' | 'invalid';
  detail: string;
}

export type RawCcSwitchStatusResult = RawCcSwitchStatusResponse | RawCcSwitchStatusFailure;

/**
 * Shared direct node:http loopback GET http://127.0.0.1:<port>/status (bypasses system proxy / WinINET).
 */
export function fetchCcSwitchStatusRaw(
  port: number,
  timeoutMs = DEFAULT_STATUS_TIMEOUT_MS,
): Promise<RawCcSwitchStatusResult> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (res: RawCcSwitchStatusResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(res);
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/status',
        method: 'GET',
        headers: { accept: 'application/json', connection: 'close' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish({ ok: false, reason: 'unreachable', detail: `HTTP ${res.statusCode ?? 'unknown'}` });
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 65536) {
            req.destroy();
            finish({ ok: false, reason: 'invalid', detail: 'status response too large' });
          }
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body) as Record<string, unknown>;
            const rawTargets = Array.isArray(parsed.active_targets) ? parsed.active_targets : [];
            const activeTargets = rawTargets
              .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
              .map((item) => ({
                appType: cleanValue(item.app_type),
                providerName: cleanValue(item.provider_name),
                providerId: cleanValue(item.provider_id),
                model: cleanValue(item.model) ?? cleanValue(item.upstream_model),
                endpoint: cleanValue(item.endpoint),
                baseUrl: sanitizeUrl(item.base_url),
              }));
            const running = typeof parsed.running === 'boolean' ? parsed.running : true;
            finish({ ok: true, running, activeTargets });
          } catch {
            finish({ ok: false, reason: 'invalid', detail: 'invalid JSON from /status' });
          }
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, reason: 'timeout', detail: `exceeded ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();

    req.on('error', (err: NodeJS.ErrnoException) => {
      finish({ ok: false, reason: 'unreachable', detail: err.code ?? 'error' });
    });
    req.end();
  });
}

/**
 * Parses NBCL_CC_SWITCH_PORT override:
 * - undefined -> not specified
 * - null -> explicitly disabled ("0" or "off" or invalid)
 * - number -> valid port 1..65535
 */
export function parseCcSwitchPortEnv(env: NodeJS.ProcessEnv): number | null | undefined {
  const envPort = cleanValue(env.NBCL_CC_SWITCH_PORT);
  if (envPort === undefined) return undefined;
  if (envPort === '0' || envPort.toLowerCase() === 'off') return null;
  const parsed = Number.parseInt(envPort, 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : null;
}

/**
 * Tier 2: Direct node:http loopback probe to GET http://127.0.0.1:<port>/status.
 * Bypasses Windows WinINET/HTTP_PROXY entirely and enforces a strict 150-200ms hard timeout.
 */
export async function probeCcSwitchStatus(
  host: HostId,
  port: number,
  timeoutMs = DEFAULT_STATUS_TIMEOUT_MS,
): Promise<StatusProbeResult> {
  const raw = await fetchCcSwitchStatusRaw(port, timeoutMs);
  if (!raw.ok) {
    if (raw.reason === 'timeout') return { status: 'timeout', detail: raw.detail };
    if (raw.reason === 'invalid') return { status: 'miss', detail: raw.detail };
    return { status: 'unreachable', detail: raw.detail };
  }
  const matched = raw.activeTargets.find((item) => appTypeMatchesHost(item.appType, host));
  if (!matched) {
    return { status: 'miss', detail: 'no active target for host' };
  }
  const target: CcSwitchTarget = {
    providerName: matched.providerName,
    providerId: matched.providerId,
    model: matched.model,
    endpoint: matched.endpoint,
    baseUrl: matched.baseUrl,
  };
  return {
    status: 'hit',
    target,
    detail: [target.providerName ?? target.providerId, target.model].filter(Boolean).join(' / ') || 'active target',
  };
}

/**
 * Tier 4: Read-only fallback to ~/.cc-switch/live-state.json (strictly zero-secret).
 * Never reads cc-switch.db, *_auth.json, codex-login-stash.json, or settings.json.
 */
function readCcSwitchLiveState(host: HostId, homeDir: string): LiveStateHostEntry | undefined {
  const data = safeReadJson(join(homeDir, '.cc-switch', 'live-state.json'));
  if (!data) return undefined;

  const apps =
    data.apps && typeof data.apps === 'object' && !Array.isArray(data.apps)
      ? (data.apps as Record<string, unknown>)
      : data;

  const rawHost = apps[host] ?? (host === 'claude' ? apps.claude_code : apps.codex_cli);
  if (!rawHost || typeof rawHost !== 'object' || Array.isArray(rawHost)) return undefined;
  const h = rawHost as Record<string, unknown>;

  const stackKeys: Record<string, string> = {};
  const stackObj =
    h.stack && typeof h.stack === 'object' && !Array.isArray(h.stack)
      ? (h.stack as Record<string, unknown>)
      : data.stack && typeof data.stack === 'object' && !Array.isArray(data.stack)
        ? (data.stack as Record<string, unknown>)
        : undefined;
  if (stackObj && stackObj.keys && typeof stackObj.keys === 'object' && !Array.isArray(stackObj.keys)) {
    for (const [k, v] of Object.entries(stackObj.keys as Record<string, unknown>)) {
      const cleaned = cleanValue(v);
      if (cleaned) stackKeys[k] = cleaned;
    }
  }

  const modeRaw = cleanValue(h.mode);
  const mode = modeRaw === 'direct' || modeRaw === 'proxy' ? modeRaw : undefined;

  return {
    mode,
    attached: typeof h.attached === 'boolean' ? h.attached : undefined,
    proxyRoute: cleanValue(h.proxy_route),
    providerId: cleanValue(h.provider_id),
    providerName: cleanValue(h.provider_name),
    model: cleanValue(h.model),
    baseUrl: sanitizeUrl(h.base_url),
    stackKeys,
  };
}

function resolveStatusPort(opts: DetectOptions, env: NodeJS.ProcessEnv, metaBaseUrl?: string): number | null {
  if (opts.ccSwitchPort !== undefined) {
    return opts.ccSwitchPort > 0 && opts.ccSwitchPort <= 65535 ? opts.ccSwitchPort : null;
  }
  const envPort = parseCcSwitchPortEnv(env);
  if (envPort !== undefined) return envPort;
  const ownGatewayPort = parseNbclGatewayPortEnv(env);
  const loopbackPort = extractLoopbackPort(metaBaseUrl);
  if (loopbackPort !== undefined && loopbackPort !== ownGatewayPort) {
    return loopbackPort;
  }
  return DEFAULT_CC_SWITCH_PORT;
}

/**
 * Zero-secret 4-tier read-only runtime model & endpoint detector.
 * Tier 1: Hook stdin.model (decoding CC Switch aggregation prefixes ccs-claude-<key>--<model> / ccs-<key>/<model>)
 * Tier 2: Direct node:http GET http://127.0.0.1:<port>/status (150-200ms hard timeout, bypassing system proxy)
 * Tier 3: Whitelisted non-secret host config metadata (treating "" tombstones as unset)
 * Tier 4: Read-only ~/.cc-switch/live-state.json fallback
 */
export async function detectRuntimeModel(opts: DetectOptions): Promise<DetectionResult> {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? cleanValue(env.HOME) ?? cleanValue(env.USERPROFILE) ?? homedir();
  const tiers: TierTrace[] = [];

  // Tier 1: Hook stdin.model
  const decoded = decodeModelId(opts.stdinModel);
  if (decoded.canonical) {
    tiers.push({
      tier: 1,
      name: 'stdin-model',
      status: 'hit',
      detail: decoded.viaAggregation
        ? `aggregation ${decoded.providerKey} -> ${decoded.canonical}`
        : decoded.canonical,
    });
  } else {
    tiers.push({ tier: 1, name: 'stdin-model', status: 'miss' });
  }

  // Read cheap local Tier 3 metadata early to discover loopback port & baseUrl
  const meta = readHostMetadata(opts.host, env, homeDir);

  // Tier 2: Direct loopback /status probe
  // Skip when port is disabled OR host explicitly configures a non-loopback remote baseUrl (non-proxy remote endpoint)
  const statusPort = resolveStatusPort(opts, env, meta.baseUrl);
  const explicitNonLoopbackBase = !!meta.baseUrl && !isLoopbackUrl(meta.baseUrl);
  const skipStatus = statusPort === null || explicitNonLoopbackBase;
  let statusProbe: StatusProbeResult | undefined;
  if (skipStatus) {
    tiers.push({
      tier: 2,
      name: 'cc-switch-status',
      status: 'skipped',
      detail: statusPort === null ? 'port disabled' : 'explicit non-loopback endpoint',
    });
  } else {
    statusProbe = await probeCcSwitchStatus(
      opts.host,
      statusPort,
      opts.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS,
    );
    tiers.push({
      tier: 2,
      name: 'cc-switch-status',
      status: statusProbe.status,
      detail: statusProbe.detail,
    });
  }

  // Record Tier 3 trace
  const metaDecoded = decodeModelId(meta.model);
  const slotFromStdin = opts.host === 'claude' ? claudeSlotForModel(decoded.canonical) : undefined;
  const slotFromMeta =
    !slotFromStdin && opts.host === 'claude' ? claudeSlotForModel(metaDecoded.canonical) : undefined;
  const activeSlot = slotFromStdin ?? slotFromMeta;
  const hasExplicitConcreteMetaModel =
    !!metaDecoded.canonical && !slotFromMeta && !isNativeModelId(opts.host, metaDecoded.canonical);

  const matchedDesc = pickClaudeSlot(meta.slotDescriptions, activeSlot, !hasExplicitConcreteMetaModel);
  const matchedSlotModel = pickClaudeSlot(meta.slotModels, activeSlot, !hasExplicitConcreteMetaModel);

  const metaHit = !!(
    meta.baseUrl ||
    meta.model ||
    matchedDesc ||
    matchedSlotModel ||
    meta.providerName ||
    meta.providerId
  );
  tiers.push({
    tier: 3,
    name: 'host-metadata',
    status: metaHit ? 'hit' : 'miss',
    detail: matchedDesc
      ? `${matchedDesc.providerName} / ${matchedDesc.model}`
      : [meta.baseUrl, meta.model ?? matchedSlotModel].filter(Boolean).join(' ') || undefined,
  });

  // Tier 4: Read-only ~/.cc-switch/live-state.json
  const activeAgg = decoded.viaAggregation
    ? decoded
    : !decoded.canonical && metaDecoded.viaAggregation
      ? metaDecoded
      : undefined;
  const liveState = readCcSwitchLiveState(opts.host, homeDir);
  const liveHit = !!(
    liveState &&
    (liveState.model ||
      liveState.proxyRoute ||
      liveState.providerId ||
      liveState.providerName ||
      liveState.baseUrl ||
      (liveState.attached && liveState.mode === 'proxy') ||
      (activeAgg?.providerKey && liveState.stackKeys[activeAgg.providerKey]))
  );
  tiers.push({
    tier: 4,
    name: 'cc-switch-live-state',
    status: liveHit ? 'hit' : 'miss',
    detail: liveState
      ? [liveState.mode, liveState.proxyRoute ?? liveState.providerId, liveState.model].filter(Boolean).join(' / ') ||
        undefined
      : undefined,
  });

  // Merge signals by priority: Tier 1 > Tier 2 > Tier 3 > Tier 4
  const hostConfiguredBaseUrl = meta.baseUrl;

  let chosenModel: string | undefined;
  let winningTier: 1 | 2 | 3 | 4 | null = null;
  let source = 'none';

  const tier1Native = !!decoded.canonical && isNativeModelId(opts.host, decoded.canonical);
  const tier1DirectExternal = !!decoded.canonical && !tier1Native;

  if (decoded.viaAggregation && decoded.canonical) {
    chosenModel = decoded.canonical;
    winningTier = 1;
    source = 'stdin.model (cc-switch aggregation)';
  } else if (tier1DirectExternal) {
    chosenModel = decoded.canonical;
    winningTier = 1;
    source = 'stdin.model';
  } else if (!decoded.canonical && metaDecoded.viaAggregation && metaDecoded.canonical) {
    // Tier 3 host config explicitly pins a CC Switch aggregation model (e.g. ~/.codex/config.toml)
    chosenModel = metaDecoded.canonical;
    winningTier = 3;
    source = 'host-metadata (cc-switch aggregation)';
  } else {
    // Either Tier 1 was missing, or Tier 1 is a native alias (could be masked behind CC Switch routing)
    const statusDecoded = decodeModelId(statusProbe?.target?.model);
    if (statusDecoded.canonical) {
      chosenModel = statusDecoded.canonical;
      winningTier = 2;
      source = 'cc-switch /status';
    }
    if (!chosenModel && matchedDesc?.model) {
      chosenModel = decodeModelId(matchedDesc.model).canonical ?? matchedDesc.model;
      winningTier = 3;
      source = 'host-metadata (model description)';
    }
    if (!chosenModel && matchedSlotModel) {
      const slotDecoded = decodeModelId(matchedSlotModel);
      if (slotDecoded.canonical && (!tier1Native || !isNativeModelId(opts.host, slotDecoded.canonical))) {
        chosenModel = slotDecoded.canonical;
        winningTier = 3;
        source = 'host-metadata (slot model)';
      }
    }
    if (!chosenModel && metaDecoded.canonical) {
      if (!tier1Native || !isNativeModelId(opts.host, metaDecoded.canonical)) {
        chosenModel = metaDecoded.canonical;
        winningTier = 3;
        source = 'host-metadata';
      }
    }
    if (!chosenModel && liveState?.model) {
      chosenModel = decodeModelId(liveState.model).canonical ?? liveState.model;
      winningTier = 4;
      source = 'cc-switch live-state.json';
    }
    if (!chosenModel && decoded.canonical) {
      chosenModel = decoded.canonical;
      winningTier = 1;
      source = 'stdin.model';
    }
  }

  // If no model was found yet, still record which tier provided endpoint/provider evidence
  if (winningTier === null) {
    if (statusProbe?.status === 'hit') {
      winningTier = 2;
      source = 'cc-switch /status';
    } else if (metaHit) {
      winningTier = 3;
      source = 'host-metadata';
    } else if (liveHit) {
      winningTier = 4;
      source = 'cc-switch live-state.json';
    }
  }

  const route = resolveRouteSignals({
    host: opts.host,
    activeAgg,
    chosenModel,
    meta,
    matchedDesc,
    statusProbe,
    liveState,
  });
  const { baseUrl, providerName, providerId, providerKey, confirmedExternal, viaAggregation } = route;
  const rawModelOut = activeAgg?.raw ?? decoded.raw ?? chosenModel;

  // Branch 1: No signal at all -> silent Auto-Bypass + log
  if (!chosenModel && !confirmedExternal && !baseUrl && !providerName && !providerId) {
    return {
      decision: 'no-signal-bypass',
      reason: 'no-detection-signal',
      tier: null,
      source: 'none',
      viaAggregation: false,
      suggestProbe: false,
      tiers,
    };
  }

  // Branch 2: Official native direct connection -> Auto-Bypass (unless forceOnNative)
  const chosenIsNative = !!chosenModel && isNativeModelId(opts.host, chosenModel);
  const officialDirect =
    !confirmedExternal &&
    (chosenIsNative || (!chosenModel && !!baseUrl && isOfficialUrl(opts.host, baseUrl)));

  if (officialDirect) {
    if (opts.forceOnNative) {
      return {
        decision: 'apply',
        reason: 'force-on-native',
        tier: winningTier,
        source,
        rawModel: rawModelOut,
        canonicalModel: chosenModel ?? 'generic-external',
        baseUrl,
        providerName,
        providerId,
        providerKey,
        viaAggregation,
        suggestProbe: false,
        tiers,
      };
    }
    return {
      decision: 'auto-bypass',
      reason: 'native-official-direct',
      tier: winningTier,
      source,
      rawModel: rawModelOut,
      canonicalModel: chosenModel,
      baseUrl,
      providerName,
      providerId,
      providerKey,
      viaAggregation,
      suggestProbe: false,
      tiers,
    };
  }

  // Branch 3 & 4: External model or endpoint -> resolve endpoint & known vs generic-external
  const statusEndpoint = route.statusEndpoint;
  const knownEndpointSet = opts.knownEndpoints
    ? new Set(opts.knownEndpoints.map((e) => e.endpoint))
    : undefined;
  const validatedStatusEndpoint =
    statusEndpoint && (!knownEndpointSet || knownEndpointSet.has(statusEndpoint))
      ? statusEndpoint
      : undefined;

  const inferredEndpoint =
    validatedStatusEndpoint ??
    inferEndpointName({
      host: opts.host,
      baseUrl,
      providerName,
      providerId,
      providerKey,
      knownEndpoints: opts.knownEndpoints,
    });

  const modelCatalogHit =
    !!chosenModel &&
    !chosenIsNative &&
    hasKnownModel(opts.knownModelIds, chosenModel);

  if (!modelCatalogHit) {
    return {
      decision: 'degraded-generic',
      reason: !chosenModel || chosenIsNative ? 'opaque-external-route' : 'uncataloged-external-model',
      tier: winningTier,
      source,
      rawModel: rawModelOut,
      canonicalModel: 'generic-external',
      endpoint: inferredEndpoint ?? 'generic-relay',
      baseUrl,
      hostBaseUrl: hostConfiguredBaseUrl,
      providerName,
      providerId,
      providerKey,
      viaAggregation,
      suggestProbe: true,
      tiers,
    };
  }

  return {
    decision: 'apply',
    reason: 'recognized-external-model',
    tier: winningTier,
    source,
    rawModel: rawModelOut,
    canonicalModel: chosenModel,
    endpoint: inferredEndpoint,
    baseUrl,
    hostBaseUrl: hostConfiguredBaseUrl,
    providerName,
    providerId,
    providerKey,
    viaAggregation,
    suggestProbe: false,
    tiers,
  };
}

function hasKnownModel(knownModelIds: ReadonlySet<string> | undefined, model: string): boolean {
  if (!knownModelIds) return true;
  if (knownModelIds.has(model)) return true;
  const lower = model.toLowerCase();
  if (knownModelIds.has(lower)) return true;
  for (const id of knownModelIds) {
    if (id.toLowerCase() === lower) return true;
  }
  return false;
}

/**
 * Returns the model ID to pass into `resolveProfiles`: preserves the decoded raw model ID
 * when runtime detection degraded to `generic-external` so local-probe alias entries match.
 */
export function resolveDetectedModelInput(detection: DetectionResult): string | undefined {
  const rawDecoded = detection.rawModel ? decodeModelId(detection.rawModel).canonical : undefined;
  return detection.decision === 'degraded-generic' && rawDecoded ? rawDecoded : detection.canonicalModel;
}

/** Collect all cataloged model IDs and aliases (excluding fallback generic-external). */
export function collectKnownModelIds(set: ProfileSet): Set<string> {
  const known = new Set<string>();
  for (const m of set.models.values()) {
    if (m.id === 'generic-external') continue;
    known.add(m.id);
    for (const a of m.aliases) known.add(a);
  }
  for (const ep of set.endpoints.values()) {
    if (ep.model_id !== '*') known.add(ep.model_id);
    for (const [k, ov] of Object.entries(ep.model_overrides)) {
      known.add(k);
      for (const a of ov.aliases) known.add(a);
    }
  }
  return known;
}

/** Extract KnownEndpointHint list from a ProfileSet for runtime endpoint matching. */
export function extractEndpointHints(set: ProfileSet): KnownEndpointHint[] {
  return [...set.endpoints.values()].map((e) => ({
    endpoint: e.endpoint,
    provider: e.provider,
    base_url: e.base_url,
  }));
}
