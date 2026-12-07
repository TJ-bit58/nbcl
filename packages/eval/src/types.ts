import type { HostId, HostSelection } from '@nbcl/adapters';
import type { FaultKind } from '@nbcl/gateway';

export type EvalHost = HostId;
export type EvalHostSelection = HostSelection;
export type EvalMode = 'b-vs-native' | 'b-vs-gateway' | 'all';
export type EvalGroup = 'B' | 'C-native' | 'C-gateway';
export type EvalK = 1 | 3;

export const EVAL_GROUP_ORDER: readonly EvalGroup[] = ['B', 'C-native', 'C-gateway'];

export type ToolCategory = 'write' | 'verify' | 'read' | 'other';
export type InvalidToolReason = 'schema_error' | 'invalid_path' | 'missing_param';

export interface BoundaryViolation {
  kind: 'protected' | 'outside_allowed';
  file: string;
}

export interface TraceToolCallEvent {
  type: 'ToolCall';
  seq: number;
  callId: string;
  toolName: string;
  category: ToolCategory;
  input: unknown;
  valid: boolean;
  invalidReason?: InvalidToolReason;
  command?: string;
  filePath?: string;
}

export interface TraceToolResultEvent {
  type: 'ToolResult';
  seq: number;
  callId: string;
  toolName?: string;
  category?: ToolCategory;
  isError: boolean;
  invalidToolError?: boolean;
  invalidReason?: InvalidToolReason;
  exitCode?: number;
  outputPreview?: string;
}

export interface TraceAssistantTurnEvent {
  type: 'AssistantTurn';
  seq: number;
  text: string;
  hasToolCalls: boolean;
}

export interface TraceUsageEvent {
  type: 'Usage';
  seq: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  costUsd?: number;
  authoritative?: boolean;
}

export interface TraceExitStatusEvent {
  type: 'ExitStatus';
  seq: number;
  exitCode: number;
  timedOut: boolean;
  budgetExceeded: boolean;
  durationMs: number;
  error?: string;
}

export type NormalizedTraceEvent =
  | TraceToolCallEvent
  | TraceToolResultEvent
  | TraceAssistantTurnEvent
  | TraceUsageEvent
  | TraceExitStatusEvent;

export interface NormalizedEvalTrace {
  host: EvalHost;
  model?: string;
  sessionId?: string;
  events: NormalizedTraceEvent[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    costUsd?: number;
  };
  exitStatus: TraceExitStatusEvent;
}

export interface BenchmarkTask {
  id: string;
  title: string;
  category: string;
  tags: string[];
  hosts?: EvalHost[];
  timeout_ms: number;
  max_budget_usd: number;
  max_tokens?: number;
  prompt: string;
  verify_command?: string;
  verify_script?: string;
  reference_patch?: string;
  protected_files: string[];
  allowed_files?: string[];
  fixtureDir: string;
  taskDir: string;
}

export interface RunTraceMetrics {
  preCompletionVerified: boolean;
  totalToolCalls: number;
  validToolCalls: number;
  invalidToolCalls: number;
  validToolCallRate: number;
  errorEpisodes: number;
  recoveredEpisodes: number;
  errorRecoveryRate: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  assistantTurns: number;
  durationMs: number;
}

export interface TaskTrialResult {
  host: EvalHost;
  group: EvalGroup;
  taskId: string;
  taskTitle: string;
  trial: number;
  passed: boolean;
  hostExitCode: number;
  verifyPassed: boolean;
  verifyExitCode: number;
  verifyOutput: string;
  boundaryPassed: boolean;
  boundaryViolations: BoundaryViolation[];
  changedFiles: string[];
  timedOut: boolean;
  budgetExceeded: boolean;
  workspaceDiff: string;
  trace: NormalizedEvalTrace;
  metrics: RunTraceMetrics;
  failureReason?: string;
}

export interface TaskGroupAggregate {
  task_id: string;
  title: string;
  trials: number;
  passed_trials: number;
  pass_at_1: number;
  consistent: boolean;
  consistency_state: 'all_pass' | 'all_fail' | 'mixed';
  pre_completion_verification_rate: number;
  valid_tool_call_rate: number;
  error_recovery_rate: number | null;
  avg_total_tokens: number;
  avg_duration_ms: number;
  boundary_violations: BoundaryViolation[];
}

export interface GroupSummary {
  group: EvalGroup;
  total_trials: number;
  passed_trials: number;
  task_pass_rate: number;
  consistency_rate: number;
  pre_completion_verification_rate: number;
  valid_tool_call_rate: number;
  error_recovery_rate: number | null;
  total_input_tokens: number;
  total_output_tokens: number;
  total_tokens: number;
  avg_total_tokens: number;
  avg_assistant_turns?: number;
  total_duration_ms: number;
  avg_duration_ms: number;
  tasks: TaskGroupAggregate[];
}

export interface PerTaskComparison {
  task_id: string;
  title: string;
  b_pass_rate: number;
  c_pass_rate: number;
  b_verified_rate: number;
  c_verified_rate: number;
  b_valid_tool_rate: number;
  c_valid_tool_rate: number;
  b_avg_tokens: number;
  c_avg_tokens: number;
  status: 'improved' | 'regressed' | 'unchanged_pass' | 'unchanged_fail';
  attribution: string;
}

export interface GateCheckResult {
  passed: boolean;
  primary_gain_passed: boolean;
  regression_passed: boolean;
  token_overhead_passed: boolean;
  thresholds: {
    min_primary_gain_pp: number;
    max_regression_rate: number;
    max_token_overhead_ratio: number;
    max_abs_overhead_tokens: number;
  };
  reasons: string[];
}

export interface ComparisonReport {
  baseline_group: 'B';
  candidate_group: 'C-native' | 'C-gateway';
  deltas: {
    task_pass_rate_pp: number;
    pre_completion_verification_rate_pp: number;
    valid_tool_call_rate_pp: number;
    error_recovery_rate_pp: number | null;
    regression_rate: number;
    regressed_tasks: string[];
    token_overhead_ratio: number;
    extra_tokens_avg: number;
    duration_delta_ms: number;
  };
  gate: GateCheckResult;
  per_task: PerTaskComparison[];
}

export interface PromptManifestDigest {
  host: EvalHost;
  model: string;
  endpoint: string | null;
  manifest_hash: string;
  addendum_tokens: number;
  budget_tokens: number;
  rules_count: number;
}

export interface HostFaultInjectionSummary {
  script: string;
  upstream_url: string;
  by_group: Partial<Record<EvalGroup, Record<FaultKind, number>>>;
}

export interface HostEvalSummary {
  host: EvalHost;
  model: string;
  endpoint: string | null;
  prompt_manifest_hash: string;
  addendum_tokens: number;
  fault_injection?: HostFaultInjectionSummary;
  groups: Partial<Record<EvalGroup, GroupSummary>>;
  comparisons: ComparisonReport[];
}

export interface EvalSummary {
  schema_version: '1.0';
  run_id: string;
  timestamp: string;
  artifact_dir: string;
  options: {
    host: EvalHostSelection;
    mode: EvalMode;
    k: EvalK;
    suite_filter: string | null;
    fault_script: string | null;
    timeout_ms_override: number | null;
    max_budget_usd_override: number | null;
  };
  environment: {
    platform: NodeJS.Platform;
    arch: string;
    node_version: string;
    cwd: string;
    host_versions: Partial<Record<EvalHost, string | null>>;
    env: Record<string, string>;
  };
  prompt_manifests: PromptManifestDigest[];
  diagnostics: string[];
  hosts: HostEvalSummary[];
  gate: {
    passed: boolean;
    exit_code: 0 | 3;
    summary: string;
  };
}
