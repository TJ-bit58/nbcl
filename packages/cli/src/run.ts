import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CODEX_NBCL_PROFILE_NAME,
  ensureCodexNbclProfile,
  findExecutableOnPath,
  readClaudeSettingsNoProxy,
  resolveNbclHome,
  type HostId,
} from '@nbcl/adapters';
import {
  ConfigError,
  EXIT_OK,
  EXIT_RUNTIME,
  loadProfiles,
  NbclError,
  resolveProfiles,
  type ModelProfile,
} from '@nbcl/core';
import { createThinGateway, resolveGatewayUpstream } from '@nbcl/gateway';

export const RUN_HELP = `Usage: nbcl run <claude|codex> [--gateway | --no-gateway] [--task <name>] [--strict-budget] [-- <host-args...>]

Launch Claude Code or Codex CLI with an ephemeral process-level NBCL Thin Gateway
bound to 127.0.0.1:0, chaining to a running CC Switch :15721 or the host's direct
upstream without modifying ~/.claude/settings.json or ~/.codex/config.toml.

Options:
  --gateway               Start an ephemeral 127.0.0.1:0 Thin Gateway (default)
  --no-gateway            Launch host directly without starting a local gateway
  --task <name>           Pass Task Profile intent to Hook Runner (via NBCL_TASK)
  --strict-budget         Enable deterministic budget trimming (via NBCL_STRICT_BUDGET=1)
  -h, --help              Show this help

Arguments after "--" (or unambiguous trailing host arguments) are forwarded verbatim
to the host executable. The host's exit code and standard I/O are passed through as-is.
`;

export interface ParsedRunArgs {
  help: boolean;
  host?: HostId;
  gateway: boolean;
  task?: string;
  strictBudget: boolean;
  hostArgs: string[];
}

export interface RunLaunchContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  writeStdout: (text: string) => void;
}

export function parseRunArgs(argv: string[]): ParsedRunArgs {
  let host: HostId | undefined;
  let gatewayFlag: boolean | undefined;
  let task: string | undefined;
  let strictBudget = false;
  let help = false;
  const hostArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      hostArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--show-secrets') {
      throw new ConfigError('Option "--show-secrets" is not supported (zero-secret redaction policy).');
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
      return { help, host, gateway: gatewayFlag ?? true, task, strictBudget, hostArgs };
    }
    if (arg === '--gateway') {
      if (gatewayFlag === false) {
        throw new ConfigError('Cannot combine --gateway and --no-gateway.');
      }
      gatewayFlag = true;
      continue;
    }
    if (arg === '--no-gateway') {
      if (gatewayFlag === true) {
        throw new ConfigError('Cannot combine --gateway and --no-gateway.');
      }
      gatewayFlag = false;
      continue;
    }
    if (arg === '--strict-budget') {
      strictBudget = true;
      continue;
    }
    if (arg === '--task') {
      const next = argv[i + 1];
      if (!next || next === '--' || next.startsWith('-')) {
        throw new ConfigError('Option "--task" requires a value.\nRun "nbcl run --help" for usage.');
      }
      task = next;
      i++;
      continue;
    }
    if (arg.startsWith('--task=')) {
      const val = arg.slice('--task='.length).trim();
      if (!val) {
        throw new ConfigError('Option "--task" requires a non-empty value.\nRun "nbcl run --help" for usage.');
      }
      task = val;
      continue;
    }

    if (!host) {
      if (arg.startsWith('-')) {
        throw new ConfigError(`Unknown option "${arg}".\nRun "nbcl run --help" for usage.`);
      }
      if (arg !== 'claude' && arg !== 'codex') {
        throw new ConfigError(`Invalid host "${arg}". Expected one of: claude, codex.`);
      }
      host = arg;
      continue;
    }

    // Host has already been selected: treat unambiguous trailing tokens as host arguments.
    hostArgs.push(...argv.slice(i));
    break;
  }

  if (!host) {
    throw new ConfigError(`Missing target host (claude or codex).\n\n${RUN_HELP}`);
  }

  return {
    help: false,
    host,
    gateway: gatewayFlag ?? true,
    task,
    strictBudget,
    hostArgs,
  };
}

/**
 * Safely merges `127.0.0.1` and `localhost` into both `NO_PROXY` and `no_proxy`
 * while preserving all existing user entries without case-insensitive duplicates.
 */
export function mergeNoProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraExisting: readonly (string | undefined)[] = [],
): { env: NodeJS.ProcessEnv; value: string } {
  const seen = new Set<string>();
  const items: string[] = [];

  const addRaw = (raw: string | undefined): void => {
    if (!raw) return;
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      items.push(trimmed);
    }
  };

  // Preserve canonical order: NO_PROXY first, then no_proxy, then any mixed-case variants
  addRaw(baseEnv.NO_PROXY);
  addRaw(baseEnv.no_proxy);
  for (const [k, v] of Object.entries(baseEnv)) {
    if (/^no_proxy$/i.test(k) && k !== 'NO_PROXY' && k !== 'no_proxy') {
      addRaw(v);
    }
  }
  for (const extra of extraExisting) {
    addRaw(extra);
  }

  for (const required of ['127.0.0.1', 'localhost']) {
    if (!seen.has(required)) {
      seen.add(required);
      items.push(required);
    }
  }

  const merged = items.join(',');
  const nextEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (/^no_proxy$/i.test(k)) continue;
    nextEnv[k] = v;
  }
  nextEnv.NO_PROXY = merged;
  nextEnv.no_proxy = merged;
  return { env: nextEnv, value: merged };
}

function quoteCmdArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGTERM') return 143;
  if (signal === 'SIGHUP') return 129;
  return EXIT_RUNTIME;
}

export async function spawnHostProcess(opts: {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onCleanup?: () => Promise<void> | void;
}): Promise<number> {
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(opts.binaryPath);
  let child: ChildProcess;

  if (isWinCmd) {
    const comspec =
      opts.env.ComSpec ||
      opts.env.COMSPEC ||
      process.env.ComSpec ||
      join(opts.env.SystemRoot || process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    const quotedArgs = opts.args.map(quoteCmdArg).join(' ');
    const cmdLine = quotedArgs ? `""${opts.binaryPath}" ${quotedArgs}"` : `""${opts.binaryPath}""`;
    child = spawn(comspec, ['/d', '/s', '/c', cmdLine], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: 'inherit',
      windowsVerbatimArguments: true,
    });
  } else {
    child = spawn(opts.binaryPath, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: 'inherit',
    });
  }

  let cleanupRan = false;
  const runCleanup = async (): Promise<void> => {
    if (cleanupRan) return;
    cleanupRan = true;
    await opts.onCleanup?.();
  };

  let receivedSignal: NodeJS.Signals | null = null;
  let forceKilledSignal: NodeJS.Signals | null = null;
  let sigintCount = 0;
  const forwardSignal = (sig: NodeJS.Signals): void => {
    receivedSignal = sig;
    if (sig === 'SIGINT') sigintCount++;
    try {
      if (child.exitCode === null && !child.killed) {
        if (isWinCmd && child.pid) {
          // In an interactive Windows TTY, the first Ctrl+C (SIGINT) is already delivered to the foreground
          // console process group so the host can cancel a turn cleanly without being hard-killed.
          // Force-terminate the .cmd process tree on SIGTERM, non-TTY SIGINT, or repeated SIGINT.
          if (sig === 'SIGINT' && process.stdin.isTTY && sigintCount === 1) {
            return;
          }
          const systemRoot = opts.env.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
          const taskkill = join(systemRoot, 'System32', 'taskkill.exe');
          const tk = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore',
            timeout: 3000,
            windowsHide: true,
          });
          if (tk.error) {
            child.kill(sig);
          } else {
            forceKilledSignal = sig;
          }
        } else {
          child.kill(sig);
        }
      }
    } catch {
      // Ignore if child already exited
    }
  };

  const onSigInt = (): void => forwardSignal('SIGINT');
  const onSigTerm = (): void => forwardSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    return await new Promise<number>((resolveCode, rejectCode) => {
      child.once('error', (err) => {
        rejectCode(new NbclError(`Failed to launch host executable "${opts.binaryPath}": ${err.message}`, EXIT_RUNTIME));
      });
      child.once('close', (code, signal) => {
        if (signal) {
          resolveCode(signalExitCode(signal));
        } else if (forceKilledSignal) {
          resolveCode(signalExitCode(forceKilledSignal));
        } else if (code !== null) {
          resolveCode(code);
        } else {
          resolveCode(signalExitCode(receivedSignal));
        }
      });
    });
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    await runCleanup();
  }
}

const DEFAULT_CLAUDE_CONTEXT_WINDOW = 131_072;
const DEFAULT_CLAUDE_MAX_OUTPUT_TOKENS = 16_384;
const CLAUDE_MAX_OUTPUT_CEILING = 128_000;
const CLAUDE_AUTOCOMPACT_PCT = 80;

function buildClaudeConvergenceEnv(model: ModelProfile): Record<string, string> {
  const maxContext = model.context_window ?? DEFAULT_CLAUDE_CONTEXT_WINDOW;
  const maxOutput = Math.min(model.max_output_tokens ?? DEFAULT_CLAUDE_MAX_OUTPUT_TOKENS, CLAUDE_MAX_OUTPUT_CEILING);
  return {
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(maxContext),
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(CLAUDE_AUTOCOMPACT_PCT),
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutput),
    CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT: '0',
    CLAUDE_CODE_GATEWAY_HINT_HEADERS: '1',
  };
}

function createEphemeralRunJsonFile(
  nbclHome: string,
  prefix: string,
  data: Record<string, unknown>,
): string {
  const runDir = join(nbclHome, 'runtime', 'run');
  mkdirSync(runDir, { recursive: true });
  const filePath = join(runDir, `${prefix}-${process.pid}-${randomBytes(6).toString('hex')}.json`);
  const payload = JSON.stringify(data, null, 2) + '\n';
  writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
  return filePath;
}

function safeUnlink(filePath: string | undefined): void {
  if (!filePath) return;
  try {
    rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup
  }
}

export async function runLaunch(argv: string[], ctx: RunLaunchContext): Promise<number> {
  const parsed = parseRunArgs(argv);
  if (parsed.help) {
    ctx.writeStdout(RUN_HELP);
    return EXIT_OK;
  }

  const host = parsed.host!;
  const profiles = loadProfiles({ repoDir: ctx.cwd, env: ctx.env });

  if (parsed.task && !profiles.tasks.has(parsed.task) && parsed.task !== 'default') {
    throw new ConfigError(
      `Unknown task "${parsed.task}". Available tasks: ${[...profiles.tasks.keys()].sort().join(', ')}`,
    );
  }

  const binaryPath = findExecutableOnPath(host, ctx.env);
  if (!binaryPath) {
    throw new NbclError(
      `Could not find "${host}" executable on PATH. Install ${host === 'claude' ? 'Claude Code' : 'Codex CLI'} and ensure it is available on PATH.`,
      EXIT_RUNTIME,
    );
  }

  const extraNoProxy = host === 'claude' ? readClaudeSettingsNoProxy(ctx.env) : [];
  const { env: childEnv, value: mergedNoProxy } = mergeNoProxyEnv(ctx.env, extraNoProxy);
  if (parsed.task) {
    childEnv.NBCL_TASK = parsed.task;
  }
  if (parsed.strictBudget) {
    childEnv.NBCL_STRICT_BUDGET = '1';
  }

  if (!parsed.gateway) {
    return await spawnHostProcess({
      binaryPath,
      args: parsed.hostArgs,
      cwd: ctx.cwd,
      env: childEnv,
    });
  }

  const target = await resolveGatewayUpstream({
    host,
    profiles,
    endpoint: profiles.config.endpoint,
    env: ctx.env,
  });

  const resolved = resolveProfiles(profiles, {
    host,
    model: target.detectedModel ?? profiles.config.model,
    endpoint: target.endpoint,
    baseUrl: target.upstreamUrl,
    task: parsed.task,
  });

  const gateway = await createThinGateway({
    upstreamUrl: target.upstreamUrl,
    port: 0,
    host,
    endpoint: target.endpoint,
    model: target.detectedModel ?? profiles.config.model,
    profiles,
    cwd: ctx.cwd,
    env: ctx.env,
  });

  // Expose NBCL's ephemeral gateway port so Hook Runner never mistakes it for CC Switch :15721.
  childEnv.NBCL_GATEWAY_PORT = String(gateway.port);

  const nbclHome = resolveNbclHome(ctx.env);
  const ephemeralFiles: string[] = [];
  const syncRemoveTemp = (): void => {
    for (const f of ephemeralFiles) safeUnlink(f);
  };
  const cleanupAll = async (): Promise<void> => {
    process.off('exit', syncRemoveTemp);
    syncRemoveTemp();
    ephemeralFiles.length = 0;
    await gateway.close();
  };

  try {
    if (host === 'claude') {
      const convergence = buildClaudeConvergenceEnv(resolved.model);
      Object.assign(childEnv, convergence);

      // Process-level temp --settings file overrides ~/.claude/settings.json#env without mutating it.
      // Contains ZERO secrets (auth headers stay in user env/settings and pass through in memory).
      const tempSettingsPath = createEphemeralRunJsonFile(nbclHome, 'claude-settings', {
        env: {
          ANTHROPIC_BASE_URL: gateway.url,
          NBCL_GATEWAY_PORT: String(gateway.port),
          NO_PROXY: mergedNoProxy,
          no_proxy: mergedNoProxy,
          ...convergence,
        },
      });
      ephemeralFiles.push(tempSettingsPath);
      process.once('exit', syncRemoveTemp);

      return await spawnHostProcess({
        binaryPath,
        args: ['--settings', tempSettingsPath, ...parsed.hostArgs],
        cwd: ctx.cwd,
        env: childEnv,
        onCleanup: cleanupAll,
      });
    }

    // Codex CLI process-level mount: ensure deterministic shared $CODEX_HOME/nbcl.config.toml +
    // external nbcl-model-catalog.json (builtin + user layers only, zero cross-session pollution),
    // and point this process's upstream to the ephemeral Thin Gateway via `-c` overrides.
    const baseProfiles = loadProfiles({ repoDir: nbclHome, env: ctx.env });
    const codexProfile = ensureCodexNbclProfile({
      env: ctx.env,
      baseProfiles,
      resolved,
      requestedModel: target.detectedModel ?? profiles.config.model,
    });

    const codexGatewayBaseUrl = `${gateway.url}/v1`;
    const codexArgs: string[] = [
      '--profile',
      CODEX_NBCL_PROFILE_NAME,
      '-c',
      `openai_base_url=${JSON.stringify(codexGatewayBaseUrl)}`,
    ];
    if (codexProfile.ephemeralCatalog) {
      const tempCatalogPath = createEphemeralRunJsonFile(nbclHome, 'codex-catalog', codexProfile.ephemeralCatalog);
      ephemeralFiles.push(tempCatalogPath);
      process.once('exit', syncRemoveTemp);
      codexArgs.push('-c', `model_catalog_json=${JSON.stringify(tempCatalogPath)}`);
    }
    if (codexProfile.activeModelProvider) {
      codexArgs.push(
        '-c',
        `model_providers.${codexProfile.activeModelProvider}.base_url=${JSON.stringify(codexGatewayBaseUrl)}`,
      );
    }
    codexArgs.push(...parsed.hostArgs);

    return await spawnHostProcess({
      binaryPath,
      args: codexArgs,
      cwd: ctx.cwd,
      env: childEnv,
      onCleanup: cleanupAll,
    });
  } catch (err) {
    await cleanupAll();
    throw err;
  }
}
