import type {
  EvalHost,
  InvalidToolReason,
  NormalizedEvalTrace,
  NormalizedTraceEvent,
  ToolCategory,
  TraceAssistantTurnEvent,
  TraceExitStatusEvent,
  TraceToolCallEvent,
  TraceToolResultEvent,
  TraceUsageEvent,
} from './types.js';

const WRITE_TOOL_NAMES = new Set([
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'apply_patch',
  'file_change',
  'write_file',
  'edit_file',
  'str_replace_editor',
  'create_file',
  'patch',
]);

const READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'glob',
  'grep',
  'ls',
  'list_dir',
  'find',
  'view_file',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'powershell',
  'shell',
  'shell_command',
  'command_execution',
  'exec_command',
  'run_command',
]);

const VERIFY_CMD_RE =
  /\b(test|vitest|jest|mocha|ava|tap|pytest|tsc|typecheck|lint|eslint|check|verify|build|compile)\b|(?:^|\s)node\s+--test\b|(?:^|\s)node\s+[^\s]*(?:test|verify|check)[^\s]*|(?:^|\s)(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|build|lint|check|verify)\b/i;

const MISSING_PARAM_RE =
  /missing required|required (?:field|param|parameter|argument|property)|must provide|expected required/i;
const INVALID_PATH_RE =
  /invalid path|illegal path|path\b.*\b(?:invalid|outside|not allowed|must be absolute|malformed)|ENAMETOOLONG|EINVAL.*path/i;
const SCHEMA_ERROR_RE =
  /tool_use_error|schema validation|invalid (?:input|param|parameter|argument|arguments|tool|json)|unknown tool|unexpected (?:param|parameter|field|property)|input_schema|invalid patch|malformed (?:json|patch|arguments)/i;

function normalizeToolName(name: string): string {
  return name.trim().toLowerCase();
}

function asObject(val: unknown): Record<string, unknown> | undefined {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return undefined;
}

function parseMaybeJson(val: unknown): { value: unknown; parseError: boolean } {
  if (typeof val !== 'string') return { value: val, parseError: false };
  const trimmed = val.trim();
  if (!trimmed) return { value: {}, parseError: false };
  try {
    return { value: JSON.parse(trimmed), parseError: false };
  } catch {
    return { value: val, parseError: true };
  }
}

function* iterJsonObjects(rawText: string): Generator<Record<string, unknown>> {
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const obj = asObject(JSON.parse(line));
      if (obj) yield obj;
    } catch {
      // Skip non-JSON diagnostic lines safely
    }
  }
}

export function extractCommand(input: unknown): string | undefined {
  const obj = asObject(input);
  if (!obj) return undefined;
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  return undefined;
}

export function extractFilePath(input: unknown): string | undefined {
  const obj = asObject(input);
  if (!obj) return undefined;
  for (const key of ['file_path', 'path', 'filePath', 'target_file']) {
    if (typeof obj[key] === 'string' && obj[key].trim()) {
      return obj[key].trim();
    }
  }
  return undefined;
}

export function isVerificationCommand(command: string, taskVerifyCommand?: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (VERIFY_CMD_RE.test(trimmed)) return true;
  if (taskVerifyCommand) {
    const normTask = taskVerifyCommand.trim().toLowerCase();
    if (normTask && trimmed.toLowerCase().includes(normTask)) return true;
  }
  return false;
}

export function classifyToolCategory(
  toolName: string,
  input: unknown,
  taskVerifyCommand?: string,
): ToolCategory {
  const norm = normalizeToolName(toolName);
  if (WRITE_TOOL_NAMES.has(norm)) return 'write';
  if (READ_TOOL_NAMES.has(norm)) return 'read';
  if (SHELL_TOOL_NAMES.has(norm)) {
    const cmd = extractCommand(input);
    if (cmd && isVerificationCommand(cmd, taskVerifyCommand)) return 'verify';
    return 'other';
  }
  return 'other';
}

export function validateToolInput(
  toolName: string,
  rawInput: unknown,
  jsonParseFailed = false,
): { valid: boolean; reason?: InvalidToolReason } {
  if (jsonParseFailed) return { valid: false, reason: 'schema_error' };
  const obj = asObject(rawInput);
  if (!obj) return { valid: false, reason: 'schema_error' };

  const norm = normalizeToolName(toolName);
  if (SHELL_TOOL_NAMES.has(norm)) {
    if (!extractCommand(obj)) return { valid: false, reason: 'missing_param' };
  } else if (
    norm === 'read' ||
    norm === 'read_file' ||
    norm === 'write' ||
    norm === 'write_file' ||
    norm === 'edit' ||
    norm === 'edit_file' ||
    norm === 'multiedit'
  ) {
    const fp = extractFilePath(obj);
    if (!fp) return { valid: false, reason: 'missing_param' };
    if (fp.includes('\0') || /[\x00-\x1f]/.test(fp)) {
      return { valid: false, reason: 'invalid_path' };
    }
  } else if (norm === 'apply_patch') {
    const hasPatch =
      (typeof obj.command === 'string' && obj.command.trim().length > 0) ||
      (typeof obj.patch === 'string' && obj.patch.trim().length > 0) ||
      (typeof obj.input === 'string' && obj.input.trim().length > 0);
    if (!hasPatch) return { valid: false, reason: 'missing_param' };
  }

  return { valid: true };
}

export function classifyInvalidToolError(errorText: string): InvalidToolReason | undefined {
  if (!errorText) return undefined;
  if (MISSING_PARAM_RE.test(errorText)) return 'missing_param';
  if (INVALID_PATH_RE.test(errorText)) return 'invalid_path';
  if (SCHEMA_ERROR_RE.test(errorText)) return 'schema_error';
  return undefined;
}

function stringifyContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        const obj = asObject(part);
        if (obj && typeof obj.text === 'string') return obj.text;
        return JSON.stringify(part);
      })
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return JSON.stringify(content);
}

function previewText(text: string, maxLen = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen)}...`;
}

function extractClaudeModelUsage(raw: unknown): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
} | undefined {
  const map = asObject(raw);
  if (!map) return undefined;
  let baseInput = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheCreation = 0;
  let sawAny = false;
  for (const val of Object.values(map)) {
    const entry = asObject(val);
    if (!entry) continue;
    const inp = typeof entry.inputTokens === 'number' ? entry.inputTokens : 0;
    const out = typeof entry.outputTokens === 'number' ? entry.outputTokens : 0;
    const cr = typeof entry.cacheReadInputTokens === 'number' ? entry.cacheReadInputTokens : 0;
    const cc = typeof entry.cacheCreationInputTokens === 'number' ? entry.cacheCreationInputTokens : 0;
    if (inp > 0 || out > 0 || cr > 0 || cc > 0) {
      sawAny = true;
      baseInput += inp;
      output += out;
      cacheRead += cr;
      cacheCreation += cc;
    }
  }
  if (!sawAny) return undefined;
  return {
    inputTokens: baseInput + cacheRead + cacheCreation,
    outputTokens: output,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheCreation > 0 ? { cacheCreationTokens: cacheCreation } : {}),
  };
}

/**
 * Extracts normalized usage numbers for a host.
 * - Anthropic (`claude`): `input_tokens` excludes `cache_read_input_tokens` and `cache_creation_input_tokens`,
 *   so total input tokens include all three.
 * - OpenAI Responses (`codex`): `cached_input_tokens` is already a subset of `input_tokens`, so do not add it.
 */
function extractHostUsage(
  raw: unknown,
  host: EvalHost,
): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
} | undefined {
  const u = asObject(raw);
  if (!u) return undefined;
  const baseInput = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
  const output = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
  const cacheRead =
    typeof u.cache_read_input_tokens === 'number'
      ? u.cache_read_input_tokens
      : typeof u.cached_input_tokens === 'number'
        ? u.cached_input_tokens
        : undefined;
  const cacheCreation =
    typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : undefined;

  if (baseInput === 0 && output === 0 && cacheRead === undefined && cacheCreation === undefined) {
    return undefined;
  }

  const inputTokens =
    host === 'claude' ? baseInput + (cacheRead ?? 0) + (cacheCreation ?? 0) : baseInput;

  return {
    inputTokens,
    outputTokens: output,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheCreation !== undefined ? { cacheCreationTokens: cacheCreation } : {}),
  };
}

export interface StreamBudgetSignal {
  tokensDelta: number;
  costUsd?: number;
  claudeBudgetError?: boolean;
}

/**
 * Shared single-line JSONL usage/budget extractor used by the streaming driver fuse.
 */
export function extractLineBudgetSignal(line: string, host: EvalHost): StreamBudgetSignal {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return { tokensDelta: 0 };
  let obj: Record<string, unknown> | undefined;
  try {
    obj = asObject(JSON.parse(trimmed));
  } catch {
    return { tokensDelta: 0 };
  }
  if (!obj) return { tokensDelta: 0 };

  if (host === 'claude') {
    if (obj.type === 'result') {
      const subtype = typeof obj.subtype === 'string' ? obj.subtype : '';
      const costUsd = typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined;
      return { tokensDelta: 0, costUsd, claudeBudgetError: /budget/i.test(subtype) };
    }
    if (obj.type === 'assistant') {
      const msg = asObject(obj.message) ?? obj;
      const usage = extractHostUsage(msg.usage, 'claude');
      if (usage) return { tokensDelta: usage.inputTokens + usage.outputTokens };
    }
    return { tokensDelta: 0 };
  }

  if (obj.type === 'turn.completed') {
    const usage = extractHostUsage(obj.usage, 'codex');
    if (usage) return { tokensDelta: usage.inputTokens + usage.outputTokens };
  }
  return { tokensDelta: 0 };
}

interface ParseAccumulator {
  events: NormalizedTraceEvent[];
  nextSeq(): number;
  model?: string;
  sessionId?: string;
  budgetExceeded: boolean;
  resultDurationMs?: number;
  resultError?: string;
}

function parseClaudeStreamJson(
  rawStdout: string,
  acc: ParseAccumulator,
  taskVerifyCommand?: string,
): void {
  const toolCallById = new Map<string, TraceToolCallEvent>();

  for (const obj of iterJsonObjects(rawStdout)) {
    if (obj.type === 'system') {
      if (typeof obj.model === 'string' && obj.model) acc.model = obj.model;
      if (typeof obj.session_id === 'string' && obj.session_id) acc.sessionId = obj.session_id;
      continue;
    }

    if (obj.type === 'assistant') {
      const msg = asObject(obj.message) ?? obj;
      if (typeof msg.model === 'string' && msg.model && !acc.model) acc.model = msg.model;
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const textParts: string[] = [];
      const toolBlocks: Array<Record<string, unknown>> = [];

      for (const block of blocks) {
        const b = asObject(block);
        if (!b) continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          textParts.push(b.text);
        } else if (b.type === 'tool_use') {
          toolBlocks.push(b);
        }
      }

      if (textParts.length > 0) {
        acc.events.push({
          type: 'AssistantTurn',
          seq: acc.nextSeq(),
          text: textParts.join('\n'),
          hasToolCalls: toolBlocks.length > 0,
        } satisfies TraceAssistantTurnEvent);
      }

      for (const tb of toolBlocks) {
        const seq = acc.nextSeq();
        const callId = typeof tb.id === 'string' && tb.id ? tb.id : `call_${seq}`;
        const toolName = typeof tb.name === 'string' && tb.name ? tb.name : 'unknown';
        const { value: inputVal, parseError } = parseMaybeJson(tb.input);
        const category = classifyToolCategory(toolName, inputVal, taskVerifyCommand);
        const validity = validateToolInput(toolName, inputVal, parseError);
        const ev: TraceToolCallEvent = {
          type: 'ToolCall',
          seq,
          callId,
          toolName,
          category,
          input: inputVal,
          valid: validity.valid,
          ...(validity.reason ? { invalidReason: validity.reason } : {}),
          ...(extractCommand(inputVal) ? { command: extractCommand(inputVal) } : {}),
          ...(extractFilePath(inputVal) ? { filePath: extractFilePath(inputVal) } : {}),
        };
        acc.events.push(ev);
        toolCallById.set(callId, ev);
      }

      const usage = extractHostUsage(msg.usage, 'claude');
      if (usage) {
        acc.events.push({
          type: 'Usage',
          seq: acc.nextSeq(),
          ...usage,
          authoritative: false,
        } satisfies TraceUsageEvent);
      }
      continue;
    }

    if (obj.type === 'user') {
      const msg = asObject(obj.message) ?? obj;
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      for (const block of blocks) {
        const b = asObject(block);
        if (!b || b.type !== 'tool_result') continue;
        const callId = typeof b.tool_use_id === 'string' ? b.tool_use_id : '';
        const text = stringifyContent(b.content);
        const isError = b.is_error === true;
        const matchedCall = toolCallById.get(callId);
        const invalidReason = isError ? classifyInvalidToolError(text) : undefined;
        if (invalidReason && matchedCall) {
          matchedCall.valid = false;
          matchedCall.invalidReason = invalidReason;
        }
        acc.events.push({
          type: 'ToolResult',
          seq: acc.nextSeq(),
          callId,
          toolName: matchedCall?.toolName,
          category: matchedCall?.category,
          isError,
          ...(invalidReason ? { invalidToolError: true, invalidReason } : {}),
          ...(text ? { outputPreview: previewText(text) } : {}),
        } satisfies TraceToolResultEvent);
      }
      continue;
    }

    if (obj.type === 'result') {
      if (typeof obj.session_id === 'string' && obj.session_id && !acc.sessionId) acc.sessionId = obj.session_id;
      if (typeof obj.duration_ms === 'number') acc.resultDurationMs = obj.duration_ms;
      if (typeof obj.subtype === 'string' && /budget/i.test(obj.subtype)) {
        acc.budgetExceeded = true;
      }
      if (obj.is_error === true) {
        acc.resultError =
          typeof obj.result === 'string'
            ? obj.result
            : typeof obj.error === 'string'
              ? obj.error
              : typeof obj.subtype === 'string'
                ? obj.subtype
                : 'claude result error';
      }
      const rawUsage = extractHostUsage(obj.usage, 'claude');
      const usage =
        rawUsage && rawUsage.inputTokens + rawUsage.outputTokens > 0
          ? rawUsage
          : (extractClaudeModelUsage(obj.modelUsage) ?? rawUsage);
      const costUsd = typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : undefined;
      if (usage || costUsd !== undefined) {
        acc.events.push({
          type: 'Usage',
          seq: acc.nextSeq(),
          inputTokens: usage?.inputTokens ?? 0,
          outputTokens: usage?.outputTokens ?? 0,
          ...(usage?.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
          ...(usage?.cacheCreationTokens !== undefined
            ? { cacheCreationTokens: usage.cacheCreationTokens }
            : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
          authoritative: true,
        } satisfies TraceUsageEvent);
      }
    }
  }
}

function emitCodexToolPair(
  acc: ParseAccumulator,
  opts: {
    callId: string;
    toolName: string;
    category: ToolCategory;
    input: unknown;
    isError: boolean;
    invalidReason?: InvalidToolReason;
    command?: string;
    filePath?: string;
    exitCode?: number;
    output?: string;
  },
): void {
  acc.events.push({
    type: 'ToolCall',
    seq: acc.nextSeq(),
    callId: opts.callId,
    toolName: opts.toolName,
    category: opts.category,
    input: opts.input,
    valid: !opts.invalidReason,
    ...(opts.invalidReason ? { invalidReason: opts.invalidReason } : {}),
    ...(opts.command ? { command: opts.command } : {}),
    ...(opts.filePath ? { filePath: opts.filePath } : {}),
  } satisfies TraceToolCallEvent);

  acc.events.push({
    type: 'ToolResult',
    seq: acc.nextSeq(),
    callId: opts.callId,
    toolName: opts.toolName,
    category: opts.category,
    isError: opts.isError,
    ...(opts.invalidReason ? { invalidToolError: true, invalidReason: opts.invalidReason } : {}),
    ...(opts.exitCode !== undefined ? { exitCode: opts.exitCode } : {}),
    ...(opts.output ? { outputPreview: previewText(opts.output) } : {}),
  } satisfies TraceToolResultEvent);
}

function parseCodexExecJson(
  rawStdout: string,
  acc: ParseAccumulator,
  taskVerifyCommand?: string,
): void {
  const startedItems = new Map<string, Record<string, unknown>>();
  const completedItemIds = new Set<string>();

  const emitItem = (item: Record<string, unknown>): void => {
    const itemType = typeof item.type === 'string' ? item.type : '';
    const itemId = typeof item.id === 'string' && item.id ? item.id : `item_${acc.events.length + 1}`;

    if (itemType === 'agent_message' || itemType === 'message') {
      const text = typeof item.text === 'string' ? item.text : stringifyContent(item.content);
      if (text.trim()) {
        acc.events.push({
          type: 'AssistantTurn',
          seq: acc.nextSeq(),
          text,
          hasToolCalls: false,
        } satisfies TraceAssistantTurnEvent);
      }
      return;
    }

    if (itemType === 'command_execution') {
      const command = typeof item.command === 'string' ? item.command : '';
      const input = command ? { command } : {};
      const category = classifyToolCategory('command_execution', input, taskVerifyCommand);
      const validity = validateToolInput('command_execution', input);
      const output = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
      const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
      const status = typeof item.status === 'string' ? item.status : '';
      const isError = status === 'failed' || status === 'error' || (exitCode !== undefined && exitCode !== 0);
      const invalidReason = validity.reason ?? (isError ? classifyInvalidToolError(output) : undefined);

      emitCodexToolPair(acc, {
        callId: itemId,
        toolName: 'command_execution',
        category,
        input,
        isError,
        invalidReason,
        command: command || undefined,
        exitCode,
        output,
      });
      return;
    }

    if (itemType === 'file_change') {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const firstPath =
        changes.length > 0 && asObject(changes[0]) && typeof asObject(changes[0])!.path === 'string'
          ? (asObject(changes[0])!.path as string)
          : undefined;
      const status = typeof item.status === 'string' ? item.status : '';
      const errText = typeof item.error === 'string' ? item.error : '';
      const isError = status === 'failed' || status === 'error' || !!errText;
      const invalidReason = isError ? classifyInvalidToolError(errText) : undefined;

      emitCodexToolPair(acc, {
        callId: itemId,
        toolName: 'file_change',
        category: 'write',
        input: { changes },
        isError,
        invalidReason,
        filePath: firstPath,
        output: errText,
      });
      return;
    }

    if (itemType === 'mcp_tool_call' || itemType === 'function_call' || itemType === 'tool_call') {
      const toolName =
        (typeof item.tool === 'string' && item.tool) ||
        (typeof item.name === 'string' && item.name) ||
        'unknown';
      const { value: inputVal, parseError } = parseMaybeJson(item.arguments ?? item.input ?? {});
      const category = classifyToolCategory(toolName, inputVal, taskVerifyCommand);
      const validity = validateToolInput(toolName, inputVal, parseError);
      const status = typeof item.status === 'string' ? item.status : '';
      const errText =
        typeof item.error === 'string'
          ? item.error
          : asObject(item.error) && typeof asObject(item.error)!.message === 'string'
            ? (asObject(item.error)!.message as string)
            : '';
      const outputText = errText || stringifyContent(item.result ?? item.output);
      const isError = status === 'failed' || status === 'error' || !!errText;
      const invalidReason = validity.reason ?? (isError ? classifyInvalidToolError(outputText) : undefined);

      emitCodexToolPair(acc, {
        callId: itemId,
        toolName,
        category,
        input: inputVal,
        isError,
        invalidReason,
        command: extractCommand(inputVal),
        filePath: extractFilePath(inputVal),
        output: outputText,
      });
      return;
    }

    if (itemType === 'error') {
      const msg = typeof item.message === 'string' ? item.message : 'codex item error';
      acc.resultError = acc.resultError ? `${acc.resultError}; ${msg}` : msg;
    }
  };

  for (const obj of iterJsonObjects(rawStdout)) {
    if (obj.type === 'thread.started') {
      if (typeof obj.thread_id === 'string' && obj.thread_id) acc.sessionId = obj.thread_id;
      if (typeof obj.model === 'string' && obj.model) acc.model = obj.model;
      continue;
    }

    if (obj.type === 'item.started') {
      const item = asObject(obj.item);
      if (item && typeof item.id === 'string') startedItems.set(item.id, item);
      continue;
    }

    if (obj.type === 'item.completed') {
      const item = asObject(obj.item);
      if (item) {
        if (typeof item.id === 'string') {
          completedItemIds.add(item.id);
          startedItems.delete(item.id);
        }
        emitItem(item);
      }
      continue;
    }

    if (obj.type === 'turn.completed') {
      const usage = extractHostUsage(obj.usage, 'codex');
      if (usage) {
        acc.events.push({
          type: 'Usage',
          seq: acc.nextSeq(),
          ...usage,
          authoritative: false,
        } satisfies TraceUsageEvent);
      }
      continue;
    }

    if (obj.type === 'turn.failed' || obj.type === 'error') {
      const errObj = asObject(obj.error);
      const msg =
        (errObj && typeof errObj.message === 'string' && errObj.message) ||
        (typeof obj.message === 'string' && obj.message) ||
        'codex turn failed';
      acc.resultError = acc.resultError ? `${acc.resultError}; ${msg}` : msg;
    }
  }

  for (const [id, item] of startedItems.entries()) {
    if (!completedItemIds.has(id)) {
      emitItem({ ...item, status: item.status ?? 'failed' });
    }
  }
}

export interface ParseHostTraceOptions {
  host: EvalHost;
  rawStdout: string;
  exitCode: number;
  durationMs: number;
  timedOut?: boolean;
  budgetExceeded?: boolean;
  taskVerifyCommand?: string;
  stderr?: string;
}

/**
 * Parses headless structured JSONL output from Claude Code (`stream-json`) or
 * Codex CLI (`exec --json`) into a unified `NormalizedEvalTrace`.
 */
export function parseHostTrace(opts: ParseHostTraceOptions): NormalizedEvalTrace {
  let seq = 0;
  const acc: ParseAccumulator = {
    events: [],
    nextSeq: () => ++seq,
    budgetExceeded: opts.budgetExceeded === true,
  };

  if (opts.host === 'claude') {
    parseClaudeStreamJson(opts.rawStdout, acc, opts.taskVerifyCommand);
  } else {
    parseCodexExecJson(opts.rawStdout, acc, opts.taskVerifyCommand);
  }

  // Aggregate total usage: prefer authoritative Usage event (Claude `result.usage`) when present;
  // otherwise sum per-turn Usage events.
  const usageEvents = acc.events.filter((e): e is TraceUsageEvent => e.type === 'Usage');
  const authoritative = [...usageEvents].reverse().find((e) => e.authoritative);
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd: number | undefined;
  if (authoritative) {
    inputTokens = authoritative.inputTokens;
    outputTokens = authoritative.outputTokens;
    costUsd = authoritative.costUsd;
  } else {
    for (const u of usageEvents) {
      inputTokens += u.inputTokens;
      outputTokens += u.outputTokens;
      if (u.costUsd !== undefined) costUsd = (costUsd ?? 0) + u.costUsd;
    }
  }

  const exitStatus: TraceExitStatusEvent = {
    type: 'ExitStatus',
    seq: acc.nextSeq(),
    exitCode: opts.exitCode,
    timedOut: opts.timedOut === true,
    budgetExceeded: acc.budgetExceeded,
    durationMs: acc.resultDurationMs ?? opts.durationMs,
    ...(acc.resultError
      ? { error: acc.resultError }
      : opts.exitCode !== 0 && opts.stderr?.trim()
        ? { error: previewText(opts.stderr, 300) }
        : {}),
  };
  acc.events.push(exitStatus);

  return {
    host: opts.host,
    ...(acc.model ? { model: acc.model } : {}),
    ...(acc.sessionId ? { sessionId: acc.sessionId } : {}),
    events: acc.events,
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      ...(costUsd !== undefined ? { costUsd } : {}),
    },
    exitStatus,
  };
}
