import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolves the built single-file ESM Hook Runner bundle (`nbcl-hook.mjs`) from `@nbcl/hook-runner`.
 */
export function resolveHookRunnerBundlePath(): string {
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve('@nbcl/hook-runner/package.json');
    const candidate = join(dirname(pkgPath), 'dist', 'nbcl-hook.mjs');
    if (existsSync(candidate)) return candidate;
  } catch {
    // Fallback to sibling monorepo layout
  }
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '../../hook-runner/dist/nbcl-hook.mjs');
}
