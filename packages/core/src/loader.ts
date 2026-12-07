import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { z, ZodError } from 'zod';
import { ConfigError, NbclError } from './errors.js';
import {
  BehaviorRule,
  ConfigFile,
  EndpointOverlay,
  HostProfile,
  LAYER_PRIORITY,
  LocalCapabilities,
  ModelProfile,
  RuleFrontmatter,
  TaskProfile,
} from './schemas.js';

export type LayerName = 'builtin' | 'user' | 'project';

export interface Layer {
  name: LayerName;
  dir: string;
  config: ConfigFile;
  hosts: HostProfile[];
  models: ModelProfile[];
  endpoints: EndpointOverlay[];
  tasks: TaskProfile[];
  rules: BehaviorRule[];
}

export interface ProfileSet {
  hosts: Map<string, HostProfile>;
  models: Map<string, ModelProfile>;
  endpoints: Map<string, EndpointOverlay>;
  tasks: Map<string, TaskProfile>;
  rules: Map<string, BehaviorRule>;
  config: ConfigFile;
  local: LocalCapabilities;
  layers: LayerName[];
}

export function builtinDir(): string {
  return fileURLToPath(new URL('../builtin', import.meta.url));
}

export function userDir(env: NodeJS.ProcessEnv = process.env): string {
  const nbclHome = env.NBCL_HOME?.trim();
  if (nbclHome) return resolve(nbclHome);
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, '.nbcl');
}

function formatZod(file: string, err: ZodError): string {
  const lines = err.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
  return `Invalid configuration in ${file}:\n${lines.join('\n')}`;
}

function readText(file: string): string {
  try {
    return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    throw new NbclError(`Cannot read ${file}: ${(e as Error).message}`, 1);
  }
}

function parseYamlFile<T>(file: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): T {
  return validate(file, schema, yamlOrThrow(file, readText(file)));
}

function yamlOrThrow(file: string, text: string): unknown {
  try {
    return parseYaml(text);
  } catch (e) {
    throw new ConfigError(`Invalid YAML in ${file}: ${(e as Error).message}`);
  }
}

function validate<T>(file: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, data: unknown): T {
  const r = schema.safeParse(data ?? {});
  if (!r.success) throw new ConfigError(formatZod(file, r.error));
  return r.data;
}

export function splitRuleFrontmatter(file: string, text: string): { frontmatter: unknown; body: string } {
  const clean = text.replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(clean);
  if (!m) throw new ConfigError(`Invalid rule file ${file}: missing YAML Frontmatter (--- ... ---)`);
  return { frontmatter: yamlOrThrow(file, m[1]!), body: (m[2] ?? '').trim() };
}

export function parseRuleFile(file: string, text: string): BehaviorRule {
  const { frontmatter, body } = splitRuleFrontmatter(file, text);
  const fm = validate(file, RuleFrontmatter, frontmatter);
  if (!body) throw new ConfigError(`Invalid rule file ${file}: empty rule body`);
  const priority = fm.priority ?? (fm.layer ? LAYER_PRIORITY[fm.layer] : 50);
  return {
    id: fm.id,
    applies_to: fm.applies_to,
    priority,
    conflict_group: fm.conflict_group,
    tags: fm.tags,
    evidence: fm.evidence,
    body,
    file,
  };
}

function listFiles(dir: string, ext: RegExp): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir)
    .filter((f) => ext.test(f))
    .sort()
    .map((f) => join(dir, f));
}

export function loadLayer(name: LayerName, dir: string): Layer {
  const cfgFile = ['config.yaml', 'config.yml'].map((f) => join(dir, f)).find(existsSync);
  const yml = /\.ya?ml$/i;
  return {
    name,
    dir,
    config: cfgFile ? parseYamlFile(cfgFile, ConfigFile) : {},
    hosts: listFiles(join(dir, 'hosts'), yml).map((f) => parseYamlFile(f, HostProfile)),
    models: listFiles(join(dir, 'models'), yml).map((f) => parseYamlFile(f, ModelProfile)),
    endpoints: listFiles(join(dir, 'endpoints'), yml).map((f) => parseYamlFile(f, EndpointOverlay)),
    tasks: listFiles(join(dir, 'tasks'), yml).map((f) => parseYamlFile(f, TaskProfile)),
    rules: listFiles(join(dir, 'rules'), /\.md$/i).map((f) => parseRuleFile(f, readText(f))),
  };
}

export const overlayKey = (o: { provider: string; endpoint: string; model_id: string }): string =>
  `${o.provider}/${o.endpoint}/${o.model_id}`;

export interface LoadOptions {
  repoDir: string;
  env?: NodeJS.ProcessEnv;
}

/** Layer precedence: builtin < user (~/.nbcl) < project (<repo>/.nbcl). CLI args are applied by the caller. */
export function loadProfiles(opts: LoadOptions): ProfileSet {
  const env = opts.env ?? process.env;
  const uDir = userDir(env);
  const layers: Layer[] = [loadLayer('builtin', builtinDir())];
  if (existsSync(uDir)) layers.push(loadLayer('user', uDir));
  const pDir = join(resolve(opts.repoDir), '.nbcl');
  if (resolve(pDir) !== resolve(uDir) && existsSync(pDir)) layers.push(loadLayer('project', pDir));

  const set: ProfileSet = {
    hosts: new Map(),
    models: new Map(),
    endpoints: new Map(),
    tasks: new Map(),
    rules: new Map(),
    config: {},
    local: { entries: [] },
    layers: layers.map((l) => l.name),
  };
  for (const l of layers) {
    for (const h of l.hosts) set.hosts.set(h.id, h);
    for (const m of l.models) set.models.set(m.id, m);
    for (const e of l.endpoints) set.endpoints.set(overlayKey(e), e);
    for (const t of l.tasks) set.tasks.set(t.id, t);
    for (const r of l.rules) set.rules.set(r.id, r);
    set.config = { ...set.config, ...l.config };
  }
  const localFile = join(uDir, 'capabilities.local.yaml');
  if (existsSync(localFile)) set.local = parseYamlFile(localFile, LocalCapabilities);
  return set;
}
