import { execSync } from 'node:child_process';
export default function setup(): void {
  execSync('pnpm -r build', { stdio: 'inherit' });
}
