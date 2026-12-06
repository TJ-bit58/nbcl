import { parseArgs } from 'node:util';
import { uninstallHosts, type HostSelection, type UninstallReport } from '@nbcl/adapters';
import { ConfigError } from '@nbcl/core';
import { formatAction, heading, parseHostSelection, renderFileChanges, table, toAscii } from './format.js';

export interface UninstallContext {
  env: NodeJS.ProcessEnv;
  color: boolean;
}

export const UNINSTALL_HELP = `Usage: nbcl uninstall [options]

Surgically remove NBCL hooks from hosts while preserving user hooks, CC Switch
fields, and ~/.nbcl/capabilities.local.yaml.

Options:
  --host <claude|codex|all>  Target host(s) (default: all)
  --restore-backup           Restore original shared host files from ~/.nbcl/backups/
  --purge                    Also delete all local data under ~/.nbcl/
  --dry-run                  Preview exact changes without modifying or deleting files
  -h, --help                 Show this help
`;

function parseUninstallArgs(argv: string[]): {
  host: HostSelection;
  restoreBackup: boolean;
  purge: boolean;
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
        'restore-backup': { type: 'boolean' },
        purge: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (positionals.length) {
      throw new ConfigError(`Unexpected argument: ${positionals[0]}`);
    }
    return {
      host: parseHostSelection(values.host),
      restoreBackup: values['restore-backup'] === true,
      purge: values.purge === true,
      dryRun: values['dry-run'] === true,
      help: values.help === true,
    };
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError(`${(e as Error).message}\nRun "nbcl uninstall --help" for usage.`);
  }
}

export function renderUninstallText(report: UninstallReport, color: boolean): string {
  const h = (t: string): string => heading(t, color);
  const out: string[] = [];
  out.push(h(report.dryRun ? 'NBCL uninstall (dry-run preview)' : 'NBCL uninstall'), '');
  out.push(`NBCL Home: ${toAscii(report.nbclHome)}`);
  out.push(
    `Mode:      ${report.restoreBackup ? 'restore-backup' : 'surgical'}${report.purge ? ' + purge' : ''}`,
  );
  out.push(
    `Shim:      ${toAscii(report.shimPath)} (${
      report.shimRemoved ? (report.dryRun ? 'would-delete' : 'deleted') : 'kept'
    })`,
  );
  if (report.purge) {
    out.push(
      `Purge:     ${toAscii(report.nbclHome)} (${
        report.purgedNbclHome ? (report.dryRun ? 'would-delete' : 'deleted') : 'not present'
      })`,
    );
  }
  out.push('');

  out.push(h('Hosts'));
  out.push(
    table(
      ['Host', 'Status', 'Backup Restore', 'Removed Hooks'],
      report.hosts.map((host) => [
        host.host,
        formatAction(host.status, report.dryRun),
        host.restoreStatus ?? '-',
        String(host.removedHooks),
      ]),
    ),
    '',
  );

  out.push(
    ...renderFileChanges(report.hosts, report.dryRun, color, 'Planned File Changes (no files modified)'),
  );

  return out.join('\n');
}

export async function runUninstall(argv: string[], ctx: UninstallContext): Promise<{ stdout: string }> {
  const args = parseUninstallArgs(argv);
  if (args.help) return { stdout: UNINSTALL_HELP };

  const report = uninstallHosts({
    host: args.host,
    restoreBackup: args.restoreBackup,
    purge: args.purge,
    dryRun: args.dryRun,
    env: ctx.env,
  });

  return { stdout: renderUninstallText(report, ctx.color) };
}
