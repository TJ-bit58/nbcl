import type { FileChangePreview, HostSelection } from '@nbcl/adapters';
import { ConfigError } from '@nbcl/core';

/** ASCII table (safe for Windows PowerShell 5.1 code pages). */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const sep = '+' + widths.map((w) => '-'.repeat(w + 2)).join('+') + '+';
  const line = (cells: string[]): string => '| ' + cells.map((c, i) => c.padEnd(widths[i]!)).join(' | ') + ' |';
  return [sep, line(headers), sep, ...rows.map(line), sep].join('\n');
}

export function useColor(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv): boolean {
  return !!stream.isTTY && !env.NO_COLOR && env.TERM !== 'dumb';
}

export function heading(text: string, color: boolean): string {
  return color ? `\u001b[1m${text}\u001b[0m` : text;
}

export function toAscii(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '?');
}

export function toAsciiMultiline(text: string): string {
  return text.replace(/[^\t\n\r\x20-\x7e]/g, '?');
}

export function parseHostSelection(rawHost: string | undefined): HostSelection {
  const val = rawHost ?? 'all';
  if (val !== 'claude' && val !== 'codex' && val !== 'all') {
    throw new ConfigError(`Invalid --host "${val}". Expected one of: claude, codex, all.`);
  }
  return val;
}

export function formatAction(action: string, dryRun: boolean): string {
  return dryRun && action !== 'unchanged' ? `would-${action}` : action;
}

export function renderFileChanges(
  hosts: Array<{ host: string; changes: FileChangePreview[] }>,
  dryRun: boolean,
  color: boolean,
  emptyLabel: string,
): string[] {
  const out: string[] = [];
  const rows: string[][] = [];
  const previews: Array<{ host: string; path: string; preview: string }> = [];

  for (const h of hosts) {
    for (const c of h.changes) {
      rows.push([h.host, formatAction(c.action, dryRun), toAscii(c.path), toAscii(c.summary)]);
      if (dryRun && c.preview) {
        previews.push({ host: h.host, path: c.path, preview: c.preview });
      }
    }
  }
  if (rows.length > 0) {
    out.push(heading(dryRun ? emptyLabel : 'File Changes', color));
    out.push(table(['Host', 'Action', 'Path', 'Summary'], rows), '');
  }
  if (previews.length > 0) {
    out.push(heading('Dry-Run Change Preview', color));
    for (const p of previews) {
      out.push(`--- [${p.host}] ${toAscii(p.path)} ---`);
      out.push(toAsciiMultiline(p.preview), '');
    }
  }
  return out;
}
