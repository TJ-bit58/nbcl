import { parseArgs } from 'node:util';
import { executeCapabilityProbe, type HostId, type ProbeReport } from '@nbcl/adapters';
import {
  ConfigError,
  DEFAULT_HOST,
  loadProfiles,
  upsertLocalCapabilityEntry,
} from '@nbcl/core';
import { heading, table, toAscii } from './format.js';

export interface ProbeContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  color: boolean;
}

export const PROBE_HELP = `Usage: nbcl probe [options]

Send 4 on-demand micro-probes (< 500 tokens total) to measure an external
endpoint's real model ID (alias redirection), tool-call JSON closure,
multi-turn thinking replay requirements, and tool_choice constraints.

Borrows runtime credentials ephemerally in memory (zero secrets written or
printed) and atomically merges evidence into ~/.nbcl/capabilities.local.yaml.

Options:
  --host <claude|codex>   Target host (default: claude or config.yaml host)
  --endpoint <url>        Explicit endpoint URL (or known preset with base_url)
  --model <id>            Explicit model ID to probe (overrides runtime detection)
  --dry-run               Preview target, protocol path, and 4 probes without network/writes
  --json                  Machine-readable JSON output
  -h, --help              Show this help
`;

function parseProbeArgs(argv: string[]): {
  host?: string;
  endpoint?: string;
  model?: string;
  dryRun: boolean;
  json: boolean;
  help: boolean;
} {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        host: { type: 'string' },
        endpoint: { type: 'string' },
        model: { type: 'string' },
        'dry-run': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (positionals.length) {
      throw new ConfigError(`Unexpected argument: ${positionals[0]}`);
    }
    return {
      host: values.host,
      endpoint: values.endpoint,
      model: values.model,
      dryRun: values['dry-run'] === true,
      json: values.json === true,
      help: values.help === true,
    };
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`${(e as Error).message}\nRun "nbcl probe --help" for usage.`);
  }
}

export function renderProbeText(rep: ProbeReport, color: boolean): string {
  const h = (t: string): string => heading(t, color);
  const out: string[] = [];
  out.push(h(`NBCL probe${rep.dry_run ? ' (dry-run)' : ''}`), '');
  out.push(`Host:      ${rep.target.host}`);
  out.push(`Triple:    ${toAscii(`${rep.target.provider}/${rep.target.endpoint}/${rep.target.model_id}`)}`);
  out.push(`Protocol:  ${rep.target.protocol}`);
  out.push(`Target:    ${toAscii(rep.target.request_url)}`);
  out.push(`Auth:      ${toAscii(rep.target.auth_source)} (ephemeral, zero-secret)`);
  out.push(`Detection: ${toAscii(rep.target.detection_source)}`);
  if (rep.alias_redirect) {
    const aliasLine = rep.alias_redirect.redirected
      ? `${rep.alias_redirect.requested_model} -> ${rep.alias_redirect.observed_model}${rep.alias_redirect.canonical_model ? ` (profile: ${rep.alias_redirect.canonical_model})` : ''}`
      : `${rep.alias_redirect.observed_model} (no redirect)`;
    out.push(`Alias:     ${toAscii(aliasLine)}`);
  }
  const actualPart = rep.token_budget.actual_total !== null ? `, actual=${rep.token_budget.actual_total}` : '';
  out.push(`Budget:    est=~${rep.token_budget.estimated_total}${actualPart} / ${rep.token_budget.limit} tokens`, '');

  out.push(h('Micro-Probes (4)'));
  out.push(
    table(
      ['Probe', 'Status', 'HTTP', 'Est.Tok', 'Evidence'],
      rep.probes.map((p) => [
        p.id,
        p.status.toUpperCase(),
        p.http_status !== null ? String(p.http_status) : '-',
        String(p.estimated_tokens),
        toAscii(p.evidence),
      ]),
    ),
    '',
  );

  const capEntries = Object.entries(rep.capabilities).sort(([a], [b]) => a.localeCompare(b));
  if (capEntries.length > 0) {
    out.push(h('Measured Capabilities'));
    out.push(
      table(
        ['Capability', 'Status', 'Evidence'],
        capEntries.map(([k, v]) => [k, v.status, toAscii(v.evidence ?? '-')]),
      ),
      '',
    );
  }

  if (rep.saved_to) {
    out.push(`Saved:     ${toAscii(rep.saved_to)} (${rep.total_entries ?? 1} total entries)`);
  }
  if (rep.diagnostics.length > 0) {
    out.push('', h('Diagnostics'), ...rep.diagnostics.map((d) => `- ${toAscii(d)}`));
  }

  return out.join('\n') + '\n';
}

export async function runProbe(argv: string[], ctx: ProbeContext): Promise<{ stdout: string }> {
  const args = parseProbeArgs(argv);
  if (args.help) return { stdout: PROBE_HELP };

  const profiles = loadProfiles({ repoDir: ctx.cwd, env: ctx.env });
  const rawHost = args.host ?? profiles.config.host ?? DEFAULT_HOST;
  if (rawHost !== 'claude' && rawHost !== 'codex') {
    throw new ConfigError(`Invalid --host "${rawHost}". Expected one of: claude, codex.`);
  }
  const host: HostId = rawHost;

  const report = await executeCapabilityProbe({
    host,
    endpoint: args.endpoint,
    model: args.model,
    dryRun: args.dryRun,
    profiles,
    env: ctx.env,
    saveEntry: (entry, extraSecrets) =>
      upsertLocalCapabilityEntry(entry, {
        env: ctx.env,
        extraSecrets,
      }),
  });

  return {
    stdout: args.json ? JSON.stringify(report, null, 2) + '\n' : renderProbeText(report, ctx.color),
  };
}
