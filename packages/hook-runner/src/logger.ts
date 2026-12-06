import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '@nbcl/core/runtime';

/**
 * Fail-Open redacted log writer to `~/.nbcl/logs/hook-runner.log`.
 * Silently ignores any filesystem errors so logging never blocks a host.
 */
export function writeHookLog(
  nbclHome: string,
  level: 'INFO' | 'WARN' | 'ERROR',
  message: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    const logsDir = join(nbclHome, 'logs');
    mkdirSync(logsDir, { recursive: true });
    const ts = new Date().toISOString();
    const safeMsg = redact(message, env).replace(/\r?\n/g, ' ');
    appendFileSync(join(logsDir, 'hook-runner.log'), `[${ts}] [${level}] ${safeMsg}\n`, 'utf8');
  } catch {
    // Fail-Open: unwritable disk or permission errors must never throw
  }
}
