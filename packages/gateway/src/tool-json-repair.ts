import type { GatewayProtocol } from './canonical-ir.js';
import { isPlainObject } from './sse-framer.js';

export type JsonSchemaObject = Record<string, unknown>;
export type ToolSchemaMap = Map<string, JsonSchemaObject>;

export interface SanitizeToolArgsOptions {
  /** Allow lossless JSON syntax repair & Schema-guided explicit type normalization. */
  repairSyntax: boolean;
}

export type ToolSanitizeResult =
  | {
      ok: true;
      parsed: Record<string, unknown>;
      normalizedJson: string;
      repaired: boolean;
    }
  | {
      ok: false;
      reason: 'truncated_json' | 'invalid_json' | 'missing_required_fields';
      message: string;
      missingFields?: string[];
    };

const VALID_SIMPLE_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
const HEX_4_RE = /^[0-9a-fA-F]{4}$/;
const STRICT_INT_RE = /^[+-]?\d+$/;
const STRICT_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Extracts declared tool JSON Schemas from outbound Anthropic Messages or OpenAI Responses request bodies.
 */
export function extractToolSchemas(
  protocol: GatewayProtocol,
  body: Record<string, unknown> | null,
): ToolSchemaMap {
  const map: ToolSchemaMap = new Map();
  if (!body || !Array.isArray(body.tools)) return map;

  for (const item of body.tools) {
    if (!isPlainObject(item)) continue;
    if (protocol === 'anthropic-messages') {
      if (typeof item.name === 'string' && item.name.trim() && isPlainObject(item.input_schema)) {
        map.set(item.name.trim(), item.input_schema);
      }
      continue;
    }
    if (protocol === 'openai-responses') {
      if (typeof item.name === 'string' && item.name.trim() && isPlainObject(item.parameters)) {
        map.set(item.name.trim(), item.parameters);
      } else if (isPlainObject(item.function)) {
        const fn = item.function;
        if (typeof fn.name === 'string' && fn.name.trim() && isPlainObject(fn.parameters)) {
          map.set(fn.name.trim(), fn.parameters);
        }
      }
    }
  }

  return map;
}

interface SyntaxScanResult {
  truncated: boolean;
  structuralMismatch: boolean;
  repairedText: string;
  changed: boolean;
}

/**
 * Single-pass string-aware JSON scanner that detects truncation and performs ONLY
 * strictly lossless syntax repairs (trailing commas before `}`/`]`, unescaped control
 * chars `\n`/`\r`/`\t` inside strings, and invalid backslash escapes like `D:\Users`).
 * NEVER appends missing quotes, braces, brackets, or synthetic values.
 */
function scanAndRepairJsonSyntax(raw: string): SyntaxScanResult {
  let inString = false;
  const stack: Array<'{' | '['> = [];
  let out = '';
  let changed = false;
  let structuralMismatch = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;

    if (inString) {
      if (ch === '\\') {
        if (i + 1 >= raw.length) {
          // Dangling escape at EOF -> truncated JSON
          return { truncated: true, structuralMismatch: false, repairedText: out, changed };
        }
        const next = raw[i + 1]!;
        if (VALID_SIMPLE_ESCAPES.has(next)) {
          out += '\\' + next;
          i++;
          continue;
        }
        if (next === 'u') {
          const hex = raw.slice(i + 2, i + 6);
          if (HEX_4_RE.test(hex)) {
            out += '\\u' + hex;
            i += 5;
            continue;
          }
          // Invalid \u escape (e.g. Windows path C:\users\...) -> escape the backslash
          out += '\\\\u';
          changed = true;
          i++;
          continue;
        }
        // Harmless invalid escape (e.g. D:\Users, \', \.) -> escape the backslash
        out += '\\\\' + next;
        changed = true;
        i++;
        continue;
      }

      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }

      if (ch === '\n') {
        out += '\\n';
        changed = true;
        continue;
      }
      if (ch === '\r') {
        out += '\\r';
        changed = true;
        continue;
      }
      if (ch === '\t') {
        out += '\\t';
        changed = true;
        continue;
      }

      out += ch;
      continue;
    }

    // Outside string
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === '{' || ch === '[') {
      stack.push(ch);
      out += ch;
      continue;
    }

    if (ch === '}' || ch === ']') {
      const expected = ch === '}' ? '{' : '[';
      if (stack.length === 0 || stack[stack.length - 1] !== expected) {
        structuralMismatch = true;
      } else {
        stack.pop();
      }
      out += ch;
      continue;
    }

    if (ch === ',') {
      // Drop trailing comma ONLY when next non-whitespace char is `}` or `]`
      let j = i + 1;
      while (j < raw.length && (raw[j] === ' ' || raw[j] === '\t' || raw[j] === '\n' || raw[j] === '\r')) {
        j++;
      }
      if (j < raw.length && (raw[j] === '}' || raw[j] === ']')) {
        changed = true;
        continue;
      }
      out += ch;
      continue;
    }

    out += ch;
  }

  const truncated = inString || stack.length > 0;
  return { truncated, structuralMismatch, repairedText: out, changed };
}

function getAllowedTypes(schema: JsonSchemaObject): Set<string> {
  const types = new Set<string>();
  if (typeof schema.type === 'string') {
    types.add(schema.type);
  } else if (Array.isArray(schema.type)) {
    for (const t of schema.type) {
      if (typeof t === 'string') types.add(t);
    }
  }
  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (branches) {
    for (const branch of branches) {
      if (isPlainObject(branch)) {
        for (const t of getAllowedTypes(branch)) types.add(t);
      }
    }
  }
  return types;
}

function resolveBranchForObject(schema: JsonSchemaObject): JsonSchemaObject | undefined {
  if (isPlainObject(schema.properties) || Array.isArray(schema.required)) return schema;
  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (!branches) return undefined;
  for (const branch of branches) {
    if (isPlainObject(branch) && (branch.type === 'object' || isPlainObject(branch.properties))) {
      return branch;
    }
  }
  return undefined;
}

function resolveBranchForArray(schema: JsonSchemaObject): JsonSchemaObject | undefined {
  if (isPlainObject(schema.items)) return schema;
  const branches = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (!branches) return undefined;
  for (const branch of branches) {
    if (isPlainObject(branch) && (branch.type === 'array' || isPlainObject(branch.items))) {
      return branch;
    }
  }
  return undefined;
}

function normalizeBySchema(value: unknown, schema: JsonSchemaObject): { value: unknown; changed: boolean } {
  const allowed = getAllowedTypes(schema);
  const allowsString = allowed.has('string');

  let current = value;
  let changed = false;

  if (typeof current === 'string' && !allowsString && allowed.size > 0) {
    const trimmed = current.trim();
    if (allowed.has('integer') && STRICT_INT_RE.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) {
        current = n;
        changed = true;
      }
    } else if (allowed.has('number') && STRICT_NUM_RE.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) {
        current = n;
        changed = true;
      }
    } else if (allowed.has('boolean') && (trimmed === 'true' || trimmed === 'false')) {
      current = trimmed === 'true';
      changed = true;
    } else if (allowed.has('null') && trimmed === 'null') {
      current = null;
      changed = true;
    } else if (allowed.has('array') && trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          current = parsed;
          changed = true;
        }
      } catch {
        // Leave untouched if not valid JSON array
      }
    } else if (allowed.has('object') && trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isPlainObject(parsed)) {
          current = parsed;
          changed = true;
        }
      } catch {
        // Leave untouched if not valid JSON object
      }
    }
  }

  if (isPlainObject(current)) {
    const objSchema = resolveBranchForObject(schema);
    if (objSchema && isPlainObject(objSchema.properties)) {
      const props = objSchema.properties;
      for (const [key, propSchema] of Object.entries(props)) {
        if (!(key in current) || !isPlainObject(propSchema)) continue;
        const norm = normalizeBySchema(current[key], propSchema);
        if (norm.changed) {
          current[key] = norm.value;
          changed = true;
        }
      }
    }
  } else if (Array.isArray(current)) {
    const arrSchema = resolveBranchForArray(schema);
    if (arrSchema && isPlainObject(arrSchema.items)) {
      const itemSchema = arrSchema.items;
      for (let i = 0; i < current.length; i++) {
        const norm = normalizeBySchema(current[i], itemSchema);
        if (norm.changed) {
          current[i] = norm.value;
          changed = true;
        }
      }
    }
  }

  return { value: current, changed };
}

function collectMissingRequiredFields(
  value: Record<string, unknown>,
  schema: JsonSchemaObject,
  prefix = '',
): string[] {
  const missing: string[] = [];
  const objSchema = resolveBranchForObject(schema);
  if (!objSchema) return missing;

  if (Array.isArray(objSchema.required)) {
    for (const reqKey of objSchema.required) {
      if (typeof reqKey !== 'string') continue;
      if (!(reqKey in value) || value[reqKey] === undefined) {
        missing.push(prefix ? `${prefix}.${reqKey}` : reqKey);
      }
    }
  }

  if (isPlainObject(objSchema.properties)) {
    for (const [key, propSchema] of Object.entries(objSchema.properties)) {
      if (!(key in value) || !isPlainObject(propSchema)) continue;
      const child = value[key];
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      if (isPlainObject(child)) {
        missing.push(...collectMissingRequiredFields(child, propSchema, nextPrefix));
      } else if (Array.isArray(child)) {
        const arrSchema = resolveBranchForArray(propSchema);
        if (arrSchema && isPlainObject(arrSchema.items)) {
          for (let i = 0; i < child.length; i++) {
            const elem = child[i];
            if (isPlainObject(elem)) {
              missing.push(...collectMissingRequiredFields(elem, arrSchema.items, `${nextPrefix}[${i}]`));
            }
          }
        }
      }
    }
  }

  return missing;
}

/**
 * Validates and optionally repairs a buffered tool argument JSON string.
 * Safety redlines:
 *  - Truncated/unclosed JSON is strictly rejected (NEVER guess-closed).
 *  - Missing `required` fields (root or nested) are strictly rejected (NEVER fabricated).
 */
export function sanitizeToolArguments(
  rawJson: string,
  schema: JsonSchemaObject | undefined,
  opts: SanitizeToolArgsOptions,
): ToolSanitizeResult {
  const trimmed = rawJson.trim();
  let parsed: Record<string, unknown>;
  let repaired = false;

  if (trimmed.length === 0) {
    parsed = {};
  } else {
    let directParsed: unknown = undefined;
    let directOk = false;
    try {
      directParsed = JSON.parse(trimmed);
      directOk = true;
    } catch {
      directOk = false;
    }

    if (directOk) {
      if (!isPlainObject(directParsed)) {
        return {
          ok: false,
          reason: 'invalid_json',
          message: 'Tool call arguments must be a JSON object',
        };
      }
      parsed = directParsed;
    } else {
      const scan = scanAndRepairJsonSyntax(trimmed);
      if (scan.truncated) {
        return {
          ok: false,
          reason: 'truncated_json',
          message: 'Tool call arguments JSON is truncated/incomplete; refusing to guess-close parameters',
        };
      }
      if (!opts.repairSyntax) {
        return {
          ok: false,
          reason: 'invalid_json',
          message: 'Tool call arguments contain invalid JSON syntax',
        };
      }
      if (scan.structuralMismatch) {
        return {
          ok: false,
          reason: 'invalid_json',
          message: 'Tool call arguments have mismatched JSON delimiters',
        };
      }
      try {
        const reparsed: unknown = JSON.parse(scan.repairedText);
        if (!isPlainObject(reparsed)) {
          return {
            ok: false,
            reason: 'invalid_json',
            message: 'Repaired tool call arguments did not yield a JSON object',
          };
        }
        parsed = reparsed;
        repaired = true;
      } catch {
        return {
          ok: false,
          reason: 'truncated_json',
          message: 'Tool call arguments JSON could not be parsed without guessing missing semantics',
        };
      }
    }
  }

  if (opts.repairSyntax && schema) {
    const norm = normalizeBySchema(parsed, schema);
    if (norm.changed) {
      repaired = true;
    }
  }

  if (schema) {
    const missingFields = collectMissingRequiredFields(parsed, schema);
    if (missingFields.length > 0) {
      return {
        ok: false,
        reason: 'missing_required_fields',
        missingFields,
        message: `Tool call arguments missing required field(s): ${missingFields.join(', ')}`,
      };
    }
  }

  const normalizedJson = repaired || trimmed.length === 0 ? JSON.stringify(parsed) : trimmed;
  return {
    ok: true,
    parsed,
    normalizedJson,
    repaired,
  };
}
