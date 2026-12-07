import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const rootDir = resolve(import.meta.dirname, '..');
const packagesDir = join(rootDir, 'packages');
const stagedOnly = process.argv.includes('--staged');

const allPackages = readdirSync(packagesDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(packagesDir, d.name, 'tsconfig.json')))
  .map((d) => d.name)
  .sort();

function selectTargetPackages() {
  if (!stagedOnly) return allPackages;

  let staged = [];
  try {
    const out = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], {
      cwd: rootDir,
      encoding: 'utf8',
    });
    staged = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return allPackages;
  }

  const tsRelevant = staged.filter(
    (f) => /\.(?:[cm]?tsx?)$/i.test(f) || /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/i.test(f),
  );
  if (tsRelevant.length === 0) return [];

  if (!existsSync(join(packagesDir, 'core', 'dist', 'index.d.ts'))) {
    console.log(
      '[nbcl typecheck] workspace dist/ not built yet; skipping pre-commit typecheck (run "pnpm build" first).',
    );
    return [];
  }

  if (tsRelevant.some((f) => f === 'tsconfig.base.json')) {
    return allPackages;
  }

  const touched = new Set();
  for (const file of tsRelevant) {
    const m = /^packages\/([^/]+)\//.exec(file);
    if (m && allPackages.includes(m[1])) {
      touched.add(m[1]);
    }
  }
  return [...touched].sort();
}

const targets = selectTargetPackages();
if (targets.length === 0) {
  process.exit(0);
}

const require = createRequire(import.meta.url);
const tscBin = require.resolve('typescript/bin/tsc');

const results = await Promise.all(
  targets.map(
    (pkg) =>
      new Promise((resolvePromise) => {
        const tsconfig = join(packagesDir, pkg, 'tsconfig.json');
        const child = spawn(process.execPath, [tscBin, '--noEmit', '-p', tsconfig], {
          cwd: rootDir,
          stdio: 'inherit',
        });
        child.on('error', (err) => {
          console.error(`[nbcl typecheck] failed to spawn tsc for ${pkg}:`, err.message);
          resolvePromise(1);
        });
        child.on('close', (code) => resolvePromise(code ?? 1));
      }),
  ),
);

const failed = results.find((code) => code !== 0);
if (failed !== undefined) {
  process.exit(failed);
}
