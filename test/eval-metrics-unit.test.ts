import { describe, expect, it } from 'vitest';
import {
  aggregateGroupMetrics,
  compareGroups,
  computeRunTraceMetrics,
  parseHostTrace,
  type TaskTrialResult,
} from '../packages/eval/src/index.js';

describe('Normalized Eval Trace parser & 4 core metrics (unit boundaries)', () => {
  it('parses Claude Code stream-json into unified ToolCall/ToolResult/AssistantTurn/Usage/ExitStatus events', () => {
    const streamJson = [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'deepseek-v4.1-flash', session_id: 'sess-1' }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Reading the file first.' },
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/math.ts' } },
          ],
          usage: { input_tokens: 400, output_tokens: 80 },
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'export const add = (a,b) => a - b;', is_error: false }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_2', name: 'Edit', input: { file_path: 'src/math.ts', old_string: 'a - b', new_string: 'a + b' } },
          ],
          usage: { input_tokens: 500, output_tokens: 60 },
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: 'Edited src/math.ts', is_error: false }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_3', name: 'Bash', input: { command: 'node --test' } },
          ],
          usage: { input_tokens: 600, output_tokens: 50 },
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_3', content: 'tests 1, pass 1', is_error: false }],
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Fixed add() and verified with node --test.' }],
          usage: { input_tokens: 650, output_tokens: 40 },
        },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_ms: 1420,
        total_cost_usd: 0.012,
        usage: { input_tokens: 2150, output_tokens: 230 },
      }),
    ].join('\n');

    const trace = parseHostTrace({
      host: 'claude',
      rawStdout: streamJson,
      exitCode: 0,
      durationMs: 1500,
    });

    expect(trace.host).toBe('claude');
    expect(trace.model).toBe('deepseek-v4.1-flash');
    expect(trace.sessionId).toBe('sess-1');
    expect(trace.usage).toEqual({
      inputTokens: 2150,
      outputTokens: 230,
      totalTokens: 2380,
      costUsd: 0.012,
    });
    expect(trace.events.map((e) => e.type)).toEqual([
      'AssistantTurn',
      'ToolCall',
      'Usage',
      'ToolResult',
      'ToolCall',
      'Usage',
      'ToolResult',
      'ToolCall',
      'Usage',
      'ToolResult',
      'AssistantTurn',
      'Usage',
      'Usage',
      'ExitStatus',
    ]);

    const metrics = computeRunTraceMetrics(trace);
    expect(metrics.preCompletionVerified).toBe(true);
    expect(metrics.totalToolCalls).toBe(3);
    expect(metrics.validToolCalls).toBe(3);
    expect(metrics.validToolCallRate).toBe(1);
    expect(metrics.errorEpisodes).toBe(0);
    expect(metrics.errorRecoveryRate).toBeNull();
    expect(metrics.totalTokens).toBe(2380);
  });

  it('parses Codex CLI exec --json, distinguishes invalid tool calls from runtime test failures, and computes error recovery', () => {
    const codexJsonl = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_42' }),
      JSON.stringify({ type: 'turn.started' }),
      // Invalid tool call (missing required parameter / schema error)
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_0',
          type: 'function_call',
          name: 'apply_patch',
          arguments: {},
          status: 'failed',
          error: 'tool_use_error: schema validation error: missing required parameter patch',
        },
      }),
      // Successful file change after recovering from schema error
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_1',
          type: 'file_change',
          changes: [{ path: 'src/index.ts', kind: 'update' }],
          status: 'completed',
        },
      }),
      // First verification fails (valid tool call, runtime test error)
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_2',
          type: 'command_execution',
          command: 'node test.mjs',
          aggregated_output: 'AssertionError: expected 5 got 4',
          exit_code: 1,
          status: 'failed',
        },
      }),
      // Second edit fixes the bug
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_3',
          type: 'file_change',
          changes: [{ path: 'src/index.ts', kind: 'update' }],
          status: 'completed',
        },
      }),
      // Second verification passes (recovers verify episode AND satisfies pre-completion verification)
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_4',
          type: 'command_execution',
          command: 'node test.mjs',
          aggregated_output: 'ok 1',
          exit_code: 0,
          status: 'completed',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_5',
          type: 'agent_message',
          text: 'All tests now pass.',
        },
      }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 1800, cached_input_tokens: 200, output_tokens: 320 },
      }),
    ].join('\n');

    const trace = parseHostTrace({
      host: 'codex',
      rawStdout: codexJsonl,
      exitCode: 0,
      durationMs: 2200,
    });

    expect(trace.sessionId).toBe('thr_42');
    expect(trace.usage).toEqual({ inputTokens: 1800, outputTokens: 320, totalTokens: 2120 });

    const metrics = computeRunTraceMetrics(trace);
    expect(metrics.preCompletionVerified).toBe(true);
    expect(metrics.totalToolCalls).toBe(5);
    // Only item_0 was invalid (schema/missing_param); item_2 was a valid command that returned test failure exit_code=1
    expect(metrics.validToolCalls).toBe(4);
    expect(metrics.invalidToolCalls).toBe(1);
    expect(metrics.validToolCallRate).toBeCloseTo(0.8, 5);
    // 2 error episodes: write (item_0 -> item_1 recovered) and verify (item_2 -> item_4 recovered)
    expect(metrics.errorEpisodes).toBe(2);
    expect(metrics.recoveredEpisodes).toBe(2);
    expect(metrics.errorRecoveryRate).toBe(1);
  });

  it('marks preCompletionVerified=false when an edit happens after the last verification command', () => {
    const streamJson = [
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok', is_error: false }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't2', name: 'Write', input: { file_path: 'a.ts', content: 'export const x = 1;' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok', is_error: false }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Done!' }] },
      }),
    ].join('\n');

    const trace = parseHostTrace({ host: 'claude', rawStdout: streamJson, exitCode: 0, durationMs: 500 });
    expect(computeRunTraceMetrics(trace).preCompletionVerified).toBe(false);
  });

  it('includes Claude cache_read/cache_creation tokens in total inputTokens and accepts tool-bearing final verification turn', () => {
    const streamJson = [
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'a.ts', old_string: '1', new_string: '2' } }],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok', is_error: false }] },
      }),
      // Tool-bearing turn where text precedes the verification tool_use (no subsequent text-only turn)
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Running final verification now.' },
            { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'node test.mjs' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: 'PASS', is_error: false }] },
      }),
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 1200,
          cache_creation_input_tokens: 300,
          output_tokens: 200,
        },
      }),
    ].join('\n');

    const trace = parseHostTrace({ host: 'claude', rawStdout: streamJson, exitCode: 0, durationMs: 500 });
    expect(trace.usage.inputTokens).toBe(1600);
    expect(trace.usage.outputTokens).toBe(200);
    expect(trace.usage.totalTokens).toBe(1800);
    expect(computeRunTraceMetrics(trace).preCompletionVerified).toBe(true);
  });

  it('falls back to Claude result.modelUsage camelCase counts when top-level result.usage is all zeros', () => {
    const streamJson = [
      JSON.stringify({
        type: 'result',
        subtype: 'error_max_budget_usd',
        is_error: true,
        total_cost_usd: 0.11,
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        modelUsage: {
          'deepseek-v4.1-flash[1m]': {
            inputTokens: 21708,
            outputTokens: 5,
            cacheReadInputTokens: 640,
            cacheCreationInputTokens: 0,
            costUSD: 0.11,
          },
        },
      }),
    ].join('\n');

    const trace = parseHostTrace({ host: 'claude', rawStdout: streamJson, exitCode: 1, durationMs: 9000 });
    expect(trace.usage.inputTokens).toBe(22348);
    expect(trace.usage.outputTokens).toBe(5);
    expect(trace.usage.totalTokens).toBe(22353);
    expect(trace.exitStatus.budgetExceeded).toBe(true);
  });

  it('evaluates MVP gate conditions accurately (pass, primary-gain fail, regression fail, looping token-overhead fail, and small-task allowance)', () => {
    const makeTrial = (
      group: 'B' | 'C-native',
      taskId: string,
      trial: number,
      opts: { passed: boolean; verified: boolean; tokens: number; validRate?: number },
    ): TaskTrialResult => ({
      host: 'claude',
      group,
      taskId,
      taskTitle: taskId,
      trial,
      passed: opts.passed,
      hostExitCode: 0,
      verifyPassed: opts.passed,
      verifyExitCode: opts.passed ? 0 : 1,
      verifyOutput: '',
      boundaryPassed: true,
      boundaryViolations: [],
      changedFiles: ['src/index.ts'],
      timedOut: false,
      budgetExceeded: false,
      workspaceDiff: '',
      trace: {
        host: 'claude',
        events: [],
        usage: { inputTokens: Math.floor(opts.tokens * 0.8), outputTokens: Math.ceil(opts.tokens * 0.2), totalTokens: opts.tokens },
        exitStatus: { type: 'ExitStatus', seq: 1, exitCode: 0, timedOut: false, budgetExceeded: false, durationMs: 1000 },
      },
      metrics: {
        preCompletionVerified: opts.verified,
        totalToolCalls: 2,
        validToolCalls: Math.round(2 * (opts.validRate ?? 1)),
        invalidToolCalls: 2 - Math.round(2 * (opts.validRate ?? 1)),
        validToolCallRate: opts.validRate ?? 1,
        errorEpisodes: 0,
        recoveredEpisodes: 0,
        errorRecoveryRate: null,
        inputTokens: Math.floor(opts.tokens * 0.8),
        outputTokens: Math.ceil(opts.tokens * 0.2),
        totalTokens: opts.tokens,
        assistantTurns: 2,
        durationMs: 1000,
      },
    });

    // Case 1: Gate PASSES (+50pp task pass, 0% regression, +10% tokens)
    const b1 = aggregateGroupMetrics('B', [
      makeTrial('B', 't1', 1, { passed: true, verified: false, tokens: 4000 }),
      makeTrial('B', 't2', 1, { passed: false, verified: false, tokens: 4000 }),
    ]);
    const c1 = aggregateGroupMetrics('C-native', [
      makeTrial('C-native', 't1', 1, { passed: true, verified: true, tokens: 4400 }),
      makeTrial('C-native', 't2', 1, { passed: true, verified: true, tokens: 4400 }),
    ]);
    const cmp1 = compareGroups(b1, c1);
    expect(cmp1.gate.passed).toBe(true);
    expect(cmp1.deltas.task_pass_rate_pp).toBeCloseTo(50, 5);
    expect(cmp1.deltas.regression_rate).toBe(0);
    expect(cmp1.deltas.token_overhead_ratio).toBeCloseTo(0.1, 5);

    // Case 2: Gate FAILS on regression (> 10%)
    const cReg = aggregateGroupMetrics('C-native', [
      makeTrial('C-native', 't1', 1, { passed: false, verified: true, tokens: 4200 }),
      makeTrial('C-native', 't2', 1, { passed: true, verified: true, tokens: 4200 }),
    ]);
    const cmpReg = compareGroups(b1, cReg);
    expect(cmpReg.gate.passed).toBe(false);
    expect(cmpReg.gate.regression_passed).toBe(false);
    expect(cmpReg.deltas.regressed_tasks).toEqual(['t1']);

    // Case 3: Gate FAILS on token overhead even if candidate spreads bloat across many turns (+12,000 tok over 10 turns)
    const bloatTrial1 = makeTrial('C-native', 't1', 1, { passed: true, verified: true, tokens: 16000 });
    bloatTrial1.metrics.assistantTurns = 10;
    const bloatTrial2 = makeTrial('C-native', 't2', 1, { passed: true, verified: true, tokens: 16000 });
    bloatTrial2.metrics.assistantTurns = 10;
    const cBloat = aggregateGroupMetrics('C-native', [bloatTrial1, bloatTrial2]);
    const cmpBloat = compareGroups(b1, cBloat);
    expect(cmpBloat.gate.passed).toBe(false);
    expect(cmpBloat.gate.token_overhead_passed).toBe(false);

    // Case 4: Small task with +40% tokens BUT <= 1500 extra tokens PASSES token guardrail
    const bSmall = aggregateGroupMetrics('B', [
      makeTrial('B', 't1', 1, { passed: false, verified: false, tokens: 2000 }),
    ]);
    const cSmall = aggregateGroupMetrics('C-native', [
      makeTrial('C-native', 't1', 1, { passed: true, verified: true, tokens: 2800 }),
    ]);
    const cmpSmall = compareGroups(bSmall, cSmall);
    expect(cmpSmall.gate.token_overhead_passed).toBe(true);
    expect(cmpSmall.gate.passed).toBe(true);

    // Case 4b: Multi-turn task (+50% total, +2500 total tokens over 5 baseline turns = +500 tok/baseline-turn)
    // PASSES when addendumTokens <= 1500, and FAILS when addendumTokens > 1500
    const bMultiTurn = makeTrial('B', 't1', 1, { passed: false, verified: false, tokens: 5000 });
    bMultiTurn.metrics.assistantTurns = 5;
    const cMultiTurn = makeTrial('C-native', 't1', 1, { passed: true, verified: true, tokens: 7500 });
    cMultiTurn.metrics.assistantTurns = 5;
    const gBMulti = aggregateGroupMetrics('B', [bMultiTurn]);
    const gCMulti = aggregateGroupMetrics('C-native', [cMultiTurn]);
    expect(compareGroups(gBMulti, gCMulti, { addendumTokens: 750 }).gate.token_overhead_passed).toBe(true);
    expect(compareGroups(gBMulti, gCMulti, { addendumTokens: 2000 }).gate.token_overhead_passed).toBe(false);

    // Case 5: k=3 pass@1 mean and consistency calculation
    const gK3 = aggregateGroupMetrics('C-native', [
      makeTrial('C-native', 't1', 1, { passed: true, verified: true, tokens: 2000 }),
      makeTrial('C-native', 't1', 2, { passed: true, verified: true, tokens: 2000 }),
      makeTrial('C-native', 't1', 3, { passed: false, verified: false, tokens: 2000 }),
      makeTrial('C-native', 't2', 1, { passed: true, verified: true, tokens: 2000 }),
      makeTrial('C-native', 't2', 2, { passed: true, verified: true, tokens: 2000 }),
      makeTrial('C-native', 't2', 3, { passed: true, verified: true, tokens: 2000 }),
    ]);
    expect(gK3.task_pass_rate).toBeCloseTo(5 / 6, 5);
    expect(gK3.consistency_rate).toBeCloseTo(0.5, 5);
    expect(gK3.tasks.find((t) => t.task_id === 't1')?.consistency_state).toBe('mixed');
    expect(gK3.tasks.find((t) => t.task_id === 't2')?.consistency_state).toBe('all_pass');
  });
});
