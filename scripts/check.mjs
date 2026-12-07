import { spawnSync } from 'node:child_process';

const steps = [
  { name: 'build', args: ['run', 'build'] },
  { name: 'typecheck', args: ['run', 'typecheck'] },
  { name: 'test', args: ['run', 'test'], env: { NBCL_SKIP_TEST_BUILD: '1' } },
];

for (const step of steps) {
  console.log(`\n[nbcl check] running: pnpm ${step.args.join(' ')}`);
  const res = spawnSync('pnpm', step.args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, ...step.env },
  });
  if (res.error) {
    console.error(`[nbcl check] failed to launch ${step.name}:`, res.error.message);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}
