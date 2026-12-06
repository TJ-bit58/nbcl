import { parseArgs } from 'node:util';
import { diagnoseEnvironment, type DoctorReport, type ProfileValidationResult } from '@nbcl/adapters';
import { ConfigError, EXIT_CHECK_FAILED, EXIT_OK, loadProfiles } from '@nbcl/core';
import { resolveHookRunnerBundlePath } from './bundle-path.js';
import { heading, table, toAscii } from './format.js';

export interface DoctorContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  color: boolean;
}

export const DOCTOR_HELP = `Usage: nbcl doctor [options]

Diagnose Node.js & host versions, shim integrity, dual-host hook registrations,
Codex /hooks approval reminder, CC Switch :15721 direct loopback connectivity,
Profile/Rule schemas, and redacted environment status.

Options:
  --strict    Treat warnings as failures (exit code 3)
  --json      Machine-readable JSON output
  -h, --help  Show this help

Exit codes:
  0  Passed (or warnings only without --strict)
  2  Invalid CLI argument
  3  One or more errors found (or warnings found with --strict)
`;

function parseDoctorArgs(argv: string[]): { strict: boolean; json: boolean; help: boolean } {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        strict: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (positionals.length) {
      throw new ConfigError(`Unexpected argument: ${positionals[0]}`);
    }
    return {
      strict: values.strict === true,
      json: values.json === true,
      help: values.help === true,
    };
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`${(e as Error).message}\nRun "nbcl doctor --help" for usage.`);
  }
}

export function renderDoctorText(report: DoctorReport, color: boolean): string {
  const h = (t: string): string => heading(t, color);
  const out: string[] = [];
  out.push(h(`NBCL doctor${report.strict ? ' (strict)' : ''}`), '');
  out.push(`Result:    ${report.passed ? 'PASS' : 'FAIL'} (ok=${report.summary.ok}, info=${report.summary.info}, warn=${report.summary.warnings}, error=${report.summary.errors})`);
  out.push(`NBCL Home: ${toAscii(report.nbclHome)}`);
  out.push(`Shim:      ${toAscii(report.shimPath)}`, '');

  out.push(h('Checks'));
  out.push(
    table(
      ['Check', 'Status', 'Summary', 'Detail'],
      report.checks.map((c) => [
        c.id,
        c.status.toUpperCase(),
        toAscii(c.summary),
        toAscii(c.detail),
      ]),
    ),
    '',
  );

  out.push(h('Environment (redacted)'));
  for (const [k, v] of Object.entries(report.env)) {
    out.push(`${k}=${toAscii(v)}`);
  }
  out.push('');

  return out.join('\n');
}

function makeProfileValidator(cwd: string, env: NodeJS.ProcessEnv): () => ProfileValidationResult {
  return () => {
    try {
      const set = loadProfiles({ repoDir: cwd, env });
      return {
        ok: true,
        summary: `Valid (${set.layers.join(' < ')})`,
        detail: `${set.hosts.size} hosts, ${set.models.size} models, ${set.endpoints.size} endpoints, ${set.rules.size} rules`,
        hostVersionRanges: {
          claude: set.hosts.get('claude')?.version_range,
          codex: set.hosts.get('codex')?.version_range,
        },
      };
    } catch (err) {
      return {
        ok: false,
        summary: 'Schema validation failed',
        detail: (err as Error).message,
      };
    }
  };
}

export async function runDoctor(
  argv: string[],
  ctx: DoctorContext,
): Promise<{ stdout: string; exitCode: number }> {
  const args = parseDoctorArgs(argv);
  if (args.help) return { stdout: DOCTOR_HELP, exitCode: EXIT_OK };

  const report = await diagnoseEnvironment({
    env: ctx.env,
    strict: args.strict,
    bundleSourcePath: resolveHookRunnerBundlePath(),
    validateProfiles: makeProfileValidator(ctx.cwd, ctx.env),
  });

  const stdout = args.json
    ? JSON.stringify(report, null, 2) + '\n'
    : renderDoctorText(report, ctx.color);

  return {
    stdout,
    exitCode: report.passed ? EXIT_OK : EXIT_CHECK_FAILED,
  };
}
