import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { EXIT_RUNTIME, NbclError } from '@nbcl/core/runtime';
import { cleanValue, type HostId } from './decode.js';

export const SHIM_FILENAME = 'nbcl-hook.mjs';

export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return cleanValue(env.HOME) ?? cleanValue(env.USERPROFILE) ?? homedir();
}

export function resolveNbclHome(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = resolveHomeDir(env),
): string {
  const explicit = cleanValue(env.NBCL_HOME);
  if (explicit) return resolve(explicit);
  return join(homeDir, '.nbcl');
}

export function resolveClaudeDir(env: NodeJS.ProcessEnv = process.env, homeDir = resolveHomeDir(env)): string {
  const explicit = cleanValue(env.CLAUDE_CONFIG_DIR);
  return explicit ? resolve(explicit) : join(homeDir, '.claude');
}

export function resolveCodexDir(env: NodeJS.ProcessEnv = process.env, homeDir = resolveHomeDir(env)): string {
  const explicit = cleanValue(env.CODEX_HOME);
  return explicit ? resolve(explicit) : join(homeDir, '.codex');
}

export function resolveHostConfigDir(
  host: HostId,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = resolveHomeDir(env),
): string {
  return host === 'claude' ? resolveClaudeDir(env, homeDir) : resolveCodexDir(env, homeDir);
}

export function resolveHostConfigPath(
  host: HostId,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = resolveHomeDir(env),
): string {
  return join(resolveHostConfigDir(host, env, homeDir), host === 'claude' ? 'settings.json' : 'hooks.json');
}

export function resolveShimPath(nbclHome: string): string {
  return join(nbclHome, 'bin', SHIM_FILENAME);
}

export function resolveBackupDir(nbclHome: string): string {
  return join(nbclHome, 'backups');
}

export function resolveBackupPath(nbclHome: string, host: HostId): string {
  const name = host === 'claude' ? 'claude-settings.json' : 'codex-hooks.json';
  return join(resolveBackupDir(nbclHome), name);
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function fileSha256(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    return sha256Buffer(readFileSync(filePath));
  } catch {
    return undefined;
  }
}

let tmpCounter = 0;

/**
 * Atomic file write: writes to a temporary file in the same directory, then atomically renames.
 * Cleans up the temp file on any error.
 */
export function atomicWriteBytes(targetPath: string, data: Buffer | string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${++tmpCounter}.tmp`;
  try {
    writeFileSync(tmpPath, data);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
    throw new NbclError(
      `Failed to atomically write ${targetPath}: ${(err as Error).message}`,
      EXIT_RUNTIME,
    );
  }
}

/**
 * Idempotent concurrency-safe atomic file write:
 * - Skips writing when the existing file is already byte-identical.
 * - Uses same-directory `.tmp` + atomic `renameSync` with bounded retries on transient Windows file locks.
 */
export function atomicWriteBytesIdempotent(targetPath: string, data: Buffer): void {
  try {
    if (existsSync(targetPath)) {
      const existing = readFileSync(targetPath);
      if (Buffer.compare(existing, data) === 0) return;
    }
  } catch {
    // Proceed to write
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  const maxAttempts = 4;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${++tmpCounter}.tmp`;
    try {
      writeFileSync(tmpPath, data);
      renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      try {
        if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup error
      }
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt < maxAttempts && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        try {
          if (existsSync(targetPath) && Buffer.compare(readFileSync(targetPath), data) === 0) return;
        } catch {
          // Retry rename
        }
        continue;
      }
      break;
    }
  }

  throw new NbclError(
    `Failed to atomically write ${targetPath}: ${(lastErr as Error)?.message ?? 'unknown error'}`,
    EXIT_RUNTIME,
  );
}

/**
 * Validates serialized JSON syntax, then writes via same-directory .tmp + atomic rename.
 */
export function atomicWriteJson(targetPath: string, data: Record<string, unknown>): string {
  const serialized = JSON.stringify(data, null, 2) + '\n';
  // Syntax validation gate before touching disk
  const reparsed: unknown = JSON.parse(serialized);
  if (!reparsed || typeof reparsed !== 'object' || Array.isArray(reparsed)) {
    throw new NbclError(`Refusing to write non-object JSON to ${targetPath}`, EXIT_RUNTIME);
  }
  atomicWriteBytes(targetPath, Buffer.from(serialized, 'utf8'));
  return serialized;
}

export interface StrictJsonResult {
  exists: boolean;
  data: Record<string, unknown>;
  rawBytes?: Buffer;
}

/**
 * Strict JSON object reader for shared host config files.
 * If the file exists and contains invalid JSON (or non-object root), aborts immediately with NbclError.
 */
export function readStrictJsonObject(filePath: string): StrictJsonResult {
  if (!existsSync(filePath)) {
    return { exists: false, data: {} };
  }
  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(filePath);
  } catch (err) {
    throw new NbclError(`Cannot read ${filePath}: ${(err as Error).message}`, EXIT_RUNTIME);
  }
  const text = rawBytes.toString('utf8').replace(/^\uFEFF/, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new NbclError(
      `Aborting safely: existing file ${filePath} contains invalid JSON (${(err as Error).message}). Original file was left untouched.`,
      EXIT_RUNTIME,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NbclError(
      `Aborting safely: existing file ${filePath} must contain a JSON object at root. Original file was left untouched.`,
      EXIT_RUNTIME,
    );
  }
  return { exists: true, data: parsed as Record<string, unknown>, rawBytes };
}

export type BackupStatus = 'created' | 'exists' | 'skipped-no-source' | 'would-create';

/**
 * Preserves a byte-exact backup in ~/.nbcl/backups/ before first modification of a shared host file.
 * Never overwrites an existing first-write backup.
 */
export function ensureFirstWriteBackup(
  srcPath: string,
  backupPath: string,
  dryRun: boolean,
  preReadBytes?: Buffer,
): BackupStatus {
  if (!existsSync(srcPath)) return 'skipped-no-source';
  if (existsSync(backupPath)) return 'exists';
  if (dryRun) return 'would-create';
  const bytes = preReadBytes ?? readFileSync(srcPath);
  atomicWriteBytes(backupPath, bytes);
  return 'created';
}

export type RestoreStatus = 'restored' | 'would-restore' | 'missing-backup';

/**
 * Restores a byte-exact backup from ~/.nbcl/backups/ back to targetPath atomically.
 */
export function restoreBackupFile(
  backupPath: string,
  targetPath: string,
  dryRun: boolean,
): RestoreStatus {
  if (!existsSync(backupPath)) return 'missing-backup';
  if (dryRun) return 'would-restore';
  const bytes = readFileSync(backupPath);
  atomicWriteBytes(targetPath, bytes);
  return 'restored';
}
