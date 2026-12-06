import { z } from 'zod';

export const CapabilityStatus = z
  .enum(['supported', 'partial', 'unsupported', 'unknown'])
  .describe('Measured or declared capability support level.');
export type CapabilityStatus = z.infer<typeof CapabilityStatus>;

const CapabilityMap = z.record(z.string().min(1), CapabilityStatus);

export const ProfileTier = z
  .enum(['tier1', 'tier2', 'fallback'])
  .describe('Coverage tier of a built-in Model Profile.');
export type ProfileTier = z.infer<typeof ProfileTier>;

export const ProfileEvidence = z
  .enum(['unverified', 'hypothesis', 'observed', 'benchmarked'])
  .describe('Verification status of a Model Profile.');
export type ProfileEvidence = z.infer<typeof ProfileEvidence>;

export const HostProfile = z
  .object({
    id: z.string().min(1).describe('Unique host identifier (e.g. claude, codex).'),
    name: z.string().min(1).describe('Human-readable host name.'),
    version_range: z.string().min(1).optional().describe('Supported host version range.'),
    protocol: z.string().min(1).optional().describe('Primary upstream wire protocol spoken by the host.'),
    /** Rules carrying any of these tags are redundant for this host and are skipped. */
    already_covered_tags: z
      .array(z.string().min(1))
      .default([])
      .describe('Behavior Rule tags already strongly covered by the host native system prompt.'),
  })
  .strict();
export type HostProfile = z.infer<typeof HostProfile>;

export const ModelProfile = z
  .object({
    id: z.string().min(1).describe('Canonical model profile identifier.'),
    family: z.string().min(1).describe('Model family used for Behavior Rule applies_to.model_family matching.'),
    tier: ProfileTier.optional().describe('Profile coverage tier (tier1, tier2, or fallback).'),
    aliases: z.array(z.string().min(1)).default([]).describe('Known model IDs or aliases resolving to this profile.'),
    /** Ideal default capabilities shared across endpoints. */
    capabilities: CapabilityMap.default({}).describe('Ideal default capabilities shared across endpoints.'),
    context_window: z.number().int().positive().optional().describe('Context window size in tokens.'),
    max_output_tokens: z.number().int().positive().optional().describe('Maximum output token limit.'),
    evidence: ProfileEvidence.optional().describe('Verification level of this model profile.'),
    behavior_traits: z
      .array(z.string().min(1))
      .default([])
      .describe('Cross-endpoint behavioral traits relevant to rule selection and diagnostics.'),
    known_limitations: z
      .array(z.string().min(1))
      .default([])
      .describe('Known protocol or behavioral limitations documented for this model family.'),
    notes: z.string().optional().describe('Additional profile notes.'),
  })
  .strict();
export type ModelProfile = z.infer<typeof ModelProfile>;

export const SseSanitizationConfig = z
  .object({
    reindex_content_blocks: z.boolean().default(true).describe('Re-index sparse or jumping SSE content_block indices.'),
    intercept_http200_errors: z
      .boolean()
      .default(true)
      .describe('Convert HTTP 200 in-stream error frames or premature EOF into standard error events.'),
    keepalive_heartbeat_ms: z
      .number()
      .int()
      .nonnegative()
      .default(15000)
      .describe('Heartbeat interval in milliseconds during slow reasoning pauses (0 disables).'),
    thinking_to_content: z
      .boolean()
      .default(false)
      .describe('Split <think>...</think> pollution in text deltas back into structured thinking blocks.'),
    repair_tool_json_syntax: z
      .boolean()
      .default(true)
      .describe('Apply lossless JSON syntax repair and schema type normalization on complete tool argument blocks.'),
  })
  .strict();
export type SseSanitizationConfig = z.infer<typeof SseSanitizationConfig>;

export const EndpointModelOverride = z
  .object({
    canonical_model: z.string().min(1).describe('Canonical Model Profile id for this endpoint model.'),
    aliases: z.array(z.string().min(1)).default([]).describe('Additional endpoint-specific model IDs matching this override.'),
    capabilities: CapabilityMap.default({}).describe('Per-model capability overrides on this endpoint.'),
    required_headers: z.array(z.string().min(1)).default([]).describe('Extra headers required specifically for this model.'),
    quirks: z.record(z.string().min(1), z.boolean()).default({}).describe('Per-model protocol quirks on this endpoint.'),
    notes: z.string().optional().describe('Notes about this model on this endpoint.'),
  })
  .strict();
export type EndpointModelOverride = z.infer<typeof EndpointModelOverride>;

/** Addressed by the (provider, endpoint, model_id) triple; model_id is the alias seen on that endpoint or "*" for wildcard presets. */
export const EndpointOverlay = z
  .object({
    provider: z.string().min(1).describe('Upstream provider identifier.'),
    endpoint: z.string().min(1).describe('Endpoint preset identifier.'),
    base_url: z.string().min(1).optional().describe('Canonical base URL for this endpoint.'),
    protocols: z.array(z.string().min(1)).default([]).describe('Supported wire protocols exposed by this endpoint.'),
    model_id: z.string().min(1).describe('Model ID on this endpoint, or "*" for an endpoint-wide default overlay.'),
    canonical_model: z.string().min(1).describe('Canonical Model Profile id, or "*" when inherited from requested model.'),
    capabilities: CapabilityMap.default({}).describe('Endpoint-level capability overrides.'),
    required_headers: z.array(z.string().min(1)).default([]).describe('HTTP headers required or preserved by this endpoint.'),
    quirks: z.record(z.string().min(1), z.boolean()).default({}).describe('Protocol quirk flags for request normalization.'),
    sse_sanitization: SseSanitizationConfig.optional().describe('SSE Sanitizer configuration for this endpoint.'),
    model_overrides: z
      .record(z.string().min(1), EndpointModelOverride)
      .default({})
      .describe('Per-model capability and alias overrides hosted on this endpoint.'),
    notes: z.string().optional().describe('Additional endpoint notes.'),
  })
  .strict();
export type EndpointOverlay = z.infer<typeof EndpointOverlay>;

export const TaskProfile = z
  .object({
    id: z.string().min(1).describe('Task profile identifier (default is implicit).'),
    description: z.string().optional().describe('Human-readable task profile summary.'),
  })
  .strict();
export type TaskProfile = z.infer<typeof TaskProfile>;

export const EvidenceLevel = z
  .enum(['hypothesis', 'observed', 'benchmarked'])
  .describe('Three-tier evidence confidence for a Behavior Rule.');

/** Default priority tiers: Safety/Protocol 100 > Host 70 > Model 50 > Task 30. */
export const LAYER_PRIORITY = { safety: 100, protocol: 100, host: 70, model: 50, task: 30 } as const;

export const RuleFrontmatter = z
  .object({
    id: z.string().min(1).describe('Unique Behavior Rule identifier.'),
    applies_to: z
      .object({
        host: z.array(z.string().min(1)).optional().describe('Host IDs this rule applies to.'),
        model_family: z.array(z.string().min(1)).optional().describe('Model families this rule applies to.'),
        /** capability name -> accepted statuses */
        capability: z
          .record(z.string().min(1), z.array(CapabilityStatus).min(1))
          .optional()
          .describe('Capability status preconditions required for this rule to apply.'),
        task: z.array(z.string().min(1)).optional().describe('Task profile IDs this rule applies to.'),
      })
      .strict()
      .default({})
      .describe('Declarative activation conditions for this Behavior Rule.'),
    layer: z
      .enum(['safety', 'protocol', 'host', 'model', 'task'])
      .optional()
      .describe('Rule priority tier when priority is omitted.'),
    priority: z.number().int().min(0).max(1000).optional().describe('Explicit rule priority (0-1000; higher wins).'),
    conflict_group: z.string().min(1).optional().describe('Mutual-exclusion group; only the highest-priority rule applies.'),
    tags: z.array(z.string().min(1)).default([]).describe('Behavior tags checked against HostProfile.already_covered_tags.'),
    evidence: z
      .object({
        level: EvidenceLevel,
        source: z.string().min(1).describe('Concise evidence or research provenance summary.'),
      })
      .strict()
      .describe('Evidence level and provenance for this Behavior Rule.'),
  })
  .strict();

export interface BehaviorRule {
  id: string;
  applies_to: z.infer<typeof RuleFrontmatter>['applies_to'];
  priority: number;
  conflict_group?: string;
  tags: string[];
  evidence: { level: z.infer<typeof EvidenceLevel>; source: string };
  body: string;
  file: string;
}

export const ConfigFile = z
  .object({
    host: z.string().min(1).optional().describe('Default target host id.'),
    model: z.string().min(1).optional().describe('Default target model id or alias.'),
    endpoint: z.string().min(1).optional().describe('Default endpoint overlay name.'),
    task: z.string().min(1).optional().describe('Explicit task profile override (default: default).'),
    strict_budget: z.boolean().optional().describe('Enable deterministic rule trimming when over budget_tokens.'),
    budget_tokens: z.number().int().positive().optional().describe('Prompt Addendum token budget threshold.'),
    force_on_native: z
      .boolean()
      .optional()
      .describe('Force NBCL rules and guardrails even when connected directly to an official native model.'),
  })
  .strict();
export type ConfigFile = z.infer<typeof ConfigFile>;

/** `~/.nbcl/capabilities.local.yaml`: locally measured capability evidence (written by `nbcl probe`). */
export const LocalCapabilityEntry = z
  .object({
    provider: z.string().min(1).describe('Upstream provider identifier.'),
    endpoint: z.string().min(1).describe('Endpoint preset identifier.'),
    model_id: z.string().min(1).describe('Endpoint model ID measured by nbcl probe.'),
    base_url: z
      .string()
      .min(1)
      .optional()
      .describe('Sanitized endpoint base URL (without userinfo or sensitive query parameters).'),
    observed_model: z
      .string()
      .min(1)
      .optional()
      .describe('Actual model identifier returned in the upstream response (detects alias redirection).'),
    canonical_model: z
      .string()
      .min(1)
      .optional()
      .describe('Canonical Model Profile id resolved from observed_model.'),
    protocol: z
      .string()
      .min(1)
      .optional()
      .describe('Wire protocol used during probe (e.g. anthropic-messages, openai-responses).'),
    probed_at: z.string().optional().describe('ISO-8601 timestamp of the most recent probe run.'),
    token_usage: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Total tokens consumed or estimated across the 4 micro-probes.'),
    quirks: z
      .record(z.string().min(1), z.boolean())
      .optional()
      .describe('Measured protocol quirk flags (e.g. reasoning_replay_required).'),
    capabilities: z
      .record(
        z.string().min(1),
        z
          .object({
            status: CapabilityStatus,
            observed_at: z.string().optional().describe('ISO-8601 timestamp when capability was measured.'),
            evidence: z.string().optional().describe('Redacted summary of probe evidence.'),
          })
          .strict(),
      )
      .describe('Measured capability statuses keyed by capability name.'),
  })
  .strict();
export type LocalCapabilityEntry = z.infer<typeof LocalCapabilityEntry>;

export const LocalCapabilities = z
  .object({
    entries: z
      .array(LocalCapabilityEntry)
      .default([])
      .describe('Locally measured endpoint capability entries.'),
  })
  .strict();
export type LocalCapabilities = z.infer<typeof LocalCapabilities>;
