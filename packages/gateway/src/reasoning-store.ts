export type ReasoningArtifact =
  | {
      kind: 'anthropic-thinking';
      blocks: Array<Record<string, unknown>>;
    }
  | {
      kind: 'responses-reasoning';
      items: Array<Record<string, unknown>>;
    }
  | {
      kind: 'reasoning-content';
      reasoningContent: string;
    };

export interface ReasoningStateStoreOptions {
  /** Entry TTL in milliseconds (default: 30 minutes). */
  ttlMs?: number;
  /** Maximum distinct sessions tracked simultaneously (LRU eviction, default: 64). */
  maxSessions?: number;
  /** Maximum reasoning entries retained per session (LRU eviction, default: 128). */
  maxEntriesPerSession?: number;
  /** Maximum global primary tool_call_id index entries (LRU eviction, default: 1024). */
  maxToolEntries?: number;
  /** Injectable clock for deterministic TTL testing (default: Date.now). */
  now?: () => number;
}

export interface RecordReasoningInput {
  sessionKey: string;
  toolCallIds: readonly string[];
  artifact: ReasoningArtifact;
}

export interface LookupReasoningInput {
  toolCallIds: readonly string[];
  sessionKey?: string;
}

interface StoredEntry {
  id: number;
  sessionKey: string;
  toolCallIds: string[];
  artifact: ReasoningArtifact;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 64;
const DEFAULT_MAX_ENTRIES_PER_SESSION = 128;
const DEFAULT_MAX_TOOL_ENTRIES = 1024;

function cloneArtifact(artifact: ReasoningArtifact): ReasoningArtifact {
  return structuredClone(artifact);
}

/**
 * Pure in-memory LRU Reasoning State Store (strictly zero disk persistence).
 * Destroyed completely when the process exits or clear() is called on gateway.close().
 *
 * Dual index:
 *   1. Primary index: tool_call_id / tool_use_id
 *   2. Fallback index: sessionKey (x-opencode-session or first-message SHA-256 fingerprint)
 */
export class ReasoningStateStore {
  private readonly ttlMs: number;
  private readonly maxSessions: number;
  private readonly maxEntriesPerSession: number;
  private readonly maxToolEntries: number;
  private readonly now: () => number;

  private nextId = 1;
  private readonly sessions = new Map<string, Map<number, StoredEntry>>();
  private readonly byToolCallId = new Map<string, StoredEntry>();

  constructor(options: ReasoningStateStoreOptions = {}) {
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_TTL_MS);
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.maxEntriesPerSession = Math.max(1, options.maxEntriesPerSession ?? DEFAULT_MAX_ENTRIES_PER_SESSION);
    this.maxToolEntries = Math.max(1, options.maxToolEntries ?? DEFAULT_MAX_TOOL_ENTRIES);
    this.now = options.now ?? Date.now;
  }

  private isExpired(entry: StoredEntry, ts: number): boolean {
    return ts > entry.expiresAt;
  }

  private removeEntryFromToolIndex(entry: StoredEntry): void {
    for (const id of entry.toolCallIds) {
      if (this.byToolCallId.get(id) === entry) {
        this.byToolCallId.delete(id);
      }
    }
  }

  private removeEntry(entry: StoredEntry): void {
    this.removeEntryFromToolIndex(entry);
    const bucket = this.sessions.get(entry.sessionKey);
    if (bucket) {
      bucket.delete(entry.id);
      if (bucket.size === 0) {
        this.sessions.delete(entry.sessionKey);
      }
    }
  }

  private pruneExpired(ts: number): void {
    for (const [sessionKey, bucket] of this.sessions) {
      for (const entry of bucket.values()) {
        if (this.isExpired(entry, ts)) {
          this.removeEntryFromToolIndex(entry);
          bucket.delete(entry.id);
        }
      }
      if (bucket.size === 0) {
        this.sessions.delete(sessionKey);
      }
    }
    for (const [toolId, entry] of this.byToolCallId) {
      if (this.isExpired(entry, ts)) {
        this.byToolCallId.delete(toolId);
      }
    }
  }

  private touchSession(sessionKey: string, bucket: Map<number, StoredEntry>): void {
    this.sessions.delete(sessionKey);
    this.sessions.set(sessionKey, bucket);
  }

  private touchEntryInBucket(bucket: Map<number, StoredEntry>, entry: StoredEntry): void {
    bucket.delete(entry.id);
    bucket.set(entry.id, entry);
  }

  record(input: RecordReasoningInput): void {
    const ts = this.now();
    this.pruneExpired(ts);

    const uniqueToolIds = [...new Set(input.toolCallIds.map((id) => id.trim()).filter(Boolean))];
    const entry: StoredEntry = {
      id: this.nextId++,
      sessionKey: input.sessionKey,
      toolCallIds: uniqueToolIds,
      artifact: cloneArtifact(input.artifact),
      expiresAt: ts + this.ttlMs,
    };

    let bucket = this.sessions.get(input.sessionKey);
    if (!bucket) {
      bucket = new Map<number, StoredEntry>();
      this.sessions.set(input.sessionKey, bucket);
    } else {
      this.touchSession(input.sessionKey, bucket);
    }

    bucket.set(entry.id, entry);

    // Enforce per-session LRU capacity cap
    while (bucket.size > this.maxEntriesPerSession) {
      const oldestKey = bucket.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = bucket.get(oldestKey);
      bucket.delete(oldestKey);
      if (oldest) {
        this.removeEntryFromToolIndex(oldest);
      }
    }

    // Enforce global session LRU capacity cap
    while (this.sessions.size > this.maxSessions) {
      const oldestSessionKey = this.sessions.keys().next().value;
      if (oldestSessionKey === undefined) break;
      const oldestBucket = this.sessions.get(oldestSessionKey);
      this.sessions.delete(oldestSessionKey);
      if (oldestBucket) {
        for (const evicted of oldestBucket.values()) {
          this.removeEntryFromToolIndex(evicted);
        }
      }
    }

    // Index by primary tool_call_id / tool_use_id
    for (const toolId of uniqueToolIds) {
      this.byToolCallId.delete(toolId);
      this.byToolCallId.set(toolId, entry);
    }

    // Enforce global tool_call_id index LRU cap
    while (this.byToolCallId.size > this.maxToolEntries) {
      const oldestToolId = this.byToolCallId.keys().next().value;
      if (oldestToolId === undefined) break;
      this.byToolCallId.delete(oldestToolId);
    }
  }

  lookup(input: LookupReasoningInput): ReasoningArtifact | undefined {
    const ts = this.now();

    // 1. Primary index: tool_call_id / tool_use_id
    for (const rawId of input.toolCallIds) {
      const toolId = rawId.trim();
      if (!toolId) continue;
      const entry = this.byToolCallId.get(toolId);
      if (!entry) continue;
      if (this.isExpired(entry, ts)) {
        this.removeEntry(entry);
        continue;
      }
      // Refresh LRU recency
      this.byToolCallId.delete(toolId);
      this.byToolCallId.set(toolId, entry);
      const bucket = this.sessions.get(entry.sessionKey);
      if (bucket) {
        this.touchEntryInBucket(bucket, entry);
        this.touchSession(entry.sessionKey, bucket);
      }
      return cloneArtifact(entry.artifact);
    }

    // 2. Fallback index: sessionKey (latest non-expired entry in session)
    if (input.sessionKey) {
      const bucket = this.sessions.get(input.sessionKey);
      if (bucket) {
        const entries = [...bucket.values()];
        for (let i = entries.length - 1; i >= 0; i--) {
          const entry = entries[i]!;
          if (this.isExpired(entry, ts)) {
            this.removeEntry(entry);
            continue;
          }
          this.touchEntryInBucket(bucket, entry);
          this.touchSession(input.sessionKey, bucket);
          return cloneArtifact(entry.artifact);
        }
      }
    }

    return undefined;
  }

  hasToolCall(toolCallId: string): boolean {
    const entry = this.byToolCallId.get(toolCallId);
    if (!entry) return false;
    if (this.isExpired(entry, this.now())) {
      this.removeEntry(entry);
      return false;
    }
    return true;
  }

  get size(): number {
    this.pruneExpired(this.now());
    let total = 0;
    for (const bucket of this.sessions.values()) {
      total += bucket.size;
    }
    return total;
  }

  clear(): void {
    this.sessions.clear();
    this.byToolCallId.clear();
  }
}
