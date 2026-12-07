import { execSync } from 'node:child_process';

export default function setup(): void {
  if (process.env.NBCL_SKIP_TEST_BUILD === '1') return;
  execSync('pnpm -r build', { stdio: 'inherit' });
}
