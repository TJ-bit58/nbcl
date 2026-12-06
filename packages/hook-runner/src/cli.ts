import { writeSync } from 'node:fs';
import { cleanValue, type HostId } from '@nbcl/adapters';
import { writeHookLog } from './logger.js';
import { resolveNbclHome } from './profiles-runtime.js';
import { runHook } from './runner.js';

function writeStdoutSync(text: string): void {
  const buf = Buffer.from(text, 'utf8');
  let off = 0;
  while (off < buf.length) {
    try {
      off += writeSync(1, buf, off);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EAGAIN') throw e;
    }
  }
}

function parseCliArgs(argv: string[]): { host: HostId; event: string } {
  let hostRaw: string | undefined;
  let eventRaw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--host' && i + 1 < argv.length) {
      hostRaw = argv[++i];
    } else if (arg.startsWith('--host=')) {
      hostRaw = arg.slice('--host='.length);
    } else if (arg === '--event' && i + 1 < argv.length) {
      eventRaw = argv[++i];
    } else if (arg.startsWith('--event=')) {
      eventRaw = arg.slice('--event='.length);
    }
  }
  const host: HostId = hostRaw === 'codex' ? 'codex' : 'claude';
  return { host, event: eventRaw ?? '' };
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    data += chunk as string;
  }
  return data;
}

async function main(): Promise<void> {
  // Fast circuit breaker before reading stdin
  if (cleanValue(process.env.NBCL_DISABLED) === '1') {
    writeStdoutSync('{}');
    return;
  }

  const { host, event } = parseCliArgs(process.argv.slice(2));
  const rawStdin = await readStdin();
  const output = await runHook({
    host,
    event,
    rawStdin,
    cwd: process.cwd(),
    env: process.env,
  });
  writeStdoutSync(JSON.stringify(output));
}

main().catch((err: unknown) => {
  const nbclHome = resolveNbclHome(process.env);
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  writeHookLog(nbclHome, 'ERROR', `Unhandled Hook Runner error (Fail-Open): ${msg}`, process.env);
  try {
    writeStdoutSync('{}');
  } catch {
    // Ignore stdout write error in Fail-Open fallback
  }
  process.exitCode = 0;
});
