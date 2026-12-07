import { ConfigError } from './errors.js';
import type { ProfileSet } from './loader.js';
import { redact } from './redact.js';
import type {
  CapabilityStatus,
  EndpointOverlay,
  HostProfile,
  LocalCapabilityEntry,
  ModelProfile,
  TaskProfile,
} from './schemas.js';

export interface ResolveRequest {
  host?: string;
  model?: string;
  endpoint?: string;
  baseUrl?: string;
  task?: string;
}

export interface RegistryEntry {
  status: CapabilityStatus;
  source: 'model-profile' | 'endpoint-overlay' | 'local-probe';
}

export interface Resolved {
  host: HostProfile;
  model: ModelProfile;
  overlay?: EndpointOverlay;
  task: TaskProfile;
  requestedModel: string;
  registry: Record<string, RegistryEntry>;
  diagnostics: string[];
}

export const DEFAULT_HOST = 'claude';
export const DEFAULT_MODEL = 'generic-external';
export const DEFAULT_TASK = 'default';

const WILDCARD = '*';

const mergeHeaders = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])];

function stripOverrides(o: EndpointOverlay): EndpointOverlay {
  return Object.keys(o.model_overrides).length === 0 ? o : { ...o, model_overrides: {} };
}

function materializeOverride(
  base: EndpointOverlay,
  modelId: string,
  ov: EndpointOverlay['model_overrides'][string],
): EndpointOverlay {
  return {
    ...base,
    model_id: modelId,
    canonical_model: ov.canonical_model,
    capabilities: { ...base.capabilities, ...ov.capabilities },
    required_headers: mergeHeaders(base.required_headers, ov.required_headers),
    quirks: { ...base.quirks, ...ov.quirks },
    model_overrides: {},
    notes: ov.notes ?? base.notes,
  };
}

function lookupModelProfileInMap(
  models: ReadonlyMap<string, ModelProfile>,
  id: string | undefined,
): ModelProfile | undefined {
  if (!id || id === WILDCARD) return undefined;
  const direct = models.get(id);
  if (direct) return direct;
  const lower = id.toLowerCase();
  for (const m of models.values()) {
    if (m.id.toLowerCase() === lower || m.aliases.some((a) => a.toLowerCase() === lower)) {
      return m;
    }
  }
  return undefined;
}

function matchEndpointOverlay(
  onEndpoint: EndpointOverlay[],
  requestedModel: string,
  models?: ReadonlyMap<string, ModelProfile>,
): EndpointOverlay | undefined {
  const lower = requestedModel.toLowerCase();

  // 1. Exact single-model overlay (no nested model_overrides) so user/project single-triple files always win.
  const exactSingle = onEndpoint.find(
    (o) => o.model_id !== WILDCARD && o.model_id.toLowerCase() === lower && Object.keys(o.model_overrides).length === 0,
  );
  if (exactSingle) return exactSingle;

  // 2. Exact model_overrides key match (case-insensitive fallback)
  for (const o of onEndpoint) {
    const ov = o.model_overrides[requestedModel];
    if (ov) return materializeOverride(o, requestedModel, ov);
    for (const [k, v] of Object.entries(o.model_overrides)) {
      if (k.toLowerCase() === lower) return materializeOverride(o, requestedModel, v);
    }
  }

  // 3. Explicit endpoint model_overrides alias match (case-insensitive)
  for (const o of onEndpoint) {
    for (const ov of Object.values(o.model_overrides)) {
      if (ov.aliases.some((a) => a.toLowerCase() === lower)) return materializeOverride(o, requestedModel, ov);
    }
  }

  // 4. Fallback via ModelProfile.aliases -> matching canonical model_overrides entry
  const matchedProfile = models ? lookupModelProfileInMap(models, requestedModel) : undefined;
  if (matchedProfile && matchedProfile.id.toLowerCase() !== lower) {
    const canonicalLower = matchedProfile.id.toLowerCase();
    for (const o of onEndpoint) {
      for (const ov of Object.values(o.model_overrides)) {
        if (ov.canonical_model.toLowerCase() === canonicalLower) {
          return materializeOverride(o, requestedModel, ov);
        }
      }
    }
  }

  // 5. Exact top-level model_id match (on an overlay that also carries unrelated model_overrides)
  const exactTop = onEndpoint.find((o) => o.model_id !== WILDCARD && o.model_id.toLowerCase() === lower);
  if (exactTop) return stripOverrides(exactTop);

  // 6. model_overrides canonical_model match
  for (const o of onEndpoint) {
    for (const [k, ov] of Object.entries(o.model_overrides)) {
      if (ov.canonical_model.toLowerCase() === lower) return materializeOverride(o, k, ov);
    }
  }

  // 7. Top-level canonical_model match (direct or via ModelProfile.aliases)
  const canonicalLower = matchedProfile ? matchedProfile.id.toLowerCase() : lower;
  const byCanonical = onEndpoint.find(
    (o) =>
      o.canonical_model !== WILDCARD &&
      (o.canonical_model.toLowerCase() === lower || o.canonical_model.toLowerCase() === canonicalLower),
  );
  if (byCanonical) return stripOverrides(byCanonical);

  // 8. Endpoint-wide wildcard overlay
  const wildcard = onEndpoint.find((o) => o.model_id === WILDCARD);
  if (wildcard) {
    return {
      ...wildcard,
      model_id: requestedModel,
      model_overrides: {},
    };
  }
  return undefined;
}

function cleanHttpUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    const pathname = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.host}${pathname}`;
  } catch {
    return undefined;
  }
}

function urlHostname(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function lookupModelProfile(set: ProfileSet, id: string | undefined): ModelProfile | undefined {
  return lookupModelProfileInMap(set.models, id);
}

function findMeasuredEntry(
  entries: readonly LocalCapabilityEntry[],
  opts: { provider?: string; endpoint?: string; modelIds: readonly string[]; baseUrl?: string },
): LocalCapabilityEntry | undefined {
  const modelSet = new Set(opts.modelIds.filter((m) => m && m !== WILDCARD));
  if (modelSet.size === 0) return undefined;
  const byModel = entries.filter((e) => modelSet.has(e.model_id));
  if (byModel.length === 0) return undefined;

  const pickLatest = (list: LocalCapabilityEntry[]): LocalCapabilityEntry | undefined => {
    if (list.length === 0) return undefined;
    return [...list].sort((a, b) => (a.probed_at ?? '').localeCompare(b.probed_at ?? '')).at(-1);
  };

  if (opts.baseUrl) {
    const normUrl = cleanHttpUrl(opts.baseUrl) ?? opts.baseUrl;
    const byUrlAndEp = byModel.filter(
      (e) => (cleanHttpUrl(e.base_url) ?? e.base_url) === normUrl && (!opts.endpoint || e.endpoint === opts.endpoint),
    );
    const hit = pickLatest(byUrlAndEp);
    if (hit) return hit;
    const byUrl = byModel.filter((e) => (cleanHttpUrl(e.base_url) ?? e.base_url) === normUrl);
    const urlHit = pickLatest(byUrl);
    if (urlHit) return urlHit;

    // Never let an unprobed generic-relay inherit another relay's measured capabilities.
    if (opts.endpoint === 'generic-relay') {
      return undefined;
    }
    // For known presets, only allow fallback to entries that do not belong to a different base_url.
    const compatible = byModel.filter((e) => !e.base_url || (cleanHttpUrl(e.base_url) ?? e.base_url) === normUrl);
    if (opts.provider && opts.endpoint) {
      const byTriple = compatible.filter((e) => e.provider === opts.provider && e.endpoint === opts.endpoint);
      const tripleHit = pickLatest(byTriple);
      if (tripleHit) return tripleHit;
    }
    if (opts.endpoint) {
      return pickLatest(compatible.filter((e) => e.endpoint === opts.endpoint));
    }
    return undefined;
  }

  if (opts.provider && opts.endpoint) {
    const byTriple = byModel.filter((e) => e.provider === opts.provider && e.endpoint === opts.endpoint);
    const hit = pickLatest(byTriple);
    if (hit) return hit;
  }

  if (opts.endpoint) {
    const byEp = byModel.filter((e) => e.endpoint === opts.endpoint);
    const hit = pickLatest(byEp);
    if (hit) return hit;
  }

  return undefined;
}

export function hasLocalProbeCapabilities(r: Resolved): boolean {
  return Object.values(r.registry).some((entry) => entry.source === 'local-probe');
}

/** CLI args > merged config files > built-in defaults. */
export function resolveProfiles(set: ProfileSet, cli: ResolveRequest): Resolved {
  const diagnostics: string[] = [];
  const hostId = cli.host ?? set.config.host ?? DEFAULT_HOST;
  const host = set.hosts.get(hostId);
  if (!host) {
    throw new ConfigError(`Unknown host "${hostId}". Available hosts: ${[...set.hosts.keys()].sort().join(', ')}`);
  }

  const taskId = cli.task ?? set.config.task ?? DEFAULT_TASK;
  const task = set.tasks.get(taskId) ?? (taskId === DEFAULT_TASK ? { id: DEFAULT_TASK } : undefined);
  if (!task) {
    throw new ConfigError(`Unknown task "${taskId}". Available tasks: ${[...set.tasks.keys()].sort().join(', ')}`);
  }

  const rawEndpoint = cli.endpoint ?? set.config.endpoint;
  let effectiveBaseUrl = cleanHttpUrl(cli.baseUrl);
  let endpointName = rawEndpoint;

  if (rawEndpoint && /^https?:\/\//i.test(rawEndpoint.trim())) {
    const parsedUrl = cleanHttpUrl(rawEndpoint);
    if (!parsedUrl) {
      throw new ConfigError(`Invalid endpoint URL "${redact(rawEndpoint)}".`);
    }
    effectiveBaseUrl ??= parsedUrl;
    const localByUrl = set.local.entries.find((e) => e.base_url === parsedUrl);
    if (localByUrl) {
      endpointName = localByUrl.endpoint;
    } else {
      const targetHost = urlHostname(parsedUrl);
      const staticByHost = [...set.endpoints.values()].find((o) => {
        const oh = urlHostname(o.base_url);
        return !!oh && !!targetHost && (targetHost === oh || targetHost.endsWith(`.${oh}`));
      });
      if (staticByHost) {
        endpointName = staticByHost.endpoint;
      } else if ([...set.endpoints.values()].some((o) => o.endpoint === 'generic-relay')) {
        endpointName = 'generic-relay';
      }
    }
  }

  const onEndpoint = endpointName ? [...set.endpoints.values()].filter((o) => o.endpoint === endpointName) : [];
  let requestedModel = cli.model ?? set.config.model;
  if (!requestedModel && endpointName) {
    const hasWildcard = onEndpoint.some((o) => o.model_id === WILDCARD);
    if (onEndpoint.length === 1 && !hasWildcard) {
      requestedModel = onEndpoint[0]!.model_id;
      diagnostics.push(`Model inferred from endpoint "${endpointName}": ${requestedModel}`);
    } else if (onEndpoint.length > 1 && !hasWildcard) {
      throw new ConfigError(
        `Endpoint "${endpointName}" has several overlays; pass --model (one of: ${onEndpoint
          .map((o) => o.model_id)
          .sort()
          .join(', ')})`,
      );
    }
  }
  requestedModel ??= DEFAULT_MODEL;

  let overlay: EndpointOverlay | undefined;
  if (endpointName) {
    if (onEndpoint.length === 0) {
      throw new ConfigError(
        `Unknown endpoint "${endpointName}". Known endpoints: ${[...new Set([...set.endpoints.values()].map((o) => o.endpoint))].sort().join(', ')}`,
      );
    }
    overlay = matchEndpointOverlay(onEndpoint, requestedModel, set.models);
    if (!overlay)
      diagnostics.push(
        `No overlay for model "${requestedModel}" on endpoint "${endpointName}"; using model profile only.`,
      );
  }

  const measured =
    overlay || endpointName || effectiveBaseUrl
      ? findMeasuredEntry(set.local.entries, {
          provider: overlay?.provider,
          endpoint: overlay?.endpoint ?? endpointName,
          modelIds: [requestedModel, overlay?.model_id ?? ''],
          baseUrl: effectiveBaseUrl,
        })
      : undefined;

  const measuredModel =
    lookupModelProfile(set, measured?.canonical_model) ?? lookupModelProfile(set, measured?.observed_model);

  const canonicalId = overlay && overlay.canonical_model !== WILDCARD ? overlay.canonical_model : requestedModel;
  let model = measuredModel ?? lookupModelProfile(set, canonicalId);
  if (!model) {
    const fallback = set.models.get(DEFAULT_MODEL);
    if (!fallback) throw new ConfigError(`Unknown model "${canonicalId}" and no "${DEFAULT_MODEL}" profile available.`);
    diagnostics.push(`Unknown model "${canonicalId}"; falling back to "${DEFAULT_MODEL}".`);
    model = fallback;
  } else if (measured && measuredModel) {
    if (measured.observed_model && measured.observed_model !== requestedModel) {
      diagnostics.push(
        `Alias mapping (local-probe): ${measured.endpoint}/${requestedModel} -> ${measured.observed_model} (profile: ${model.id})`,
      );
    } else if (model.id !== requestedModel) {
      diagnostics.push(`Alias mapping (local-probe): ${measured.endpoint}/${requestedModel} -> ${model.id}`);
    }
  } else if (overlay && overlay.model_id !== model.id) {
    diagnostics.push(`Alias mapping: ${overlay.endpoint}/${overlay.model_id} -> ${model.id}`);
  } else if (!overlay && requestedModel !== model.id) {
    diagnostics.push(`Alias mapping: ${requestedModel} -> ${model.id}`);
  }

  if (overlay) {
    const mergedQuirks = measured?.quirks ? { ...overlay.quirks, ...measured.quirks } : overlay.quirks;
    const resolvedCanonical = measuredModel
      ? model.id
      : overlay.canonical_model === WILDCARD
        ? model.id
        : overlay.canonical_model;
    overlay = {
      ...overlay,
      canonical_model: resolvedCanonical,
      quirks: mergedQuirks,
      ...(measured?.base_url && !overlay.base_url ? { base_url: measured.base_url } : {}),
    };
  }

  const registry: Record<string, RegistryEntry> = {};
  for (const [k, v] of Object.entries(model.capabilities)) registry[k] = { status: v, source: 'model-profile' };
  if (overlay) {
    for (const [k, v] of Object.entries(overlay.capabilities)) registry[k] = { status: v, source: 'endpoint-overlay' };
  }
  if (measured) {
    for (const [k, v] of Object.entries(measured.capabilities)) {
      registry[k] = { status: v.status, source: 'local-probe' };
    }
    diagnostics.push(
      `Local probe overlay applied: ${measured.provider}/${measured.endpoint}/${measured.model_id}${measured.probed_at ? ` (probed_at=${measured.probed_at})` : ''}`,
    );
  }
  return { host, model, overlay, task, requestedModel, registry, diagnostics };
}

export function capabilityStatus(r: Resolved, name: string): CapabilityStatus {
  return r.registry[name]?.status ?? 'unknown';
}
