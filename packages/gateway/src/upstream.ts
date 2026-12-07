import { ConfigError, redact, type ProfileSet } from '@nbcl/core';
import {
  appTypeMatchesHost,
  cleanValue,
  collectKnownModelIds,
  decodeModelId,
  DEFAULT_STATUS_TIMEOUT_MS,
  detectRuntimeModel,
  extractEndpointHints,
  extractLoopbackPort,
  fetchCcSwitchStatusRaw,
  inferEndpointName,
  isNativeModelId,
  isOfficialProviderName,
  isOfficialUrl,
  resolveCcSwitchPort,
  resolveDetectedModelInput,
  sanitizeUrl,
  type HostId,
} from '@nbcl/adapters';

export interface ResolveGatewayUpstreamOptions {
  host: HostId;
  profiles: ProfileSet;
  upstream?: string;
  endpoint?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface ResolvedGatewayUpstream {
  /** Operational target URL (preserves non-secret query params like ?api-version=...). */
  upstreamUrl: string;
  /** Sanitized URL safe for logs and CLI output (zero secrets). */
  displayUpstreamUrl: string;
  /** Endpoint preset or URL used for Capability Registry / Endpoint Overlay resolution. */
  endpoint: string;
  /** Optional detected model ID for capability resolution fallback (decoded canonical/input). */
  detectedModel?: string;
  /** Literal model slug configured on the host (preserves ccs-<key>/<model> in aggregation mode). */
  rawModel?: string;
  /** True when routing to a non-official external provider/relay (false on official native routes). */
  isExternalRoute: boolean;
  /** Human-readable provenance of how upstreamUrl was chosen. */
  source: string;
}

const SENSITIVE_QUERY_KEY_RE = /(key|token|secret|auth|pass|sig)/i;

function validateHttpUrl(raw: string, label: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ConfigError(`Invalid ${label} "${redact(raw)}". Expected an http:// or https:// URL.`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ConfigError(`Invalid ${label} "${redact(raw)}". Only http:// and https:// URLs are supported.`);
  }
  return u;
}

function buildOperationalUrl(raw: string, label: string): { operational: string; display: string } {
  const u = validateHttpUrl(raw, label);
  const display = sanitizeUrl(u.toString()) ?? `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  // Preserve non-secret operational query parameters (e.g. ?api-version=...) while stripping userinfo/fragments
  const pathname = u.pathname.replace(/\/+$/, '');
  const operational = `${u.protocol}//${u.host}${pathname}${u.search}`;
  return { operational, display };
}

function rawHostEnvUrl(host: HostId, env: NodeJS.ProcessEnv): string | undefined {
  const raw = host === 'claude' ? cleanValue(env.ANTHROPIC_BASE_URL) : cleanValue(env.OPENAI_BASE_URL);
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    // Only preserve query params if they exist and are non-sensitive (or keep full operational URL if caller relies on it)
    const hasNonSensitiveQuery = [...u.searchParams.keys()].some((k) => !SENSITIVE_QUERY_KEY_RE.test(k));
    if (!hasNonSensitiveQuery && u.search) {
      return sanitizeUrl(raw);
    }
    const pathname = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.host}${pathname}${u.search}`;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the upstream target for Thin Gateway (`nbcl gateway start` and `nbcl run`):
 * 1. Explicit `--upstream <url>`
 * 2. Running CC Switch local router (`127.0.0.1:15721` or `NBCL_CC_SWITCH_PORT`) when active for this host
 * 3. Live 4-tier detection fallback (host direct baseUrl / live-state.json)
 * 4. Preset `base_url` when `--endpoint <preset>` matches a known Endpoint Overlay
 */
export async function resolveGatewayUpstream(
  opts: ResolveGatewayUpstreamOptions,
): Promise<ResolvedGatewayUpstream> {
  const env = opts.env ?? process.env;
  const knownEndpoints = extractEndpointHints(opts.profiles);
  const knownModelIds = collectKnownModelIds(opts.profiles);

  const explicitUpstream = opts.upstream ?? cleanValue(env.NBCL_GATEWAY_UPSTREAM);
  const explicitEndpoint = opts.endpoint ?? cleanValue(env.NBCL_GATEWAY_ENDPOINT);
  const explicitModel = cleanValue(env.NBCL_GATEWAY_MODEL);

  if (explicitUpstream) {
    const label = opts.upstream ? '--upstream' : 'NBCL_GATEWAY_UPSTREAM';
    const { operational, display } = buildOperationalUrl(explicitUpstream, label);
    const ep =
      explicitEndpoint ??
      inferEndpointName({ host: opts.host, baseUrl: display, knownEndpoints }) ??
      'generic-relay';
    return {
      upstreamUrl: operational,
      displayUpstreamUrl: display,
      endpoint: ep,
      ...(explicitModel ? { detectedModel: explicitModel, rawModel: explicitModel } : {}),
      isExternalRoute: !isOfficialUrl(opts.host, display),
      source: opts.upstream ? 'cli:--upstream' : 'env:NBCL_GATEWAY_UPSTREAM',
    };
  }

  // Probe CC Switch local router once up front so detectRuntimeModel never repeats the same loopback probe.
  const ccPort = resolveCcSwitchPort(env);
  const ccStatus = ccPort !== null ? await fetchCcSwitchStatusRaw(ccPort, DEFAULT_STATUS_TIMEOUT_MS) : null;

  const detected = await detectRuntimeModel({
    host: opts.host,
    env,
    homeDir: opts.homeDir,
    ccSwitchPort: 0,
    knownModelIds,
    knownEndpoints,
  });

  // Prefer chaining to a running CC Switch local router (:15721 / NBCL_CC_SWITCH_PORT) when active for this host.
  if (ccPort !== null && ccStatus?.ok && ccStatus.running) {
    const matched = ccStatus.activeTargets.find((t) => appTypeMatchesHost(t.appType, opts.host));
    const hostAlreadyTargetsCc =
      detected.hostBaseUrl !== undefined && extractLoopbackPort(detected.hostBaseUrl) === ccPort;
    if (matched || hostAlreadyTargetsCc) {
      const ccSwitchUrl = hostAlreadyTargetsCc ? detected.hostBaseUrl! : `http://127.0.0.1:${ccPort}`;
      // When host config pins a CC Switch aggregation model (ccs-*), preserve its route & literal slug
      // instead of letting /status's default host target override it.
      if (detected.viaAggregation) {
        const ep = opts.endpoint ?? detected.endpoint ?? 'generic-relay';
        return {
          upstreamUrl: ccSwitchUrl,
          displayUpstreamUrl: ccSwitchUrl,
          endpoint: ep,
          detectedModel: resolveDetectedModelInput(detected) ?? detected.canonicalModel ?? detected.rawModel,
          rawModel: detected.rawModel,
          isExternalRoute: detected.decision !== 'auto-bypass',
          source: `cc-switch 127.0.0.1:${ccPort} (chaining via local router)`,
        };
      }

      const decodedMatchedModel = matched?.model
        ? decodeModelId(matched.model).canonical ?? matched.model
        : undefined;
      const knownEndpointSet = new Set(knownEndpoints.map((e) => e.endpoint));
      const validatedStatusEndpoint =
        matched?.endpoint && knownEndpointSet.has(matched.endpoint) ? matched.endpoint : undefined;
      // Prefer inferring endpoint from the active CC Switch target before falling back to host-config detected.endpoint
      const inferredFromMatched = matched
        ? inferEndpointName({
            host: opts.host,
            baseUrl: matched.baseUrl,
            providerName: matched.providerName,
            providerId: matched.providerId,
            knownEndpoints,
          })
        : undefined;
      const ep =
        opts.endpoint ??
        validatedStatusEndpoint ??
        inferredFromMatched ??
        detected.endpoint ??
        inferEndpointName({
          host: opts.host,
          baseUrl: detected.baseUrl,
          providerName: detected.providerName,
          providerId: detected.providerId,
          providerKey: detected.providerKey,
          knownEndpoints,
        }) ??
        'generic-relay';
      const matchedIsOfficial =
        !!matched &&
        (isOfficialProviderName(opts.host, matched.providerName) ||
          isOfficialProviderName(opts.host, matched.providerId)) &&
        (!decodedMatchedModel || isNativeModelId(opts.host, decodedMatchedModel));
      const isExternalRoute = matched ? !matchedIsOfficial : detected.decision !== 'auto-bypass';
      return {
        upstreamUrl: ccSwitchUrl,
        displayUpstreamUrl: ccSwitchUrl,
        endpoint: ep,
        detectedModel: decodedMatchedModel ?? resolveDetectedModelInput(detected) ?? detected.canonicalModel ?? detected.rawModel,
        rawModel: matched?.model ?? detected.rawModel,
        isExternalRoute,
        source: `cc-switch 127.0.0.1:${ccPort} (chaining via local router)`,
      };
    }
  }

  const targetCandidate = detected.hostBaseUrl ?? detected.baseUrl;
  if (targetCandidate) {
    const envRaw = !detected.hostBaseUrl ? rawHostEnvUrl(opts.host, env) : undefined;
    const operational = envRaw ?? targetCandidate;
    const display = sanitizeUrl(targetCandidate) ?? targetCandidate;
    const ep =
      opts.endpoint ??
      detected.endpoint ??
      inferEndpointName({
        host: opts.host,
        baseUrl: detected.baseUrl ?? display,
        providerName: detected.providerName,
        providerId: detected.providerId,
        providerKey: detected.providerKey,
        knownEndpoints,
      }) ??
      'generic-relay';
    return {
      upstreamUrl: operational,
      displayUpstreamUrl: display,
      endpoint: ep,
      detectedModel: resolveDetectedModelInput(detected) ?? detected.canonicalModel ?? detected.rawModel,
      rawModel: detected.rawModel,
      isExternalRoute: detected.decision !== 'auto-bypass',
      source: detected.hostBaseUrl
        ? `detected:${detected.source} (chaining via local router)`
        : `detected:${detected.source}`,
    };
  }

  if (opts.endpoint) {
    if (/^https?:\/\//i.test(opts.endpoint.trim())) {
      const { operational, display } = buildOperationalUrl(opts.endpoint, '--endpoint');
      const inferred = inferEndpointName({ host: opts.host, baseUrl: display, knownEndpoints }) ?? 'generic-relay';
      return {
        upstreamUrl: operational,
        displayUpstreamUrl: display,
        endpoint: inferred,
        isExternalRoute: !isOfficialUrl(opts.host, display),
        source: 'cli:--endpoint',
      };
    }
    const preset = [...opts.profiles.endpoints.values()].find((e) => e.endpoint === opts.endpoint);
    if (preset?.base_url) {
      const { operational, display } = buildOperationalUrl(preset.base_url, 'endpoint base_url');
      return {
        upstreamUrl: operational,
        displayUpstreamUrl: display,
        endpoint: preset.endpoint,
        isExternalRoute: !isOfficialUrl(opts.host, display),
        source: `endpoint-preset:${preset.endpoint}`,
      };
    }
  }

  throw new ConfigError(
    `Could not determine an upstream URL for host "${opts.host}". ` +
      `Set ${opts.host === 'claude' ? 'ANTHROPIC_BASE_URL' : 'OPENAI_BASE_URL'}, configure endpoint in .nbcl/config.yaml, ` +
      `or start CC Switch on :15721.`,
  );
}
