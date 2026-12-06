import { createHash } from 'node:crypto';
import { capabilityStatus, type Resolved } from './resolve.js';
import type { BehaviorRule } from './schemas.js';
import { estimateTokens } from './tokens.js';

export const DEFAULT_BUDGET_TOKENS = 1500;

export interface ComposeOptions {
  strictBudget?: boolean;
  budgetTokens?: number;
}

export interface ManifestRule {
  id: string;
  priority: number;
  tokens: number;
  hash: string;
  evidence: string;
  source: string;
}

export interface SkippedRule {
  id: string;
  reason: 'already_covered' | 'conflict_lost' | 'strict_budget';
  detail: string;
}

export interface PromptManifest {
  hash: string;
  rules: ManifestRule[];
  skipped: SkippedRule[];
  total_tokens: number;
  budget_tokens: number;
  strict_budget: boolean;
  over_budget: boolean;
}

export interface Composition {
  addendum: string;
  manifest: PromptManifest;
  warnings: string[];
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const byPriority = (a: BehaviorRule, b: BehaviorRule): number => b.priority - a.priority || a.id.localeCompare(b.id);

export function ruleApplies(rule: BehaviorRule, r: Resolved): boolean {
  const a = rule.applies_to;
  if (a.host && !a.host.includes(r.host.id)) return false;
  if (a.model_family && !a.model_family.includes(r.model.family)) return false;
  if (a.task && !a.task.includes(r.task.id)) return false;
  if (a.capability) {
    for (const [name, accepted] of Object.entries(a.capability)) {
      if (!accepted.includes(capabilityStatus(r, name))) return false;
    }
  }
  return true;
}

function renderRule(rule: BehaviorRule): string {
  return `- [${rule.id}] ${rule.body.replace(/\s*\r?\n\s*/g, ' ')}`;
}

export function composeRules(rules: Iterable<BehaviorRule>, r: Resolved, opts: ComposeOptions = {}): Composition {
  const skipped: SkippedRule[] = [];
  const warnings: string[] = [];
  const covered = new Set(r.host.already_covered_tags);

  // 1. applies_to filter
  let candidates = [...rules].filter((rule) => ruleApplies(rule, r)).sort(byPriority);

  // 2. host dedupe
  candidates = candidates.filter((rule) => {
    const hit = rule.tags.find((t) => covered.has(t));
    if (hit) skipped.push({ id: rule.id, reason: 'already_covered', detail: `host "${r.host.id}" already covers tag "${hit}"` });
    return !hit;
  });

  // 3. conflict_group: keep highest priority (list is sorted, first wins)
  const winners = new Map<string, BehaviorRule>();
  candidates = candidates.filter((rule) => {
    if (!rule.conflict_group) return true;
    const w = winners.get(rule.conflict_group);
    if (!w) {
      winners.set(rule.conflict_group, rule);
      return true;
    }
    skipped.push({ id: rule.id, reason: 'conflict_lost', detail: `group "${rule.conflict_group}" won by "${w.id}" (priority ${w.priority} >= ${rule.priority})` });
    return false;
  });

  // 4. budget
  const budget = opts.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  const tokensOf = (rule: BehaviorRule): number => estimateTokens(renderRule(rule));
  let total = candidates.reduce((n, rule) => n + tokensOf(rule), 0);
  const over = total > budget;
  if (over && opts.strictBudget) {
    // Drop lowest-priority rules first (deterministic: priority asc, id desc) until within budget.
    while (candidates.length > 0 && total > budget) {
      const dropped = candidates.pop()!;
      total -= tokensOf(dropped);
      skipped.push({ id: dropped.id, reason: 'strict_budget', detail: `dropped to fit ${budget}-token budget (priority ${dropped.priority})` });
    }
  } else if (over) {
    warnings.push(`Prompt Addendum is ~${total} tokens, over the soft budget of ${budget}. No rules were dropped (use --strict-budget to trim by priority).`);
  }

  const addendum = candidates.length ? ['NBCL behavior addendum:', ...candidates.map(renderRule)].join('\n') : '';
  const manifest: PromptManifest = {
    hash: sha(addendum),
    rules: candidates.map((rule) => ({
      id: rule.id,
      priority: rule.priority,
      tokens: tokensOf(rule),
      hash: sha(rule.body),
      evidence: rule.evidence.level,
      source: rule.evidence.source,
    })),
    skipped,
    total_tokens: total,
    budget_tokens: budget,
    strict_budget: !!opts.strictBudget,
    over_budget: over,
  };
  return { addendum, manifest, warnings };
}
