import { createHash } from 'node:crypto';
import { capabilityStatus, type Resolved } from '@nbcl/core';
import {
  extractResponsesToolCallId,
  firstHeaderValue,
  type CanonicalRequestIR,
  type GatewayProtocol,
} from './canonical-ir.js';
import type { ReasoningArtifact, ReasoningStateStore } from './reasoning-store.js';
import { extractReasoningPlainText } from './response-capture.js';

export const DEFAULT_CODING_AGENT_UA = 'nbcl-coding-agent/0.1';

const GENERIC_UA_RE = /^(?:node|undici|axios|node-fetch|got|curl|python-requests|openai|anthropic-sdk|mozilla)\b/i;

export function isGenericUserAgent(ua: string | undefined): boolean {
  const trimmed = ua?.trim() ?? '';
  return trimmed.length === 0 || GENERIC_UA_RE.test(trimmed);
}

export interface NormalizeContext {
  upstreamUrl: string;
  resolved?: Resolved;
  reasoningStore?: ReasoningStateStore;
}

export interface NormalizeActions {
  strippedNbclHeaders: string[];
  opencodeSessionInjected: boolean;
  userAgentNormalized: boolean;
  effectiveSessionKey: string;
  reasoningBackfilledCount: number;
  toolChoiceDowngraded: boolean;
  customToolsDowngraded: boolean;
}

function isOpencodeEndpoint(upstreamUrl: string, resolved?: Resolved): boolean {
  const overlay = resolved?.overlay;
  if (overlay?.endpoint === 'opencode-go') return true;
  if (overlay?.required_headers.some((h) => h.toLowerCase() === 'x-opencode-session')) return true;
  if (overlay?.quirks.requires_coding_agent_user_agent === true) return true;
  try {
    const host = new URL(upstreamUrl).hostname.toLowerCase();
    return host === 'opencode.ai' || host.endsWith('.opencode.ai');
  } catch {
    return false;
  }
}

function synthesizeOpencodeSessionId(sessionFingerprint: string): string {
  const digest = createHash('sha256').update(sessionFingerprint).digest('hex').slice(0, 20);
  return `ses_nbcl_${digest}`;
}

function applyAnthropicBackfill(
  msg: Record<string, unknown>,
  content: unknown[],
  artifact: ReasoningArtifact,
): void {
  if (artifact.kind === 'anthropic-thinking') {
    content.unshift(...artifact.blocks);
    return;
  }
  if (artifact.kind === 'reasoning-content') {
    msg.reasoning_content = artifact.reasoningContent;
    return;
  }
  const text = extractReasoningPlainText(artifact);
  if (text) {
    content.unshift({ type: 'thinking', thinking: text });
  }
}

function backfillAnthropicMessages(
  body: Record<string, unknown>,
  store: ReasoningStateStore,
  sessionKey: string,
): number {
  const messages = body.messages;
  if (!Array.isArray(messages)) return 0;

  // Identify the final assistant tool_use turn so sessionKey fallback never cross-contaminates older turns
  let lastAssistantToolIdx = -1;
  for (let idx = messages.length - 1; idx >= 0; idx--) {
    const rawMsg = messages[idx];
    if (!rawMsg || typeof rawMsg !== 'object') continue;
    const msg = rawMsg as Record<string, unknown>;
    if (
      msg.role === 'assistant' &&
      Array.isArray(msg.content) &&
      msg.content.some((b) => b && typeof b === 'object' && (b as Record<string, unknown>).type === 'tool_use')
    ) {
      lastAssistantToolIdx = idx;
      break;
    }
  }

  let backfilled = 0;
  for (let idx = 0; idx < messages.length; idx++) {
    const rawMsg = messages[idx];
    if (!rawMsg || typeof rawMsg !== 'object') continue;
    const msg = rawMsg as Record<string, unknown>;
    if (msg.role !== 'assistant') continue;

    if (typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim().length > 0) {
      continue;
    }

    const content = msg.content;
    if (!Array.isArray(content)) continue;

    const alreadyHasThinking = content.some(
      (b) =>
        b &&
        typeof b === 'object' &&
        ((b as Record<string, unknown>).type === 'thinking' ||
          (b as Record<string, unknown>).type === 'redacted_thinking'),
    );
    if (alreadyHasThinking) continue;

    const toolCallIds = content
      .filter((b): b is Record<string, unknown> => !!b && typeof b === 'object' && (b as Record<string, unknown>).type === 'tool_use')
      .map((b) => (typeof b.id === 'string' ? b.id : ''))
      .filter(Boolean);

    if (toolCallIds.length === 0) continue;

    const artifact = store.lookup({
      toolCallIds,
      sessionKey: idx === lastAssistantToolIdx ? sessionKey : undefined,
    });
    if (!artifact) continue;

    applyAnthropicBackfill(msg, content, artifact);
    backfilled++;
  }

  return backfilled;
}

function backfillResponsesInput(
  body: Record<string, unknown>,
  store: ReasoningStateStore,
  sessionKey: string,
): number {
  const input = body.input;
  if (!Array.isArray(input)) return 0;

  interface CallGroup {
    startIdx: number;
    hasPrecedingReasoning: boolean;
    toolCallIds: string[];
  }

  const groups: CallGroup[] = [];
  let i = 0;
  let sawReasoningInTurn = false;

  while (i < input.length) {
    const item = input[i];
    if (!item || typeof item !== 'object') {
      i++;
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (rec.type === 'reasoning') {
      sawReasoningInTurn = true;
      i++;
      continue;
    }
    if (rec.role === 'user' || rec.type === 'function_call_output' || rec.type === 'custom_tool_call_output') {
      sawReasoningInTurn = false;
      i++;
      continue;
    }
    if (rec.type === 'function_call' || rec.type === 'custom_tool_call') {
      const startIdx = i;
      const toolCallIds: string[] = [];
      while (i < input.length) {
        const cur = input[i];
        if (!cur || typeof cur !== 'object') break;
        const cRec = cur as Record<string, unknown>;
        if (cRec.type !== 'function_call' && cRec.type !== 'custom_tool_call') break;
        const cid = extractResponsesToolCallId(cRec);
        if (cid) toolCallIds.push(cid);
        i++;
      }
      groups.push({ startIdx, hasPrecedingReasoning: sawReasoningInTurn, toolCallIds });
      sawReasoningInTurn = true;
      continue;
    }
    i++;
  }

  let backfilled = 0;
  // Splice from back to front so earlier startIdx values remain valid
  for (let g = groups.length - 1; g >= 0; g--) {
    const group = groups[g]!;
    if (group.hasPrecedingReasoning || group.toolCallIds.length === 0) continue;
    const isLastGroup = g === groups.length - 1;
    const artifact = store.lookup({
      toolCallIds: group.toolCallIds,
      sessionKey: isLastGroup ? sessionKey : undefined,
    });
    if (!artifact) continue;
    const toInsert: Array<Record<string, unknown>> =
      artifact.kind === 'responses-reasoning'
        ? artifact.items
        : [{ type: 'reasoning', content: [{ type: 'reasoning_text', text: extractReasoningPlainText(artifact) }] }];
    input.splice(group.startIdx, 0, ...toInsert);
    backfilled++;
  }

  return backfilled;
}

function isExplicitlyNonThinking(protocol: GatewayProtocol, body: Record<string, unknown>): boolean {
  if (protocol === 'anthropic-messages') {
    const thinking = body.thinking;
    return !!(thinking && typeof thinking === 'object' && (thinking as Record<string, unknown>).type === 'disabled');
  }
  if (protocol === 'openai-responses') {
    const reasoning = body.reasoning;
    return !!(reasoning && typeof reasoning === 'object' && (reasoning as Record<string, unknown>).effort === 'none');
  }
  return false;
}

function downgradeToolChoice(
  protocol: GatewayProtocol,
  body: Record<string, unknown>,
  resolved: Resolved,
): boolean {
  if (body.tool_choice === undefined) return false;
  const quirks = resolved.overlay?.quirks ?? {};
  if (quirks.thinking_disallows_forced_tool_choice === true && isExplicitlyNonThinking(protocol, body)) {
    return false;
  }

  const requiredUnsupported = capabilityStatus(resolved, 'tool_choice_required') === 'unsupported';
  const namedUnsupported = capabilityStatus(resolved, 'tool_choice_named') === 'unsupported';
  const noneUnsupported = capabilityStatus(resolved, 'tool_choice_none') === 'unsupported';

  if (protocol === 'anthropic-messages') {
    const tc = body.tool_choice;
    if (!tc || typeof tc !== 'object' || Array.isArray(tc)) return false;
    const rec = tc as Record<string, unknown>;
    const shouldDowngrade =
      (rec.type === 'any' && requiredUnsupported) ||
      (rec.type === 'tool' && namedUnsupported) ||
      (rec.type === 'none' && noneUnsupported);
    if (!shouldDowngrade) return false;

    const next: Record<string, unknown> = { type: 'auto' };
    if (rec.disable_parallel_tool_use !== undefined) {
      next.disable_parallel_tool_use = rec.disable_parallel_tool_use;
    }
    body.tool_choice = next;
    return true;
  }

  if (protocol === 'openai-responses') {
    const tc = body.tool_choice;
    if ((tc === 'required' && requiredUnsupported) || (tc === 'none' && noneUnsupported)) {
      body.tool_choice = 'auto';
      return true;
    }
    if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
      const t = (tc as Record<string, unknown>).type;
      if ((t === 'function' || t === 'custom') && namedUnsupported) {
        body.tool_choice = 'auto';
        return true;
      }
    }
  }

  return false;
}

function downgradeCustomTools(
  protocol: GatewayProtocol,
  body: Record<string, unknown>,
  resolved: Resolved,
): boolean {
  if (!Array.isArray(body.tools)) return false;
  const customStatus = capabilityStatus(resolved, 'custom_tools');
  const quirks = resolved.overlay?.quirks ?? {};

  if (protocol === 'anthropic-messages') {
    if (customStatus !== 'unsupported' && quirks.anthropic_rejects_custom_tool_type !== true) {
      return false;
    }
    let changed = false;
    const nextTools: unknown[] = [];
    for (const item of body.tools) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        nextTools.push(item);
        continue;
      }
      const rec = item as Record<string, unknown>;
      if (rec.type !== 'custom') {
        nextTools.push(item);
        continue;
      }
      changed = true;
      if (rec.input_schema && typeof rec.input_schema === 'object') {
        const stripped: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rec)) {
          if (k !== 'type') stripped[k] = v;
        }
        nextTools.push(stripped);
      }
    }
    if (changed) body.tools = nextTools;
    return changed;
  }

  if (protocol === 'openai-responses') {
    const rejectAllCustom = customStatus === 'unsupported';
    const applyPatchOnly = quirks.custom_tools_apply_patch_only === true;
    if (!rejectAllCustom && !applyPatchOnly) {
      return false;
    }
    let changed = false;
    const nextTools: unknown[] = [];
    for (const item of body.tools) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        nextTools.push(item);
        continue;
      }
      const rec = item as Record<string, unknown>;
      if (rec.type !== 'custom') {
        nextTools.push(item);
        continue;
      }
      if (!rejectAllCustom && applyPatchOnly && rec.name === 'apply_patch') {
        nextTools.push(item);
        continue;
      }
      changed = true;
      if (rec.parameters && typeof rec.parameters === 'object') {
        nextTools.push({ ...rec, type: 'function' });
      }
    }
    if (changed) body.tools = nextTools;
    return changed;
  }

  return false;
}

interface ProtocolNormalizerOps {
  backfill(body: Record<string, unknown>, store: ReasoningStateStore, sessionKey: string): number;
}

const PROTOCOL_NORMALIZER_MAP: Partial<Record<GatewayProtocol, ProtocolNormalizerOps>> = {
  'anthropic-messages': { backfill: backfillAnthropicMessages },
  'openai-responses': { backfill: backfillResponsesInput },
};

/**
 * Outbound Request Normalizer (Host -> Provider).
 * Mutates CanonicalRequestIR headers/body in place while preserving original field order
 * and strictly avoiding any `_`-prefixed JSON body injections.
 */
export function normalizeRequest(ir: CanonicalRequestIR, ctx: NormalizeContext): NormalizeActions {
  const actions: NormalizeActions = {
    strippedNbclHeaders: [],
    opencodeSessionInjected: false,
    userAgentNormalized: false,
    effectiveSessionKey: ir.sessionFingerprint,
    reasoningBackfilledCount: 0,
    toolChoiceDowngraded: false,
    customToolsDowngraded: false,
  };

  // 1. Strip all x-nbcl-* internal trace/diagnostic headers before egress
  for (const key of Object.keys(ir.headers)) {
    if (key.toLowerCase().startsWith('x-nbcl-')) {
      delete ir.headers[key];
      actions.strippedNbclHeaders.push(key);
    }
  }

  // 2. OpenCode Go session affinity header & compliant Coding Agent User-Agent
  if (isOpencodeEndpoint(ctx.upstreamUrl, ctx.resolved)) {
    const existingSession = firstHeaderValue(ir.headers, 'x-opencode-session');
    if (!existingSession) {
      ir.headers['x-opencode-session'] = synthesizeOpencodeSessionId(ir.sessionFingerprint);
      actions.opencodeSessionInjected = true;
    }

    const existingUa = firstHeaderValue(ir.headers, 'user-agent');
    if (isGenericUserAgent(existingUa)) {
      ir.headers['user-agent'] = DEFAULT_CODING_AGENT_UA;
      actions.userAgentNormalized = true;
    }
  }

  const finalOpencodeSession = firstHeaderValue(ir.headers, 'x-opencode-session');
  actions.effectiveSessionKey = finalOpencodeSession
    ? `x-opencode-session:${finalOpencodeSession}`
    : ir.sessionFingerprint;

  // 3. Backfill missing reasoning blocks from pure-memory Reasoning State Store
  if (ctx.reasoningStore && ir.rawBody) {
    const ops = PROTOCOL_NORMALIZER_MAP[ir.protocol];
    if (ops) {
      actions.reasoningBackfilledCount = ops.backfill(
        ir.rawBody,
        ctx.reasoningStore,
        actions.effectiveSessionKey,
      );
    }
  }

  // 4. Conservative parameter downgrade (ONLY when Capability Registry / Overlay explicitly marks unsupported)
  if (ctx.resolved && ir.rawBody) {
    actions.toolChoiceDowngraded = downgradeToolChoice(ir.protocol, ir.rawBody, ctx.resolved);
    actions.customToolsDowngraded = downgradeCustomTools(ir.protocol, ir.rawBody, ctx.resolved);
  }

  return actions;
}
