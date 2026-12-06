import { parseArgs } from 'node:util';
import {
  composeRules,
  ConfigError,
  envPresence,
  loadProfiles,
  resolveProfiles,
  type Composition,
  type Resolved,
} from '@nbcl/core';
import { heading, table } from './format.js';

export interface ExplainContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  color: boolean;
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
budget for a host/model/endpoint/task, offline.

Options:
  --host <claude|codex>   Target host (default: claude)
  --model <id>            Model id or alias (default: generic-external)
  --endpoint <name>       Endpoint name for the capability overlay
  --task <name>           Task profile (default: default)
  --strict-budget         Trim lowest-priority rules to fit the token budget
  --json                  Machine-readable JSON output
  -h, --help              Show this help
`;

export function buildReport(r: Resolved, c: Composition, env: NodeJS.ProcessEnv, layers: string[]) {
  const diagnostics = [...r.diagnostics, ...c.warnings];
  return {
    layers,
    host: r.host,
    model: { requested: r.requestedModel, profile: r.model },
    endpoint: r.overlay ?? null,
    task: r.task,
    capabilities: r.registry,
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
  out.push(`Host:      ${rep.host.id} (${rep.host.name})`);
  const alias = rep.model.requested !== rep.model.profile.id ? ` (requested: ${rep.model.requested})` : '';
  out.push(`Model:     ${rep.model.profile.id}${alias}, family ${rep.model.profile.family}`);
  out.push(
    `Endpoint:  ${rep.endpoint ? `${rep.endpoint.provider}/${rep.endpoint.endpoint}/${rep.endpoint.model_id}` : '(none)'}`,
  );
  if (rep.endpoint?.required_headers.length) out.push(`Headers:   ${rep.endpoint.required_headers.join(', ')}`);
  out.push(`Task:      ${rep.task.id}`);
  out.push(`Layers:    ${rep.layers.join(' < ')}`, '');

  out.push(h('Capability Registry'));
  const caps = Object.entries(rep.capabilities).sort(([a], [b]) => a.localeCompare(b));
  out.push(caps.length ? table(['Capability', 'Status', 'Source'], caps.map(([k, v]) => [k, v.status, v.source])) : '(none declared; all unknown)', '');

  out.push(h('Behavior Rules (applied)'));
  out.push(
    rep.rules.length
      ? table(['Rule', 'Priority', 'Tokens', 'Evidence'], rep.rules.map((x) => [x.id, String(x.priority), String(x.tokens), x.evidence]))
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
    out.push(h('Diagnostics'), ...rep.diagnostics.map((d) => `- ${d}`), '');
  }
  out.push(h('Environment'), ...Object.entries(rep.env).map(([k, v]) => `${k}=${v}`));
  return out.join('\n') + '\n';
}

export function runExplain(argv: string[], ctx: ExplainContext): { stdout: string } {
  const v = parseExplainArgs(argv);
  if (v.help) return { stdout: EXPLAIN_HELP };
  const set = loadProfiles({ repoDir: ctx.cwd, env: ctx.env });
  const resolved = resolveProfiles(set, { host: v.host, model: v.model, endpoint: v.endpoint, task: v.task });
  const composed = composeRules(set.rules.values(), resolved, {
    strictBudget: v['strict-budget'] ?? set.config.strict_budget ?? false,
    budgetTokens: set.config.budget_tokens,
  });
  const report = buildReport(resolved, composed, ctx.env, set.layers);
  return { stdout: v.json ? JSON.stringify(report, null, 2) + '\n' : renderText(report, ctx.color) };
}
