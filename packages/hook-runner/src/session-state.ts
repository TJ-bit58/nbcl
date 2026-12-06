import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { cleanValue, type HostId } from '@nbcl/adapters';

export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

export interface SessionState {
  version: 1;
  host: HostId;
  canonicalModel: string;
  endpoint?: string;
  manifestHash: string;
  bypassed?: boolean;
  probeHintShown: boolean;
  needsReinject: boolean;
  hasMutations: boolean;
  verifiedSinceMutation: boolean;
  updatedAt: number;
}

export function resolveSessionTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = cleanValue(env.NBCL_SESSION_TTL_MS);
  if (!raw) return DEFAULT_SESSION_TTL_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SESSION_TTL_MS;
}

export function deriveSessionKey(payload: Record<string, unknown>, cwd: string): string {
  return (
    cleanValue(payload.session_id) ??
    cleanValue(payload.thread_id) ??
    cleanValue(payload.conversation_id) ??
    cwd
  );
}

export function sessionStatePath(nbclHome: string, host: HostId, sessionKey: string): string {
  const hash = createHash('sha256').update(`${host}:${sessionKey}`).digest('hex').slice(0, 16);
  return join(nbclHome, 'runtime', 'sessions', `${hash}.json`);
}

export function pruneExpiredSessions(
  nbclHome: string,
  now = Date.now(),
  ttlMs = DEFAULT_SESSION_TTL_MS,
): void {
  try {
    const dir = join(nbclHome, 'runtime', 'sessions');
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.json')) continue;
      const full = join(dir, entry);
      try {
        let updatedAt: number | undefined;
        try {
          const parsed = JSON.parse(readFileSync(full, 'utf8')) as Partial<SessionState>;
          if (typeof parsed.updatedAt === 'number') updatedAt = parsed.updatedAt;
        } catch {
          // corrupt file: fall back to mtime
        }
        const ts = updatedAt ?? statSync(full).mtimeMs;
        if (now - ts > ttlMs) {
          unlinkSync(full);
        }
      } catch {
        // Fail-Open: ignore individual file cleanup errors
      }
    }
  } catch {
    // Fail-Open: never throw on unwritable directory
  }
}

export function readSessionState(
  nbclHome: string,
  host: HostId,
  sessionKey: string,
  now = Date.now(),
  ttlMs = DEFAULT_SESSION_TTL_MS,
): SessionState | undefined {
  try {
    const p = sessionStatePath(nbclHome, host, sessionKey);
    if (!existsSync(p)) return undefined;
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as Partial<SessionState>;
    if (
      parsed.version !== 1 ||
      parsed.host !== host ||
      typeof parsed.canonicalModel !== 'string' ||
      typeof parsed.manifestHash !== 'string' ||
      typeof parsed.updatedAt !== 'number'
    ) {
      return undefined;
    }
    if (now - parsed.updatedAt > ttlMs) {
      try {
        unlinkSync(p);
      } catch {
        // ignore
      }
      return undefined;
    }
    return {
      version: 1,
      host,
      canonicalModel: parsed.canonicalModel,
      endpoint: typeof parsed.endpoint === 'string' ? parsed.endpoint : undefined,
      manifestHash: parsed.manifestHash,
      bypassed: parsed.bypassed === true,
      probeHintShown: parsed.probeHintShown === true,
      needsReinject: parsed.needsReinject === true,
      hasMutations: parsed.hasMutations === true,
      verifiedSinceMutation: parsed.verifiedSinceMutation === true,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return undefined;
  }
}

export function writeSessionState(
  nbclHome: string,
  host: HostId,
  sessionKey: string,
  state: SessionState,
  ttlMs = DEFAULT_SESSION_TTL_MS,
): boolean {
  try {
    const dir = join(nbclHome, 'runtime', 'sessions');
    mkdirSync(dir, { recursive: true });
    const target = sessionStatePath(nbclHome, host, sessionKey);
    const tmp = `${target}.${process.pid}.tmp`;
    // Strictly whitelist fields so no secrets or prompts can ever be written
    const sanitized: SessionState = {
      version: 1,
      host: state.host,
      canonicalModel: state.canonicalModel,
      ...(state.endpoint ? { endpoint: state.endpoint } : {}),
      manifestHash: state.manifestHash,
      ...(state.bypassed ? { bypassed: true } : {}),
      probeHintShown: !!state.probeHintShown,
      needsReinject: !!state.needsReinject,
      hasMutations: !!state.hasMutations,
      verifiedSinceMutation: !!state.verifiedSinceMutation,
      updatedAt: state.updatedAt,
    };
    writeFileSync(tmp, JSON.stringify(sanitized), 'utf8');
    renameSync(tmp, target);
    pruneExpiredSessions(nbclHome, state.updatedAt, ttlMs);
    return true;
  } catch {
    return false;
  }
}
