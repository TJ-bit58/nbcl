import { spawn, spawnSync, type ChildProcess, type StdioOptions } from 'node:child_process';
import { join } from 'node:path';

export function isWindowsBatchShim(binaryPath: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath);
}

/**
 * Escapes `cmd.exe` metacharacters with `^`.
 */
export function escapeWinCmdMeta(value: string): string {
  return value.replace(/([()\][%!^"`<>&|;, *?])/g, '^$1');
}

/**
 * Safely encodes an argument for Windows `.cmd`/`.bat` shims invoked through `cmd.exe /d /s /c`
 * using the `cross-spawn` MSVC quoting + double-caret escaping rule (handles quotes, `&`, `|`, `%VAR%`, spaces).
 */
export function escapeWinCmdArg(arg: string): string {
  let s = arg.replace(/\r?\n/g, ' ');
  s = s.replace(/(\\*)"/g, '$1$1\\"');
  s = s.replace(/(\\*)$/, '$1$1');
  s = `"${s}"`;
  s = escapeWinCmdMeta(s);
  s = escapeWinCmdMeta(s);
  return s;
}

export interface SpawnHostBinaryOptions {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: StdioOptions;
  windowsHide?: boolean;
}

/**
 * Spawns a host executable safely across POSIX and Windows (including `.cmd`/`.bat` npm shims).
 */
export function spawnHostBinary(opts: SpawnHostBinaryOptions): ChildProcess {
  if (isWindowsBatchShim(opts.binaryPath)) {
    const comspec =
      opts.env.ComSpec ||
      opts.env.COMSPEC ||
      process.env.ComSpec ||
      join(opts.env.SystemRoot || process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    const escapedCmd = escapeWinCmdMeta(opts.binaryPath);
    const escapedArgs = opts.args.map(escapeWinCmdArg).join(' ');
    const cmdLine = escapedArgs ? `"${escapedCmd} ${escapedArgs}"` : `"${escapedCmd}"`;
    return spawn(comspec, ['/d', '/s', '/c', cmdLine], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: opts.stdio,
      windowsVerbatimArguments: true,
      windowsHide: opts.windowsHide,
    });
  }

  return spawn(opts.binaryPath, opts.args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: opts.stdio,
    windowsHide: opts.windowsHide,
  });
}

/**
 * Terminates a child process (and its entire process tree via `taskkill.exe /T /F` on Windows).
 * Returns `true` if Windows `taskkill.exe` succeeded.
 */
export function killProcessTree(
  child: ChildProcess,
  env: NodeJS.ProcessEnv,
  signal: NodeJS.Signals = 'SIGTERM',
): boolean {
  if (child.exitCode !== null || child.killed) return false;
  try {
    if (process.platform === 'win32' && child.pid) {
      const systemRoot = env.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
      const taskkill = join(systemRoot, 'System32', 'taskkill.exe');
      const tk = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 3000,
        windowsHide: true,
      });
      if (!tk.error) return true;
      child.kill(signal);
      return false;
    }
    child.kill(signal);
    return false;
  } catch {
    return false;
  }
}
