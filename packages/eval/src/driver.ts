import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findExecutableOnPath, killProcessTree, spawnHostBinary } from '@nbcl/adapters';
import { EXIT_RUNTIME, NbclError } from '@nbcl/core';
import {
  buildCodexBaseUrlOverrideArgs,
  buildCodexGroupBInvocation,
  buildCodexHeadlessArgs,
  createClaudeCandidateIsolation,
  createClaudeGroupBIsolation,
  mergeLoopbackNoProxy,
} from './isolation.js';
import { extractLineBudgetSignal } from './trace.js';
import type { BenchmarkTask, EvalGroup, EvalHost } from './types.js';

/** Default Codex token budget cap per USD when `task.max_tokens` is not explicitly set. */
const DEFAULT_CODEX_TOKENS_PER_USD = 200_000;

export interface FaultProxyBinding {
  /** Loopback URL of the active Layer 2 Transparent Fault Proxy (`http://127.0.0.1:<port>`). */
  url: string;
  /** Resolved real upstream endpoint preset (preserved for Thin Gateway Capability Registry). */
  endpoint: string;
  /** Optional detected model ID preserved for Thin Gateway capability resolution. */
  model?: string;
}

export interface HeadlessRunOptions {
  host: EvalHost;
  group: EvalGroup;
  task: BenchmarkTask;
  sandboxDir: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBudgetUsd: number;
  cliEntryPath?: string;
  faultProxy?: FaultProxyBinding;
}

export interface HeadlessRunOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  budgetExceeded: boolean;
  durationMs: number;
}

export function resolveNbclCliEntry(explicit?: string): string {
  if (explicit && existsSync(explicit)) return explicit;
  const here = dirname(fileURLToPath(import.meta.url));
  const sibling = resolve(here, '../../cli/dist/bin.js');
  if (existsSync(sibling)) return sibling;
  throw new NbclError(
    `Cannot locate NBCL CLI entrypoint (${sibling}) needed for C-gateway execution. Run "pnpm -r build" first.`,
    EXIT_RUNTIME,
  );
}

function buildClaudeHeadlessArgs(prompt: string, maxBudgetUsd: number): string[] {
  return [
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
    '--max-budget-usd',
    String(maxBudgetUsd),
  ];
}

function cleanEnvForCandidate(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  delete next.NBCL_DISABLED;
  return next;
}

/**
 * Executes a single headless host invocation inside `sandboxDir` for Group B, C-native, or C-gateway,
 * enforcing Group B zero-pollution isolation, per-task hard timeout, and streaming budget fuse.
 */
export async function executeHeadlessHost(opts: HeadlessRunOptions): Promise<HeadlessRunOutput> {
  const cleanups: Array<() => void> = [];
  let command: string;
  let args: string[];
  let childEnv: NodeJS.ProcessEnv;

  try {
    if (opts.group === 'B') {
      const binaryPath = findExecutableOnPath(opts.host, opts.env);
      if (!binaryPath) {
        throw new NbclError(
          `Could not find "${opts.host}" executable on PATH for eval Group B.`,
          EXIT_RUNTIME,
        );
      }
      command = binaryPath;
      if (opts.host === 'claude') {
        const iso = createClaudeGroupBIsolation(
          opts.env,
          opts.faultProxy ? { anthropicBaseUrl: opts.faultProxy.url } : undefined,
        );
        cleanups.push(() => iso.cleanup());
        args = buildClaudeHeadlessArgs(opts.task.prompt, opts.maxBudgetUsd);
        childEnv = iso.env;
      } else {
        const codexB = buildCodexGroupBInvocation(
          opts.env,
          opts.sandboxDir,
          opts.task.prompt,
          opts.faultProxy ? { openaiBaseUrl: `${opts.faultProxy.url}/v1` } : undefined,
        );
        args = codexB.args;
        childEnv = codexB.env;
      }
    } else if (opts.group === 'C-native') {
      const binaryPath = findExecutableOnPath(opts.host, opts.env);
      if (!binaryPath) {
        throw new NbclError(
          `Could not find "${opts.host}" executable on PATH for eval Group C-native.`,
          EXIT_RUNTIME,
        );
      }
      command = binaryPath;
      const cleaned = cleanEnvForCandidate(opts.env);
      if (opts.host === 'claude') {
        const iso = createClaudeCandidateIsolation(
          cleaned,
          opts.faultProxy ? { anthropicBaseUrl: opts.faultProxy.url } : undefined,
        );
        cleanups.push(() => iso.cleanup());
        childEnv = iso.env;
        args = buildClaudeHeadlessArgs(opts.task.prompt, opts.maxBudgetUsd);
      } else if (opts.faultProxy) {
        const noProxy = mergeLoopbackNoProxy(cleaned);
        const codexFaultUrl = `${opts.faultProxy.url}/v1`;
        childEnv = { ...noProxy.env, OPENAI_BASE_URL: codexFaultUrl };
        args = [
          ...buildCodexBaseUrlOverrideArgs(opts.env, codexFaultUrl),
          ...buildCodexHeadlessArgs(opts.sandboxDir, opts.task.prompt),
        ];
      } else {
        childEnv = cleaned;
        args = buildCodexHeadlessArgs(opts.sandboxDir, opts.task.prompt);
      }
    } else {
      // C-gateway: chain through `nbcl run <host>` so the ephemeral 127.0.0.1:0 Thin Gateway is used
      const cliEntry = resolveNbclCliEntry(opts.cliEntryPath);
      command = process.execPath;
      const cleaned = cleanEnvForCandidate(opts.env);
      if (opts.host === 'claude') {
        const iso = createClaudeCandidateIsolation(cleaned);
        cleanups.push(() => iso.cleanup());
        childEnv = iso.env;
      } else {
        childEnv = cleaned;
      }
      childEnv.NBCL_RUN_TIMEOUT_MS = String(opts.timeoutMs);
      if (opts.faultProxy) {
        childEnv.NBCL_GATEWAY_UPSTREAM = opts.faultProxy.url;
        childEnv.NBCL_GATEWAY_ENDPOINT = opts.faultProxy.endpoint;
        if (opts.faultProxy.model) {
          childEnv.NBCL_GATEWAY_MODEL = opts.faultProxy.model;
        }
      } else {
        delete childEnv.NBCL_GATEWAY_UPSTREAM;
        delete childEnv.NBCL_GATEWAY_ENDPOINT;
        delete childEnv.NBCL_GATEWAY_MODEL;
      }

      const hostHeadlessArgs =
        opts.host === 'claude'
          ? buildClaudeHeadlessArgs(opts.task.prompt, opts.maxBudgetUsd)
          : buildCodexHeadlessArgs(opts.sandboxDir, opts.task.prompt);
      args = [cliEntry, 'run', opts.host, '--', ...hostHeadlessArgs];
    }

    // Active token budget cap: explicit `task.max_tokens`, or for Codex (which lacks `--max-budget-usd`)
    // derive a default token cap from `maxBudgetUsd` so budget fuse is always active.
    const effectiveMaxTokens =
      opts.task.max_tokens ??
      (opts.host === 'codex'
        ? Math.max(1000, Math.round(opts.maxBudgetUsd * DEFAULT_CODEX_TOKENS_PER_USD))
        : undefined);

    const startedAt = Date.now();
    const child = spawnHostBinary({
      binaryPath: command,
      args,
      cwd: opts.sandboxDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let lineBuf = '';
    let timedOut = false;
    let budgetExceeded = false;
    let cumulativeTokens = 0;

    const terminate = (): void => {
      killProcessTree(child, childEnv, 'SIGTERM');
      if (process.platform !== 'win32') {
        setTimeout(() => {
          if (child.exitCode === null) killProcessTree(child, childEnv, 'SIGKILL');
        }, 1500).unref();
      }
    };

    const handleBudgetLine = (line: string, allowKill: boolean): void => {
      const sig = extractLineBudgetSignal(line, opts.host);
      cumulativeTokens += sig.tokensDelta;
      if (sig.claudeBudgetError) {
        budgetExceeded = true;
      }
      if (sig.costUsd !== undefined && sig.costUsd > opts.maxBudgetUsd) {
        budgetExceeded = true;
        if (allowKill) terminate();
      }
      if (effectiveMaxTokens !== undefined && cumulativeTokens > effectiveMaxTokens) {
        budgetExceeded = true;
        if (allowKill) terminate();
      }
    };

    const hardTimeoutMs = opts.group === 'C-gateway' ? opts.timeoutMs + 1500 : opts.timeoutMs;
    const softTimer = setTimeout(() => {
      timedOut = true;
      if (opts.group !== 'C-gateway') terminate();
    }, opts.timeoutMs);
    softTimer.unref();

    const hardTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, hardTimeoutMs);
    hardTimer.unref();

    child.stdout!.setEncoding('utf8');
    child.stderr!.setEncoding('utf8');

    child.stdout!.on('data', (chunk: string) => {
      stdout += chunk;
      lineBuf += chunk;
      let nlIdx = lineBuf.indexOf('\n');
      while (nlIdx !== -1) {
        const line = lineBuf.slice(0, nlIdx);
        lineBuf = lineBuf.slice(nlIdx + 1);
        handleBudgetLine(line, true);
        nlIdx = lineBuf.indexOf('\n');
      }
    });

    child.stderr!.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const exitCode = await new Promise<number>((resolveExit, rejectExit) => {
      child.once('error', (err) => {
        rejectExit(new NbclError(`Failed to spawn "${command}": ${err.message}`, EXIT_RUNTIME));
      });
      child.once('close', (code) => {
        clearTimeout(softTimer);
        clearTimeout(hardTimer);
        resolveExit(code ?? (timedOut ? 124 : 1));
      });
    });

    if (lineBuf.trim()) {
      handleBudgetLine(lineBuf, false);
    }

    return {
      exitCode,
      stdout,
      stderr,
      timedOut,
      budgetExceeded,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    while (cleanups.length) {
      try {
        cleanups.pop()!();
      } catch {
        // Best-effort cleanup
      }
    }
  }
}
