import { EXIT_OK, EXIT_RUNTIME, EXIT_USAGE, NbclError, redact } from '@nbcl/core';
import { runExplain } from './explain.js';
import { useColor } from './format.js';

export const HELP = `nbcl - Native Behavior Compatibility Layer

Usage: nbcl <command> [options]

Core commands:
  install      Install NBCL into detected hosts (planned)
  uninstall    Remove NBCL from hosts (planned)
  doctor       Diagnose the local setup (planned)
  explain      Show resolved profiles, rules, manifest and token budget

Advanced commands:
  probe        Measure endpoint capabilities (planned)
  run          Launch a host through a temporary gateway (planned)
  gateway      Manage the thin gateway (planned)
  eval         Run the B/C benchmark (planned)

Exit codes: 0 success, 1 runtime/I-O error, 2 argument or schema error.
Run "nbcl <command> --help" for command options.
`;

export interface Io {
  write(stream: 'stdout' | 'stderr', text: string): void;
  isTTY: boolean;
}

const PLANNED = new Set(['install', 'uninstall', 'doctor', 'probe', 'run', 'gateway', 'eval']);

/** Runs the CLI. Every byte written passes through the zero-secret redaction pipeline. */
export async function run(argv: string[], env: NodeJS.ProcessEnv, cwd: string, io: Io): Promise<number> {
  const out = (t: string): void => io.write('stdout', redact(t, env));
  const err = (t: string): void => io.write('stderr', redact(t, env));
  try {
    const [cmd, ...rest] = argv;
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
      out(HELP);
      return cmd ? EXIT_OK : EXIT_USAGE;
    }
    if (cmd === 'explain') {
      const result = await runExplain(rest, { cwd, env, color: useColor({ isTTY: io.isTTY }, env) });
      out(result.stdout);
      return EXIT_OK;
    }
    if (PLANNED.has(cmd)) {
      err(`nbcl ${cmd}: not implemented in this build yet.\n`);
      return EXIT_RUNTIME;
    }
    err(`Unknown command "${cmd}".\n\n${HELP}`);
    return EXIT_USAGE;
  } catch (e) {
    if (e instanceof NbclError) {
      err(`nbcl: ${e.message}\n`);
      return e.exitCode;
    }
    err(`nbcl: unexpected error: ${(e as Error).message}\n`);
    return EXIT_RUNTIME;
  }
}
