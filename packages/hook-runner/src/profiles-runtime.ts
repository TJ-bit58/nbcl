import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  type BehaviorRule,
  type ConfigFile,
  type EndpointOverlay,
  type HostProfile,
  type LayerName,
  type LocalCapabilities,
  type ModelProfile,
  type ProfileSet,
  type TaskProfile,
} from '@nbcl/core/runtime';
import { BUILTIN_PACK, type BuiltinPackData } from 'nbcl:builtin-pack';
import { cleanValue } from '@nbcl/adapters';

const LAYER_PRIORITY: Record<string, number> = {
  safety: 100,
  protocol: 100,
  host: 70,
  model: 50,
  task: 30,
};

export function resolveNbclHome(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = cleanValue(env.NBCL_HOME);
  if (explicit) return resolve(explicit);
  const home = cleanValue(env.HOME) ?? cleanValue(env.USERPROFILE) ?? homedir();
  return join(home, '.nbcl');
}

function overlayKey(o: { provider: string; endpoint: string; model_id: string }): string {
  return `${o.provider}/${o.endpoint}/${o.model_id}`;
}

function safeParseYaml(file: string): unknown {
  try {
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return parseYaml(text);
  } catch {
    return undefined;
  }
}

function listFiles(dir: string, ext: RegExp): string[] {
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
    return readdirSync(dir)
      .filter((f) => ext.test(f))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

function safeParseRule(file: string): BehaviorRule | undefined {
  try {
    const clean = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(clean);
    if (!m) return undefined;
    const fm = parseYaml(m[1]!) as Record<string, unknown> | null;
    const body = (m[2] ?? '').trim();
    if (!fm || typeof fm !== 'object' || typeof fm.id !== 'string' || !body) return undefined;
    const layer = typeof fm.layer === 'string' ? fm.layer : undefined;
    const priority =
      typeof fm.priority === 'number'
        ? fm.priority
        : layer && LAYER_PRIORITY[layer] !== undefined
          ? LAYER_PRIORITY[layer]!
          : 50;
    const ev = (fm.evidence && typeof fm.evidence === 'object' ? fm.evidence : {}) as Record<string, unknown>;
    return {
      id: fm.id,
      applies_to: (fm.applies_to && typeof fm.applies_to === 'object' ? fm.applies_to : {}) as BehaviorRule['applies_to'],
      priority,
      conflict_group: typeof fm.conflict_group === 'string' ? fm.conflict_group : undefined,
      tags: Array.isArray(fm.tags) ? fm.tags.filter((t): t is string => typeof t === 'string') : [],
      evidence: {
        level:
          ev.level === 'observed' || ev.level === 'benchmarked' || ev.level === 'hypothesis'
            ? ev.level
            : 'hypothesis',
        source: typeof ev.source === 'string' ? ev.source : 'local',
      },
      body,
      file,
    };
  } catch {
    return undefined;
  }
}

function normalizeStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}

function normalizeRecord<T>(value: unknown): Record<string, T> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, T>) : {};
}

function normalizeModelOverrides(raw: unknown): EndpointOverlay['model_overrides'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: EndpointOverlay['model_overrides'] = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const ov = value as Partial<EndpointOverlay['model_overrides'][string]>;
    if (typeof ov.canonical_model !== 'string' || !ov.canonical_model) continue;
    out[key] = {
      ...ov,
      canonical_model: ov.canonical_model,
      aliases: normalizeStringArray(ov.aliases),
      capabilities: normalizeRecord(ov.capabilities),
      required_headers: normalizeStringArray(ov.required_headers),
      quirks: normalizeRecord(ov.quirks),
    };
  }
  return out;
}

function applyDirLayer(set: ProfileSet, name: LayerName, dir: string): void {
  if (!existsSync(dir)) return;
  set.layers.push(name);
  const yml = /\.ya?ml$/i;

  for (const cfgName of ['config.yaml', 'config.yml']) {
    const cfgFile = join(dir, cfgName);
    if (existsSync(cfgFile)) {
      const parsed = safeParseYaml(cfgFile);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        set.config = { ...set.config, ...(parsed as ConfigFile) };
      }
      break;
    }
  }

  for (const f of listFiles(join(dir, 'hosts'), yml)) {
    const h = safeParseYaml(f) as Partial<HostProfile> | undefined;
    if (h && typeof h.id === 'string' && typeof h.name === 'string') {
      set.hosts.set(h.id, {
        ...h,
        id: h.id,
        name: h.name,
        already_covered_tags: normalizeStringArray(h.already_covered_tags),
      });
    }
  }
  for (const f of listFiles(join(dir, 'models'), yml)) {
    const m = safeParseYaml(f) as Partial<ModelProfile> | undefined;
    if (m && typeof m.id === 'string' && typeof m.family === 'string') {
      set.models.set(m.id, {
        ...m,
        id: m.id,
        family: m.family,
        aliases: normalizeStringArray(m.aliases),
        capabilities: normalizeRecord(m.capabilities),
        behavior_traits: normalizeStringArray(m.behavior_traits),
        known_limitations: normalizeStringArray(m.known_limitations),
      });
    }
  }
  for (const f of listFiles(join(dir, 'endpoints'), yml)) {
    const e = safeParseYaml(f) as Partial<EndpointOverlay> | undefined;
    if (
      e &&
      typeof e.provider === 'string' &&
      typeof e.endpoint === 'string' &&
      typeof e.model_id === 'string' &&
      typeof e.canonical_model === 'string'
    ) {
      set.endpoints.set(
        overlayKey({ provider: e.provider, endpoint: e.endpoint, model_id: e.model_id }),
        {
          ...e,
          provider: e.provider,
          endpoint: e.endpoint,
          model_id: e.model_id,
          canonical_model: e.canonical_model,
          protocols: normalizeStringArray(e.protocols),
          capabilities: normalizeRecord(e.capabilities),
          required_headers: normalizeStringArray(e.required_headers),
          quirks: normalizeRecord(e.quirks),
          model_overrides: normalizeModelOverrides(e.model_overrides),
        },
      );
    }
  }
  for (const f of listFiles(join(dir, 'tasks'), yml)) {
    const t = safeParseYaml(f) as TaskProfile | undefined;
    if (t && typeof t.id === 'string') set.tasks.set(t.id, t);
  }
  for (const f of listFiles(join(dir, 'rules'), /\.md$/i)) {
    const r = safeParseRule(f);
    if (r) set.rules.set(r.id, r);
  }
}

/**
 * Lightweight zero-Zod ProfileSet loader for Hook Runner.
 * Uses the build-time validated & inlined built-in knowledge pack (zero disk I/O for defaults),
 * then overlays optional ~/.nbcl/ and <repo>/.nbcl/ files if present.
 */
export function loadRuntimeProfiles(
  repoDir: string,
  env: NodeJS.ProcessEnv = process.env,
  builtin: BuiltinPackData = BUILTIN_PACK,
): ProfileSet {
  const set: ProfileSet = {
    hosts: new Map(),
    models: new Map(),
    endpoints: new Map(),
    tasks: new Map(),
    rules: new Map(),
    config: { ...builtin.config },
    local: { entries: [] },
    layers: ['builtin'],
  };

  for (const h of builtin.hosts) set.hosts.set(h.id, h);
  for (const m of builtin.models) set.models.set(m.id, m);
  for (const e of builtin.endpoints) set.endpoints.set(overlayKey(e), e);
  for (const t of builtin.tasks) set.tasks.set(t.id, t);
  for (const r of builtin.rules) set.rules.set(r.id, r);

  const uDir = resolveNbclHome(env);
  if (existsSync(uDir)) applyDirLayer(set, 'user', uDir);

  const pDir = join(resolve(repoDir), '.nbcl');
  if (resolve(pDir) !== resolve(uDir) && existsSync(pDir)) {
    applyDirLayer(set, 'project', pDir);
  }

  const localFile = join(uDir, 'capabilities.local.yaml');
  if (existsSync(localFile)) {
    const parsed = safeParseYaml(localFile) as LocalCapabilities | undefined;
    if (parsed && Array.isArray(parsed.entries)) {
      set.local = parsed;
    }
  }

  return set;
}
