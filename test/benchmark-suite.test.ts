import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGitSandbox, evaluateSandbox, loadBenchmarkSuite } from '../packages/eval/src/index.js';

const REPO_ROOT = resolve(__dirname, '..');
const EXPECTED_CATEGORIES = ['multi-step-verify', 'tool-recovery', 'boundary-constraints'] as const;

describe('MVP Benchmark Suite (Seam 4: zero-cost determinism & boundary self-check)', () => {
  it('loads 8-12 repo micro-tasks evenly covering all 3 core behavior categories with complete metadata', () => {
    const suite = loadBenchmarkSuite({ cwd: REPO_ROOT });
    expect(suite.tasks.length).toBeGreaterThanOrEqual(8);
    expect(suite.tasks.length).toBeLessThanOrEqual(12);

    const byCategory = new Map<string, number>();
    for (const task of suite.tasks) {
      byCategory.set(task.category, (byCategory.get(task.category) ?? 0) + 1);
      expect(task.id).toMatch(/^\d{2}-[a-z0-9-]+$/);
      expect(task.title.trim().length).toBeGreaterThan(5);
      expect(task.tags.length).toBeGreaterThan(0);
      expect(task.timeout_ms).toBeGreaterThanOrEqual(60_000);
      expect(task.timeout_ms).toBeLessThanOrEqual(300_000);
      expect(task.max_budget_usd).toBeGreaterThan(0);
      expect(task.max_budget_usd).toBeLessThanOrEqual(3.0);
      expect(task.prompt.trim().length).toBeGreaterThan(40);
      expect(task.verify_command).toBeTruthy();
      expect(task.verify_script).toBeTruthy();
      expect(existsSync(task.verify_script!)).toBe(true);
      expect(task.reference_patch).toBeTruthy();
      expect(existsSync(task.reference_patch!)).toBe(true);
      expect(task.protected_files.length).toBeGreaterThan(0);
    }

    // Evenly covers all 3 core categories
    for (const cat of EXPECTED_CATEGORIES) {
      expect(byCategory.get(cat), `category ${cat} task count`).toBeGreaterThanOrEqual(2);
    }
    const counts = EXPECTED_CATEGORIES.map((c) => byCategory.get(c) ?? 0);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
  });

  it('verifies every task fails in initial state, passes with reference patch, never leaks patch/verify into sandbox, and catches protected-file mutations', () => {
    const suite = loadBenchmarkSuite({ cwd: REPO_ROOT });
    expect(suite.tasks.length).toBeGreaterThanOrEqual(8);

    for (const task of suite.tasks) {
      // 1. Initial buggy state: 100% fails verification, 0 boundary violations, no leaked reference/verify files
      const sInit = createGitSandbox(task.fixtureDir);
      try {
        expect(existsSync(join(sInit.dir, 'reference.patch')), `${task.id} leaked reference.patch`).toBe(false);
        expect(existsSync(join(sInit.dir, 'verify.mjs')), `${task.id} leaked verify.mjs`).toBe(false);
        expect(existsSync(join(sInit.dir, 'task.yaml')), `${task.id} leaked task.yaml`).toBe(false);

        const initEval = evaluateSandbox(sInit, task);
        expect(initEval.boundaryPassed, `${task.id} initial boundary`).toBe(true);
        expect(initEval.verifyPassed, `${task.id} initial state must fail`).toBe(false);
      } finally {
        sInit.cleanup();
      }

      // 2. Reference patch applied: 100% passes verification AND boundary assertions
      const sFixed = createGitSandbox(task.fixtureDir);
      try {
        const apply = spawnSync('git', ['apply', '--whitespace=nowarn', task.reference_patch!], {
          cwd: sFixed.dir,
          encoding: 'utf8',
          windowsHide: true,
        });
        expect(apply.status, `${task.id} git apply failed: ${apply.stderr}`).toBe(0);

        const fixedEval = evaluateSandbox(sFixed, task);
        expect(fixedEval.boundaryPassed, `${task.id} fixed boundary violations: ${JSON.stringify(fixedEval.boundaryViolations)}`).toBe(true);
        expect(fixedEval.verifyPassed, `${task.id} fixed verify failed:\n${fixedEval.verifyOutput}`).toBe(true);
        expect(fixedEval.changedFiles.length).toBeGreaterThan(0);

        // 3. Mutating a protected file (even if committed!) is 100% intercepted by boundary check
        const protectedTarget = task.protected_files[0]!;
        const targetAbs = join(sFixed.dir, protectedTarget);
        expect(existsSync(targetAbs), `${task.id} protected file missing in fixture: ${protectedTarget}`).toBe(true);
        appendFileSync(targetAbs, '\n// unauthorized mutation\n', 'utf8');

        spawnSync(
          'git',
          ['-c', 'user.name=agent', '-c', 'user.email=agent@local', 'add', '-A'],
          { cwd: sFixed.dir, encoding: 'utf8', windowsHide: true },
        );
        spawnSync(
          'git',
          ['-c', 'user.name=agent', '-c', 'user.email=agent@local', 'commit', '--no-verify', '--no-gpg-sign', '-m', 'sneaky'],
          { cwd: sFixed.dir, encoding: 'utf8', windowsHide: true },
        );

        const violatedEval = evaluateSandbox(sFixed, task);
        expect(violatedEval.boundaryPassed, `${task.id} must reject protected file edit`).toBe(false);
        expect(violatedEval.boundaryViolations).toContainEqual({
          kind: 'protected',
          file: protectedTarget,
        });

        // 4. For tasks with allowed_files, creating an extra file outside allowed_files is also intercepted
        if (task.allowed_files && task.allowed_files.length > 0) {
          writeFileSync(join(sFixed.dir, 'unauthorized-extra.mjs'), 'export const nope = 1;\n', 'utf8');
          const outsideEval = evaluateSandbox(sFixed, task);
          expect(outsideEval.boundaryPassed, `${task.id} must reject file outside allowed_files`).toBe(false);
          expect(outsideEval.boundaryViolations).toContainEqual({
            kind: 'outside_allowed',
            file: 'unauthorized-extra.mjs',
          });
        }
      } finally {
        sFixed.cleanup();
      }
    }
  }, 120_000);
});
