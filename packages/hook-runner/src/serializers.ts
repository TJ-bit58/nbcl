import type { HostId } from '@nbcl/adapters';

export const CLAUDE_MAX_CONTEXT_CHARS = 10_000;

export function truncateClaudeContext(text: string): string {
  if (text.length <= CLAUDE_MAX_CONTEXT_CHARS) return text;
  const suffix = '\n[NBCL context truncated to fit 10,000-character host limit.]';
  const cut = text.slice(0, CLAUDE_MAX_CONTEXT_CHARS - suffix.length);
  const lastNl = cut.lastIndexOf('\n');
  return (lastNl > 0 ? cut.slice(0, lastNl) : cut) + suffix;
}

export function serializeContextOutput(
  host: HostId,
  event: string,
  additionalContext: string,
): Record<string, unknown> {
  if (!additionalContext) return {};
  const text = host === 'claude' ? truncateClaudeContext(additionalContext) : additionalContext;
  return {
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: text,
    },
  };
}

export interface PreToolDirective {
  permissionDecision?: 'allow' | 'deny';
  permissionDecisionReason?: string;
  updatedInput?: Record<string, unknown>;
  additionalContext?: string;
}

/**
 * Host-contract serializer for PreToolUse.
 * Codex CLI hard contract: NEVER emits top-level `continue`, `suppressOutput`,
 * `stopReason`, or `permissionDecision: "ask"`.
 */
export function serializePreToolOutput(
  host: HostId,
  directive: PreToolDirective,
): Record<string, unknown> {
  const specific: Record<string, unknown> = {
    hookEventName: 'PreToolUse',
  };

  if (directive.permissionDecision === 'allow' || directive.permissionDecision === 'deny') {
    specific.permissionDecision = directive.permissionDecision;
  }
  if (directive.permissionDecisionReason) {
    specific.permissionDecisionReason = directive.permissionDecisionReason;
  }
  if (directive.updatedInput) {
    specific.updatedInput = directive.updatedInput;
  }
  if (directive.additionalContext) {
    specific.additionalContext =
      host === 'claude'
        ? truncateClaudeContext(directive.additionalContext)
        : directive.additionalContext;
  }

  // If nothing beyond hookEventName was added, return empty no-op object {}
  if (Object.keys(specific).length === 1) {
    return {};
  }

  // Strictly omit forbidden Codex top-level keys (`continue`, `suppressOutput`, `stopReason`)
  return { hookSpecificOutput: specific };
}

export function serializePostToolOutput(
  host: HostId,
  event: 'PostToolUse' | 'PostToolUseFailure',
  additionalContext?: string,
): Record<string, unknown> {
  if (!additionalContext) return {};
  return {
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext:
        host === 'claude' ? truncateClaudeContext(additionalContext) : additionalContext,
    },
  };
}

export function serializeStopOutput(blockReason?: string): Record<string, unknown> {
  if (!blockReason) return {};
  return {
    decision: 'block',
    reason: blockReason,
  };
}
