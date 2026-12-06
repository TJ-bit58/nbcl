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
  let requestedModel = cli.model ?? set.config.model;
  if (!requestedModel && endpointName) {
    // No model given: infer it only when the endpoint has exactly one overlay.
    const onEndpoint = [...set.endpoints.values()].filter((o) => o.endpoint === endpointName);
    if (onEndpoint.length === 1) {
      requestedModel = onEndpoint[0]!.model_id;
      diagnostics.push(`Model inferred from endpoint "${endpointName}": ${requestedModel}`);
    } else if (onEndpoint.length > 1) {
      throw new ConfigError(
        `Endpoint "${endpointName}" has several overlays; pass --model (one of: ${onEndpoint.map((o) => o.model_id).sort().join(', ')})`,
      );
    }
  }
  requestedModel ??= DEFAULT_MODEL;

  let overlay: EndpointOverlay | undefined;
  if (endpointName) {
    const onEndpoint = [...set.endpoints.values()].filter((o) => o.endpoint === endpointName);
    if (onEndpoint.length === 0) {
      throw new ConfigError(
        `Unknown endpoint "${endpointName}". Known endpoints: ${[...new Set([...set.endpoints.values()].map((o) => o.endpoint))].sort().join(', ')}`,
      );
    }
    overlay = onEndpoint.find((o) => o.model_id === requestedModel) ?? onEndpoint.find((o) => o.canonical_model === requestedModel);
    if (!overlay) diagnostics.push(`No overlay for model "${requestedModel}" on endpoint "${endpointName}"; using model profile only.`);
  }

  const canonicalId = overlay?.canonical_model ?? requestedModel;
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

  const registry: Record<string, RegistryEntry> = {};
  for (const [k, v] of Object.entries(model.capabilities)) registry[k] = { status: v, source: 'model-profile' };
  if (overlay) {
    for (const [k, v] of Object.entries(overlay.capabilities)) registry[k] = { status: v, source: 'endpoint-overlay' };
    const measured = set.local.entries.find(
      (e) => e.provider === overlay!.provider && e.endpoint === overlay!.endpoint && e.model_id === overlay!.model_id,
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
