import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  collectKnownModelIds,
  detectRuntimeModel,
  extractEndpointHints,
  resolveDetectedModelInput,
  type DetectionResult,
  type HostId,
  type TierTrace,
} from '@nbcl/adapters';
import {
  composeRules,
  ConfigError,
  DEFAULT_BUDGET_TOKENS,
  DEFAULT_HOST,
  envPresence,
  hasLocalProbeCapabilities,
  loadProfiles,
  resolveProfiles,
  type Composition,
  type Resolved,
} from '@nbcl/core';
import { heading, table, toAscii } from './format.js';

export interface ExplainContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  color: boolean;
}

export interface ExplainDetectionSummary {
  mode: 'offline' | 'live';
  decision: 'offline-simulation' | DetectionResult['decision'];
  reason: string;
  tier: 1 | 2 | 3 | 4 | null;
  source: string;
  raw_model: string | null;
  canonical_model: string | null;
  endpoint: string | null;
  base_url: string | null;
  provider_name: string | null;
  provider_key: string | null;
  via_aggregation: boolean;
  suggest_probe: boolean;
  tiers: TierTrace[];
}

export function parseExplainArgs(argv: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        host: { type: 'string' },
        model: { type: 'string' },
        endpoint: { type: 'string' },
        task: { type: 'string' },
        'strict-budget': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (positionals.length) throw new ConfigError(`Unexpected argument: ${positionals[0]}`);
    return values;
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`${(e as Error).message}\nRun "nbcl explain --help" for usage.`);
  }
}

export const EXPLAIN_HELP = `Usage: nbcl explain [options]

Show the resolved profiles, matched Behavior Rules, Prompt Manifest and token
budget. Uses live 4-tier zero-secret detection when --model and --endpoint are
omitted, or runs in offline simulation mode when overrides are provided.

Options:
  --host <claude|codex>   Target host (default: claude)
  --model <id>            Model id or alias (offline simulation override)
  --endpoint <name>       Endpoint name for the capability overlay (offline override)
  --task <name>           Task profile (default: default)
  --strict-budget         Trim lowest-priority rules to fit the token budget
  --json                  Machine-readable JSON output
  -h, --help              Show this help
`;

export function buildReport(
  r: Resolved,
  c: Composition,
  env: NodeJS.ProcessEnv,
  layers: string[],
  detection: ExplainDetectionSummary,
  extraDiagnostics: string[] = [],
  bypassed = false,
) {
  const diagnostics = [...extraDiagnostics, ...(bypassed ? [] : r.diagnostics), ...c.warnings];
  return {
    layers,
    detection,
    host: r.host,
    model: bypassed
      ? { requested: detection.raw_model ?? detection.canonical_model ?? '(none)', profile: null }
      : { requested: r.requestedModel, profile: r.model },
    endpoint: bypassed ? null : (r.overlay ?? null),
    task: r.task,
    capabilities: bypassed ? {} : r.registry,
    rules: c.manifest.rules,
    skipped: c.manifest.skipped,
    manifest: {
      hash: c.manifest.hash,
      total_tokens: c.manifest.total_tokens,
      budget_tokens: c.manifest.budget_tokens,
      strict_budget: c.manifest.strict_budget,
      over_budget: c.manifest.over_budget,
    },
    addendum: c.addendum,
    diagnostics,
    env: envPresence(env),
  };
}

export type ExplainReport = ReturnType<typeof buildReport>;

export function renderText(rep: ExplainReport, color: boolean): string {
  const h = (t: string): string => heading(t, color);
  const out: string[] = [];
  out.push(h('NBCL explain'), '');
  const tierLabel = rep.detection.tier ? `tier ${rep.detection.tier} (${rep.detection.source})` : rep.detection.source;
  out.push(`Detection: ${rep.detection.mode} | ${rep.detection.decision} | ${toAscii(tierLabel)}`);
  out.push(`Host:      ${rep.host.id} (${rep.host.name})`);
  if (rep.model.profile) {
    const alias = rep.model.requested !== rep.model.profile.id ? ` (requested: ${rep.model.requested})` : '';
    out.push(`Model:     ${rep.model.profile.id}${alias}, family ${rep.model.profile.family}`);
  } else {
    out.push(`Model:     (bypassed${rep.model.requested && rep.model.requested !== '(none)' ? `: ${rep.model.requested}` : ''})`);
  }
  out.push(
    `Endpoint:  ${rep.endpoint ? `${rep.endpoint.provider}/${rep.endpoint.endpoint}/${rep.endpoint.model_id}` : '(none)'}`,
  );
  if (rep.endpoint?.required_headers.length) out.push(`Headers:   ${rep.endpoint.required_headers.join(', ')}`);
  out.push(`Task:      ${rep.task.id}`);
  out.push(`Layers:    ${rep.layers.join(' < ')}`, '');

  if (rep.detection.tiers.length > 0) {
    out.push(h('Detection Chain'));
    out.push(
      table(
        ['Tier', 'Source', 'Status', 'Detail'],
        rep.detection.tiers.map((t) => [
          `T${t.tier}`,
          t.name,
          t.status,
          toAscii(t.detail ?? '-'),
        ]),
      ),
      '',
    );
  }

  out.push(h('Capability Registry'));
  const caps = Object.entries(rep.capabilities).sort(([a], [b]) => a.localeCompare(b));
  out.push(
    caps.length
      ? table(['Capability', 'Status', 'Source'], caps.map(([k, v]) => [k, v.status, v.source]))
      : '(none declared; all unknown)',
    '',
  );

  out.push(h('Behavior Rules (applied)'));
  out.push(
    rep.rules.length
      ? table(
          ['Rule', 'Priority', 'Tokens', 'Evidence'],
          rep.rules.map((x) => [x.id, String(x.priority), String(x.tokens), x.evidence]),
        )
      : '(none)',
    '',
  );
  if (rep.skipped.length) {
    out.push(h('Skipped Rules'));
    out.push(table(['Rule', 'Reason', 'Detail'], rep.skipped.map((s) => [s.id, s.reason, s.detail])), '');
  }

  out.push(h('Prompt Manifest'));
  out.push(`Hash:      ${rep.manifest.hash}`);
  out.push(
    `Tokens:    ~${rep.manifest.total_tokens} / ${rep.manifest.budget_tokens}${rep.manifest.over_budget ? ' (OVER BUDGET)' : ''}${rep.manifest.strict_budget ? ' [strict]' : ' [soft]'}`,
    '',
  );
  if (rep.diagnostics.length) {
    out.push(h('Diagnostics'), ...rep.diagnostics.map((d) => `- ${toAscii(d)}`), '');
  }
  out.push(h('Environment'), ...Object.entries(rep.env).map(([k, v]) => `${k}=${v}`));
  return out.join('\n') + '\n';
}

export async function runExplain(argv: string[], ctx: ExplainContext): Promise<{ stdout: string }> {
  const v = parseExplainArgs(argv);
  if (v.help) return { stdout: EXPLAIN_HELP };
  const set = loadProfiles({ repoDir: ctx.cwd, env: ctx.env });

  const hostId = v.host ?? set.config.host ?? DEFAULT_HOST;
  if (!set.hosts.has(hostId)) {
    throw new ConfigError(`Unknown host "${hostId}". Available hosts: ${[...set.hosts.keys()].sort().join(', ')}`);
  }

  const offlineOverride = v.model !== undefined || v.endpoint !== undefined;
  let detection: ExplainDetectionSummary;
  let effectiveModel = v.model;
  let effectiveEndpoint = v.endpoint;
  let effectiveBaseUrl: string | undefined;
  let liveSuggestProbe = false;
  let liveBypassed = false;
  const extraDiagnostics: string[] = [];

  if (offlineOverride || (hostId !== 'claude' && hostId !== 'codex')) {
    detection = {
      mode: 'offline',
      decision: 'offline-simulation',
      reason: offlineOverride ? 'cli-override' : 'non-detectable-host',
      tier: null,
      source: offlineOverride ? 'cli-flags' : 'config',
      raw_model: v.model ?? null,
      canonical_model: v.model ?? null,
      endpoint: v.endpoint ?? null,
      base_url: null,
      provider_name: null,
      provider_key: null,
      via_aggregation: false,
      suggest_probe: false,
      tiers: [],
    };
  } else {
    const live = await detectRuntimeModel({
      host: hostId as HostId,
      env: ctx.env,
      knownModelIds: collectKnownModelIds(set),
      knownEndpoints: extractEndpointHints(set),
      forceOnNative: set.config.force_on_native === true,
    });

    detection = {
      mode: 'live',
      decision: live.decision,
      reason: live.reason,
      tier: live.tier,
      source: live.source,
      raw_model: live.rawModel ?? null,
      canonical_model: live.canonicalModel ?? null,
      endpoint: live.endpoint ?? null,
      base_url: live.baseUrl ?? null,
      provider_name: live.providerName ?? null,
      provider_key: live.providerKey ?? null,
      via_aggregation: live.viaAggregation,
      suggest_probe: live.suggestProbe,
      tiers: live.tiers,
    };

    if (live.decision === 'apply' || live.decision === 'degraded-generic') {
      effectiveModel = resolveDetectedModelInput(live);
      effectiveEndpoint = live.endpoint;
      effectiveBaseUrl = live.baseUrl;
      liveSuggestProbe = live.suggestProbe;
    } else if (live.decision === 'auto-bypass') {
      liveBypassed = true;
      extraDiagnostics.push(
        `Live detection: official native direct (${live.canonicalModel ?? hostId}) -> Auto-Bypass active in Hook Runner (set force_on_native: true to force rules).`,
      );
    } else if (live.decision === 'no-signal-bypass') {
      liveBypassed = true;
      extraDiagnostics.push(
        'Live detection: no usable model/endpoint signal -> silent Auto-Bypass active in Hook Runner (pass --model <id> or --endpoint <name> for offline simulation).',
      );
    }
  }

  const resolved = resolveProfiles(set, {
    host: hostId,
    model: effectiveModel,
    endpoint: effectiveEndpoint,
    baseUrl: effectiveBaseUrl,
    task: v.task,
  });
  const strictBudget = v['strict-budget'] ?? set.config.strict_budget ?? false;
  const budgetTokens = set.config.budget_tokens ?? DEFAULT_BUDGET_TOKENS;
  let composed: Composition;
  if (liveBypassed) {
    composed = {
      addendum: '',
      warnings: [],
      manifest: {
        hash: createHash('sha256').update('').digest('hex'),
        rules: [],
        skipped: [],
        total_tokens: 0,
        budget_tokens: budgetTokens,
        strict_budget: strictBudget,
        over_budget: false,
      },
    };
  } else {
    const hasLocalProbe = hasLocalProbeCapabilities(resolved);
    if (hasLocalProbe) {
      detection.suggest_probe = false;
    } else if (liveSuggestProbe) {
      extraDiagnostics.push(
        'Live detection degraded to generic-external (unverified external endpoint); run "nbcl probe" to measure capabilities.',
      );
    }
    composed = composeRules(set.rules.values(), resolved, {
      strictBudget,
      budgetTokens: set.config.budget_tokens,
    });
  }
  const report = buildReport(resolved, composed, ctx.env, set.layers, detection, extraDiagnostics, liveBypassed);
  return { stdout: v.json ? JSON.stringify(report, null, 2) + '\n' : renderText(report, ctx.color) };
}
