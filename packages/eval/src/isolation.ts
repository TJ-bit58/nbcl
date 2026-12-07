import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  mergeNoProxyEnv,
  readCodexMainConfigHints,
  removeHostHooks,
  resolveClaudeDir,
  resolveCodexDir,
} from '@nbcl/adapters';
import { safeRemoveDir } from './sandbox.js';

const CLAUDE_SAFE_TOP_LEVEL_FILES = [
  '.credentials.json',
  'credentials.json',
  'auth.json',
  'config.json',
  'mcp.json',
  '.mcp.json',
  'CLAUDE.md',
];

const NBCL_RULE_FILE_RE = /^nbcl-.*\.md$/i;

export interface ClaudeIsolationOptions {
  /** Optional loopback base URL override (e.g. Layer 2 Transparent Fault Proxy). */
  anthropicBaseUrl?: string;
}

export interface ClaudeIsolation {
  configDir: string;
  env: NodeJS.ProcessEnv;
  strippedNbclHooks: number;
  excludedNbclRules: string[];
  cleanup(): void;
}

export type ClaudeGroupBIsolationOptions = ClaudeIsolationOptions;
export type ClaudeGroupBIsolation = ClaudeIsolation;

export { mergeNoProxyEnv as mergeLoopbackNoProxy };

function copySanitizedClaudeSettings(
  srcFile: string,
  dstFile: string,
  opts: { stripNbclHooks: boolean; envOverrides?: Record<string, string> },
): number {
  let doc: Record<string, unknown> = {};
  let removedCount = 0;

  if (existsSync(srcFile)) {
    try {
      const raw = readFileSync(srcFile, 'utf8').replace(/^\uFEFF/, '');
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (opts.stripNbclHooks) {
          const cleaned = removeHostHooks(parsed as Record<string, unknown>, 'claude');
          doc = { ...cleaned.nextDoc };
          removedCount = cleaned.removedCount;
        } else {
          doc = { ...(parsed as Record<string, unknown>) };
        }
      }
    } catch {
      if (!opts.envOverrides) return 0;
    }
  } else if (!opts.envOverrides) {
    return 0;
  }

  // Strip user plugins symmetrically in B and C so personal Claude plugins cannot confound token/behavior benchmarks
  delete doc.enabledPlugins;
  delete doc.extraKnownMarketplaces;

  if (opts.envOverrides) {
    const existingEnv =
      doc.env && typeof doc.env === 'object' && !Array.isArray(doc.env)
        ? { ...(doc.env as Record<string, unknown>) }
        : {};
    doc = {
      ...doc,
      env: {
        ...existingEnv,
        ...opts.envOverrides,
      },
    };
  }

  writeFileSync(dstFile, JSON.stringify(doc, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  return removedCount;
}

function copyRulesDir(
  srcRulesDir: string,
  dstRulesDir: string,
  excludeNbcl: boolean,
  excluded: string[],
  relPrefix = '',
): void {
  if (!existsSync(srcRulesDir) || !statSync(srcRulesDir).isDirectory()) return;
  mkdirSync(dstRulesDir, { recursive: true });
  for (const entry of readdirSync(srcRulesDir, { withFileTypes: true })) {
    const srcPath = join(srcRulesDir, entry.name);
    const dstPath = join(dstRulesDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      copyRulesDir(srcPath, dstPath, excludeNbcl, excluded, rel);
    } else if (entry.isFile()) {
      if (excludeNbcl && NBCL_RULE_FILE_RE.test(entry.name)) {
        excluded.push(rel);
        continue;
      }
      copyFileSync(srcPath, dstPath);
    }
  }
}

function createClaudeIsolatedConfigDir(
  env: NodeJS.ProcessEnv,
  opts: {
    prefix: string;
    excludeNbcl: boolean;
    disableNbcl: boolean;
    anthropicBaseUrl?: string;
  },
): ClaudeIsolation {
  const sourceDir = resolveClaudeDir(env);
  const tempDir = mkdtempSync(join(tmpdir(), opts.prefix));
  let strippedNbclHooks = 0;
  const excludedNbclRules: string[] = [];

  const noProxyInfo = opts.anthropicBaseUrl ? mergeNoProxyEnv(env) : null;
  const settingsEnvOverrides = opts.anthropicBaseUrl
    ? {
        ANTHROPIC_BASE_URL: opts.anthropicBaseUrl,
        NO_PROXY: noProxyInfo!.value,
        no_proxy: noProxyInfo!.value,
      }
    : undefined;

  try {
    if (existsSync(sourceDir) && statSync(sourceDir).isDirectory()) {
      strippedNbclHooks += copySanitizedClaudeSettings(
        join(sourceDir, 'settings.json'),
        join(tempDir, 'settings.json'),
        { stripNbclHooks: opts.excludeNbcl, envOverrides: settingsEnvOverrides },
      );
      const localSrc = join(sourceDir, 'settings.local.json');
      if (existsSync(localSrc)) {
        // Also apply env overrides to settings.local.json when present so it cannot override settings.json back to real upstream
        strippedNbclHooks += copySanitizedClaudeSettings(localSrc, join(tempDir, 'settings.local.json'), {
          stripNbclHooks: opts.excludeNbcl,
          envOverrides: settingsEnvOverrides,
        });
      }

      for (const name of CLAUDE_SAFE_TOP_LEVEL_FILES) {
        const src = join(sourceDir, name);
        if (existsSync(src) && statSync(src).isFile()) {
          copyFileSync(src, join(tempDir, name));
        }
      }

      copyRulesDir(join(sourceDir, 'rules'), join(tempDir, 'rules'), opts.excludeNbcl, excludedNbclRules);
    } else if (settingsEnvOverrides) {
      copySanitizedClaudeSettings(join(sourceDir, 'settings.json'), join(tempDir, 'settings.json'), {
        stripNbclHooks: opts.excludeNbcl,
        envOverrides: settingsEnvOverrides,
      });
    }
  } catch (err) {
    safeRemoveDir(tempDir);
    throw err;
  }

  const baseEnv: NodeJS.ProcessEnv = noProxyInfo ? { ...noProxyInfo.env } : { ...env };
  if (opts.disableNbcl) {
    baseEnv.NBCL_DISABLED = '1';
  } else {
    delete baseEnv.NBCL_DISABLED;
  }
  if (opts.anthropicBaseUrl) {
    baseEnv.ANTHROPIC_BASE_URL = opts.anthropicBaseUrl;
  }
  baseEnv.CLAUDE_CONFIG_DIR = tempDir;

  return {
    configDir: tempDir,
    env: baseEnv,
    strippedNbclHooks,
    excludedNbclRules,
    cleanup: () => safeRemoveDir(tempDir),
  };
}

/**
 * Creates a temporary isolated `CLAUDE_CONFIG_DIR` for Group B (zero-pollution baseline):
 * - Never touches the user's real `~/.claude` directory.
 * - Inherits CC Switch connection config (`settings.json#env`) and non-NBCL user settings/auth.
 * - Strips all NBCL hook entries and user plugins from `settings.json` / `settings.local.json`.
 * - Excludes any residual `rules/nbcl-*.md` files while preserving user rules.
 * - Injects `NBCL_DISABLED=1` as second-layer fuse.
 */
export function createClaudeGroupBIsolation(
  env: NodeJS.ProcessEnv = process.env,
  opts: ClaudeIsolationOptions = {},
): ClaudeIsolation {
  return createClaudeIsolatedConfigDir(env, {
    prefix: 'nbcl-eval-claude-b-',
    excludeNbcl: true,
    disableNbcl: true,
    anthropicBaseUrl: opts.anthropicBaseUrl,
  });
}

/**
 * Creates a symmetric temporary `CLAUDE_CONFIG_DIR` for Candidate groups (`C-native` / `C-gateway`):
 * - Matches Group B's clean plugin-free / memory-free baseline so user plugins never confound B/C token deltas.
 * - Preserves NBCL hooks and all connection metadata (`settings.json#env`), ensuring the sole variable vs B is NBCL.
 */
export function createClaudeCandidateIsolation(
  env: NodeJS.ProcessEnv = process.env,
  opts: ClaudeIsolationOptions = {},
): ClaudeIsolation {
  return createClaudeIsolatedConfigDir(env, {
    prefix: 'nbcl-eval-claude-c-',
    excludeNbcl: false,
    disableNbcl: false,
    anthropicBaseUrl: opts.anthropicBaseUrl,
  });
}

export function buildCodexHeadlessArgs(sandboxDir: string, prompt: string): string[] {
  return [
    'exec',
    '--json',
    '-C',
    sandboxDir,
    '-s',
    'workspace-write',
    '--ephemeral',
    prompt,
  ];
}

export interface CodexBaseUrlOverrideOptions {
  openaiBaseUrl?: string;
}

export function buildCodexBaseUrlOverrideArgs(
  env: NodeJS.ProcessEnv,
  openaiBaseUrl: string,
): string[] {
  const args = ['-c', `openai_base_url=${JSON.stringify(openaiBaseUrl)}`];
  const codexDir = resolveCodexDir(env);
  const hints = readCodexMainConfigHints(join(codexDir, 'config.toml'));
  if (hints.modelProvider) {
    args.push('-c', `model_providers.${hints.modelProvider}.base_url=${JSON.stringify(openaiBaseUrl)}`);
  }
  return args;
}

/**
 * Builds Group B zero-pollution args and env for Codex CLI:
 * - Injects `NBCL_DISABLED=1`
 * - Disables hooks (`--disable codex_hooks`)
 * - Never passes `-p nbcl` / `--profile nbcl`
 * - Never mutates `~/.codex/`
 * - Optionally routes directly to a loopback Layer 2 Fault Proxy via `-c` overrides
 */
export function buildCodexGroupBInvocation(
  env: NodeJS.ProcessEnv,
  sandboxDir: string,
  prompt: string,
  opts: CodexBaseUrlOverrideOptions = {},
): { args: string[]; env: NodeJS.ProcessEnv } {
  const overrideArgs = opts.openaiBaseUrl ? buildCodexBaseUrlOverrideArgs(env, opts.openaiBaseUrl) : [];
  const nextEnv = opts.openaiBaseUrl
    ? {
        ...mergeNoProxyEnv(env).env,
        OPENAI_BASE_URL: opts.openaiBaseUrl,
        NBCL_DISABLED: '1',
      }
    : {
        ...env,
        NBCL_DISABLED: '1',
      };

  return {
    args: ['--disable', 'codex_hooks', ...overrideArgs, ...buildCodexHeadlessArgs(sandboxDir, prompt)],
    env: nextEnv,
  };
}
