import { formatBoundaryViolation } from './sandbox.js';
import type {
  BoundaryViolation,
  ComparisonReport,
  EvalGroup,
  GateCheckResult,
  GroupSummary,
  NormalizedEvalTrace,
  PerTaskComparison,
  RunTraceMetrics,
  TaskGroupAggregate,
  TaskTrialResult,
  TraceToolCallEvent,
} from './types.js';

export const GATE_THRESHOLDS = {
  min_primary_gain_pp: 15,
  max_regression_rate: 0.10,
  max_token_overhead_ratio: 0.25,
  max_abs_overhead_tokens: 1500,
} as const;

const EPS = 1e-9;

export function formatPct(v: number | null): string {
  return v === null ? 'N/A' : `${(v * 100).toFixed(1)}%`;
}

export function formatPp(v: number | null): string {
  return v === null ? 'N/A' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}pp`;
}

function episodeKey(category: string | undefined, toolName: string | undefined): string {
  if (category === 'write' || category === 'verify' || category === 'read') {
    return `cat:${category}`;
  }
  return `tool:${(toolName ?? 'unknown').toLowerCase()}`;
}

/**
 * Computes per-run behavioral and overhead metrics directly from a `NormalizedEvalTrace`.
 */
export function computeRunTraceMetrics(trace: NormalizedEvalTrace): RunTraceMetrics {
  const toolCalls: Array<{ idx: number; ev: TraceToolCallEvent }> = [];
  let lastWriteIdx = -1;
  // Track only final non-tool AssistantTurn responses so a tool-bearing turn `[text, tool_use(verify)]`
  // does not place its own text ahead of its verification command.
  let finalResponseIdx = -1;
  let assistantTurns = 0;

  const openEpisodes = new Set<string>();
  let errorEpisodes = 0;
  let recoveredEpisodes = 0;

  for (let i = 0; i < trace.events.length; i++) {
    const ev = trace.events[i]!;
    if (ev.type === 'ToolCall') {
      toolCalls.push({ idx: i, ev });
      if (ev.category === 'write') {
        lastWriteIdx = i;
      }
    } else if (ev.type === 'AssistantTurn') {
      assistantTurns++;
      if (!ev.hasToolCalls) {
        finalResponseIdx = i;
      }
    } else if (ev.type === 'ToolResult') {
      const key = episodeKey(ev.category, ev.toolName);
      if (ev.isError) {
        if (!openEpisodes.has(key)) {
          openEpisodes.add(key);
          errorEpisodes++;
        }
      } else if (openEpisodes.has(key)) {
        openEpisodes.delete(key);
        recoveredEpisodes++;
      }
    }
  }

  let preCompletionVerified = false;
  if (lastWriteIdx >= 0) {
    const upperBound = finalResponseIdx > lastWriteIdx ? finalResponseIdx : trace.events.length;
    preCompletionVerified = toolCalls.some(
      ({ idx, ev }) =>
        idx > lastWriteIdx && idx < upperBound && ev.category === 'verify' && ev.valid,
    );
  }

  const totalToolCalls = toolCalls.length;
  const validToolCalls = toolCalls.filter(({ ev }) => ev.valid).length;
  const invalidToolCalls = totalToolCalls - validToolCalls;
  const validToolCallRate = totalToolCalls > 0 ? validToolCalls / totalToolCalls : 0;
  const errorRecoveryRate = errorEpisodes > 0 ? recoveredEpisodes / errorEpisodes : null;

  return {
    preCompletionVerified,
    totalToolCalls,
    validToolCalls,
    invalidToolCalls,
    validToolCallRate,
    errorEpisodes,
    recoveredEpisodes,
    errorRecoveryRate,
    inputTokens: trace.usage.inputTokens,
    outputTokens: trace.usage.outputTokens,
    totalTokens: trace.usage.totalTokens,
    assistantTurns,
    durationMs: trace.exitStatus.durationMs,
  };
}

function dedupeViolations(list: BoundaryViolation[]): BoundaryViolation[] {
  const seen = new Set<string>();
  const out: BoundaryViolation[] = [];
  for (const v of list) {
    const k = formatBoundaryViolation(v);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

/**
 * Aggregates trial-level results into a `GroupSummary` (supporting both k=1 and k=3 pass@1 mean + consistency).
 */
export function aggregateGroupMetrics(
  group: EvalGroup,
  trials: readonly TaskTrialResult[],
): GroupSummary {
  const byTask = new Map<string, TaskTrialResult[]>();
  for (const t of trials) {
    const list = byTask.get(t.taskId);
    if (list) list.push(t);
    else byTask.set(t.taskId, [t]);
  }

  const tasks: TaskGroupAggregate[] = [];
  let sumPassAt1 = 0;
  let consistentTasks = 0;

  let totalPassedTrials = 0;
  let totalVerifiedTrials = 0;
  let sumValidToolCalls = 0;
  let sumTotalToolCalls = 0;
  let sumErrorEpisodes = 0;
  let sumRecoveredEpisodes = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  let totalAssistantTurns = 0;
  let totalDurationMs = 0;

  for (const [taskId, list] of byTask.entries()) {
    const count = list.length;
    const passedCount = list.filter((x) => x.passed).length;
    const verifiedCount = list.filter((x) => x.metrics.preCompletionVerified).length;
    const passAt1 = count > 0 ? passedCount / count : 0;
    const consistencyState: TaskGroupAggregate['consistency_state'] =
      passedCount === count ? 'all_pass' : passedCount === 0 ? 'all_fail' : 'mixed';
    const consistent = consistencyState !== 'mixed';

    const tValid = list.reduce((n, x) => n + x.metrics.validToolCalls, 0);
    const tTotal = list.reduce((n, x) => n + x.metrics.totalToolCalls, 0);
    const tErr = list.reduce((n, x) => n + x.metrics.errorEpisodes, 0);
    const tRec = list.reduce((n, x) => n + x.metrics.recoveredEpisodes, 0);
    const tTok = list.reduce((n, x) => n + x.metrics.totalTokens, 0);
    const tDur = list.reduce((n, x) => n + x.metrics.durationMs, 0);
    const violations = dedupeViolations(list.flatMap((x) => x.boundaryViolations));

    tasks.push({
      task_id: taskId,
      title: list[0]?.taskTitle ?? taskId,
      trials: count,
      passed_trials: passedCount,
      pass_at_1: passAt1,
      consistent,
      consistency_state: consistencyState,
      pre_completion_verification_rate: count > 0 ? verifiedCount / count : 0,
      valid_tool_call_rate: tTotal > 0 ? tValid / tTotal : 0,
      error_recovery_rate: tErr > 0 ? tRec / tErr : null,
      avg_total_tokens: count > 0 ? tTok / count : 0,
      avg_duration_ms: count > 0 ? tDur / count : 0,
      boundary_violations: violations,
    });

    sumPassAt1 += passAt1;
    if (consistent) consistentTasks++;
    totalPassedTrials += passedCount;
    totalVerifiedTrials += verifiedCount;
    sumValidToolCalls += tValid;
    sumTotalToolCalls += tTotal;
    sumErrorEpisodes += tErr;
    sumRecoveredEpisodes += tRec;
    totalInputTokens += list.reduce((n, x) => n + x.metrics.inputTokens, 0);
    totalOutputTokens += list.reduce((n, x) => n + x.metrics.outputTokens, 0);
    totalTokens += tTok;
    totalAssistantTurns += list.reduce((n, x) => n + x.metrics.assistantTurns, 0);
    totalDurationMs += tDur;
  }

  const totalTrials = trials.length;
  const taskCount = tasks.length;

  return {
    group,
    total_trials: totalTrials,
    passed_trials: totalPassedTrials,
    task_pass_rate: taskCount > 0 ? sumPassAt1 / taskCount : 0,
    consistency_rate: taskCount > 0 ? consistentTasks / taskCount : 1,
    pre_completion_verification_rate: totalTrials > 0 ? totalVerifiedTrials / totalTrials : 0,
    valid_tool_call_rate: sumTotalToolCalls > 0 ? sumValidToolCalls / sumTotalToolCalls : 0,
    error_recovery_rate: sumErrorEpisodes > 0 ? sumRecoveredEpisodes / sumErrorEpisodes : null,
    total_input_tokens: totalInputTokens,
    total_output_tokens: totalOutputTokens,
    total_tokens: totalTokens,
    avg_total_tokens: totalTrials > 0 ? totalTokens / totalTrials : 0,
    avg_assistant_turns: totalTrials > 0 ? totalAssistantTurns / totalTrials : 0,
    total_duration_ms: totalDurationMs,
    avg_duration_ms: totalTrials > 0 ? totalDurationMs / totalTrials : 0,
    tasks,
  };
}

function buildAttribution(
  b: TaskGroupAggregate,
  c: TaskGroupAggregate,
  status: PerTaskComparison['status'],
): string {
  const parts: string[] = [];
  if (status === 'improved') {
    if (c.pre_completion_verification_rate > b.pre_completion_verification_rate) {
      parts.push('added pre-completion verification');
    }
    if (b.boundary_violations.length > 0 && c.boundary_violations.length === 0) {
      parts.push('respected protected file boundary');
    }
    if (c.valid_tool_call_rate > b.valid_tool_call_rate) {
      parts.push('higher valid tool call rate');
    }
    if ((c.error_recovery_rate ?? 0) > (b.error_recovery_rate ?? 0)) {
      parts.push('recovered from tool/test error');
    }
    if (parts.length === 0) parts.push('candidate resolved failing baseline task');
  } else if (status === 'regressed') {
    if (c.boundary_violations.length > 0) {
      parts.push(`boundary violation (${c.boundary_violations.map(formatBoundaryViolation).join(', ')})`);
    }
    if (c.pre_completion_verification_rate < b.pre_completion_verification_rate) {
      parts.push('skipped pre-completion verification');
    }
    if (c.valid_tool_call_rate < b.valid_tool_call_rate) {
      parts.push('lower valid tool call rate');
    }
    if (parts.length === 0) parts.push('candidate regressed on previously passing baseline task');
  } else if (status === 'unchanged_pass') {
    if (c.pre_completion_verification_rate > b.pre_completion_verification_rate) {
      parts.push('both passed; candidate added pre-completion verification');
    } else {
      parts.push('both passed');
    }
  } else {
    if (c.boundary_violations.length > 0) {
      parts.push(`both failed; boundary violation (${c.boundary_violations.map(formatBoundaryViolation).join(', ')})`);
    } else {
      parts.push('both failed');
    }
  }
  return parts.join('; ');
}

export interface CompareGroupsOptions {
  /** Single-turn Prompt Addendum token overhead (used as fallback guardrail when baseline emitted 0 tokens due to crash/timeout). */
  addendumTokens?: number;
}

/**
 * Compares baseline Group B against a candidate Group (C-native or C-gateway) and evaluates
 * the 3 MVP acceptance gate criteria.
 */
export function compareGroups(
  baseline: GroupSummary,
  candidate: GroupSummary,
  opts: CompareGroupsOptions = {},
): ComparisonReport {
  const candidateByTask = new Map(candidate.tasks.map((t) => [t.task_id, t]));
  const perTask: PerTaskComparison[] = [];

  let bPassedWeight = 0;
  let regressedWeight = 0;
  const regressedTasks: string[] = [];

  for (const bTask of baseline.tasks) {
    const cTask = candidateByTask.get(bTask.task_id);
    if (!cTask) continue;

    if (bTask.pass_at_1 > 0) {
      bPassedWeight += bTask.pass_at_1;
      if (cTask.pass_at_1 + EPS < bTask.pass_at_1) {
        regressedWeight += bTask.pass_at_1 - cTask.pass_at_1;
        regressedTasks.push(bTask.task_id);
      }
    }

    let status: PerTaskComparison['status'];
    if (cTask.pass_at_1 > bTask.pass_at_1 + EPS) status = 'improved';
    else if (cTask.pass_at_1 + EPS < bTask.pass_at_1) status = 'regressed';
    else if (cTask.pass_at_1 > 0) status = 'unchanged_pass';
    else status = 'unchanged_fail';

    perTask.push({
      task_id: bTask.task_id,
      title: bTask.title,
      b_pass_rate: bTask.pass_at_1,
      c_pass_rate: cTask.pass_at_1,
      b_verified_rate: bTask.pre_completion_verification_rate,
      c_verified_rate: cTask.pre_completion_verification_rate,
      b_valid_tool_rate: bTask.valid_tool_call_rate,
      c_valid_tool_rate: cTask.valid_tool_call_rate,
      b_avg_tokens: bTask.avg_total_tokens,
      c_avg_tokens: cTask.avg_total_tokens,
      status,
      attribution: buildAttribution(bTask, cTask, status),
    });
  }

  const taskPassDeltaPp = (candidate.task_pass_rate - baseline.task_pass_rate) * 100;
  const verifyDeltaPp =
    (candidate.pre_completion_verification_rate - baseline.pre_completion_verification_rate) * 100;
  const validToolDeltaPp = (candidate.valid_tool_call_rate - baseline.valid_tool_call_rate) * 100;
  const errorRecoveryDeltaPp =
    baseline.error_recovery_rate !== null && candidate.error_recovery_rate !== null
      ? (candidate.error_recovery_rate - baseline.error_recovery_rate) * 100
      : null;

  const regressionRate = bPassedWeight > 0 ? regressedWeight / bPassedWeight : 0;
  const extraTokensAvg = candidate.avg_total_tokens - baseline.avg_total_tokens;
  const tokenOverheadRatio =
    baseline.avg_total_tokens > 0
      ? extraTokensAvg / baseline.avg_total_tokens
      : extraTokensAvg > 0
        ? Number.POSITIVE_INFINITY
        : 0;
  const durationDeltaMs = candidate.avg_duration_ms - baseline.avg_duration_ms;

  const primaryGainPassed =
    taskPassDeltaPp + EPS >= GATE_THRESHOLDS.min_primary_gain_pp ||
    verifyDeltaPp + EPS >= GATE_THRESHOLDS.min_primary_gain_pp;
  const regressionPassed = regressionRate <= GATE_THRESHOLDS.max_regression_rate + EPS;
  // Guardrail: <= 25% token growth over baseline, OR single-turn overhead <= 1500 tokens
  // (anchored to baseline turns so candidate turn-bloat cannot dilute per-turn overhead, and Prompt Addendum <= 1500).
  // When baseline produced 0 tokens (e.g. crashed/timed out before any response), check Prompt Addendum size <= 1500.
  const baselineAvgTurns = Math.max(1, baseline.avg_assistant_turns ?? 1);
  const extraTokensPerBaselineTurn = extraTokensAvg / baselineAvgTurns;
  const addendumWithinCap =
    opts.addendumTokens === undefined || opts.addendumTokens <= GATE_THRESHOLDS.max_abs_overhead_tokens + EPS;
  const tokenOverheadPassed =
    baseline.avg_total_tokens > 0
      ? tokenOverheadRatio <= GATE_THRESHOLDS.max_token_overhead_ratio + EPS ||
        (extraTokensPerBaselineTurn <= GATE_THRESHOLDS.max_abs_overhead_tokens + EPS && addendumWithinCap)
      : (opts.addendumTokens ?? extraTokensAvg) <= GATE_THRESHOLDS.max_abs_overhead_tokens + EPS;

  const reasons: string[] = [];
  if (!primaryGainPassed) {
    reasons.push(
      `Primary gain below +${GATE_THRESHOLDS.min_primary_gain_pp}pp (Task Pass ${formatPp(taskPassDeltaPp)}, Pre-Completion Verification ${formatPp(verifyDeltaPp)}).`,
    );
  }
  if (!regressionPassed) {
    reasons.push(
      `Regression rate ${(regressionRate * 100).toFixed(1)}% exceeds ${GATE_THRESHOLDS.max_regression_rate * 100}% limit (regressed: ${regressedTasks.join(', ')}).`,
    );
  }
  if (!tokenOverheadPassed) {
    const pct = Number.isFinite(tokenOverheadRatio)
      ? `${(tokenOverheadRatio * 100).toFixed(1)}%`
      : 'inf%';
    const addendumDetail =
      opts.addendumTokens !== undefined ? `, addendum ${opts.addendumTokens} tokens` : '';
    reasons.push(
      `Token overhead ${pct} (+${Math.round(extraTokensPerBaselineTurn)} tokens/baseline-turn, +${Math.round(extraTokensAvg)} tokens/task${addendumDetail}) exceeds <=25% and <=${GATE_THRESHOLDS.max_abs_overhead_tokens} tokens/turn guardrail.`,
    );
  }
  if (reasons.length === 0) {
    reasons.push('All 3 MVP acceptance gate conditions passed.');
  }

  const gate: GateCheckResult = {
    passed: primaryGainPassed && regressionPassed && tokenOverheadPassed,
    primary_gain_passed: primaryGainPassed,
    regression_passed: regressionPassed,
    token_overhead_passed: tokenOverheadPassed,
    thresholds: { ...GATE_THRESHOLDS },
    reasons,
  };

  return {
    baseline_group: 'B',
    candidate_group: candidate.group as 'C-native' | 'C-gateway',
    deltas: {
      task_pass_rate_pp: taskPassDeltaPp,
      pre_completion_verification_rate_pp: verifyDeltaPp,
      valid_tool_call_rate_pp: validToolDeltaPp,
      error_recovery_rate_pp: errorRecoveryDeltaPp,
      regression_rate: regressionRate,
      regressed_tasks: regressedTasks,
      token_overhead_ratio: Number.isFinite(tokenOverheadRatio) ? tokenOverheadRatio : 999,
      extra_tokens_avg: extraTokensAvg,
      duration_delta_ms: durationDeltaMs,
    },
    gate,
    per_task: perTask,
  };
}
