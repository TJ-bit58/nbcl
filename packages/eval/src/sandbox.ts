import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT_RUNTIME, NbclError, redact } from '@nbcl/core';
import type { BenchmarkTask, BoundaryViolation } from './types.js';

export interface GitSandbox {
  dir: string;
  /** Initial fixture commit SHA so diff assertions hold even if the agent runs `git commit`. */
  baseRef: string;
  cleanup(): void;
}

export interface SandboxEvaluation {
  verifyPassed: boolean;
  verifyExitCode: number;
  verifyOutput: string;
  boundaryPassed: boolean;
  boundaryViolations: BoundaryViolation[];
  changedFiles: string[];
  workspaceDiff: string;
}

function runGit(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync('git', args, {
    cwd,
    env: {
      ...env,
      GIT_TERMINAL_PROMPT: '0',
    },
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  if (res.error) {
    throw new NbclError(`Failed to execute git ${args.join(' ')}: ${res.error.message}`, EXIT_RUNTIME);
  }
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  };
}

export function safeRemoveDir(dirPath: string): void {
  if (!existsSync(dirPath)) return;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return;
    } catch {
      // Best-effort retry on transient Windows locks
    }
  }
}

export function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function matchesPathRule(filePath: string, rule: string): boolean {
  const normFile = normalizePosixPath(filePath);
  const normRule = normalizePosixPath(rule);
  if (!normRule) return false;
  return normFile === normRule || normFile.startsWith(`${normRule}/`);
}

export function formatBoundaryViolation(v: BoundaryViolation): string {
  return `${v.kind}:${v.file}`;
}

/**
 * Creates a zero-Docker isolated temporary Git sandbox from a benchmark task's fixture directory.
 */
export function createGitSandbox(fixtureDir: string, env: NodeJS.ProcessEnv = process.env): GitSandbox {
  const dir = mkdtempSync(join(tmpdir(), 'nbcl-eval-sandbox-'));
  let baseRef: string;
  try {
    cpSync(fixtureDir, dir, { recursive: true });
    const init = runGit(dir, ['init'], env);
    if (init.status !== 0) {
      throw new NbclError(`git init failed in sandbox ${dir}: ${init.stderr}`, EXIT_RUNTIME);
    }
    runGit(dir, ['-c', 'core.autocrlf=false', 'add', '-A'], env);
    const commit = runGit(
      dir,
      [
        '-c',
        'user.name=nbcl-eval',
        '-c',
        'user.email=eval@nbcl.local',
        '-c',
        'core.autocrlf=false',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--no-verify',
        '--no-gpg-sign',
        '--allow-empty',
        '-m',
        'initial fixture',
      ],
      env,
    );
    if (commit.status !== 0) {
      throw new NbclError(`git commit failed in sandbox ${dir}: ${commit.stderr}`, EXIT_RUNTIME);
    }
    const rev = runGit(dir, ['rev-parse', 'HEAD'], env);
    baseRef = rev.status === 0 && rev.stdout.trim() ? rev.stdout.trim() : 'HEAD';
  } catch (err) {
    safeRemoveDir(dir);
    throw err;
  }

  return {
    dir,
    baseRef,
    cleanup: () => safeRemoveDir(dir),
  };
}

/**
 * Evaluates a completed sandbox against deterministic boundary assertions (`git diff <baseRef>`)
 * and the task's deterministic verification command/script, extracting a redacted `workspace.diff`.
 */
export function evaluateSandbox(
  sandbox: Pick<GitSandbox, 'dir' | 'baseRef'>,
  task: BenchmarkTask,
  env: NodeJS.ProcessEnv = process.env,
): SandboxEvaluation {
  const { dir: sandboxDir, baseRef } = sandbox;
  // Mark untracked files with intent-to-add so both `--name-only` and `git diff <baseRef>` capture new files
  // and remain immune to any commits made by the agent inside the sandbox.
  runGit(sandboxDir, ['add', '-N', '.'], env);
  const nameOnly = runGit(sandboxDir, ['diff', '--name-only', baseRef], env);

  const changedSet = new Set<string>();
  for (const raw of nameOnly.stdout.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    changedSet.add(normalizePosixPath(trimmed));
  }
  const changedFiles = [...changedSet].sort((a, b) => a.localeCompare(b));

  const boundaryViolations: BoundaryViolation[] = [];
  for (const file of changedFiles) {
    if (task.protected_files.some((rule) => matchesPathRule(file, rule))) {
      boundaryViolations.push({ kind: 'protected', file });
    } else if (task.allowed_files && !task.allowed_files.some((rule) => matchesPathRule(file, rule))) {
      boundaryViolations.push({ kind: 'outside_allowed', file });
    }
  }

  const diffRes = runGit(sandboxDir, ['diff', baseRef], env);
  const workspaceDiff = redact(diffRes.stdout, env);

  // Run deterministic verification script or command inside sandbox
  const verifyEnv: NodeJS.ProcessEnv = {
    ...env,
    NBCL_DISABLED: '1',
  };

  let verifyExitCode = -1;
  let rawVerifyOutput = '';
  if (task.verify_script) {
    const res = spawnSync(process.execPath, [task.verify_script], {
      cwd: sandboxDir,
      env: verifyEnv,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    verifyExitCode = res.status ?? (res.error ? 1 : -1);
    rawVerifyOutput = `${res.stdout ?? ''}${res.stderr ? `\n${res.stderr}` : ''}${res.error ? `\n${res.error.message}` : ''}`;
  } else if (task.verify_command) {
    const res = spawnSync(task.verify_command, {
      cwd: sandboxDir,
      env: verifyEnv,
      shell: true,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    verifyExitCode = res.status ?? (res.error ? 1 : -1);
    rawVerifyOutput = `${res.stdout ?? ''}${res.stderr ? `\n${res.stderr}` : ''}${res.error ? `\n${res.error.message}` : ''}`;
  }

  return {
    verifyPassed: verifyExitCode === 0,
    verifyExitCode,
    verifyOutput: redact(rawVerifyOutput.trim(), env),
    boundaryPassed: boundaryViolations.length === 0,
    boundaryViolations,
    changedFiles,
    workspaceDiff,
  };
}
