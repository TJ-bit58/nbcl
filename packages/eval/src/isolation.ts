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
import { removeHostHooks, resolveClaudeDir } from '@nbcl/adapters';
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

export interface ClaudeGroupBIsolation {
  configDir: string;
  env: NodeJS.ProcessEnv;
  strippedNbclHooks: number;
  excludedNbclRules: string[];
  cleanup(): void;
}

function copySanitizedClaudeSettings(srcFile: string, dstFile: string): number {
  if (!existsSync(srcFile)) return 0;
  try {
    const raw = readFileSync(srcFile, 'utf8').replace(/^\uFEFF/, '');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 0;
    }
    const cleaned = removeHostHooks(parsed as Record<string, unknown>, 'claude');
    writeFileSync(dstFile, JSON.stringify(cleaned.nextDoc, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    return cleaned.removedCount;
  } catch {
    return 0;
  }
}

function copyRulesExcludingNbcl(srcRulesDir: string, dstRulesDir: string, excluded: string[], relPrefix = ''): void {
  if (!existsSync(srcRulesDir) || !statSync(srcRulesDir).isDirectory()) return;
  mkdirSync(dstRulesDir, { recursive: true });
  for (const entry of readdirSync(srcRulesDir, { withFileTypes: true })) {
    const srcPath = join(srcRulesDir, entry.name);
    const dstPath = join(dstRulesDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      copyRulesExcludingNbcl(srcPath, dstPath, excluded, rel);
    } else if (entry.isFile()) {
      if (NBCL_RULE_FILE_RE.test(entry.name)) {
        excluded.push(rel);
        continue;
      }
      copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * Creates a temporary isolated `CLAUDE_CONFIG_DIR` for Group B (zero-pollution baseline):
 * - Never touches the user's real `~/.claude` directory.
 * - Inherits CC Switch connection config (`settings.json#env`) and non-NBCL user settings/auth.
 * - Strips all NBCL hook entries from `settings.json` / `settings.local.json`.
 * - Excludes any residual `rules/nbcl-*.md` files while preserving user rules.
 * - Injects `NBCL_DISABLED=1` as second-layer fuse.
 */
export function createClaudeGroupBIsolation(env: NodeJS.ProcessEnv = process.env): ClaudeGroupBIsolation {
  const sourceDir = resolveClaudeDir(env);
  const tempDir = mkdtempSync(join(tmpdir(), 'nbcl-eval-claude-b-'));
  let strippedNbclHooks = 0;
  const excludedNbclRules: string[] = [];

  try {
    if (existsSync(sourceDir) && statSync(sourceDir).isDirectory()) {
      strippedNbclHooks += copySanitizedClaudeSettings(
        join(sourceDir, 'settings.json'),
        join(tempDir, 'settings.json'),
      );
      strippedNbclHooks += copySanitizedClaudeSettings(
        join(sourceDir, 'settings.local.json'),
        join(tempDir, 'settings.local.json'),
      );

      for (const name of CLAUDE_SAFE_TOP_LEVEL_FILES) {
        const src = join(sourceDir, name);
        if (existsSync(src) && statSync(src).isFile()) {
          copyFileSync(src, join(tempDir, name));
        }
      }

      copyRulesExcludingNbcl(join(sourceDir, 'rules'), join(tempDir, 'rules'), excludedNbclRules);
    }
  } catch (err) {
    safeRemoveDir(tempDir);
    throw err;
  }

  return {
    configDir: tempDir,
    env: {
      ...env,
      NBCL_DISABLED: '1',
      CLAUDE_CONFIG_DIR: tempDir,
    },
    strippedNbclHooks,
    excludedNbclRules,
    cleanup: () => safeRemoveDir(tempDir),
  };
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

/**
 * Builds Group B zero-pollution args and env for Codex CLI:
 * - Injects `NBCL_DISABLED=1`
 * - Disables hooks (`--disable codex_hooks`)
 * - Never passes `-p nbcl` / `--profile nbcl`
 * - Never mutates `~/.codex/`
 */
export function buildCodexGroupBInvocation(
  env: NodeJS.ProcessEnv,
  sandboxDir: string,
  prompt: string,
): { args: string[]; env: NodeJS.ProcessEnv } {
  return {
    args: ['--disable', 'codex_hooks', ...buildCodexHeadlessArgs(sandboxDir, prompt)],
    env: {
      ...env,
      NBCL_DISABLED: '1',
    },
  };
}
