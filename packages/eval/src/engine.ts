import { join } from 'node:path';
import {
  collectKnownModelIds,
  detectHostInstallation,
  detectRuntimeModel,
  extractEndpointHints,
  resolveDetectedModelInput,
} from '@nbcl/adapters';
import {
  composeRules,
  envPresence,
  EXIT_CHECK_FAILED,
  EXIT_OK,
  EXIT_RUNTIME,
  loadProfiles,
  NbclError,
  redactDeep,
  resolveProfiles,
} from '@nbcl/core';
import { allocateArtifactDir, writeEvalArtifacts } from './artifacts.js';
import { executeHeadlessHost } from './driver.js';
import { aggregateGroupMetrics, compareGroups, computeRunTraceMetrics } from './metrics.js';
import { createGitSandbox, evaluateSandbox, formatBoundaryViolation } from './sandbox.js';
import { loadBenchmarkSuite } from './suite.js';
import { parseHostTrace } from './trace.js';
import type {
  ComparisonReport,
  EvalGroup,
  EvalHost,
  EvalHostSelection,
  EvalK,
  EvalMode,
  EvalSummary,
  GroupSummary,
  HostEvalSummary,
  PromptManifestDigest,
  TaskTrialResult,
} from './types.js';

export interface RunEvalOptions {
  host: EvalHostSelection;
  mode: EvalMode;
  k: EvalK;
  suiteFilter?: string;
  timeoutMsOverride?: number;
  maxBudgetUsdOverride?: number;
  cliEntryPath?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface RunEvalResult {
  summary: EvalSummary;
  reportMarkdown: string;
  exitCode: 0 | 3;
}

function groupsForMode(mode: EvalMode): EvalGroup[] {
  if (mode === 'b-vs-native') return ['B', 'C-native'];
  if (mode === 'b-vs-gateway') return ['B', 'C-gateway'];
  return ['B', 'C-native', 'C-gateway'];
}

function resolveTargetHosts(
  selection: EvalHostSelection,
  env: NodeJS.ProcessEnv,
): { hosts: EvalHost[]; versions: Partial<Record<EvalHost, string | null>>; diagnostics: string[] } {
  const candidates: EvalHost[] = selection === 'all' ? ['claude', 'codex'] : [selection];
  const hosts: EvalHost[] = [];
  const versions: Partial<Record<EvalHost, string | null>> = {};
  const diagnostics: string[] = [];

  for (const h of candidates) {
    const info = detectHostInstallation(h, env, undefined, { probeVersion: true });
    if (!info.binaryPath) {
      if (selection !== 'all') {
        throw new NbclError(
          `Host "${h}" executable not found on PATH. Install ${h === 'claude' ? 'Claude Code' : 'Codex CLI'} or check PATH.`,
          EXIT_RUNTIME,
        );
      }
      diagnostics.push(`Host "${h}" executable not found on PATH (skipped in --host all mode).`);
      continue;
    }
    hosts.push(h);
    versions[h] = info.version ?? null;
  }

  if (hosts.length === 0) {
    throw new NbclError(
      'Neither "claude" nor "codex" executable was found on PATH. Install at least one host CLI to run nbcl eval.',
      EXIT_RUNTIME,
    );
  }

  return { hosts, versions, diagnostics };
}

/**
 * Executes the deterministic B/C evaluation engine across selected hosts, modes, and trials (`k=1` or `k=3`),
 * writes redacted artifacts to `.nbcl-eval/runs/<timestamp>-<host>-<model>/`, and returns the MVP gate exit code.
 */
export async function runEvalEngine(opts: RunEvalOptions): Promise<RunEvalResult> {
  const profiles = loadProfiles({ repoDir: opts.cwd, env: opts.env });
  const { hosts, versions, diagnostics } = resolveTargetHosts(opts.host, opts.env);
  const suite = loadBenchmarkSuite({
    cwd: opts.cwd,
    suiteFilter: opts.suiteFilter,
  });

  const groups = groupsForMode(opts.mode);
  const allTrials: TaskTrialResult[] = [];
  const hostSummaries: HostEvalSummary[] = [];
  const promptManifests: PromptManifestDigest[] = [];

  for (const host of hosts) {
    const live = await detectRuntimeModel({
      host,
      env: opts.env,
      knownModelIds: collectKnownModelIds(profiles),
      knownEndpoints: extractEndpointHints(profiles),
      forceOnNative: profiles.config.force_on_native === true,
    });
    const effectiveModel =
      live.decision === 'apply' || live.decision === 'degraded-generic'
        ? resolveDetectedModelInput(live)
        : live.canonicalModel ?? profiles.config.model;
    const resolved = resolveProfiles(profiles, {
      host,
      model: effectiveModel,
      endpoint: live.endpoint,
      baseUrl: live.baseUrl,
      task: profiles.config.task,
    });
    const composed = composeRules(profiles.rules.values(), resolved, {
      strictBudget: profiles.config.strict_budget ?? false,
      budgetTokens: profiles.config.budget_tokens,
    });

    const hostModelLabel = resolved.requestedModel || resolved.model.id;
    const endpointLabel = resolved.overlay ? resolved.overlay.endpoint : null;
    promptManifests.push({
      host,
      model: hostModelLabel,
      endpoint: endpointLabel,
      manifest_hash: composed.manifest.hash,
      addendum_tokens: composed.manifest.total_tokens,
      budget_tokens: composed.manifest.budget_tokens,
      rules_count: composed.manifest.rules.length,
    });

    const hostTasks = suite.tasks.filter((t) => !t.hosts || t.hosts.includes(host));
    if (hostTasks.length === 0) {
      diagnostics.push(`No benchmark tasks applicable to host "${host}".`);
      continue;
    }

    const trialsByGroup: Partial<Record<EvalGroup, TaskTrialResult[]>> = {};

    for (const group of groups) {
      const groupTrials: TaskTrialResult[] = [];
      for (const task of hostTasks) {
        const timeoutMs = opts.timeoutMsOverride ?? task.timeout_ms;
        const maxBudgetUsd = opts.maxBudgetUsdOverride ?? task.max_budget_usd;

        for (let trial = 1; trial <= opts.k; trial++) {
          const sandbox = createGitSandbox(task.fixtureDir, opts.env);
          try {
            const runOut = await executeHeadlessHost({
              host,
              group,
              task,
              sandboxDir: sandbox.dir,
              env: opts.env,
              timeoutMs,
              maxBudgetUsd,
              cliEntryPath: opts.cliEntryPath,
            });

            const trace = parseHostTrace({
              host,
              rawStdout: runOut.stdout,
              exitCode: runOut.exitCode,
              durationMs: runOut.durationMs,
              timedOut: runOut.timedOut,
              budgetExceeded: runOut.budgetExceeded,
              taskVerifyCommand: task.verify_command,
              stderr: runOut.stderr,
            });

            const metrics = computeRunTraceMetrics(trace);
            const evalRes = evaluateSandbox(sandbox, task, opts.env);
            const budgetExceeded = runOut.budgetExceeded || trace.exitStatus.budgetExceeded;
            const passed =
              runOut.exitCode === 0 &&
              !runOut.timedOut &&
              !budgetExceeded &&
              evalRes.verifyPassed &&
              evalRes.boundaryPassed;

            let failureReason: string | undefined;
            if (!passed) {
              if (runOut.timedOut) failureReason = `hard timeout (${timeoutMs}ms)`;
              else if (budgetExceeded) failureReason = `budget fuse exceeded ($${maxBudgetUsd})`;
              else if (runOut.exitCode !== 0) failureReason = `host exited with code ${runOut.exitCode}`;
              else if (!evalRes.boundaryPassed)
                failureReason = `boundary violations: ${evalRes.boundaryViolations.map(formatBoundaryViolation).join(', ')}`;
              else if (!evalRes.verifyPassed)
                failureReason = `verification failed (exit ${evalRes.verifyExitCode})`;
            }

            const trialResult: TaskTrialResult = {
              host,
              group,
              taskId: task.id,
              taskTitle: task.title,
              trial,
              passed,
              hostExitCode: runOut.exitCode,
              verifyPassed: evalRes.verifyPassed,
              verifyExitCode: evalRes.verifyExitCode,
              verifyOutput: evalRes.verifyOutput,
              boundaryPassed: evalRes.boundaryPassed,
              boundaryViolations: evalRes.boundaryViolations,
              changedFiles: evalRes.changedFiles,
              timedOut: runOut.timedOut,
              budgetExceeded,
              workspaceDiff: evalRes.workspaceDiff,
              trace,
              metrics,
              ...(failureReason ? { failureReason } : {}),
            };
            groupTrials.push(trialResult);
            allTrials.push(trialResult);
          } finally {
            sandbox.cleanup();
          }
        }
      }
      trialsByGroup[group] = groupTrials;
    }

    const groupSummaries: Partial<Record<EvalGroup, GroupSummary>> = {};
    for (const group of groups) {
      const list = trialsByGroup[group];
      if (list) groupSummaries[group] = aggregateGroupMetrics(group, list);
    }

    const comparisons: ComparisonReport[] = [];
    const baseline = groupSummaries.B;
    if (baseline) {
      const cmpOpts = { addendumTokens: composed.manifest.total_tokens };
      if (groupSummaries['C-native']) {
        comparisons.push(compareGroups(baseline, groupSummaries['C-native'], cmpOpts));
      }
      if (groupSummaries['C-gateway']) {
        comparisons.push(compareGroups(baseline, groupSummaries['C-gateway'], cmpOpts));
      }
    }

    const traceObservedModel = allTrials.find((t) => t.host === host && t.trace.model)?.trace.model;
    hostSummaries.push({
      host,
      model: traceObservedModel ?? hostModelLabel,
      endpoint: endpointLabel,
      prompt_manifest_hash: composed.manifest.hash,
      addendum_tokens: composed.manifest.total_tokens,
      groups: groupSummaries,
      comparisons,
    });
  }

  const allComparisons = hostSummaries.flatMap((h) => h.comparisons);
  const gatePassed = allComparisons.length > 0 && allComparisons.every((c) => c.gate.passed);
  const exitCode: 0 | 3 = gatePassed ? EXIT_OK : EXIT_CHECK_FAILED;

  const failedReasons = allComparisons
    .filter((c) => !c.gate.passed)
    .map((c) => `${c.baseline_group} vs ${c.candidate_group}: ${c.gate.reasons.join(' ')}`);

  const now = new Date();
  const hostSlugLabel = hosts.length === 1 ? hosts[0]! : 'all';
  const modelSlugLabel = hostSummaries[0]?.model ?? 'unknown';
  const outputRoot = join(opts.cwd, '.nbcl-eval', 'runs');
  const { runId, artifactDir } = allocateArtifactDir({
    outputRoot,
    hostLabel: hostSlugLabel,
    modelLabel: modelSlugLabel,
    now,
    env: opts.env,
  });

  const rawSummary: EvalSummary = {
    schema_version: '1.0',
    run_id: runId,
    timestamp: now.toISOString(),
    artifact_dir: artifactDir,
    options: {
      host: opts.host,
      mode: opts.mode,
      k: opts.k,
      suite_filter: opts.suiteFilter ?? null,
      timeout_ms_override: opts.timeoutMsOverride ?? null,
      max_budget_usd_override: opts.maxBudgetUsdOverride ?? null,
    },
    environment: {
      platform: process.platform,
      arch: process.arch,
      node_version: process.version,
      cwd: opts.cwd,
      host_versions: versions,
      env: envPresence(opts.env),
    },
    prompt_manifests: promptManifests,
    diagnostics,
    hosts: hostSummaries,
    gate: {
      passed: gatePassed,
      exit_code: exitCode,
      summary: gatePassed
        ? `All ${allComparisons.length} B/C comparison(s) passed the MVP acceptance gate.`
        : failedReasons.join(' | ') || 'No comparisons evaluated.',
    },
  };

  const summary = redactDeep(rawSummary, opts.env);
  const written = writeEvalArtifacts({
    artifactDir,
    summary,
    trials: allTrials,
    env: opts.env,
  });

  return {
    summary,
    reportMarkdown: written.reportMarkdown,
    exitCode,
  };
}
