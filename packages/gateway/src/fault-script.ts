import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigError } from '@nbcl/core';
import { isPlainObject, parseJsonObject } from './sse-framer.js';

export type FaultKind =
  | 'missing-reasoning'
  | 'sparse-indices'
  | 'malformed-tool-json'
  | 'http200-fake-error'
  | 'premature-eof';

export const FAULT_KINDS: readonly FaultKind[] = [
  'missing-reasoning',
  'sparse-indices',
  'malformed-tool-json',
  'http200-fake-error',
  'premature-eof',
];

export const FAULT_PRESET_NAMES = [
  'missing-reasoning',
  'sparse-indices',
  'malformed-tool-json',
  'http200-fake-error',
  'http200-fake-error-mid',
  'premature-eof',
  'relay-default',
  'all',
] as const;

export interface StreamTriggerRuleBase {
  phase?: 'before-first-byte' | 'mid-stream';
  afterFrames?: number;
  onRequest?: number | 'every';
  maxTriggers?: number;
}

export interface MissingReasoningFaultRule {
  kind: 'missing-reasoning';
  mode?: 'enforce-replay' | 'strip-outbound';
  synthesizeTurn1Reasoning?: boolean;
  expectedSignature?: string;
}

export interface SparseIndicesFaultRule {
  kind: 'sparse-indices';
  stride?: number;
  offset?: number;
}

export interface MalformedToolJsonFaultRule {
  kind: 'malformed-tool-json';
  trailingComma?: boolean;
  stringifyPrimitives?: boolean;
}

export interface Http200FakeErrorFaultRule extends StreamTriggerRuleBase {
  kind: 'http200-fake-error';
  errorStatus?: number;
  errorMessage?: string;
}

export interface PrematureEofFaultRule extends StreamTriggerRuleBase {
  kind: 'premature-eof';
}

export type FaultInjectionRule =
  | MissingReasoningFaultRule
  | SparseIndicesFaultRule
  | MalformedToolJsonFaultRule
  | Http200FakeErrorFaultRule
  | PrematureEofFaultRule;

export interface FaultInjectionScript {
  name: string;
  rules: FaultInjectionRule[];
}

export function createEmptyFaultCounts(): Record<FaultKind, number> {
  return {
    'missing-reasoning': 0,
    'sparse-indices': 0,
    'malformed-tool-json': 0,
    'http200-fake-error': 0,
    'premature-eof': 0,
  };
}

function validateStreamTriggerFields(raw: Record<string, unknown>, kind: string): StreamTriggerRuleBase {
  if (raw.phase !== undefined && raw.phase !== 'before-first-byte' && raw.phase !== 'mid-stream') {
    throw new ConfigError(`Invalid ${kind} phase "${String(raw.phase)}".`);
  }
  const onRequest = raw.onRequest;
  if (
    onRequest !== undefined &&
    onRequest !== 'every' &&
    (typeof onRequest !== 'number' || !Number.isInteger(onRequest) || onRequest < 1)
  ) {
    throw new ConfigError(`Invalid ${kind} onRequest "${String(onRequest)}".`);
  }
  if (raw.afterFrames !== undefined && (typeof raw.afterFrames !== 'number' || !Number.isInteger(raw.afterFrames) || raw.afterFrames < 0)) {
    throw new ConfigError(`Invalid ${kind} afterFrames "${String(raw.afterFrames)}".`);
  }
  if (raw.maxTriggers !== undefined && (typeof raw.maxTriggers !== 'number' || !Number.isInteger(raw.maxTriggers) || raw.maxTriggers < 0)) {
    throw new ConfigError(`Invalid ${kind} maxTriggers "${String(raw.maxTriggers)}".`);
  }
  return {
    ...(raw.phase !== undefined ? { phase: raw.phase } : {}),
    ...(typeof raw.afterFrames === 'number' ? { afterFrames: raw.afterFrames } : {}),
    ...(onRequest !== undefined ? { onRequest } : {}),
    ...(typeof raw.maxTriggers === 'number' ? { maxTriggers: raw.maxTriggers } : {}),
  };
}

function validateRule(raw: unknown, idx: number): FaultInjectionRule {
  if (!isPlainObject(raw)) {
    throw new ConfigError(`Invalid fault rule at index ${idx}: expected an object.`);
  }
  const kind = raw.kind;
  if (typeof kind !== 'string' || !FAULT_KINDS.includes(kind as FaultKind)) {
    throw new ConfigError(
      `Invalid fault rule kind "${String(kind)}" at index ${idx}. Expected one of: ${FAULT_KINDS.join(', ')}.`,
    );
  }
  if (kind === 'missing-reasoning') {
    if (raw.mode !== undefined && raw.mode !== 'enforce-replay' && raw.mode !== 'strip-outbound') {
      throw new ConfigError(`Invalid missing-reasoning mode "${String(raw.mode)}".`);
    }
    return {
      kind,
      ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
      ...(typeof raw.synthesizeTurn1Reasoning === 'boolean'
        ? { synthesizeTurn1Reasoning: raw.synthesizeTurn1Reasoning }
        : {}),
      ...(typeof raw.expectedSignature === 'string' && raw.expectedSignature
        ? { expectedSignature: raw.expectedSignature }
        : {}),
    };
  }
  if (kind === 'sparse-indices') {
    const stride = raw.stride !== undefined ? Number(raw.stride) : undefined;
    const offset = raw.offset !== undefined ? Number(raw.offset) : undefined;
    if (stride !== undefined && (!Number.isInteger(stride) || stride < 1)) {
      throw new ConfigError('sparse-indices stride must be a positive integer.');
    }
    if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
      throw new ConfigError('sparse-indices offset must be a non-negative integer.');
    }
    return {
      kind,
      ...(stride !== undefined ? { stride } : {}),
      ...(offset !== undefined ? { offset } : {}),
    };
  }
  if (kind === 'malformed-tool-json') {
    return {
      kind,
      ...(typeof raw.trailingComma === 'boolean' ? { trailingComma: raw.trailingComma } : {}),
      ...(typeof raw.stringifyPrimitives === 'boolean' ? { stringifyPrimitives: raw.stringifyPrimitives } : {}),
    };
  }
  const base = validateStreamTriggerFields(raw, kind);
  if (kind === 'http200-fake-error') {
    return {
      kind,
      ...base,
      ...(typeof raw.errorStatus === 'number' && Number.isInteger(raw.errorStatus)
        ? { errorStatus: raw.errorStatus }
        : {}),
      ...(typeof raw.errorMessage === 'string' ? { errorMessage: raw.errorMessage } : {}),
    };
  }
  return { kind: 'premature-eof', ...base };
}

/**
 * Validates a decoded fault injection script object (e.g. from JSON or YAML).
 */
export function validateFaultInjectionScript(raw: unknown): FaultInjectionScript {
  if (!isPlainObject(raw)) {
    throw new ConfigError('Fault injection script must be a JSON/YAML object with "name" and "rules".');
  }
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'custom';
  if (!Array.isArray(raw.rules) || raw.rules.length === 0) {
    throw new ConfigError('Fault injection script must contain a non-empty "rules" array.');
  }
  return {
    name,
    rules: raw.rules.map((r, i) => validateRule(r, i)),
  };
}

function rulesForToken(token: string): FaultInjectionRule[] | null {
  switch (token) {
    case 'missing-reasoning':
      return [{ kind: 'missing-reasoning', mode: 'enforce-replay', synthesizeTurn1Reasoning: true }];
    case 'sparse-indices':
      return [{ kind: 'sparse-indices', stride: 4, offset: 2 }];
    case 'malformed-tool-json':
      return [{ kind: 'malformed-tool-json', trailingComma: true, stringifyPrimitives: false }];
    case 'http200-fake-error':
      return [{ kind: 'http200-fake-error', phase: 'before-first-byte', errorStatus: 503, onRequest: 1, maxTriggers: 1 }];
    case 'http200-fake-error-mid':
      return [{ kind: 'http200-fake-error', phase: 'mid-stream', afterFrames: 2, errorStatus: 502, onRequest: 1, maxTriggers: 1 }];
    case 'premature-eof':
      return [{ kind: 'premature-eof', phase: 'mid-stream', afterFrames: 2, onRequest: 1, maxTriggers: 1 }];
    case 'relay-default':
      return [
        { kind: 'missing-reasoning', mode: 'enforce-replay', synthesizeTurn1Reasoning: true },
        { kind: 'sparse-indices', stride: 4, offset: 2 },
        { kind: 'malformed-tool-json', trailingComma: true, stringifyPrimitives: false },
      ];
    case 'all':
      return [
        { kind: 'missing-reasoning', mode: 'enforce-replay', synthesizeTurn1Reasoning: true },
        { kind: 'sparse-indices', stride: 4, offset: 2 },
        { kind: 'malformed-tool-json', trailingComma: true, stringifyPrimitives: false },
        { kind: 'http200-fake-error', phase: 'before-first-byte', errorStatus: 503, onRequest: 1, maxTriggers: 1 },
        { kind: 'premature-eof', phase: 'mid-stream', afterFrames: 2, onRequest: 2, maxTriggers: 1 },
      ];
    default:
      return null;
  }
}

/**
 * Parses a fault script specification from a built-in preset name, comma-separated tokens,
 * or a JSON/YAML script file path on disk.
 */
export function parseFaultScriptSpec(
  rawSpec: string,
  cwd: string = process.cwd(),
  fileLoader?: (absPath: string) => unknown,
): FaultInjectionScript {
  const trimmed = rawSpec.trim();
  if (!trimmed) {
    throw new ConfigError(
      `Empty --fault specification. Expected one of: ${FAULT_PRESET_NAMES.join(', ')} or a script file path.`,
    );
  }

  const maybeFile = resolve(cwd, trimmed);
  if (existsSync(maybeFile) && statSync(maybeFile).isFile()) {
    let parsed: unknown;
    try {
      parsed = fileLoader ? fileLoader(maybeFile) : JSON.parse(readFileSync(maybeFile, 'utf8'));
    } catch (err) {
      throw new ConfigError(`Failed to parse fault script file "${trimmed}": ${(err as Error).message}`);
    }
    return validateFaultInjectionScript(parsed);
  }

  const tokens = trimmed
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new ConfigError(`Invalid --fault specification "${rawSpec}".`);
  }

  const rules: FaultInjectionRule[] = [];
  for (const token of tokens) {
    const matched = rulesForToken(token);
    if (!matched) {
      throw new ConfigError(
        `Unknown fault preset "${token}". Expected one of: ${FAULT_PRESET_NAMES.join(', ')} or an existing JSON/YAML script file.`,
      );
    }
    rules.push(...matched);
  }

  return {
    name: tokens.join(','),
    rules,
  };
}

/**
 * Pure lossless fault mutator for valid JSON object tool arguments:
 * injects a repairable trailing comma (`,}`) and optionally stringifies primitive numbers/booleans.
 */
export function injectRepairableToolJsonFault(
  rawJson: string,
  opts: { trailingComma?: boolean; stringifyPrimitives?: boolean } = {},
): { mutated: string; changed: boolean } {
  const parsed = parseJsonObject(rawJson);
  if (!parsed) return { mutated: rawJson, changed: false };
  if (Object.keys(parsed).length === 0) return { mutated: rawJson, changed: false };

  let working: Record<string, unknown> = parsed;
  let changed = false;

  if (opts.stringifyPrimitives) {
    working = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' || typeof v === 'boolean') {
        working[k] = String(v);
        changed = true;
      } else {
        working[k] = v;
      }
    }
  }

  let serialized = JSON.stringify(working);
  if (opts.trailingComma !== false && serialized.endsWith('}') && serialized.length > 2) {
    serialized = `${serialized.slice(0, -1)},}`;
    changed = true;
  }

  return { mutated: serialized, changed };
}

export function shouldTriggerOnRequest(
  rule: StreamTriggerRuleBase,
  requestNum: number,
  currentTriggerCount: number,
): boolean {
  const onReq = rule.onRequest ?? 1;
  const maxTrig = rule.maxTriggers ?? (onReq === 'every' ? Number.POSITIVE_INFINITY : 1);
  if (currentTriggerCount >= maxTrig) return false;
  if (onReq === 'every') return true;
  return requestNum === onReq;
}
