import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, EXIT_RUNTIME, NbclError, type ModelProfile, type ProfileSet } from '@nbcl/core/runtime';
import {
  atomicWriteBytes,
  atomicWriteJson,
  ensureFirstWriteBackup,
  fileSha256,
  readStrictJsonObject,
  resolveBackupPath,
  resolveCodexDir,
  resolveHomeDir,
  resolveHostConfigPath,
  resolveNbclHome,
  resolveShimPath,
  restoreBackupFile,
  sha256Buffer,
  SHIM_FILENAME,
  type BackupStatus,
  type RestoreStatus,
} from './atomic-fs.js';
import type { HostId } from './decode.js';
import {
  detectHostInstallation,
  resolveNodeExecutable,
  type NodeResolution,
} from './host-env.js';

export type HostSelection = HostId | 'all';

export const CODEX_ADDITIONAL_CONTEXT_LIMIT = 6000;

export interface HookEventSpec {
  event: string;
  matcher?: string;
  additionalContextLimit?: number;
}

export const CLAUDE_HOOK_SPECS: readonly HookEventSpec[] = [
  { event: 'SessionStart' },
  { event: 'PostModelSwitch' },
  { event: 'SubagentStart' },
  { event: 'UserPromptSubmit' },
  { event: 'PreCompact' },
  { event: 'PreToolUse', matcher: 'Bash|PowerShell|Write|Edit' },
  { event: 'PostToolUseFailure' },
  { event: 'Stop' },
];

export const CODEX_HOOK_SPECS: readonly HookEventSpec[] = [
  { event: 'SessionStart', additionalContextLimit: CODEX_ADDITIONAL_CONTEXT_LIMIT },
  { event: 'SubagentStart', additionalContextLimit: CODEX_ADDITIONAL_CONTEXT_LIMIT },
  { event: 'UserPromptSubmit', additionalContextLimit: CODEX_ADDITIONAL_CONTEXT_LIMIT },
  { event: 'PreToolUse', matcher: 'Bash|apply_patch' },
  { event: 'PostToolUse' },
  { event: 'Stop' },
];

const SHIM_ARG_RE = new RegExp(`(?:^|[\\\\/])${SHIM_FILENAME.replace('.', '\\.')}$`, 'i');
const SHIM_CMD_RE = new RegExp(`(?:^|[\\s"'\\\\/])${SHIM_FILENAME.replace('.', '\\.')}(?:$|[\\s"'])`, 'i');

/**
 * Zero-nonstandard-field NBCL hook identification:
 * Recognizes NBCL-managed handlers strictly by the fixed `nbcl-hook.mjs` shim path signature.
 */
export function isNbclHookHandler(handler: unknown): boolean {
  if (!handler || typeof handler !== 'object' || Array.isArray(handler)) return false;
  const h = handler as Record<string, unknown>;
  if (h.type !== 'command') return false;
  if (Array.isArray(h.args) && h.args.some((a) => typeof a === 'string' && SHIM_ARG_RE.test(a))) {
    return true;
  }
  if (typeof h.command === 'string' && SHIM_CMD_RE.test(h.command)) {
    return true;
  }
  if (typeof h.commandWindows === 'string' && SHIM_CMD_RE.test(h.commandWindows)) {
    return true;
  }
  return false;
}

function shellQuotePosix(value: string): string {
  if (/^[A-Za-z0-9._:/-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function quotePowerShellArg(value: string): string {
  return `"${value.replace(/`/g, '``').replace(/"/g, '`"').replace(/\$/g, '`$')}"`;
}

function formatWindowsCommandPrefix(nodeCmd: string): string {
  const winNode = toWindowsPath(nodeCmd);
  if (winNode === 'node' || /^[A-Za-z0-9._:\\-]+$/.test(winNode)) {
    return winNode;
  }
  // PowerShell requires the call operator `&` to invoke a quoted executable path (e.g. C:\Program Files\...)
  return `& ${quotePowerShellArg(winNode)}`;
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function toWindowsPath(p: string): string {
  return p.replace(/\//g, '\\');
}

function buildClaudeHandler(nodeCmd: string, shimPath: string, event: string): Record<string, unknown> {
  return {
    type: 'command',
    command: nodeCmd,
    args: [shimPath, '--host', 'claude', '--event', event],
  };
}

function buildCodexHandler(
  nodeCmd: string,
  shimPath: string,
  spec: HookEventSpec,
): Record<string, unknown> {
  const posixNode = nodeCmd === 'node' ? 'node' : shellQuotePosix(toPosixPath(nodeCmd));
  const posixShim = shellQuotePosix(toPosixPath(shimPath));
  const winPrefix = formatWindowsCommandPrefix(nodeCmd);
  const winShim = quotePowerShellArg(toWindowsPath(shimPath));

  const handler: Record<string, unknown> = {
    type: 'command',
    command: `${posixNode} ${posixShim} --host codex --event ${spec.event}`,
    commandWindows: `${winPrefix} ${winShim} --host codex --event ${spec.event}`,
  };
  if (spec.additionalContextLimit !== undefined) {
    handler.additionalContextLimit = spec.additionalContextLimit;
  }
  return handler;
}

function buildMatcherGroup(matcher: string | undefined, handler: Record<string, unknown>): Record<string, unknown> {
  return matcher ? { matcher, hooks: [handler] } : { hooks: [handler] };
}

function stableEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Validates that an existing `hooks` field (if present) is a plain JSON object
 * and every event entry is an array, aborting safely on malformed host configs.
 */
function assertValidHooksContainer(doc: Record<string, unknown>, filePath?: string): Record<string, unknown> {
  const raw = doc.hooks;
  if (raw === undefined) return {};
  const loc = filePath ? ` in ${filePath}` : '';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new NbclError(
      `Aborting safely: existing "hooks" field${loc} must be a JSON object. Original file was left untouched.`,
      EXIT_RUNTIME,
    );
  }
  const hooks = raw as Record<string, unknown>;
  for (const [ev, val] of Object.entries(hooks)) {
    if (!Array.isArray(val)) {
      throw new NbclError(
        `Aborting safely: existing "hooks.${ev}" field${loc} must be a JSON array. Original file was left untouched.`,
        EXIT_RUNTIME,
      );
    }
  }
  return hooks;
}

/**
 * Idempotently merges NBCL hook groups into a host config object's `hooks` map.
 * Preserves all non-NBCL top-level keys, non-NBCL events, non-NBCL matcher groups, and non-NBCL handlers.
 * Injects zero non-standard JSON keys.
 */
export function mergeHostHooks(
  existingDoc: Record<string, unknown>,
  host: HostId,
  nodeCmd: string,
  shimPath: string,
  filePath?: string,
): { nextDoc: Record<string, unknown>; changed: boolean; eventsConfigured: string[] } {
  const specs = host === 'claude' ? CLAUDE_HOOK_SPECS : CODEX_HOOK_SPECS;
  const existingHooks = { ...assertValidHooksContainer(existingDoc, filePath) };

  const nextHooks: Record<string, unknown> = { ...existingHooks };
  const eventsConfigured: string[] = [];

  for (const spec of specs) {
    const handler =
      host === 'claude'
        ? buildClaudeHandler(nodeCmd, shimPath, spec.event)
        : buildCodexHandler(nodeCmd, shimPath, spec);
    const desiredGroup = buildMatcherGroup(spec.matcher, handler);

    const prevList = Array.isArray(existingHooks[spec.event])
      ? (existingHooks[spec.event] as unknown[])
      : [];

    // Strip any prior NBCL handlers while keeping every user handler and group intact
    const cleanedGroups: unknown[] = [];
    for (const item of prevList) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        cleanedGroups.push(item);
        continue;
      }
      const group = item as Record<string, unknown>;
      if (!Array.isArray(group.hooks)) {
        cleanedGroups.push(item);
        continue;
      }
      const keptHandlers = group.hooks.filter((h) => !isNbclHookHandler(h));
      if (keptHandlers.length > 0) {
        cleanedGroups.push({ ...group, hooks: keptHandlers });
      }
    }

    cleanedGroups.push(desiredGroup);
    nextHooks[spec.event] = cleanedGroups;
    eventsConfigured.push(spec.event);
  }

  const nextDoc: Record<string, unknown> = {
    ...existingDoc,
    hooks: nextHooks,
  };

  return {
    nextDoc,
    changed: !stableEqual(existingDoc, nextDoc),
    eventsConfigured,
  };
}

function tomlBasicString(value: string): string {
  return (
    '"' +
    value
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t') +
    '"'
  );
}

const CODEX_BASE_INSTRUCTIONS =
  'You are a software engineering coding agent running in Codex CLI. Inspect files before editing, use standard JSON function tool calls, follow workspace boundaries, and run relevant verification commands before reporting completion.';

export const CODEX_DEVELOPER_INSTRUCTIONS = [
  'NBCL compatibility addendum for Codex CLI (non-replacing):',
  '1. Read relevant source files before modifying them.',
  '2. Use valid apply_patch headers (*** Begin Patch / *** Update File: / *** End Patch) with forward-slash relative paths.',
  '3. On Windows PowerShell 5.1, use `;` with `$LASTEXITCODE` checks instead of `&&` or POSIX shell flags.',
  '4. Run relevant tests, typechecks, or builds after code changes and report only directly observed command output.',
].join('\n');

export const CODEX_NBCL_PROFILE_NAME = 'nbcl';
export const CODEX_NBCL_PROFILE_FILENAME = `${CODEX_NBCL_PROFILE_NAME}.config.toml`;
export const CODEX_NBCL_CATALOG_FILENAME = 'nbcl-model-catalog.json';

function createCodexCatalogEntry(
  slug: string,
  profile?: Pick<ModelProfile, 'family' | 'capabilities' | 'context_window' | 'notes'>,
): Record<string, unknown> {
  const supportsReasoning =
    profile?.capabilities.thinking === 'supported' || profile?.capabilities.reasoning_replay === 'supported';
  return {
    slug,
    display_name: `${slug} (NBCL)`,
    description:
      profile?.notes ??
      (profile
        ? `NBCL compatibility catalog entry for ${profile.family} model "${slug}".`
        : `NBCL compatibility catalog entry for model "${slug}".`),
    base_instructions: CODEX_BASE_INSTRUCTIONS,
    context_window: profile?.context_window ?? 128000,
    shell_type: 'shell_command',
    apply_patch_tool_type: 'function',
    supports_reasoning_summaries: supportsReasoning,
    support_verbosity: false,
    upgrade: null,
    input_modalities: ['text'],
  };
}

export function buildCodexModelCatalog(
  profiles?: ProfileSet,
  extra?: { slug: string; profile?: ModelProfile },
): Record<string, unknown> {
  const seen = new Set<string>();
  const models: Array<Record<string, unknown>> = [];

  const profileList: Array<Pick<ModelProfile, 'id' | 'family' | 'aliases' | 'capabilities' | 'context_window' | 'notes'>> =
    profiles
      ? [...profiles.models.values()].filter((m) => m.id !== 'generic-external')
      : [
          {
            id: 'deepseek',
            family: 'deepseek',
            aliases: ['deepseek-flash', 'deepseek-v4.1-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'],
            capabilities: { thinking: 'supported' },
            context_window: 128000,
            notes: 'DeepSeek external model family',
          },
          {
            id: 'glm',
            family: 'glm',
            aliases: ['glm-5.4', 'glm-5'],
            capabilities: { thinking: 'supported' },
            context_window: 128000,
            notes: 'GLM external model family',
          },
          {
            id: 'kimi',
            family: 'kimi',
            aliases: ['kimi-k3.1-pro', 'kimi-k2.5'],
            capabilities: { thinking: 'supported' },
            context_window: 128000,
            notes: 'Kimi external model family',
          },
        ];

  for (const m of profileList) {
    for (const slug of [m.id, ...m.aliases]) {
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      models.push(createCodexCatalogEntry(slug, m));
    }
  }

  if (extra?.slug && !seen.has(extra.slug)) {
    seen.add(extra.slug);
    models.push(createCodexCatalogEntry(extra.slug, extra.profile));
  }

  return { models };
}

export function buildCodexProfileToml(catalogPath: string, developerInstructions?: string): string {
  return [
    '# Managed by NBCL (Native Behavior Compatibility Layer) - Codex Profile V2',
    '# Loaded on demand via: codex --profile nbcl (or nbcl run codex)',
    '# Orthogonal to ~/.codex/config.toml and CC Switch managed files.',
    `model_catalog_json = ${tomlBasicString(catalogPath)}`,
    `developer_instructions = ${tomlBasicString(developerInstructions ?? CODEX_DEVELOPER_INSTRUCTIONS)}`,
    '',
  ].join('\n');
}

export interface FileChangePreview {
  path: string;
  action: 'create' | 'update' | 'unchanged' | 'delete' | 'restore';
  summary: string;
  preview?: string;
}

export interface HostInstallResult {
  host: HostId;
  status: 'installed' | 'updated' | 'unchanged' | 'skipped';
  reason?: string;
  configPath: string;
  backupPath?: string;
  backupStatus?: BackupStatus;
  events: string[];
  changes: FileChangePreview[];
  postInstallNotices: string[];
}

export interface InstallOptions {
  host: HostSelection;
  nodePath?: string;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  bundleSourcePath: string;
  profiles?: ProfileSet;
}

export interface InstallReport {
  dryRun: boolean;
  nbclHome: string;
  shimPath: string;
  shimAction: 'create' | 'update' | 'unchanged';
  node: NodeResolution;
  hosts: HostInstallResult[];
}

/**
 * Installs NBCL fixed shim and orthogonal host hooks for Claude Code and/or Codex CLI.
 * Guarantees zero file writes when dryRun=true, atomic writes, first-write backups,
 * and immediate safe abort on invalid existing host JSON.
 */
export function installHosts(opts: InstallOptions): InstallReport {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? resolveHomeDir(env);
  const nbclHome = resolveNbclHome(env, homeDir);
  const shimPath = resolveShimPath(nbclHome);
  const dryRun = opts.dryRun === true;
  const node = resolveNodeExecutable(env, opts.nodePath);

  if (!existsSync(opts.bundleSourcePath)) {
    throw new NbclError(
      `Hook Runner bundle not found at ${opts.bundleSourcePath}. Run "pnpm -r build" first.`,
      EXIT_RUNTIME,
    );
  }
  const bundleBytes = readFileSync(opts.bundleSourcePath);
  const bundleHash = sha256Buffer(bundleBytes);
  const existingShimHash = fileSha256(shimPath);
  const shimAction: 'create' | 'update' | 'unchanged' = !existingShimHash
    ? 'create'
    : existingShimHash === bundleHash
      ? 'unchanged'
      : 'update';

  const candidates: HostId[] = opts.host === 'all' ? ['claude', 'codex'] : [opts.host];
  const explicitSingle = opts.host !== 'all';

  // Phase 1: Validate all target host files BEFORE writing anything (fail-fast on corrupt JSON)
  interface PlannedHost {
    host: HostId;
    skip?: string;
    configPath: string;
    backupPath: string;
    existingExists: boolean;
    existingRawBytes?: Buffer;
    nextDoc?: Record<string, unknown>;
    hooksChanged: boolean;
    events: string[];
    codexExtras?: {
      profilePath: string;
      profileContent: string;
      profileAction: 'create' | 'update' | 'unchanged';
      catalogPath: string;
      catalogData: Record<string, unknown>;
      catalogAction: 'create' | 'update' | 'unchanged';
    };
  }

  const planned: PlannedHost[] = [];
  for (const host of candidates) {
    const info = detectHostInstallation(host, env, homeDir);
    const configPath = resolveHostConfigPath(host, env, homeDir);
    const backupPath = resolveBackupPath(nbclHome, host);

    if (!explicitSingle && !info.detected) {
      planned.push({
        host,
        skip: `Host "${host}" not detected on this machine (skipped). Use "--host ${host}" to force installation.`,
        configPath,
        backupPath,
        existingExists: false,
        hooksChanged: false,
        events: [],
      });
      continue;
    }

    // Strict JSON parse aborts before ANY disk write if existing file is corrupted
    const strict = readStrictJsonObject(configPath);
    const merged = mergeHostHooks(strict.data, host, node.command, shimPath, configPath);

    let codexExtras: PlannedHost['codexExtras'];
    if (host === 'codex') {
      const codexDir = resolveCodexDir(env, homeDir);
      const profilePath = join(codexDir, CODEX_NBCL_PROFILE_FILENAME);
      const catalogPath = join(codexDir, CODEX_NBCL_CATALOG_FILENAME);
      const catalogData = buildCodexModelCatalog(opts.profiles);
      const catalogSerialized = JSON.stringify(catalogData, null, 2) + '\n';
      const profileContent = buildCodexProfileToml(catalogPath);

      const existingProfile = existsSync(profilePath) ? readFileSync(profilePath, 'utf8') : undefined;
      const existingCatalog = existsSync(catalogPath) ? readFileSync(catalogPath, 'utf8') : undefined;

      codexExtras = {
        profilePath,
        profileContent,
        profileAction:
          existingProfile === undefined ? 'create' : existingProfile === profileContent ? 'unchanged' : 'update',
        catalogPath,
        catalogData,
        catalogAction:
          existingCatalog === undefined ? 'create' : existingCatalog === catalogSerialized ? 'unchanged' : 'update',
      };
    }

    planned.push({
      host,
      configPath,
      backupPath,
      existingExists: strict.exists,
      existingRawBytes: strict.rawBytes,
      nextDoc: merged.nextDoc,
      hooksChanged: merged.changed,
      events: merged.eventsConfigured,
      codexExtras,
    });
  }

  const anyActiveHost = planned.some((p) => !p.skip);

  // Phase 2: Deploy shim (unless dryRun or no active host)
  if (!dryRun && anyActiveHost && shimAction !== 'unchanged') {
    atomicWriteBytes(shimPath, bundleBytes);
  }

  // Phase 3: Apply host config changes atomically
  const hostResults: HostInstallResult[] = [];
  for (const p of planned) {
    if (p.skip) {
      hostResults.push({
        host: p.host,
        status: 'skipped',
        reason: p.skip,
        configPath: p.configPath,
        events: [],
        changes: [],
        postInstallNotices: [],
      });
      continue;
    }

    const changes: FileChangePreview[] = [];
    const postInstallNotices: string[] = [];

    let backupStatus: BackupStatus | undefined;
    if (p.hooksChanged) {
      backupStatus = ensureFirstWriteBackup(p.configPath, p.backupPath, dryRun, p.existingRawBytes);
      const action = p.existingExists ? 'update' : 'create';
      const hooksPreview =
        dryRun && p.nextDoc
          ? JSON.stringify({ hooks: p.nextDoc.hooks }, null, 2)
          : undefined;
      changes.push({
        path: p.configPath,
        action,
        summary: `${action === 'create' ? 'Create' : 'Incrementally update'} hooks (${p.events.join(', ')})`,
        preview: hooksPreview,
      });
      if (!dryRun && p.nextDoc) {
        atomicWriteJson(p.configPath, p.nextDoc);
      }
    } else {
      changes.push({
        path: p.configPath,
        action: 'unchanged',
        summary: `Hooks already up to date (${p.events.join(', ')})`,
      });
    }

    let codexExtraChanged = false;
    if (p.codexExtras) {
      const { catalogPath, catalogData, catalogAction, profilePath, profileContent, profileAction } = p.codexExtras;
      if (catalogAction !== 'unchanged') {
        codexExtraChanged = true;
        if (!dryRun) atomicWriteJson(catalogPath, catalogData);
      }
      changes.push({
        path: catalogPath,
        action: catalogAction,
        summary:
          catalogAction === 'unchanged'
            ? 'External Codex model catalog already up to date'
            : `${catalogAction === 'create' ? 'Generate' : 'Update'} external Codex model_catalog_json`,
      });

      if (profileAction !== 'unchanged') {
        codexExtraChanged = true;
        if (!dryRun) atomicWriteBytes(profilePath, Buffer.from(profileContent, 'utf8'));
      }
      changes.push({
        path: profilePath,
        action: profileAction,
        summary:
          profileAction === 'unchanged'
            ? 'Codex Profile V2 nbcl.config.toml already up to date'
            : `${profileAction === 'create' ? 'Generate' : 'Update'} isolated Codex Profile V2 (nbcl.config.toml)`,
        preview: dryRun && profileAction !== 'unchanged' ? profileContent : undefined,
      });

      postInstallNotices.push(
        'Codex CLI requires hash-based trust approval for non-managed hooks: run `/hooks` inside Codex CLI once to trust the installed NBCL hooks.',
      );
    }

    const anyChanged = p.hooksChanged || codexExtraChanged;
    const status: HostInstallResult['status'] = !anyChanged
      ? 'unchanged'
      : p.existingExists
        ? 'updated'
        : 'installed';

    hostResults.push({
      host: p.host,
      status,
      configPath: p.configPath,
      backupPath: backupStatus && backupStatus !== 'skipped-no-source' ? p.backupPath : undefined,
      backupStatus,
      events: p.events,
      changes,
      postInstallNotices,
    });
  }

  return {
    dryRun,
    nbclHome,
    shimPath,
    shimAction: anyActiveHost ? shimAction : 'unchanged',
    node,
    hosts: hostResults,
  };
}

/**
 * Surgically removes all NBCL hook handlers (identified solely by shim path) while preserving
 * every user hook, matcher group, and non-hook top-level key.
 */
export function removeHostHooks(
  existingDoc: Record<string, unknown>,
  host: HostId,
): { nextDoc: Record<string, unknown>; changed: boolean; removedCount: number } {
  const existingHooksRaw = existingDoc.hooks;
  if (!existingHooksRaw || typeof existingHooksRaw !== 'object' || Array.isArray(existingHooksRaw)) {
    return { nextDoc: existingDoc, changed: false, removedCount: 0 };
  }

  const existingHooks = existingHooksRaw as Record<string, unknown>;
  const nextHooks: Record<string, unknown> = {};
  let removedCount = 0;

  for (const [eventName, rawGroups] of Object.entries(existingHooks)) {
    if (!Array.isArray(rawGroups)) {
      nextHooks[eventName] = rawGroups;
      continue;
    }
    const keptGroups: unknown[] = [];
    let removedInEvent = 0;
    for (const item of rawGroups) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        keptGroups.push(item);
        continue;
      }
      const group = item as Record<string, unknown>;
      if (!Array.isArray(group.hooks)) {
        keptGroups.push(item);
        continue;
      }
      const beforeLen = group.hooks.length;
      const keptHandlers = group.hooks.filter((h) => !isNbclHookHandler(h));
      const diff = beforeLen - keptHandlers.length;
      removedInEvent += diff;
      removedCount += diff;
      if (keptHandlers.length > 0) {
        keptGroups.push(diff > 0 ? { ...group, hooks: keptHandlers } : group);
      } else if (diff === 0) {
        // Preserve untouched empty user group if we didn't remove anything from it
        keptGroups.push(group);
      }
    }

    if (keptGroups.length > 0 || removedInEvent === 0) {
      nextHooks[eventName] = keptGroups;
    }
  }

  let nextDoc: Record<string, unknown>;
  if (host === 'claude' && Object.keys(nextHooks).length === 0) {
    nextDoc = { ...existingDoc };
    delete nextDoc.hooks;
  } else {
    nextDoc = { ...existingDoc, hooks: nextHooks };
  }

  return {
    nextDoc,
    changed: !stableEqual(existingDoc, nextDoc),
    removedCount,
  };
}

function hasNbclHooksInFile(filePath: string): boolean {
  try {
    if (!existsSync(filePath)) return false;
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const hooks = (parsed as Record<string, unknown>).hooks;
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false;
    for (const groups of Object.values(hooks as Record<string, unknown>)) {
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        if (g && typeof g === 'object' && Array.isArray((g as Record<string, unknown>).hooks)) {
          if (((g as Record<string, unknown>).hooks as unknown[]).some(isNbclHookHandler)) {
            return true;
          }
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

export interface HostUninstallResult {
  host: HostId;
  status: 'uninstalled' | 'restored' | 'unchanged';
  configPath: string;
  restoreStatus?: RestoreStatus;
  removedHooks: number;
  changes: FileChangePreview[];
}

export interface UninstallOptions {
  host: HostSelection;
  restoreBackup?: boolean;
  purge?: boolean;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface UninstallReport {
  dryRun: boolean;
  restoreBackup: boolean;
  purge: boolean;
  nbclHome: string;
  shimPath: string;
  shimRemoved: boolean;
  purgedNbclHome: boolean;
  hosts: HostUninstallResult[];
}

/**
 * Uninstalls NBCL hooks from Claude Code and/or Codex CLI.
 * - Default: surgical removal preserving user hooks and ~/.nbcl/capabilities.local.yaml.
 * - --restore-backup: byte-exact full-file restore from ~/.nbcl/backups/.
 * - --purge: additionally deletes all local data under ~/.nbcl/.
 * - --dry-run: exact preview with zero writes or deletions.
 */
export function uninstallHosts(opts: UninstallOptions): UninstallReport {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? resolveHomeDir(env);
  const nbclHome = resolveNbclHome(env, homeDir);
  const shimPath = resolveShimPath(nbclHome);
  const dryRun = opts.dryRun === true;
  const restoreBackup = opts.restoreBackup === true;
  const purge = opts.purge === true;

  const targets: HostId[] = opts.host === 'all' ? ['claude', 'codex'] : [opts.host];
  const otherHosts = (['claude', 'codex'] as HostId[]).filter((h) => !targets.includes(h));
  const otherHostsWithHooks = otherHosts.filter((h) =>
    hasNbclHooksInFile(resolveHostConfigPath(h, env, homeDir)),
  );
  if (purge && otherHostsWithHooks.length > 0) {
    throw new ConfigError(
      `Cannot --purge ${nbclHome} while host "${otherHostsWithHooks.join(', ')}" still has NBCL hooks registered. Run "nbcl uninstall --purge" (default --host all) instead.`,
    );
  }

  interface PlannedUninstall {
    host: HostId;
    configPath: string;
    backupPath: string;
    backupExists: boolean;
    configExists: boolean;
    nextDoc?: Record<string, unknown>;
    hooksChanged: boolean;
    removedCount: number;
    codexFilesToDelete: string[];
  }

  // Phase 1: Validate all targeted shared JSON files before modifying anything
  const planned: PlannedUninstall[] = [];
  for (const host of targets) {
    const configPath = resolveHostConfigPath(host, env, homeDir);
    const backupPath = resolveBackupPath(nbclHome, host);
    const backupExists = existsSync(backupPath);
    const configExists = existsSync(configPath);

    const codexFilesToDelete: string[] = [];
    if (host === 'codex') {
      const codexDir = resolveCodexDir(env, homeDir);
      for (const name of [CODEX_NBCL_PROFILE_FILENAME, CODEX_NBCL_CATALOG_FILENAME]) {
        const p = join(codexDir, name);
        if (existsSync(p)) codexFilesToDelete.push(p);
      }
    }

    if (restoreBackup && backupExists) {
      planned.push({
        host,
        configPath,
        backupPath,
        backupExists,
        configExists,
        hooksChanged: true,
        removedCount: 0,
        codexFilesToDelete,
      });
      continue;
    }

    if (configExists) {
      const strict = readStrictJsonObject(configPath);
      const removed = removeHostHooks(strict.data, host);
      planned.push({
        host,
        configPath,
        backupPath,
        backupExists,
        configExists,
        nextDoc: removed.nextDoc,
        hooksChanged: removed.changed,
        removedCount: removed.removedCount,
        codexFilesToDelete,
      });
    } else {
      planned.push({
        host,
        configPath,
        backupPath,
        backupExists,
        configExists,
        hooksChanged: false,
        removedCount: 0,
        codexFilesToDelete,
      });
    }
  }

  // Phase 2: Execute per-host uninstall / restore
  const hostResults: HostUninstallResult[] = [];
  for (const p of planned) {
    const changes: FileChangePreview[] = [];
    let restoreStatus: RestoreStatus | undefined;
    let status: HostUninstallResult['status'] = 'unchanged';

    if (restoreBackup) {
      if (p.backupExists) {
        restoreStatus = restoreBackupFile(p.backupPath, p.configPath, dryRun);
        status = 'restored';
        changes.push({
          path: p.configPath,
          action: 'restore',
          summary: `Restore original bytes from ${p.backupPath}`,
        });
      } else {
        restoreStatus = 'missing-backup';
        if (p.hooksChanged && p.nextDoc) {
          if (!dryRun) atomicWriteJson(p.configPath, p.nextDoc);
          status = 'uninstalled';
          changes.push({
            path: p.configPath,
            action: 'update',
            summary: `No backup found; surgically removed ${p.removedCount} NBCL hook(s)`,
          });
        } else {
          changes.push({
            path: p.configPath,
            action: 'unchanged',
            summary: 'No backup found in ~/.nbcl/backups/; no NBCL hooks present',
          });
        }
      }
    } else if (p.hooksChanged && p.nextDoc) {
      if (!dryRun) atomicWriteJson(p.configPath, p.nextDoc);
      status = 'uninstalled';
      changes.push({
        path: p.configPath,
        action: 'update',
        summary: `Surgically removed ${p.removedCount} NBCL hook(s); preserved user config`,
      });
    } else {
      changes.push({
        path: p.configPath,
        action: 'unchanged',
        summary: p.configExists ? 'No NBCL hooks found' : 'Host config file not present',
      });
    }

    for (const extraPath of p.codexFilesToDelete) {
      if (!dryRun) rmSync(extraPath, { force: true });
      if (status === 'unchanged') status = 'uninstalled';
      changes.push({
        path: extraPath,
        action: 'delete',
        summary: 'Remove NBCL-owned Codex Profile V2 / catalog file',
      });
    }

    hostResults.push({
      host: p.host,
      status,
      configPath: p.configPath,
      restoreStatus,
      removedHooks: p.removedCount,
      changes,
    });
  }

  // Phase 3: Remove shim if no remaining host uses it, and optionally purge ~/.nbcl
  let shimRemoved = false;
  let purgedNbclHome = false;

  if (purge) {
    if (existsSync(nbclHome)) {
      purgedNbclHome = true;
      shimRemoved = existsSync(shimPath);
      if (!dryRun) rmSync(nbclHome, { recursive: true, force: true });
    }
  } else {
    if (otherHostsWithHooks.length === 0 && existsSync(shimPath)) {
      shimRemoved = true;
      if (!dryRun) rmSync(shimPath, { force: true });
    }
  }

  return {
    dryRun,
    restoreBackup,
    purge,
    nbclHome,
    shimPath,
    shimRemoved,
    purgedNbclHome,
    hosts: hostResults,
  };
}
