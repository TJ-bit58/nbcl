import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  redact,
  type ProfileSet,
  type Resolved,
} from '@nbcl/core/runtime';
import { atomicWriteBytesIdempotent, resolveCodexDir, resolveHomeDir } from './atomic-fs.js';
import { cleanValue, isNativeModelId } from './decode.js';
import { stripTomlComment, unquoteTomlString } from './toml-lite.js';
import {
  buildCodexModelCatalog,
  buildCodexProfileToml,
  CODEX_DEVELOPER_INSTRUCTIONS,
  CODEX_NBCL_CATALOG_FILENAME,
  CODEX_NBCL_PROFILE_FILENAME,
} from './host-config.js';

const RESERVED_CODEX_PROVIDERS = new Set([
  'openai',
  'ollama',
  'lmstudio',
  'amazon-bedrock',
  'amazon-bedrock-runtime',
  'gcp',
]);

export interface CodexMainConfigHints {
  modelProvider?: string;
  developerInstructions?: string;
}

export interface EnsureCodexNbclProfileOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Base ProfileSet (builtin + user layers, without repo/session-specific overrides) for shared Profile V2. */
  baseProfiles: ProfileSet;
  resolved: Resolved;
  requestedModel?: string;
  /** Allow generating an ephemeral catalog entry for native-named models (e.g. gpt-6) routed via an external relay. */
  allowNativeSlug?: boolean;
}

export interface EnsureCodexNbclProfileResult {
  codexDir: string;
  profilePath: string;
  catalogPath: string;
  activeModelProvider?: string;
  /** When the active requested model is absent from the shared catalog, returns a per-session catalog object for ephemeral `-c model_catalog_json`. */
  ephemeralCatalog?: Record<string, unknown>;
}

/**
 * Strictly read-only extraction of non-secret top-level hints from `$CODEX_HOME/config.toml`.
 * Supports single-line and multiline (`"""..."""` / `'''...'''`) TOML strings.
 * Never reads or returns credential fields and never modifies `config.toml`.
 */
export function readCodexMainConfigHints(configPath: string): CodexMainConfigHints {
  const out: CodexMainConfigHints = {};
  if (!existsSync(configPath)) return out;

  let text: string;
  try {
    text = readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return out;
  }

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const trimmedNoComment = stripTomlComment(rawLine).trim();
    if (!trimmedNoComment) continue;
    // Stop at first [table] header; only top-level scalar keys apply.
    if (/^\[[^\]]+\]$/.test(trimmedNoComment)) break;

    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(rawLine.trim());
    if (!kv) continue;
    const key = kv[1]!;
    if (key !== 'model_provider' && key !== 'developer_instructions') continue;

    const rhsRaw = kv[2]!.trim();
    if (rhsRaw.startsWith('"""') || rhsRaw.startsWith("'''")) {
      const delim = rhsRaw.slice(0, 3);
      let body = rhsRaw.slice(3);
      const closeSameLine = body.indexOf(delim);
      if (closeSameLine !== -1) {
        body = body.slice(0, closeSameLine);
      } else {
        const parts = [body];
        while (i + 1 < lines.length) {
          i++;
          const nextLine = lines[i]!;
          const closeIdx = nextLine.indexOf(delim);
          if (closeIdx !== -1) {
            parts.push(nextLine.slice(0, closeIdx));
            break;
          }
          parts.push(nextLine);
        }
        body = parts.join('\n').replace(/^\n/, '');
      }
      const unescaped =
        delim === '"""' ? body.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\') : body;
      const cleaned = cleanValue(unescaped);
      if (cleaned) {
        if (key === 'model_provider') out.modelProvider = cleaned;
        else out.developerInstructions = cleaned;
      }
      continue;
    }

    const val = unquoteTomlString(stripTomlComment(rhsRaw).trim());
    if (!val) continue;
    if (key === 'model_provider') {
      out.modelProvider = val;
    } else if (key === 'developer_instructions') {
      out.developerInstructions = val;
    }
  }
  return out;
}

export function isOverridableCodexProvider(providerId: string | undefined): providerId is string {
  const cleaned = cleanValue(providerId);
  if (!cleaned) return false;
  if (RESERVED_CODEX_PROVIDERS.has(cleaned.toLowerCase())) return false;
  return /^[A-Za-z0-9_-]+$/.test(cleaned);
}

/**
 * Ensures the standalone shared Codex Profile V2 (`$CODEX_HOME/nbcl.config.toml`) and external
 * `model_catalog_json` (`$CODEX_HOME/nbcl-model-catalog.json`) are ready on disk with deterministic,
 * session-independent content (zero cross-session clobber or persistent `--task`/`--strict-budget` pollution).
 * Preserves any user `developer_instructions` from `$CODEX_HOME/config.toml` read-only.
 * Dynamic session-specific rules (`--task`, `--strict-budget`, repo `.nbcl/`) are delivered via Hook Runner env vars.
 * Never modifies `$CODEX_HOME/config.toml` and never writes credentials or ephemeral ports.
 */
export function ensureCodexNbclProfile(opts: EnsureCodexNbclProfileOptions): EnsureCodexNbclProfileResult {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? resolveHomeDir(env);
  const codexDir = resolveCodexDir(env, homeDir);
  const mainConfigPath = join(codexDir, 'config.toml');
  const hints = readCodexMainConfigHints(mainConfigPath);

  const catalogPath = join(codexDir, CODEX_NBCL_CATALOG_FILENAME);
  const baseCatalog = buildCodexModelCatalog(opts.baseProfiles);
  const catalogJson = JSON.stringify(baseCatalog, null, 2) + '\n';
  atomicWriteBytesIdempotent(catalogPath, Buffer.from(catalogJson, 'utf8'));

  // Deterministic, session-independent developer_instructions: preserves user's config.toml value (if any)
  // plus static NBCL Codex base instructions. Session-specific --task / --strict-budget rules flow dynamically
  // via NBCL_TASK / NBCL_STRICT_BUDGET into Hook Runner so concurrent sessions never clobber nbcl.config.toml.
  const devInstructions = hints.developerInstructions
    ? redact(`${hints.developerInstructions}\n\n${CODEX_DEVELOPER_INSTRUCTIONS}`, env)
    : undefined;
  const profileContent = buildCodexProfileToml(catalogPath, devInstructions);
  const profilePath = join(codexDir, CODEX_NBCL_PROFILE_FILENAME);
  atomicWriteBytesIdempotent(profilePath, Buffer.from(profileContent, 'utf8'));

  // If the session requests an external model slug absent from the shared base catalog,
  // return a per-session catalog object so `nbcl run codex` can pass it via an ephemeral `-c model_catalog_json`.
  const reqSlug = cleanValue(opts.requestedModel);
  const baseModels = Array.isArray(baseCatalog.models)
    ? (baseCatalog.models as Array<{ slug?: string }>)
    : [];
  const inBaseCatalog = !reqSlug || baseModels.some((m) => m.slug === reqSlug);
  const ephemeralCatalog =
    reqSlug && !inBaseCatalog && (opts.allowNativeSlug === true || !isNativeModelId('codex', reqSlug))
      ? buildCodexModelCatalog(opts.baseProfiles, { slug: reqSlug, profile: opts.resolved.model })
      : undefined;

  return {
    codexDir,
    profilePath,
    catalogPath,
    activeModelProvider: isOverridableCodexProvider(hints.modelProvider) ? hints.modelProvider : undefined,
    ephemeralCatalog,
  };
}
