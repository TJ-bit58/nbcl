import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach } from 'vitest';

const BIN = resolve(__dirname, '../packages/cli/dist/bin.js');
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

export interface Sandbox {
  root: string;
  home: string; // = NBCL_HOME (~/.nbcl)
  homeDir: string; // = HOME / USERPROFILE (~)
  repo: string;
  file(rel: string, content: string): void;
  homeFile(rel: string, content: string): void;
  userFile(rel: string, content: string): void;
  projectFile(rel: string, content: string): void;
  nbcl(args: string[], extraEnv?: Record<string, string>): { code: number; stdout: string; stderr: string };
  nbclAsync(
    args: string[],
    extraEnv?: Record<string, string>,
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  json(args: string[], extraEnv?: Record<string, string>): any;
  jsonAsync(args: string[], extraEnv?: Record<string, string>): Promise<any>;
}

export function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'nbcl-test-'));
  dirs.push(root);
  const homeDir = join(root, 'home');
  const home = join(homeDir, '.nbcl');
  const repo = join(root, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const put = (base: string) => (rel: string, content: string) => {
    const p = join(base, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  const makeEnv = (extraEnv: Record<string, string> = {}): Record<string, string> => ({
    PATH: process.env.PATH ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    NBCL_HOME: home,
    HOME: homeDir,
    USERPROFILE: homeDir,
    NBCL_CC_SWITCH_PORT: '0',
    ...extraEnv,
  });
  const nbcl = (args: string[], extraEnv: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd: repo, env: makeEnv(extraEnv), encoding: 'utf8' });
    return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
  };
  const nbclAsync = (args: string[], extraEnv: Record<string, string> = {}) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [BIN, ...args], {
        cwd: repo,
        env: makeEnv(extraEnv),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c: string) => (stdout += c));
      child.stderr.on('data', (c: string) => (stderr += c));
      child.on('error', rejectPromise);
      child.on('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
    });
  return {
    root,
    home,
    homeDir,
    repo,
    file: put(root),
    homeFile: put(homeDir),
    userFile: put(home),
    projectFile: put(join(repo, '.nbcl')),
    nbcl,
    nbclAsync,
    json(args, extraEnv) {
      const r = nbcl(['explain', ...args, '--json'], extraEnv);
      if (r.code !== 0) throw new Error(`explain failed (${r.code}): ${r.stderr}`);
      return JSON.parse(r.stdout);
    },
    async jsonAsync(args, extraEnv) {
      const r = await nbclAsync(['explain', ...args, '--json'], extraEnv);
      if (r.code !== 0) throw new Error(`explain failed (${r.code}): ${r.stderr}`);
      return JSON.parse(r.stdout);
    },
  };
}

export const ruleIds = (rep: any): string[] => rep.rules.map((r: any) => r.id);
export const skippedIds = (rep: any, reason?: string): string[] =>
  rep.skipped.filter((s: any) => !reason || s.reason === reason).map((s: any) => s.id);

export function ruleMd(id: string, body: string, extra = ''): string {
  return `---\nid: ${id}\npriority: 30\n${extra}evidence:\n  level: hypothesis\n  source: test\n---\n${body}\n`;
}
