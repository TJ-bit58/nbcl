import {
  cleanValue,
  collectKnownModelIds,
  detectRuntimeModel,
  extractEndpointHints,
  resolveDetectedModelInput,
  type DetectionResult,
  type HostId,
} from '@nbcl/adapters';
import { composeRules, hasLocalProbeCapabilities, resolveProfiles } from '@nbcl/core/runtime';
import {
  handlePostToolUse,
  handlePostToolUseFailure,
  handlePreToolUse,
  handleStop,
  type GuardrailOutcome,
} from './guardrails.js';
import { writeHookLog } from './logger.js';
import { loadRuntimeProfiles, resolveNbclHome } from './profiles-runtime.js';
import { serializeContextOutput } from './serializers.js';
import {
  deriveSessionKey,
  readSessionState,
  resolveSessionTtlMs,
  writeSessionState,
  type SessionState,
} from './session-state.js';

export interface HookRunOptions {
  host: HostId;
  event: string;
  rawStdin: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

const CONTEXT_EVENTS_CLAUDE = new Set([
  'SessionStart',
  'PostModelSwitch',
  'SubagentStart',
  'UserPromptSubmit',
  'PreCompact',
]);
const CONTEXT_EVENTS_CODEX = new Set(['SessionStart', 'SubagentStart', 'UserPromptSubmit']);

function buildContextText(
  host: HostId,
  profileId: string,
  endpointId: string | undefined,
  detection: DetectionResult,
  addendum: string,
  includeProbeHint: boolean,
): string {
  const parts: string[] = [];
  const hostLabel = host === 'claude' ? 'Claude Code' : 'Codex CLI';
  const endpointNote = endpointId ? ` via endpoint ${endpointId}` : '';
  parts.push(`NBCL compatibility context for model profile "${profileId}" on ${hostLabel}${endpointNote}:`);
  if (addendum) parts.push(addendum);
  if (includeProbeHint && detection.suggestProbe) {
    parts.push(
      'Note: This external endpoint is using conservative generic-external defaults because its capabilities are unverified. Run "nbcl probe" locally to measure endpoint capabilities.',
    );
  }
  return parts.join('\n');
}

interface SessionContext {
  nbclHome: string;
  host: HostId;
  sessionKey: string;
  existing: SessionState | undefined;
  modelId: string;
  endpointId: string | undefined;
  manifestHash: string;
  now: number;
  ttlMs: number;
}

function saveMutationUpdate(ctx: SessionContext, update: GuardrailOutcome['stateUpdate']): void {
  if (!update) return;
  writeSessionState(
    ctx.nbclHome,
    ctx.host,
    ctx.sessionKey,
    {
      version: 1,
      host: ctx.host,
      canonicalModel: ctx.existing?.canonicalModel ?? ctx.modelId,
      endpoint: ctx.existing ? ctx.existing.endpoint : ctx.endpointId,
      manifestHash: ctx.existing?.manifestHash ?? ctx.manifestHash,
      bypassed: ctx.existing?.bypassed,
      probeHintShown: ctx.existing?.probeHintShown ?? false,
      needsReinject: ctx.existing?.needsReinject ?? false,
      hasMutations: update.hasMutations ?? ctx.existing?.hasMutations ?? false,
      verifiedSinceMutation: update.verifiedSinceMutation ?? ctx.existing?.verifiedSinceMutation ?? false,
      updatedAt: ctx.now,
    },
    ctx.ttlMs,
  );
}

export async function runHook(opts: HookRunOptions): Promise<Record<string, unknown>> {
  const nbclHome = resolveNbclHome(opts.env);

  // Circuit breaker: NBCL_DISABLED=1 exits immediately with {}
  if (cleanValue(opts.env.NBCL_DISABLED) === '1') {
    return {};
  }

  let payload: Record<string, unknown> = {};
  const trimmed = opts.rawStdin.trim();
  if (trimmed) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch (err) {
      writeHookLog(nbclHome, 'WARN', `Malformed stdin JSON (Fail-Open): ${(err as Error).message}`, opts.env);
      return {};
    }
  }

  const event = opts.event || cleanValue(payload.hook_event_name) || 'SessionStart';
  const profiles = loadRuntimeProfiles(opts.cwd, opts.env);
  const detection = await detectRuntimeModel({
    host: opts.host,
    stdinModel: payload.model,
    env: opts.env,
    knownModelIds: collectKnownModelIds(profiles),
    knownEndpoints: extractEndpointHints(profiles),
    forceOnNative: profiles.config.force_on_native === true,
  });

  // Log Tier 2 /status timeout for Fail-Open observability
  const statusTier = detection.tiers.find((t) => t.tier === 2);
  if (statusTier?.status === 'timeout') {
    writeHookLog(
      nbclHome,
      'WARN',
      `host=${opts.host} event=${event} cc-switch /status timeout (${statusTier.detail ?? 'exceeded budget'})`,
      opts.env,
    );
  }

  const now = Date.now();
  const ttlMs = resolveSessionTtlMs(opts.env);
  const sessionKey = deriveSessionKey(payload, opts.cwd);
  const existing = readSessionState(nbclHome, opts.host, sessionKey, now, ttlMs);

  if (detection.decision === 'no-signal-bypass') {
    writeHookLog(
      nbclHome,
      'INFO',
      `host=${opts.host} event=${event} decision=no-signal-bypass reason=${detection.reason}`,
      opts.env,
    );
    return {};
  }

  if (detection.decision === 'auto-bypass') {
    if (existing && !existing.bypassed) {
      writeSessionState(
        nbclHome,
        opts.host,
        sessionKey,
        {
          ...existing,
          bypassed: true,
          manifestHash: '',
          needsReinject: false,
          updatedAt: now,
        },
        ttlMs,
      );
    }
    return {};
  }

  const envTask = cleanValue(opts.env.NBCL_TASK);
  let effectiveTask = profiles.config.task;
  if (envTask) {
    if (profiles.tasks.has(envTask) || envTask === 'default') {
      effectiveTask = envTask;
    } else {
      writeHookLog(
        nbclHome,
        'WARN',
        `host=${opts.host} event=${event} ignoring unknown NBCL_TASK="${envTask}" (Fail-Open)`,
        opts.env,
      );
    }
  }

  const envStrictRaw = cleanValue(opts.env.NBCL_STRICT_BUDGET)?.toLowerCase();
  const effectiveStrictBudget =
    envStrictRaw === '1' || envStrictRaw === 'true'
      ? true
      : envStrictRaw === '0' || envStrictRaw === 'false'
        ? false
        : (profiles.config.strict_budget ?? false);

  const resolved = resolveProfiles(profiles, {
    host: opts.host,
    model: resolveDetectedModelInput(detection) ?? 'generic-external',
    endpoint: detection.endpoint,
    baseUrl: detection.baseUrl,
    task: effectiveTask,
  });
  const hasLocalProbe = hasLocalProbeCapabilities(resolved);

  const composed = composeRules(profiles.rules.values(), resolved, {
    strictBudget: effectiveStrictBudget,
    budgetTokens: profiles.config.budget_tokens,
  });

  const ctx: SessionContext = {
    nbclHome,
    host: opts.host,
    sessionKey,
    existing,
    modelId: resolved.model.id,
    endpointId: resolved.overlay?.endpoint,
    manifestHash: composed.manifest.hash,
    now,
    ttlMs,
  };

  // Stage 2: Tool guardrails
  let toolOutcome: GuardrailOutcome | undefined;
  if (event === 'PreToolUse') toolOutcome = handlePreToolUse(opts.host, payload);
  else if (event === 'PostToolUseFailure' && opts.host === 'claude') {
    toolOutcome = handlePostToolUseFailure(opts.host, payload);
  } else if (event === 'PostToolUse' && opts.host === 'codex') {
    toolOutcome = handlePostToolUse(opts.host, payload);
  }
  if (toolOutcome) {
    saveMutationUpdate(ctx, toolOutcome.stateUpdate);
    return toolOutcome.output;
  }

  // Stage 3: Stop pre-completion verification gate
  if (event === 'Stop') {
    return handleStop(payload, existing).output;
  }

  // Stage 1: Context injection & compaction handling
  if (opts.host === 'claude' && event === 'PreCompact') {
    writeSessionState(
      nbclHome,
      opts.host,
      sessionKey,
      {
        version: 1,
        host: opts.host,
        canonicalModel: ctx.modelId,
        endpoint: ctx.endpointId,
        manifestHash: ctx.manifestHash,
        probeHintShown: existing?.probeHintShown ?? false,
        needsReinject: true,
        hasMutations: existing?.hasMutations ?? false,
        verifiedSinceMutation: existing?.verifiedSinceMutation ?? false,
        updatedAt: now,
      },
      ttlMs,
    );
    const retention = `NBCL compaction retention note for model profile "${ctx.modelId}": preserve active workspace verification status, scope boundaries, and engineering constraints across compaction.`;
    return serializeContextOutput('claude', 'PreCompact', retention);
  }

  const isContextEvent =
    opts.host === 'claude' ? CONTEXT_EVENTS_CLAUDE.has(event) : CONTEXT_EVENTS_CODEX.has(event);

  if (isContextEvent) {
    if (
      event === 'UserPromptSubmit' &&
      existing &&
      !existing.bypassed &&
      !existing.needsReinject &&
      existing.canonicalModel === ctx.modelId &&
      existing.endpoint === ctx.endpointId &&
      existing.manifestHash === ctx.manifestHash
    ) {
      return {};
    }

    const showProbeHint = detection.suggestProbe && !hasLocalProbe && !(existing?.probeHintShown === true);
    const context = buildContextText(
      opts.host,
      ctx.modelId,
      ctx.endpointId,
      detection,
      composed.addendum,
      showProbeHint,
    );

    if (event !== 'SubagentStart') {
      const resetMutations = event === 'SessionStart' && cleanValue(payload.source) !== 'compact';
      writeSessionState(
        nbclHome,
        opts.host,
        sessionKey,
        {
          version: 1,
          host: opts.host,
          canonicalModel: ctx.modelId,
          endpoint: ctx.endpointId,
          manifestHash: ctx.manifestHash,
          bypassed: false,
          probeHintShown: (existing?.probeHintShown === true) || showProbeHint,
          needsReinject: false,
          hasMutations: resetMutations ? false : (existing?.hasMutations ?? false),
          verifiedSinceMutation: resetMutations ? false : (existing?.verifiedSinceMutation ?? false),
          updatedAt: now,
        },
        ttlMs,
      );
    }

    return serializeContextOutput(opts.host, event, context);
  }

  return {};
}
