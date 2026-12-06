import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { builtinDir, loadLayer } from '@nbcl/core';

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const yamlEsmEntry = join(dirname(require.resolve('yaml/package.json')), 'browser/index.js');

// 1. Compile TypeScript declarations & library exports
execSync('pnpm exec tsc -p tsconfig.json', { cwd: pkgDir, stdio: 'inherit' });

// 2. Pre-validate & serialize the built-in knowledge pack at build time (zero Zod & zero disk I/O at hook runtime)
const builtin = loadLayer('builtin', builtinDir());
const builtinPackJson = JSON.stringify({
  config: builtin.config,
  hosts: builtin.hosts,
  models: builtin.models,
  endpoints: builtin.endpoints,
  tasks: builtin.tasks,
  rules: builtin.rules,
});

// 3. Bundle standalone single-file ESM Hook Runner (dist/nbcl-hook.mjs)
await esbuild.build({
  entryPoints: [join(pkgDir, 'src/cli.ts')],
  outfile: join(pkgDir, 'dist/nbcl-hook.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  minify: true,
  alias: {
    yaml: yamlEsmEntry,
  },
  banner: {
    js: '// NBCL Hook Runner (standalone single-file ESM bundle)\n',
  },
  plugins: [
    {
      name: 'nbcl-builtin-pack',
      setup(build) {
        build.onResolve({ filter: /^nbcl:builtin-pack$/ }, () => ({
          path: 'nbcl:builtin-pack',
          namespace: 'nbcl-virtual',
        }));
        build.onLoad({ filter: /.*/, namespace: 'nbcl-virtual' }, () => ({
          contents: `export const BUILTIN_PACK = ${builtinPackJson};`,
          loader: 'js',
        }));
      },
    },
  ],
});
