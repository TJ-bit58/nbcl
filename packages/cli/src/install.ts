import { parseArgs } from 'node:util';
import { installHosts, type HostSelection, type InstallReport } from '@nbcl/adapters';
import { ConfigError, loadProfiles, type ProfileSet } from '@nbcl/core';
import { resolveHookRunnerBundlePath } from './bundle-path.js';
import { formatAction, heading, parseHostSelection, renderFileChanges, table, toAscii } from './format.js';

export interface InstallContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  color: boolean;
}

export const INSTALL_HELP = `Usage: nbcl install [options]

Deploy the fixed NBCL Hook Runner shim (~/.nbcl/bin/nbcl-hook.mjs) and
incrementally register orthogonal hooks for detected hosts without touching
CC Switch managed files.

Options:
  --host <claude|codex|all>  Target host(s) (default: all; skips uninstalled hosts)
  --node-path <path>         Override the node executable written into hook configs
  --dry-run                  Preview exact changes without writing any files
  -h, --help                 Show this help
`;

function parseInstallArgs(argv: string[]): {
  host: HostSelection;
  nodePath?: string;
  dryRun: boolean;
  help: boolean;
} {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        host: { type: 'string' },
        'node-path': { type: 'string' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (positionals.length) {
      throw new ConfigError(`Unexpected argument: ${positionals[0]}`);
    }
    const host = parseHostSelection(values.host);
    if (values['node-path'] !== undefined && values['node-path'].trim() === '') {
      throw new ConfigError('--node-path must be a non-empty path.');
    }
    return {
      host,
      nodePath: values['node-path'],
      dryRun: values['dry-run'] === true,
      help: values.help === true,
    };
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`${(e as Error).message}\nRun "nbcl install --help" for usage.`);
  }
}

export function renderInstallText(report: InstallReport, color: boolean): string {
  const h = (t: string): string => heading(t, color);
  const out: string[] = [];
  out.push(h(report.dryRun ? 'NBCL install (dry-run preview)' : 'NBCL install'), '');
  out.push(`NBCL Home: ${toAscii(report.nbclHome)}`);
  out.push(`Shim:      ${toAscii(report.shimPath)} (${formatAction(report.shimAction, report.dryRun)})`);
  out.push(`Node:      ${toAscii(report.node.command)} (source: ${report.node.source})`, '');

  out.push(h('Hosts'));
  out.push(
    table(
      ['Host', 'Status', 'Backup', 'Detail'],
      report.hosts.map((host) => [
        host.host,
        host.status === 'skipped' ? 'skipped' : formatAction(host.status, report.dryRun),
        host.backupStatus ?? '-',
        toAscii(
          host.status === 'skipped'
            ? (host.reason ?? 'skipped')
            : `${host.events.length} hook events configured`,
        ),
      ]),
    ),
    '',
  );

  out.push(
    ...renderFileChanges(report.hosts, report.dryRun, color, 'Planned File Changes (no files written)'),
  );

  const notices = report.hosts.flatMap((host) => host.postInstallNotices);
  if (notices.length > 0) {
    out.push(h('Next Steps'));
    for (const n of notices) out.push(`- ${toAscii(n)}`);
    out.push('');
  }

  if (report.hosts.every((host) => host.status === 'skipped')) {
    out.push('No supported hosts were detected. Use --host claude or --host codex to install explicitly.', '');
  }

  return out.join('\n');
}

export async function runInstall(argv: string[], ctx: InstallContext): Promise<{ stdout: string }> {
  const args = parseInstallArgs(argv);
  if (args.help) return { stdout: INSTALL_HELP };

  let profiles: ProfileSet | undefined;
  try {
    profiles = loadProfiles({ repoDir: ctx.cwd, env: ctx.env });
  } catch {
    profiles = undefined;
  }

  const report = installHosts({
    host: args.host,
    nodePath: args.nodePath,
    dryRun: args.dryRun,
    env: ctx.env,
    bundleSourcePath: resolveHookRunnerBundlePath(),
    profiles,
  });

  return { stdout: renderInstallText(report, ctx.color) };
}
