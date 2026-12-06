import { EXIT_OK, EXIT_RUNTIME, EXIT_USAGE, NbclError, redact } from '@nbcl/core';
import { runDoctor } from './doctor.js';
import { runEvalCommand } from './eval.js';
import { runExplain } from './explain.js';
import { useColor } from './format.js';
import { runGateway } from './gateway.js';
import { runInstall } from './install.js';
import { runProbe } from './probe.js';
import { runLaunch } from './run.js';
import { runUninstall } from './uninstall.js';

export const HELP = `nbcl - Native Behavior Compatibility Layer

Usage: nbcl <command> [options]

Core commands:
  install      Install NBCL fixed shim and orthogonal hooks into detected hosts
  uninstall    Remove NBCL hooks (with optional --restore-backup / --purge)
  probe        Run 4 on-demand micro-probes (<500 tokens) and save capability evidence
  doctor       Diagnose Node/hosts, shim, hooks, CC Switch :15721 and schemas
  explain      Show resolved profiles, rules, manifest and token budget
  run          Launch claude or codex through an ephemeral process-level thin gateway

Advanced commands:
  gateway      Start the local thin gateway (same-protocol passthrough & normalizer)
  eval         Run deterministic B/C headless benchmarks and evaluate MVP gate

Exit codes: 0 success, 1 runtime/I-O error, 2 argument or schema error, 3 doctor/eval gate failed.
Run "nbcl <command> --help" for command options.
`;

export interface Io {
  write(stream: 'stdout' | 'stderr', text: string): void;
  isTTY: boolean;
}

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
    const color = useColor({ isTTY: io.isTTY }, env);
    if (cmd === 'install') {
      const result = await runInstall(rest, { cwd, env, color });
      out(result.stdout);
      return EXIT_OK;
    }
    if (cmd === 'uninstall') {
      const result = await runUninstall(rest, { env, color });
      out(result.stdout);
      return EXIT_OK;
    }
    if (cmd === 'probe') {
      const result = await runProbe(rest, { cwd, env, color });
      out(result.stdout);
      return EXIT_OK;
    }
    if (cmd === 'doctor') {
      const result = await runDoctor(rest, { cwd, env, color });
      out(result.stdout);
      return result.exitCode;
    }
    if (cmd === 'explain') {
      const result = await runExplain(rest, { cwd, env, color });
      out(result.stdout);
      return EXIT_OK;
    }
    if (cmd === 'run') {
      return await runLaunch(rest, { cwd, env, writeStdout: out });
    }
    if (cmd === 'gateway') {
      return await runGateway(rest, { cwd, env, color, writeStdout: out });
    }
    if (cmd === 'eval') {
      const result = await runEvalCommand(rest, { cwd, env, color });
      out(result.stdout);
      return result.exitCode;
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
