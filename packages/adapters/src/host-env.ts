import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { ConfigError } from '@nbcl/core/runtime';
import { resolveClaudeDir, resolveHomeDir, resolveHostConfigDir } from './atomic-fs.js';
import { cleanValue, type HostId } from './decode.js';
import { DEFAULT_CC_SWITCH_PORT, fetchCcSwitchStatusRaw, parseCcSwitchPortEnv, safeReadJson } from './detect.js';

export interface FindExecutableOptions {
  /** When true (required for Claude Code Exec Form on Windows), only accept real binaries (.exe on Windows), never .cmd/.bat shims. */
  execFormOnly?: boolean;
  platform?: NodeJS.Platform;
}

function isFileRunnable(filePath: string, isWin: boolean): boolean {
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return false;
    if (!isWin) {
      accessSync(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Searches env.PATH for an executable by name without spawning a shell.
 */
export function findExecutableOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: FindExecutableOptions = {},
): string | undefined {
  const platform = opts.platform ?? process.platform;
  const isWin = platform === 'win32';
  const pathVal = env.PATH ?? env.Path ?? '';
  if (!pathVal.trim()) return undefined;

  const dirs = pathVal
    .split(delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);

  let candidates: string[];
  if (isWin) {
    if (opts.execFormOnly) {
      candidates = name.toLowerCase().endsWith('.exe') ? [name] : [`${name}.exe`];
    } else {
      const pathExtRaw = env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD';
      const exts = pathExtRaw
        .split(';')
        .map((e) => e.trim())
        .filter(Boolean);
      const hasExt = /\.[A-Za-z0-9]+$/.test(name);
      candidates = hasExt
        ? [name]
        : [
            ...exts.map((ext) => `${name}${ext.toLowerCase()}`),
            ...exts.map((ext) => `${name}${ext.toUpperCase()}`),
            name,
          ];
      candidates = [...new Set(candidates)];
    }
  } else {
    candidates = [name];
  }

  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = join(dir, candidate);
      if (isFileRunnable(full, isWin)) {
        return full;
      }
    }
  }
  return undefined;
}

export interface NodeResolution {
  command: string;
  source: 'cli-flag' | 'path' | 'execPath';
  resolvedPath?: string;
}

/**
 * Resolves the `node` executable for Hook registrations:
 * 1. Explicit --node-path override (rejects forbidden .cmd/.bat shims)
 * 2. "node" if a real node binary (.exe on Windows, never .cmd) is reachable on PATH
 * 3. Fallback to process.execPath
 */
export function resolveNodeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  explicitNodePath?: string,
): NodeResolution {
  const explicit = cleanValue(explicitNodePath);
  if (explicit) {
    if (/\.(cmd|bat)$/i.test(explicit)) {
      throw new ConfigError(
        `Invalid --node-path "${explicit}": Windows Exec Form requires a real executable (such as node.exe), never a .cmd/.bat shim.`,
      );
    }
    return { command: explicit, source: 'cli-flag', resolvedPath: explicit };
  }
  const found = findExecutableOnPath('node', env, { execFormOnly: true });
  if (found) {
    return { command: 'node', source: 'path', resolvedPath: found };
  }
  return { command: process.execPath, source: 'execPath', resolvedPath: process.execPath };
}

export interface HostInstallationInfo {
  host: HostId;
  detected: boolean;
  configDir: string;
  configDirExists: boolean;
  binaryPath?: string;
  version?: string;
}

export function probeBinaryVersion(binaryPath: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath);
    const res = isWinCmd
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', `"${binaryPath}" --version`], {
          env,
          encoding: 'utf8',
          timeout: 2500,
          windowsHide: true,
        })
      : spawnSync(binaryPath, ['--version'], {
          env,
          encoding: 'utf8',
          timeout: 2500,
          windowsHide: true,
        });
    if (res.status !== 0) return undefined;
    const line = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0]?.trim();
    return line || undefined;
  } catch {
    return undefined;
  }
}

export function detectHostInstallation(
  host: HostId,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = resolveHomeDir(env),
  opts: { probeVersion?: boolean } = {},
): HostInstallationInfo {
  const configDir = resolveHostConfigDir(host, env, homeDir);
  const configDirExists = existsSync(configDir);
  const binaryPath = findExecutableOnPath(host, env);
  const detected = configDirExists || !!binaryPath;
  const version = opts.probeVersion && binaryPath ? probeBinaryVersion(binaryPath, env) : undefined;
  return {
    host,
    detected,
    configDir,
    configDirExists,
    binaryPath,
    version,
  };
}

export interface CcSwitchHealthResult {
  status: 'reachable' | 'unreachable' | 'timeout' | 'disabled';
  port: number | null;
  running?: boolean;
  activeTargets: Array<{ app_type?: string; provider_name?: string; provider_id?: string }>;
  detail: string;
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

/**
 * Reads any existing non-secret `NO_PROXY` / `no_proxy` values from `~/.claude/settings.json#env`
 * so `nbcl run claude` can preserve them when merging loopback bypass entries.
 */
export function readClaudeSettingsNoProxy(env: NodeJS.ProcessEnv = process.env): (string | undefined)[] {
  const settings = safeReadJson(join(resolveClaudeDir(env), 'settings.json'));
  if (!settings || !settings.env || typeof settings.env !== 'object' || Array.isArray(settings.env)) {
    return [];
  }
  const sEnv = settings.env as Record<string, unknown>;
  return [cleanValue(sEnv.NO_PROXY), cleanValue(sEnv.no_proxy)];
}

export function resolveCcSwitchPort(env: NodeJS.ProcessEnv = process.env): number | null {
  const envPort = parseCcSwitchPortEnv(env);
  return envPort !== undefined ? envPort : DEFAULT_CC_SWITCH_PORT;
}

export const resolveDoctorCcSwitchPort = resolveCcSwitchPort;

/**
 * Direct node:http loopback health check to CC Switch :15721/status (bypasses system proxy / WinINET).
 */
export async function probeCcSwitchHealth(
  port: number | null,
  timeoutMs = 500,
): Promise<CcSwitchHealthResult> {
  if (port === null) {
    return {
      status: 'disabled',
      port: null,
      activeTargets: [],
      detail: 'CC Switch probe disabled via NBCL_CC_SWITCH_PORT=0',
    };
  }

  const raw = await fetchCcSwitchStatusRaw(port, timeoutMs);
  if (!raw.ok) {
    return {
      status: raw.reason === 'timeout' ? 'timeout' : 'unreachable',
      port,
      activeTargets: [],
      detail:
        raw.reason === 'timeout'
          ? `Timed out connecting to 127.0.0.1:${port}/status (${raw.detail})`
          : `Cannot reach 127.0.0.1:${port}/status (${raw.detail})`,
    };
  }

  const activeTargets = raw.activeTargets.map((t) => ({
    app_type: t.appType,
    provider_name: t.providerName,
    provider_id: t.providerId,
  }));
  return {
    status: 'reachable',
    port,
    running: raw.running,
    activeTargets,
    detail: `127.0.0.1:${port}/status reachable (${activeTargets.length} active target${activeTargets.length === 1 ? '' : 's'})`,
  };
}
