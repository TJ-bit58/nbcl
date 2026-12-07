import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, EXIT_RUNTIME, NbclError } from '@nbcl/core';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { normalizePosixPath } from './sandbox.js';
import type { BenchmarkTask } from './types.js';

const HostEnum = z.enum(['claude', 'codex']);

export const BenchmarkTaskYamlSchema = z
  .object({
    id: z.string().min(1).optional(),
    title: z.string().min(1),
    category: z.string().min(1).default('general'),
    tags: z.array(z.string().min(1)).default([]),
    hosts: z.array(HostEnum).min(1).optional(),
    timeout_ms: z.number().int().positive().default(180_000),
    max_budget_usd: z.number().positive().default(1.0),
    max_tokens: z.number().int().positive().optional(),
    prompt: z.string().min(1).optional(),
    prompt_file: z.string().min(1).optional(),
    verify_command: z.string().min(1).optional(),
    verify_script: z.string().min(1).optional(),
    reference_patch: z.string().min(1).optional(),
    protected_files: z.array(z.string().min(1)).default([]),
    allowed_files: z.array(z.string().min(1)).optional(),
  })
  .strict();

export interface LoadSuiteOptions {
  cwd: string;
  suiteFilter?: string;
}

export interface LoadedBenchmarkSuite {
  suiteDir: string;
  tasks: BenchmarkTask[];
}

function defaultPackageBenchmarksDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '../../../benchmarks');
}

export function resolveBenchmarkSuiteDir(opts: LoadSuiteOptions): {
  suiteDir: string;
  effectiveFilter?: string;
} {
  // If --suite points directly to an existing directory on disk, treat it as the suite directory.
  if (opts.suiteFilter) {
    const maybeDir = resolve(opts.cwd, opts.suiteFilter);
    if (existsSync(maybeDir) && statSync(maybeDir).isDirectory()) {
      return { suiteDir: maybeDir, effectiveFilter: undefined };
    }
  }

  const cwdBench = join(opts.cwd, 'benchmarks');
  if (existsSync(cwdBench) && statSync(cwdBench).isDirectory()) {
    return { suiteDir: cwdBench, effectiveFilter: opts.suiteFilter };
  }

  const repoBench = defaultPackageBenchmarksDir();
  if (existsSync(repoBench) && statSync(repoBench).isDirectory()) {
    return { suiteDir: repoBench, effectiveFilter: opts.suiteFilter };
  }

  throw new NbclError(
    `No benchmark suite directory found. Expected "./benchmarks" or pass "--suite <dir-or-filter>".`,
    EXIT_RUNTIME,
  );
}

function parseTaskYamlFile(taskDir: string, folderName: string): BenchmarkTask {
  const yamlPath = join(taskDir, 'task.yaml');
  let rawYaml: unknown;
  try {
    rawYaml = parseYaml(readFileSync(yamlPath, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Invalid YAML in ${yamlPath}: ${(err as Error).message}`);
  }

  const parsed = BenchmarkTaskYamlSchema.safeParse(rawYaml);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? issue.path.join('.') : 'root';
    throw new ConfigError(`Invalid benchmark task schema in ${yamlPath} (${path}): ${issue?.message ?? 'invalid'}`);
  }

  const data = parsed.data;
  const id = data.id ?? folderName;

  let prompt = data.prompt;
  if (!prompt) {
    const promptFile = join(taskDir, data.prompt_file ?? 'prompt.md');
    if (!existsSync(promptFile)) {
      throw new ConfigError(`Benchmark task "${id}" (${yamlPath}) must specify "prompt" or provide ${promptFile}.`);
    }
    prompt = readFileSync(promptFile, 'utf8').trim();
    if (!prompt) {
      throw new ConfigError(`Benchmark task "${id}" prompt file ${promptFile} is empty.`);
    }
  }

  if (!data.verify_command && !data.verify_script) {
    throw new ConfigError(
      `Benchmark task "${id}" (${yamlPath}) must define at least one of "verify_command" or "verify_script".`,
    );
  }

  let verifyScriptAbs: string | undefined;
  if (data.verify_script) {
    verifyScriptAbs = resolve(taskDir, data.verify_script);
    if (!existsSync(verifyScriptAbs)) {
      throw new ConfigError(`Benchmark task "${id}" verify_script not found: ${verifyScriptAbs}`);
    }
  }

  let referencePatchAbs: string | undefined;
  if (data.reference_patch) {
    referencePatchAbs = resolve(taskDir, data.reference_patch);
    if (!existsSync(referencePatchAbs)) {
      throw new ConfigError(`Benchmark task "${id}" reference_patch not found: ${referencePatchAbs}`);
    }
  } else {
    const defaultPatch = join(taskDir, 'reference.patch');
    if (existsSync(defaultPatch)) {
      referencePatchAbs = defaultPatch;
    }
  }

  const fixtureDir = join(taskDir, 'fixture');
  if (!existsSync(fixtureDir) || !statSync(fixtureDir).isDirectory()) {
    throw new ConfigError(`Benchmark task "${id}" is missing fixture directory: ${fixtureDir}`);
  }

  return {
    id,
    title: data.title,
    category: data.category,
    tags: data.tags,
    hosts: data.hosts,
    timeout_ms: data.timeout_ms,
    max_budget_usd: data.max_budget_usd,
    max_tokens: data.max_tokens,
    prompt,
    verify_command: data.verify_command,
    verify_script: verifyScriptAbs,
    reference_patch: referencePatchAbs,
    protected_files: data.protected_files.map(normalizePosixPath),
    allowed_files: data.allowed_files?.map(normalizePosixPath),
    fixtureDir,
    taskDir,
  };
}

function matchesFilter(task: BenchmarkTask, filter: string): boolean {
  const terms = filter
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (terms.length === 0) return true;
  const idLower = task.id.toLowerCase();
  const catLower = task.category.toLowerCase();
  const tagLowers = task.tags.map((t) => t.toLowerCase());
  return terms.some(
    (term) =>
      idLower === term ||
      idLower.includes(term) ||
      catLower === term ||
      tagLowers.includes(term),
  );
}

/**
 * Discovers, validates, and filters deterministic micro-tasks from a Benchmark Suite directory.
 */
export function loadBenchmarkSuite(opts: LoadSuiteOptions): LoadedBenchmarkSuite {
  const { suiteDir, effectiveFilter } = resolveBenchmarkSuiteDir(opts);
  const entries = readdirSync(suiteDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  const tasks: BenchmarkTask[] = [];
  const seenIds = new Set<string>();

  for (const folder of entries) {
    const taskDir = join(suiteDir, folder);
    if (!existsSync(join(taskDir, 'task.yaml'))) continue;
    const task = parseTaskYamlFile(taskDir, folder);
    if (seenIds.has(task.id)) {
      throw new ConfigError(`Duplicate benchmark task id "${task.id}" in ${suiteDir}.`);
    }
    seenIds.add(task.id);
    tasks.push(task);
  }

  if (tasks.length === 0) {
    throw new NbclError(`No benchmark tasks (subdirectories with task.yaml) found in ${suiteDir}.`, EXIT_RUNTIME);
  }

  const filtered = effectiveFilter ? tasks.filter((t) => matchesFilter(t, effectiveFilter)) : tasks;
  if (filtered.length === 0) {
    throw new ConfigError(
      `No benchmark tasks matched --suite "${effectiveFilter}" in ${suiteDir}. Available tasks: ${tasks.map((t) => t.id).join(', ')}`,
    );
  }

  return { suiteDir, tasks: filtered };
}
