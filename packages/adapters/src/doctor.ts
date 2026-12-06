import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { envPresence, redact } from '@nbcl/core/runtime';
import {
  fileSha256,
  resolveHomeDir,
  resolveHostConfigDir,
  resolveHostConfigPath,
  resolveNbclHome,
  resolveShimPath,
} from './atomic-fs.js';
import { cleanValue, sanitizeUrl, type HostId } from './decode.js';
import {
  CLAUDE_HOOK_SPECS,
  CODEX_HOOK_SPECS,
  isNbclHookHandler,
} from './host-config.js';
import {
  detectHostInstallation,
  probeCcSwitchHealth,
  resolveDoctorCcSwitchPort,
  type CcSwitchHealthResult,
} from './host-env.js';

export type CheckStatus = 'ok' | 'warn' | 'error' | 'info';

export interface DoctorCheck {
  id: string;
  category: 'runtime' | 'shim' | 'host' | 'hooks' | 'cc-switch' | 'schema' | 'env';
  status: CheckStatus;
  summary: string;
  detail: string;
}

export interface HostHookInspection {
  host: HostId;
  configPath: string;
  exists: boolean;
  validJson: boolean;
  parseError?: string;
  registeredEvents: string[];
  missingEvents: string[];
  contractIssues: string[];
  nbclHandlerCount: number;
  codexProfileExists?: boolean;
  codexCatalogExists?: boolean;
}

export interface ProfileValidationResult {
  ok: boolean;
  summary: string;
  detail: string;
  hostVersionRanges?: Partial<Record<HostId, string>>;
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  strict?: boolean;
  bundleSourcePath?: string;
  ccSwitchTimeoutMs?: number;
  validateProfiles?: () => ProfileValidationResult;
}

export interface DoctorReport {
  strict: boolean;
  passed: boolean;
  nodeVersion: string;
  nbclHome: string;
  shimPath: string;
  summary: {
    ok: number;
    info: number;
    warnings: number;
    errors: number;
  };
  checks: DoctorCheck[];
  ccSwitch: CcSwitchHealthResult;
  env: Record<string, string>;
}

const MIN_NODE_VERSION: [number, number, number] = [20, 19, 5];
const NATIVE_ZSTD_NODE_VERSION: [number, number, number] = [22, 15, 0];
const CODEX_CONTEXT_EVENTS = new Set(
  CODEX_HOOK_SPECS.filter((s) => s.additionalContextLimit !== undefined).map((s) => s.event),
);

export function parseSemverTuple(raw: string | undefined): [number, number, number] | undefined {
  if (!raw) return undefined;
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!m) return undefined;
  return [Number.parseInt(m[1]!, 10), Number.parseInt(m[2]!, 10), Number.parseInt(m[3]!, 10)];
}

export function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

function checkVersionRange(actual: string | undefined, range: string | undefined): 'ok' | 'below' | 'unknown' {
  if (!actual || !range) return 'unknown';
  const minMatch = /^>=\s*(\d+\.\d+\.\d+)$/.exec(range.trim());
  if (!minMatch) return 'unknown';
  const actualTuple = parseSemverTuple(actual);
  const minTuple = parseSemverTuple(minMatch[1]);
  if (!actualTuple || !minTuple) return 'unknown';
  return compareSemver(actualTuple, minTuple) >= 0 ? 'ok' : 'below';
}

export function inspectHostHooks(
  host: HostId,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = resolveHomeDir(env),
): HostHookInspection {
  const specs = host === 'claude' ? CLAUDE_HOOK_SPECS : CODEX_HOOK_SPECS;
  const expectedEvents = specs.map((s) => s.event);
  const configDir = resolveHostConfigDir(host, env, homeDir);
  const configPath = resolveHostConfigPath(host, env, homeDir);

  const codexProfileExists = host === 'codex' ? existsSync(join(configDir, 'nbcl.config.toml')) : undefined;
  const codexCatalogExists = host === 'codex' ? existsSync(join(configDir, 'nbcl-model-catalog.json')) : undefined;

  if (!existsSync(configPath)) {
    return {
      host,
      configPath,
      exists: false,
      validJson: true,
      registeredEvents: [],
      missingEvents: expectedEvents,
      contractIssues: [],
      nbclHandlerCount: 0,
      codexProfileExists,
      codexCatalogExists,
    };
  }

  let parsed: unknown;
  try {
    const raw = readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      host,
      configPath,
      exists: true,
      validJson: false,
      parseError: (err as Error).message,
      registeredEvents: [],
      missingEvents: expectedEvents,
      contractIssues: [],
      nbclHandlerCount: 0,
      codexProfileExists,
      codexCatalogExists,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      host,
      configPath,
      exists: true,
      validJson: false,
      parseError: 'Root JSON value must be an object',
      registeredEvents: [],
      missingEvents: expectedEvents,
      contractIssues: [],
      nbclHandlerCount: 0,
      codexProfileExists,
      codexCatalogExists,
    };
  }

  const hooksObj = (parsed as Record<string, unknown>).hooks;
  if (hooksObj !== undefined && (!hooksObj || typeof hooksObj !== 'object' || Array.isArray(hooksObj))) {
    return {
      host,
      configPath,
      exists: true,
      validJson: false,
      parseError: 'Top-level "hooks" field must be a JSON object',
      registeredEvents: [],
      missingEvents: expectedEvents,
      contractIssues: [],
      nbclHandlerCount: 0,
      codexProfileExists,
      codexCatalogExists,
    };
  }
  const hooks = (hooksObj as Record<string, unknown> | undefined) ?? {};
  for (const [ev, val] of Object.entries(hooks)) {
    if (!Array.isArray(val)) {
      return {
        host,
        configPath,
        exists: true,
        validJson: false,
        parseError: `Field "hooks.${ev}" must be a JSON array`,
        registeredEvents: [],
        missingEvents: expectedEvents,
        contractIssues: [],
        nbclHandlerCount: 0,
        codexProfileExists,
        codexCatalogExists,
      };
    }
  }

  const registeredEvents: string[] = [];
  const contractIssues: string[] = [];
  let nbclHandlerCount = 0;

  for (const eventName of expectedEvents) {
    const groups = Array.isArray(hooks[eventName]) ? (hooks[eventName] as unknown[]) : [];
    const matchedHandlers: Array<Record<string, unknown>> = [];
    for (const g of groups) {
      if (!g || typeof g !== 'object' || Array.isArray(g)) continue;
      const gHooks = (g as Record<string, unknown>).hooks;
      if (!Array.isArray(gHooks)) continue;
      for (const h of gHooks) {
        if (isNbclHookHandler(h)) {
          matchedHandlers.push(h as Record<string, unknown>);
        }
      }
    }

    if (matchedHandlers.length > 0) {
      registeredEvents.push(eventName);
      nbclHandlerCount += matchedHandlers.length;
      for (const h of matchedHandlers) {
        if (host === 'claude') {
          if (!Array.isArray(h.args)) {
            contractIssues.push(`${eventName}: missing Exec Form "args" array`);
          }
          if (typeof h.command === 'string' && /\.(cmd|bat)$/i.test(h.command)) {
            contractIssues.push(`${eventName}: uses forbidden .cmd/.bat shim "${h.command}"`);
          }
        } else {
          if (typeof h.commandWindows !== 'string' || !h.commandWindows.trim()) {
            contractIssues.push(`${eventName}: missing "commandWindows"`);
          }
          if (
            CODEX_CONTEXT_EVENTS.has(eventName) &&
            (typeof h.additionalContextLimit !== 'number' || h.additionalContextLimit < 4000)
          ) {
            contractIssues.push(`${eventName}: missing or low "additionalContextLimit"`);
          }
        }
      }
    }
  }

  const regSet = new Set(registeredEvents);
  const missingEvents = expectedEvents.filter((e) => !regSet.has(e));

  return {
    host,
    configPath,
    exists: true,
    validJson: true,
    registeredEvents,
    missingEvents,
    contractIssues,
    nbclHandlerCount,
    codexProfileExists,
    codexCatalogExists,
  };
}

function buildRedactedEnvSummary(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {
    ...envPresence(env),
  };
  const baseUrlKeys = ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL'] as const;
  for (const key of baseUrlKeys) {
    const val = cleanValue(env[key]);
    const sanitized = val ? sanitizeUrl(val) : undefined;
    out[key] = val ? (sanitized ? redact(sanitized, env) : '[invalid URL, redacted]') : 'unset';
  }
  const safeKeys = ['NBCL_HOME', 'NBCL_DISABLED', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'NO_PROXY'] as const;
  for (const key of safeKeys) {
    const val = cleanValue(env[key]);
    out[key] = val ? redact(val, env) : 'unset';
  }
  return out;
}

/**
 * Runs all NBCL health checks for `nbcl doctor` with zero-secret guarantees.
 */
export async function diagnoseEnvironment(opts: DoctorOptions = {}): Promise<DoctorReport> {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? resolveHomeDir(env);
  const nbclHome = resolveNbclHome(env, homeDir);
  const shimPath = resolveShimPath(nbclHome);
  const strict = opts.strict === true;
  const checks: DoctorCheck[] = [];

  // 1. Node.js runtime version
  const nodeVersion = process.versions.node;
  const nodeTuple = parseSemverTuple(nodeVersion);
  const nodeOk = !!nodeTuple && compareSemver(nodeTuple, MIN_NODE_VERSION) >= 0;
  const hasNativeZstd = !!nodeTuple && compareSemver(nodeTuple, NATIVE_ZSTD_NODE_VERSION) >= 0;
  checks.push({
    id: 'node-version',
    category: 'runtime',
    status: nodeOk ? 'ok' : 'error',
    summary: `Node.js v${nodeVersion}`,
    detail: nodeOk
      ? `Meets >=20.19.5 baseline (${hasNativeZstd ? 'native zlib zstd available' : 'pure-JS fzstd fallback on Node <22.15'})`
      : `Node.js v${nodeVersion} is below minimum required >=20.19.5`,
  });

  // 2. Profile / Rule Schema validation
  let hostRanges: Partial<Record<HostId, string>> = {};
  if (opts.validateProfiles) {
    const res = opts.validateProfiles();
    hostRanges = res.hostVersionRanges ?? {};
    checks.push({
      id: 'profiles-schema',
      category: 'schema',
      status: res.ok ? 'ok' : 'error',
      summary: redact(res.summary, env),
      detail: redact(res.detail, env),
    });
  }

  // 3. Host installations & versions + hook inspections
  const claudeInfo = detectHostInstallation('claude', env, homeDir, { probeVersion: true });
  const codexInfo = detectHostInstallation('codex', env, homeDir, { probeVersion: true });
  const claudeHooks = inspectHostHooks('claude', env, homeDir);
  const codexHooks = inspectHostHooks('codex', env, homeDir);

  for (const info of [claudeInfo, codexInfo]) {
    const range = hostRanges[info.host];
    if (!info.detected) {
      checks.push({
        id: `host-${info.host}`,
        category: 'host',
        status: !claudeInfo.detected && !codexInfo.detected ? 'warn' : 'info',
        summary: `${info.host} not detected`,
        detail: `No ${info.host} binary on PATH and ${info.configDir} does not exist`,
      });
    } else {
      const rangeCheck = checkVersionRange(info.version, range);
      const status: CheckStatus = rangeCheck === 'below' ? 'warn' : 'ok';
      const parts: string[] = [];
      if (info.version) parts.push(`version: ${info.version}`);
      else if (info.binaryPath) parts.push(`binary: ${info.binaryPath}`);
      else parts.push(`config dir: ${info.configDir}`);
      if (range && rangeCheck === 'below') parts.push(`below recommended ${range}`);
      checks.push({
        id: `host-${info.host}`,
        category: 'host',
        status,
        summary: `${info.host} detected`,
        detail: parts.join('; '),
      });
    }
  }

  // 4. Shim file integrity
  const anyHooksRegistered = claudeHooks.nbclHandlerCount > 0 || codexHooks.nbclHandlerCount > 0;
  if (!existsSync(shimPath)) {
    checks.push({
      id: 'shim-integrity',
      category: 'shim',
      status: anyHooksRegistered ? 'error' : 'warn',
      summary: 'Shim missing',
      detail: anyHooksRegistered
        ? `Host hooks reference ${shimPath}, but the file is missing. Run "nbcl install".`
        : `Fixed shim ${shimPath} is not installed yet. Run "nbcl install".`,
    });
  } else {
    let shimContent: string | undefined;
    let shimReadError: string | undefined;
    try {
      if (!statSync(shimPath).isFile()) {
        shimReadError = `${shimPath} is not a regular file`;
      } else {
        shimContent = readFileSync(shimPath, 'utf8');
      }
    } catch (err) {
      shimReadError = (err as Error).message;
    }

    if (shimReadError !== undefined) {
      checks.push({
        id: 'shim-integrity',
        category: 'shim',
        status: 'error',
        summary: 'Shim unreadable',
        detail: redact(`Cannot read ${shimPath}: ${shimReadError}. Re-run "nbcl install".`, env),
      });
    } else if (!shimContent || !shimContent.includes('NBCL Hook Runner')) {
      checks.push({
        id: 'shim-integrity',
        category: 'shim',
        status: 'error',
        summary: 'Shim corrupted',
        detail: `${shimPath} is empty or missing expected NBCL Hook Runner bundle header. Re-run "nbcl install".`,
      });
    } else {
      const installedHash = fileSha256(shimPath);
      const expectedHash = opts.bundleSourcePath ? fileSha256(opts.bundleSourcePath) : undefined;
      if (expectedHash && installedHash && installedHash !== expectedHash) {
        checks.push({
          id: 'shim-integrity',
          category: 'shim',
          status: 'warn',
          summary: 'Shim outdated',
          detail: `${shimPath} SHA-256 differs from current CLI bundle. Run "nbcl install" to refresh.`,
        });
      } else {
        checks.push({
          id: 'shim-integrity',
          category: 'shim',
          status: 'ok',
          summary: 'Shim valid',
          detail: `${shimPath} verified (${Buffer.byteLength(shimContent, 'utf8')} bytes, sha256:${(installedHash ?? '').slice(0, 12)})`,
        });
      }
    }
  }

  // 5. Claude & Codex Hook registrations
  for (const [info, insp] of [
    [claudeInfo, claudeHooks],
    [codexInfo, codexHooks],
  ] as const) {
    const checkId = `${info.host}-hooks`;
    if (!insp.validJson) {
      checks.push({
        id: checkId,
        category: 'hooks',
        status: 'error',
        summary: `${info.host} config JSON invalid`,
        detail: redact(`${insp.configPath}: ${insp.parseError ?? 'syntax error'}`, env),
      });
      continue;
    }

    if (!info.detected && insp.nbclHandlerCount === 0) {
      checks.push({
        id: checkId,
        category: 'hooks',
        status: 'info',
        summary: `${info.host} hooks skipped`,
        detail: `${info.host} is not installed`,
      });
      continue;
    }

    if (insp.registeredEvents.length === 0) {
      checks.push({
        id: checkId,
        category: 'hooks',
        status: 'warn',
        summary: `${info.host} hooks not installed`,
        detail: `No NBCL hooks found in ${insp.configPath}. Run "nbcl install --host ${info.host}".`,
      });
      continue;
    }

    const codexProfileMissing =
      info.host === 'codex' && (!insp.codexProfileExists || !insp.codexCatalogExists);
    if (insp.missingEvents.length > 0 || insp.contractIssues.length > 0 || codexProfileMissing) {
      const problems: string[] = [];
      if (insp.missingEvents.length > 0) problems.push(`missing events: ${insp.missingEvents.join(', ')}`);
      if (insp.contractIssues.length > 0) problems.push(`contract: ${insp.contractIssues.join('; ')}`);
      if (info.host === 'codex' && !insp.codexProfileExists) problems.push('missing nbcl.config.toml');
      if (info.host === 'codex' && !insp.codexCatalogExists) problems.push('missing nbcl-model-catalog.json');
      checks.push({
        id: checkId,
        category: 'hooks',
        status: 'warn',
        summary: `${info.host} hooks incomplete`,
        detail: `${insp.registeredEvents.length} events registered; ${problems.join('; ')}. Re-run "nbcl install --host ${info.host}".`,
      });
    } else {
      checks.push({
        id: checkId,
        category: 'hooks',
        status: 'ok',
        summary: `${info.host} hooks ready`,
        detail: `${insp.registeredEvents.length} events registered in ${insp.configPath}${
          info.host === 'codex' ? ' + nbcl.config.toml & model catalog' : ' (Exec Form)'
        }`,
      });
    }
  }

  // 6. Codex /hooks trust approval guidance
  if (codexInfo.detected || codexHooks.nbclHandlerCount > 0) {
    checks.push({
      id: 'codex-hooks-trust',
      category: 'hooks',
      status: 'info',
      summary: 'Codex /hooks hash trust approval',
      detail:
        'Codex CLI requires hash-based trust approval for non-managed hooks: run `/hooks` inside Codex CLI after installing or updating NBCL hooks.',
    });
  }

  // 7. CC Switch :15721 direct loopback connectivity (bypasses system proxy)
  const port = resolveDoctorCcSwitchPort(env);
  const ccSwitch = await probeCcSwitchHealth(port, opts.ccSwitchTimeoutMs ?? 500);
  checks.push({
    id: 'cc-switch-status',
    category: 'cc-switch',
    status:
      ccSwitch.status === 'reachable'
        ? 'ok'
        : ccSwitch.status === 'disabled'
          ? 'info'
          : 'warn',
    summary: `CC Switch ${ccSwitch.status}`,
    detail: ccSwitch.detail,
  });

  // 8. Circuit breaker check
  if (cleanValue(env.NBCL_DISABLED) === '1') {
    checks.push({
      id: 'nbcl-disabled',
      category: 'env',
      status: 'warn',
      summary: 'NBCL_DISABLED=1 active',
      detail: 'Circuit breaker is set; Hook Runner will bypass all rules and guardrails.',
    });
  }

  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    info: checks.filter((c) => c.status === 'info').length,
    warnings: checks.filter((c) => c.status === 'warn').length,
    errors: checks.filter((c) => c.status === 'error').length,
  };
  const passed = summary.errors === 0 && (!strict || summary.warnings === 0);

  return {
    strict,
    passed,
    nodeVersion,
    nbclHome,
    shimPath,
    summary,
    checks,
    ccSwitch,
    env: buildRedactedEnvSummary(env),
  };
}
