import { z } from 'zod';

export const CapabilityStatus = z.enum(['supported', 'partial', 'unsupported', 'unknown']);
export type CapabilityStatus = z.infer<typeof CapabilityStatus>;

const CapabilityMap = z.record(z.string().min(1), CapabilityStatus);

export const HostProfile = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    version_range: z.string().optional(),
    protocol: z.string().optional(),
    /** Rules carrying any of these tags are redundant for this host and are skipped. */
    already_covered_tags: z.array(z.string()).default([]),
  })
  .strict();
export type HostProfile = z.infer<typeof HostProfile>;

export const ModelProfile = z
  .object({
    id: z.string().min(1),
    family: z.string().min(1),
    aliases: z.array(z.string()).default([]),
    /** Ideal default capabilities shared across endpoints. */
    capabilities: CapabilityMap.default({}),
    context_window: z.number().int().positive().optional(),
    notes: z.string().optional(),
  })
  .strict();
export type ModelProfile = z.infer<typeof ModelProfile>;

/** Addressed by the (provider, endpoint, model_id) triple; model_id is the alias seen on that endpoint. */
export const EndpointOverlay = z
  .object({
    provider: z.string().min(1),
    endpoint: z.string().min(1),
    model_id: z.string().min(1),
    canonical_model: z.string().min(1),
    capabilities: CapabilityMap.default({}),
    required_headers: z.array(z.string()).default([]),
    quirks: z.record(z.string(), z.boolean()).default({}),
  })
  .strict();
export type EndpointOverlay = z.infer<typeof EndpointOverlay>;

export const TaskProfile = z
  .object({
    id: z.string().min(1),
    description: z.string().optional(),
  })
  .strict();
export type TaskProfile = z.infer<typeof TaskProfile>;

export const EvidenceLevel = z.enum(['hypothesis', 'observed', 'benchmarked']);

/** Default priority tiers: Safety/Protocol 100 > Host 70 > Model 50 > Task 30. */
export const LAYER_PRIORITY = { safety: 100, protocol: 100, host: 70, model: 50, task: 30 } as const;

export const RuleFrontmatter = z
  .object({
    id: z.string().min(1),
    applies_to: z
      .object({
        host: z.array(z.string()).optional(),
        model_family: z.array(z.string()).optional(),
        /** capability name -> accepted statuses */
        capability: z.record(z.string(), z.array(CapabilityStatus).min(1)).optional(),
        task: z.array(z.string()).optional(),
      })
      .strict()
      .default({}),
    layer: z.enum(['safety', 'protocol', 'host', 'model', 'task']).optional(),
    priority: z.number().int().min(0).max(1000).optional(),
    conflict_group: z.string().optional(),
    tags: z.array(z.string()).default([]),
    evidence: z.object({ level: EvidenceLevel, source: z.string().min(1) }).strict(),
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
    host: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    endpoint: z.string().min(1).optional(),
    task: z.string().min(1).optional(),
    strict_budget: z.boolean().optional(),
    budget_tokens: z.number().int().positive().optional(),
  })
  .strict();
export type ConfigFile = z.infer<typeof ConfigFile>;

/** `~/.nbcl/capabilities.local.yaml`: locally measured capability evidence (written by `nbcl probe`). */
export const LocalCapabilities = z
  .object({
    entries: z
      .array(
        z
          .object({
            provider: z.string().min(1),
            endpoint: z.string().min(1),
            model_id: z.string().min(1),
            capabilities: z.record(
              z.string(),
              z
                .object({
                  status: CapabilityStatus,
                  observed_at: z.string().optional(),
                  evidence: z.string().optional(),
                })
                .strict(),
            ),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();
export type LocalCapabilities = z.infer<typeof LocalCapabilities>;
