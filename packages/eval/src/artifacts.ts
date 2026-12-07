import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redact, redactDeep } from '@nbcl/core';
import { formatPct, formatPp } from './metrics.js';
import {
  EVAL_GROUP_ORDER,
  type ComparisonReport,
  type EvalSummary,
  type GroupSummary,
  type TaskTrialResult,
} from './types.js';

function formatTimestampSlug(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    'T',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
    'Z',
  ].join('');
}

function sanitizeSlug(raw: string, env: NodeJS.ProcessEnv): string {
  const redacted = redact(raw, env);
  const cleaned = redacted
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || 'unknown';
}

export function allocateArtifactDir(opts: {
  outputRoot: string;
  hostLabel: string;
  modelLabel: string;
  now: Date;
  env: NodeJS.ProcessEnv;
}): { runId: string; artifactDir: string } {
  const ts = formatTimestampSlug(opts.now);
  const hostSlug = sanitizeSlug(opts.hostLabel, opts.env);
  const modelSlug = sanitizeSlug(opts.modelLabel, opts.env);
  let runId = `${ts}-${hostSlug}-${modelSlug}`;
  let artifactDir = join(opts.outputRoot, runId);
  if (existsSync(artifactDir)) {
    runId = `${runId}-${randomBytes(2).toString('hex')}`;
    artifactDir = join(opts.outputRoot, runId);
  }
  mkdirSync(artifactDir, { recursive: true });
  return { runId, artifactDir };
}

function renderGroupTable(groups: GroupSummary[]): string {
  const lines = [
    '| Group | Task Pass Rate | Consistency | Pre-Completion Verify | Valid Tool Call | Error Recovery | Avg Tokens | Avg Duration |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const g of groups) {
    lines.push(
      `| ${g.group} | ${formatPct(g.task_pass_rate)} (${g.passed_trials}/${g.total_trials}) | ${formatPct(g.consistency_rate)} | ${formatPct(g.pre_completion_verification_rate)} | ${formatPct(g.valid_tool_call_rate)} | ${formatPct(g.error_recovery_rate)} | ${Math.round(g.avg_total_tokens)} | ${Math.round(g.avg_duration_ms)}ms |`,
    );
  }
  return lines.join('\n');
}

function renderComparisonSection(cmp: ComparisonReport): string {
  const out: string[] = [];
  out.push(`### ${cmp.baseline_group} vs ${cmp.candidate_group} — Gate: ${cmp.gate.passed ? 'PASS' : 'FAIL'}`);
  out.push('');
  out.push(`- Primary gain (>= +${cmp.gate.thresholds.min_primary_gain_pp}pp Task Pass or Pre-Completion Verify): **${cmp.gate.primary_gain_passed ? 'PASS' : 'FAIL'}** (Task Pass ${formatPp(cmp.deltas.task_pass_rate_pp)}, Verify ${formatPp(cmp.deltas.pre_completion_verification_rate_pp)})`);
  out.push(`- Regression rate (<= ${(cmp.gate.thresholds.max_regression_rate * 100).toFixed(0)}%): **${cmp.gate.regression_passed ? 'PASS' : 'FAIL'}** (${formatPct(cmp.deltas.regression_rate)}${cmp.deltas.regressed_tasks.length ? `; regressed: ${cmp.deltas.regressed_tasks.join(', ')}` : ''})`);
  const overheadPct = `${cmp.deltas.token_overhead_ratio >= 0 ? '+' : ''}${(cmp.deltas.token_overhead_ratio * 100).toFixed(1)}%`;
  out.push(`- Token overhead (<= 25% or <= ${cmp.gate.thresholds.max_abs_overhead_tokens} extra tokens): **${cmp.gate.token_overhead_passed ? 'PASS' : 'FAIL'}** (${overheadPct}, ${cmp.deltas.extra_tokens_avg >= 0 ? '+' : ''}${Math.round(cmp.deltas.extra_tokens_avg)} tokens/task)`);
  out.push(`- Valid Tool Call delta: ${formatPp(cmp.deltas.valid_tool_call_rate_pp)} | Error Recovery delta: ${formatPp(cmp.deltas.error_recovery_rate_pp)} | Avg Duration delta: ${cmp.deltas.duration_delta_ms >= 0 ? '+' : ''}${Math.round(cmp.deltas.duration_delta_ms)}ms`);
  out.push('');
  out.push('| Task | B Pass | C Pass | B Verify | C Verify | B Tokens | C Tokens | Status | Attribution |');
  out.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |');
  for (const row of cmp.per_task) {
    out.push(
      `| ${row.task_id} | ${formatPct(row.b_pass_rate)} | ${formatPct(row.c_pass_rate)} | ${formatPct(row.b_verified_rate)} | ${formatPct(row.c_verified_rate)} | ${Math.round(row.b_avg_tokens)} | ${Math.round(row.c_avg_tokens)} | ${row.status} | ${row.attribution} |`,
    );
  }
  out.push('');
  return out.join('\n');
}

export function renderEvalReportMarkdown(summary: EvalSummary): string {
  const out: string[] = [];
  out.push(`# NBCL B/C Evaluation Report — ${summary.run_id}`);
  out.push('');
  out.push(`- **Verdict:** ${summary.gate.passed ? 'PASS' : 'FAIL'} (exit code \`${summary.gate.exit_code}\`) — ${summary.gate.summary}`);
  out.push(`- **Timestamp:** ${summary.timestamp}`);
  out.push(
    `- **Mode:** \`${summary.options.mode}\` | **Host:** \`${summary.options.host}\` | **k:** \`${summary.options.k}\`${summary.options.suite_filter ? ` | **Suite:** \`${summary.options.suite_filter}\`` : ''}${summary.options.fault_script ? ` | **Fault Proxy:** \`${summary.options.fault_script}\`` : ''}`,
  );
  out.push(`- **Environment:** Node ${summary.environment.node_version} (${summary.environment.platform}/${summary.environment.arch})`);
  out.push('');

  if (summary.prompt_manifests.length > 0) {
    out.push('## Prompt Manifests');
    out.push('');
    out.push('| Host | Model | Endpoint | Manifest Hash | Addendum Tokens | Rules |');
    out.push('| --- | --- | --- | --- | ---: | ---: |');
    for (const pm of summary.prompt_manifests) {
      out.push(
        `| ${pm.host} | ${pm.model} | ${pm.endpoint ?? '(none)'} | \`${pm.manifest_hash.slice(0, 16)}\` | ~${pm.addendum_tokens} / ${pm.budget_tokens} | ${pm.rules_count} |`,
      );
    }
    out.push('');
  }

  for (const hostSummary of summary.hosts) {
    out.push(`## Host: ${hostSummary.host} (model: ${hostSummary.model})`);
    out.push('');
    if (hostSummary.fault_injection) {
      out.push(
        `- **Layer 2 Fault Proxy:** script \`${hostSummary.fault_injection.script}\` -> upstream \`${hostSummary.fault_injection.upstream_url}\``,
      );
      out.push('');
    }
    const orderedGroups = EVAL_GROUP_ORDER.map((k) => hostSummary.groups[k]).filter(
      (g): g is GroupSummary => Boolean(g),
    );
    if (orderedGroups.length > 0) {
      out.push(renderGroupTable(orderedGroups));
      out.push('');
    }
    for (const cmp of hostSummary.comparisons) {
      out.push(renderComparisonSection(cmp));
    }
  }

  if (summary.diagnostics.length > 0) {
    out.push('## Diagnostics');
    out.push('');
    for (const d of summary.diagnostics) {
      out.push(`- ${d}`);
    }
    out.push('');
  }

  return out.join('\n');
}

/**
 * Writes the 4 lightweight redacted artifacts (`summary.json`, `report.md`, `trace.jsonl`, `workspace.diff`)
 * into the run's artifact directory. Every byte passes through the zero-secret redaction pipeline.
 */
export function writeEvalArtifacts(opts: {
  artifactDir: string;
  summary: EvalSummary;
  trials: readonly TaskTrialResult[];
  env: NodeJS.ProcessEnv;
}): {
  summaryJson: string;
  reportMarkdown: string;
  summaryPath: string;
  reportPath: string;
  tracePath: string;
  diffPath: string;
} {
  mkdirSync(opts.artifactDir, { recursive: true });

  const safeSummary = redactDeep(opts.summary, opts.env);
  const summaryJson = redact(JSON.stringify(safeSummary, null, 2) + '\n', opts.env);
  const reportMarkdown = redact(renderEvalReportMarkdown(safeSummary), opts.env);

  const traceLines: string[] = [];
  const diffSections: string[] = [];

  for (const trial of opts.trials) {
    for (const ev of trial.trace.events) {
      const record = redactDeep(
        {
          host: trial.host,
          group: trial.group,
          task_id: trial.taskId,
          trial: trial.trial,
          ...ev,
        },
        opts.env,
      );
      traceLines.push(redact(JSON.stringify(record), opts.env));
    }

    const header = `=== [${trial.host}] [${trial.group}] [${trial.taskId}] [trial ${trial.trial}] ===`;
    const body = trial.workspaceDiff.trim() ? trial.workspaceDiff.trimEnd() : '(no diff)';
    diffSections.push(`${header}\n${body}\n`);
  }

  const traceJsonl = traceLines.length ? traceLines.join('\n') + '\n' : '';
  const workspaceDiff = redact(diffSections.join('\n'), opts.env);

  const summaryPath = join(opts.artifactDir, 'summary.json');
  const reportPath = join(opts.artifactDir, 'report.md');
  const tracePath = join(opts.artifactDir, 'trace.jsonl');
  const diffPath = join(opts.artifactDir, 'workspace.diff');

  writeFileSync(summaryPath, summaryJson, 'utf8');
  writeFileSync(reportPath, reportMarkdown, 'utf8');
  writeFileSync(tracePath, traceJsonl, 'utf8');
  writeFileSync(diffPath, workspaceDiff, 'utf8');

  return {
    summaryJson,
    reportMarkdown,
    summaryPath,
    reportPath,
    tracePath,
    diffPath,
  };
}
