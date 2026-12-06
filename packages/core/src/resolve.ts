import { ConfigError } from './errors.js';
import type { ProfileSet } from './loader.js';
import type { CapabilityStatus, EndpointOverlay, HostProfile, ModelProfile, TaskProfile } from './schemas.js';

export interface ResolveRequest {
  host?: string;
  model?: string;
  endpoint?: string;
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

function matchEndpointOverlay(onEndpoint: EndpointOverlay[], requestedModel: string): EndpointOverlay | undefined {
  // 1. Exact single-model overlay (no nested model_overrides) so user/project single-triple files always win.
  const exactSingle = onEndpoint.find(
    (o) => o.model_id !== WILDCARD && o.model_id === requestedModel && Object.keys(o.model_overrides).length === 0,
  );
  if (exactSingle) return exactSingle;

  // 2. Exact model_overrides key match
  for (const o of onEndpoint) {
    const ov = o.model_overrides[requestedModel];
    if (ov) return materializeOverride(o, requestedModel, ov);
  }

  // 3. model_overrides alias match
  for (const o of onEndpoint) {
    for (const ov of Object.values(o.model_overrides)) {
      if (ov.aliases.includes(requestedModel)) return materializeOverride(o, requestedModel, ov);
    }
  }

  // 4. Exact top-level model_id match (on an overlay that also carries unrelated model_overrides)
  const exactTop = onEndpoint.find((o) => o.model_id !== WILDCARD && o.model_id === requestedModel);
  if (exactTop) return stripOverrides(exactTop);

  // 5. model_overrides canonical_model match
  for (const o of onEndpoint) {
    for (const [k, ov] of Object.entries(o.model_overrides)) {
      if (ov.canonical_model === requestedModel) return materializeOverride(o, k, ov);
    }
  }

  // 6. Top-level canonical_model match
  const byCanonical = onEndpoint.find((o) => o.canonical_model !== WILDCARD && o.canonical_model === requestedModel);
  if (byCanonical) return stripOverrides(byCanonical);

  // 7. Endpoint-wide wildcard overlay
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

  const endpointName = cli.endpoint ?? set.config.endpoint;
  const onEndpoint = endpointName ? [...set.endpoints.values()].filter((o) => o.endpoint === endpointName) : [];
  let requestedModel = cli.model ?? set.config.model;
  if (!requestedModel && endpointName) {
    const hasWildcard = onEndpoint.some((o) => o.model_id === WILDCARD);
    if (onEndpoint.length === 1 && !hasWildcard) {
      requestedModel = onEndpoint[0]!.model_id;
      diagnostics.push(`Model inferred from endpoint "${endpointName}": ${requestedModel}`);
    } else if (onEndpoint.length > 1 && !hasWildcard) {
      throw new ConfigError(
        `Endpoint "${endpointName}" has several overlays; pass --model (one of: ${onEndpoint.map((o) => o.model_id).sort().join(', ')})`,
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
    overlay = matchEndpointOverlay(onEndpoint, requestedModel);
    if (!overlay) diagnostics.push(`No overlay for model "${requestedModel}" on endpoint "${endpointName}"; using model profile only.`);
  }

  const canonicalId = overlay && overlay.canonical_model !== WILDCARD ? overlay.canonical_model : requestedModel;
  let model = set.models.get(canonicalId) ?? [...set.models.values()].find((m) => m.aliases.includes(canonicalId));
  if (!model) {
    const fallback = set.models.get(DEFAULT_MODEL);
    if (!fallback) throw new ConfigError(`Unknown model "${canonicalId}" and no "${DEFAULT_MODEL}" profile available.`);
    diagnostics.push(`Unknown model "${canonicalId}"; falling back to "${DEFAULT_MODEL}".`);
    model = fallback;
  } else if (overlay && overlay.model_id !== model.id) {
    diagnostics.push(`Alias mapping: ${overlay.endpoint}/${overlay.model_id} -> ${model.id}`);
  } else if (!overlay && requestedModel !== model.id) {
    diagnostics.push(`Alias mapping: ${requestedModel} -> ${model.id}`);
  }

  if (overlay && overlay.canonical_model === WILDCARD) {
    overlay = { ...overlay, canonical_model: model.id };
  }

  const registry: Record<string, RegistryEntry> = {};
  for (const [k, v] of Object.entries(model.capabilities)) registry[k] = { status: v, source: 'model-profile' };
  if (overlay) {
    for (const [k, v] of Object.entries(overlay.capabilities)) registry[k] = { status: v, source: 'endpoint-overlay' };
    const measured = set.local.entries.find(
      (e) =>
        e.provider === overlay!.provider &&
        e.endpoint === overlay!.endpoint &&
        (e.model_id === overlay!.model_id || e.model_id === requestedModel),
    );
    if (measured) {
      for (const [k, v] of Object.entries(measured.capabilities)) registry[k] = { status: v.status, source: 'local-probe' };
    }
  }
  return { host, model, overlay, task, requestedModel, registry, diagnostics };
}

export function capabilityStatus(r: Resolved, name: string): CapabilityStatus {
  return r.registry[name]?.status ?? 'unknown';
}
