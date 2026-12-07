import { parseArgs } from 'node:util';
import { ConfigError, EXIT_OK } from '@nbcl/core';
import {
  EVAL_GROUP_ORDER,
  formatPct,
  formatPp,
  runEvalEngine,
  type EvalK,
  type EvalMode,
  type EvalSummary,
  type GroupSummary,
} from '@nbcl/eval';
import { heading, parseHostSelection, table, toAscii } from './format.js';

export const EVAL_HELP = `Usage: nbcl eval [options]

Run deterministic B/C headless benchmarks (B baseline vs C-native vs C-gateway)
in zero-Docker temporary Git sandboxes, normalize host traces into Normalized Eval
Trace, compute the 4 core engineering metrics, and evaluate the MVP acceptance gate.

Options:
  --host <claude|codex|all>          Target host(s) (default: all detected)
  --mode <b-vs-native|b-vs-gateway|all>
                                     Comparison mode (default: b-vs-native)
  --k <1|3>                          Trials per task: 1 (dev fast) or 3 (release gate) (default: 1)
  --suite <filter>                   Filter by task id/category/tag (comma-separated) or suite path
  --fault <preset|file>              Enable Layer 2 Transparent Fault Injection Proxy for b-vs-gateway/all
                                     (presets: relay-default, missing-reasoning, sparse-indices,
                                     malformed-tool-json, http200-fake-error, premature-eof, all, or JSON/YAML file)
  --timeout-ms <ms>                  Override per-task hard timeout in milliseconds
  --max-budget-usd <usd>             Override per-task budget fuse in USD
  --json                             Machine-readable JSON output
  -h, --help                         Show this help

Exit codes: 0 gate passed, 3 gate failed, 2 invalid arguments/schema, 1 runtime error.
`;

export interface EvalCliContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  color: boolean;
}

export function parseEvalArgs(argv: string[]) {
  if (argv.includes('--show-secrets')) {
    throw new ConfigError('Option "--show-secrets" is not supported (zero-secret redaction policy).');
  }
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        host: { type: 'string' },
        mode: { type: 'string' },
        k: { type: 'string' },
        suite: { type: 'string' },
        fault: { type: 'string' },
        'timeout-ms': { type: 'string' },
        'max-budget-usd': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (positionals.length) {
      throw new ConfigError(`Unexpected argument: ${positionals[0]}`);
    }
    return values;
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`${(e as Error).message}\nRun "nbcl eval --help" for usage.`);
  }
}

function parseEvalMode(raw: string | undefined): EvalMode {
  const val = raw ?? 'b-vs-native';
  if (val !== 'b-vs-native' && val !== 'b-vs-gateway' && val !== 'all') {
    throw new ConfigError(`Invalid --mode "${val}". Expected one of: b-vs-native, b-vs-gateway, all.`);
  }
  return val;
}

function parseEvalK(raw: string | undefined): EvalK {
  if (raw === undefined) return 1;
  if (raw === '1') return 1;
  if (raw === '3') return 3;
  throw new ConfigError(`Invalid --k "${raw}". Expected 1 (dev fast) or 3 (formal acceptance).`);
}

function parsePositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    throw new ConfigError(`Invalid ${flag} "${raw}". Expected a positive integer.`);
  }
  return Number(raw);
}

function parsePositiveNumber(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ConfigError(`Invalid ${flag} "${raw}". Expected a positive number.`);
  }
  return n;
}

export function renderEvalText(summary: EvalSummary, color: boolean): string {
  const h = (t: string): string => heading(t, color);
  const out: string[] = [];
  out.push(h('NBCL eval'), '');
  out.push(`Run ID:    ${toAscii(summary.run_id)}`);
  out.push(
    `Mode:      ${summary.options.mode} | Host: ${summary.options.host} | k=${summary.options.k}${summary.options.fault_script ? ` | Fault: ${toAscii(summary.options.fault_script)}` : ''}`,
  );
  out.push(`Artifacts: ${toAscii(summary.artifact_dir)}`);
  out.push(`Gate:      ${summary.gate.passed ? 'PASS' : 'FAIL'} (exit ${summary.gate.exit_code}) - ${toAscii(summary.gate.summary)}`);
  out.push('');

  for (const hostSummary of summary.hosts) {
    out.push(h(`Host: ${hostSummary.host} (model: ${toAscii(hostSummary.model)})`));
    out.push(`Manifest:  ${hostSummary.prompt_manifest_hash.slice(0, 16)} (~${hostSummary.addendum_tokens} tokens)`);
    out.push('');

    const groups = EVAL_GROUP_ORDER.map((k) => hostSummary.groups[k]).filter(
      (g): g is GroupSummary => Boolean(g),
    );
    if (groups.length > 0) {
      out.push(
        table(
          ['Group', 'Task Pass', 'Consist.', 'Verify', 'Valid Tool', 'Recovery', 'Avg Tok', 'Avg ms'],
          groups.map((g) => [
            g.group,
            `${formatPct(g.task_pass_rate)} (${g.passed_trials}/${g.total_trials})`,
            formatPct(g.consistency_rate),
            formatPct(g.pre_completion_verification_rate),
            formatPct(g.valid_tool_call_rate),
            formatPct(g.error_recovery_rate),
            String(Math.round(g.avg_total_tokens)),
            String(Math.round(g.avg_duration_ms)),
          ]),
        ),
      );
      out.push('');
    }

    for (const cmp of hostSummary.comparisons) {
      out.push(h(`Comparison: ${cmp.baseline_group} vs ${cmp.candidate_group} [${cmp.gate.passed ? 'PASS' : 'FAIL'}]`));
      out.push(
        `  Primary gain (>= +15pp): ${cmp.gate.primary_gain_passed ? 'PASS' : 'FAIL'} (Pass ${formatPp(cmp.deltas.task_pass_rate_pp)}, Verify ${formatPp(cmp.deltas.pre_completion_verification_rate_pp)})`,
      );
      out.push(
        `  Regression (<= 10%):     ${cmp.gate.regression_passed ? 'PASS' : 'FAIL'} (${formatPct(cmp.deltas.regression_rate)})`,
      );
      out.push(
        `  Token overhead:          ${cmp.gate.token_overhead_passed ? 'PASS' : 'FAIL'} (${(cmp.deltas.token_overhead_ratio * 100).toFixed(1)}%, ${cmp.deltas.extra_tokens_avg >= 0 ? '+' : ''}${Math.round(cmp.deltas.extra_tokens_avg)} tok/task)`,
      );
      out.push('');
      if (cmp.per_task.length > 0) {
        out.push(
          table(
            ['Task', 'B Pass', 'C Pass', 'B Verify', 'C Verify', 'Status', 'Attribution'],
            cmp.per_task.map((r) => [
              toAscii(r.task_id),
              formatPct(r.b_pass_rate),
              formatPct(r.c_pass_rate),
              formatPct(r.b_verified_rate),
              formatPct(r.c_verified_rate),
              r.status,
              toAscii(r.attribution),
            ]),
          ),
        );
        out.push('');
      }
    }
  }

  if (summary.diagnostics.length > 0) {
    out.push(h('Diagnostics'), ...summary.diagnostics.map((d) => `- ${toAscii(d)}`), '');
  }

  return out.join('\n') + '\n';
}

export async function runEvalCommand(
  argv: string[],
  ctx: EvalCliContext,
): Promise<{ stdout: string; exitCode: number }> {
  const v = parseEvalArgs(argv);
  if (v.help) {
    return { stdout: EVAL_HELP, exitCode: EXIT_OK };
  }

  const host = parseHostSelection(v.host);
  const mode = parseEvalMode(v.mode);
  const k = parseEvalK(v.k);
  const timeoutMsOverride = parsePositiveInt(v['timeout-ms'], '--timeout-ms');
  const maxBudgetUsdOverride = parsePositiveNumber(v['max-budget-usd'], '--max-budget-usd');

  const result = await runEvalEngine({
    host,
    mode,
    k,
    suiteFilter: v.suite,
    faultSpec: v.fault,
    timeoutMsOverride,
    maxBudgetUsdOverride,
    cwd: ctx.cwd,
    env: ctx.env,
  });

  return {
    stdout: v.json ? JSON.stringify(result.summary, null, 2) + '\n' : renderEvalText(result.summary, ctx.color),
    exitCode: result.exitCode,
  };
}
