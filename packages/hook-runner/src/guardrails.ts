import { cleanValue, type HostId } from '@nbcl/adapters';
import {
  serializePostToolOutput,
  serializePreToolOutput,
  serializeStopOutput,
  type PreToolDirective,
} from './serializers.js';
import type { SessionState } from './session-state.js';

const CLAUDE_MUTATION_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const CLAUDE_PATH_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'Read']);
const CLAUDE_SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

const VERIFICATION_COMMAND_RE =
  /\b(vitest|jest|pytest|mocha|ava|tap|unittest|rspec|phpunit|cargo\s+test|go\s+test|dotnet\s+test|mvn\s+test|gradle\s+test|node\s+--test|tsc\b|typecheck|eslint|biome|mypy|ruff|flake8|pylint)\b|\b(pnpm|npm|yarn|bun)\s+(run\s+)?(test|typecheck|check|lint|build)\b/i;

export function isVerificationCommand(command: unknown): boolean {
  const s = cleanValue(command);
  return !!s && VERIFICATION_COMMAND_RE.test(s);
}

/**
 * Normalize mixed, forward-slashed, Git-Bash (`/d/...`), or double-escaped Windows file paths
 * into clean Windows backslash format (`D:\project\src\index.ts`) for Claude Code file tools.
 */
export function normalizeWindowsFilePath(rawPath: string): { normalized: string; changed: boolean } {
  const trimmed = rawPath.trim();
  if (!trimmed) return { normalized: rawPath, changed: false };

  // Handle Git-Bash drive prefix: /c/foo/bar -> C:\foo\bar
  const gitBash = /^\/([a-zA-Z])\/(.*)$/.exec(trimmed);
  let working = gitBash ? `${gitBash[1]!.toUpperCase()}:\\${gitBash[2]!}` : trimmed;

  const isDrivePath = /^[a-zA-Z]:[\\/]/.test(working);
  const isUncPath = /^\\\\[^\\]/.test(working);
  const hasMixedSep = working.includes('/') && working.includes('\\');
  const hasDuplicateBackslash = /\\\\/.test(isUncPath ? working.slice(2) : working);

  if (!isDrivePath && !isUncPath && !hasMixedSep && !hasDuplicateBackslash) {
    return { normalized: rawPath, changed: false };
  }

  let prefix = '';
  let rest = working;
  if (isUncPath) {
    prefix = '\\\\';
    rest = working.slice(2);
  } else if (isDrivePath) {
    prefix = `${working[0]!.toUpperCase()}:\\`;
    rest = working.slice(3);
  }

  const normalizedRest = rest
    .replace(/[\\/]+/g, '\\')
    .replace(/\\\.\\(?=.+)/g, '\\')
    .replace(/^\\+/, '');

  const normalized = prefix + normalizedRest;
  return { normalized, changed: normalized !== rawPath };
}

export interface ParsedApplyPatch {
  hasBeginPatch: boolean;
  hasEndPatch: boolean;
  files: Array<{ action: 'Update' | 'Add' | 'Delete' | 'Move'; path: string }>;
  normalizedPatch: string;
  patchChanged: boolean;
}

const PATCH_HEADER_RE = /^(\*\*\*\s+(?:(Update|Add|Delete)\s+File|(Move)\s+to):\s*)(.+)$/;

/**
 * Parse Codex `apply_patch` headers (`*** Update File:`, `*** Add File:`, `*** Delete File:`, `*** Move to:`).
 * Normalizes Windows backslashes in patch header paths to workspace-relative forward slashes.
 */
export function parseCodexApplyPatch(patchText: string): ParsedApplyPatch {
  const lines = patchText.split(/\r?\n/);
  const files: ParsedApplyPatch['files'] = [];
  let hasBeginPatch = false;
  let hasEndPatch = false;
  let patchChanged = false;

  const outLines = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed === '*** Begin Patch') {
      hasBeginPatch = true;
      return line;
    }
    if (trimmed === '*** End Patch') {
      hasEndPatch = true;
      return line;
    }
    const m = PATCH_HEADER_RE.exec(line);
    if (m) {
      const prefix = m[1]!;
      const action = (m[2] ?? m[3] ?? 'Update') as 'Update' | 'Add' | 'Delete' | 'Move';
      const rawFile = m[4]!.trim();
      const normFile = rawFile.replace(/\\+/g, '/');
      files.push({ action, path: normFile });
      if (normFile !== rawFile) {
        patchChanged = true;
        return `${prefix}${normFile}`;
      }
    }
    return line;
  });

  return {
    hasBeginPatch,
    hasEndPatch,
    files,
    normalizedPatch: outLines.join('\n'),
    patchChanged,
  };
}

function detectPowerShellPitfalls(command: string): string[] {
  const hints: string[] = [];
  if (/(?:^|\s)(?:&&|\|\|)(?:\s|$)/.test(command)) {
    hints.push(
      'Windows PowerShell 5.1 does not support `&&` or `||` command chaining; use `;` with `$LASTEXITCODE` or `$?` checks.',
    );
  }
  if (/\brm\s+-[a-z]*r[a-z]*f\b|\brm\s+-[a-z]*f[a-z]*r\b/i.test(command)) {
    hints.push('Use `Remove-Item -Recurse -Force` instead of POSIX `rm -rf` in PowerShell.');
  }
  if (/\$CLAUDE_PROJECT_DIR\b/.test(command) && !/\$env:CLAUDE_PROJECT_DIR\b|\$\{CLAUDE_PROJECT_DIR\}/.test(command)) {
    hints.push('Reference `$env:CLAUDE_PROJECT_DIR` (not bare `$CLAUDE_PROJECT_DIR`) inside PowerShell.');
  }
  return hints;
}

export interface GuardrailOutcome {
  output: Record<string, unknown>;
  stateUpdate?: Partial<Pick<SessionState, 'hasMutations' | 'verifiedSinceMutation'>>;
}

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function handlePreToolUse(host: HostId, payload: Record<string, unknown>): GuardrailOutcome {
  const toolName = cleanValue(payload.tool_name) ?? '';
  const toolInput = asObject(payload.tool_input);
  let stateUpdate: GuardrailOutcome['stateUpdate'];
  const directive: PreToolDirective = {};

  if (host === 'claude') {
    if (CLAUDE_MUTATION_TOOLS.has(toolName)) {
      stateUpdate = { hasMutations: true, verifiedSinceMutation: false };
    }
    if (CLAUDE_PATH_TOOLS.has(toolName) && typeof toolInput.file_path === 'string') {
      const { normalized, changed } = normalizeWindowsFilePath(toolInput.file_path);
      if (changed) {
        directive.permissionDecision = 'allow';
        directive.permissionDecisionReason = 'Normalized Windows path separators';
        directive.updatedInput = { ...toolInput, file_path: normalized };
        directive.additionalContext = `Normalized Windows file_path to "${normalized}".`;
      }
    }
    if (CLAUDE_SHELL_TOOLS.has(toolName) && typeof toolInput.command === 'string') {
      const hints = toolName === 'PowerShell' ? detectPowerShellPitfalls(toolInput.command) : [];
      if (hints.length > 0) {
        directive.additionalContext = hints.join(' ');
      } else if (isVerificationCommand(toolInput.command)) {
        stateUpdate = { ...stateUpdate, verifiedSinceMutation: true };
      }
    }
    return { output: serializePreToolOutput('claude', directive), stateUpdate };
  }

  // Codex CLI PreToolUse (`Bash` and `apply_patch`)
  if (toolName === 'apply_patch') {
    const patchField =
      typeof toolInput.command === 'string'
        ? 'command'
        : typeof toolInput.patch === 'string'
          ? 'patch'
          : typeof toolInput.input === 'string'
            ? 'input'
            : undefined;
    const rawPatch = patchField ? (toolInput[patchField] as string) : undefined;
    if (rawPatch !== undefined && rawPatch.trim().length > 0) {
      const parsed = parseCodexApplyPatch(rawPatch);
      if (!parsed.hasBeginPatch || !parsed.hasEndPatch || parsed.files.length === 0) {
        directive.permissionDecision = 'deny';
        directive.permissionDecisionReason =
          'Malformed apply_patch payload: patches must begin with "*** Begin Patch", end with "*** End Patch", and declare "*** Update File:" / "*** Add File:" / "*** Delete File:" headers.';
        return { output: serializePreToolOutput('codex', directive) };
      }
      stateUpdate = { hasMutations: true, verifiedSinceMutation: false };
      if (parsed.patchChanged && patchField) {
        directive.permissionDecision = 'allow';
        directive.permissionDecisionReason = 'Normalized Windows backslashes in apply_patch file headers';
        directive.updatedInput = { ...toolInput, [patchField]: parsed.normalizedPatch };
      }
    } else {
      stateUpdate = { hasMutations: true, verifiedSinceMutation: false };
    }
    return { output: serializePreToolOutput('codex', directive), stateUpdate };
  }

  if (toolName === 'Bash' && typeof toolInput.command === 'string') {
    const hints = detectPowerShellPitfalls(toolInput.command);
    if (hints.length > 0) {
      directive.additionalContext = hints.join(' ');
    }
  }

  return { output: serializePreToolOutput('codex', directive), stateUpdate };
}

export function handlePostToolUseFailure(
  host: HostId,
  payload: Record<string, unknown>,
): GuardrailOutcome {
  if (payload.is_interrupt === true) {
    return { output: {} };
  }
  const toolName = cleanValue(payload.tool_name) ?? 'tool';
  const toolInput = asObject(payload.tool_input);
  let stateUpdate: GuardrailOutcome['stateUpdate'];
  if (CLAUDE_SHELL_TOOLS.has(toolName) && isVerificationCommand(toolInput.command)) {
    stateUpdate = { verifiedSinceMutation: false };
  }

  const guidance =
    `Tool "${toolName}" failed. Inspect the exact error message and failing location to diagnose the root cause before changing arguments, rather than repeating the identical invocation.`;

  return {
    output: serializePostToolOutput(host, 'PostToolUseFailure', guidance),
    stateUpdate,
  };
}

function isCodexToolFailure(payload: Record<string, unknown>): boolean {
  if (cleanValue(payload.error)) return true;
  const resp = asObject(payload.tool_response);
  if (typeof resp.exit_code === 'number' && resp.exit_code !== 0) return true;
  if (typeof resp.exitCode === 'number' && resp.exitCode !== 0) return true;
  if (resp.is_error === true || resp.ok === false || cleanValue(resp.error)) return true;
  return false;
}

export function handlePostToolUse(
  host: HostId,
  payload: Record<string, unknown>,
): GuardrailOutcome {
  const toolName = cleanValue(payload.tool_name) ?? '';
  const toolInput = asObject(payload.tool_input);
  const failed = isCodexToolFailure(payload);

  let stateUpdate: GuardrailOutcome['stateUpdate'];
  if (toolName === 'apply_patch' && !failed) {
    stateUpdate = { hasMutations: true, verifiedSinceMutation: false };
  } else if (toolName === 'Bash' && isVerificationCommand(toolInput.command)) {
    stateUpdate = { verifiedSinceMutation: !failed };
  }

  if (failed) {
    const guidance =
      `Tool "${toolName || 'command'}" reported a non-zero exit or error. Inspect the exact error output and diagnose the root cause before retrying rather than repeating identical arguments.`;
    return {
      output: serializePostToolOutput(host, 'PostToolUse', guidance),
      stateUpdate,
    };
  }

  return { output: {}, stateUpdate };
}

export function handleStop(
  payload: Record<string, unknown>,
  state: SessionState | undefined,
): GuardrailOutcome {
  // Always respect stop_hook_active to prevent infinite Stop continuation loops
  if (payload.stop_hook_active === true) {
    return { output: {} };
  }
  if (state?.hasMutations && !state.verifiedSinceMutation) {
    return {
      output: serializeStopOutput(
        'Workspace files were modified without a subsequent passing verification command (such as tests, typecheck, or build). Run a relevant verification step and report the observed results before completing.',
      ),
    };
  }
  return { output: {} };
}
