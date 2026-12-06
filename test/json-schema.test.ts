import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  builtinDir,
  EndpointOverlay,
  generateJsonSchemas,
  HostProfile,
  loadLayer,
  ModelProfile,
  parseRuleFile,
  RuleFrontmatter,
  SCHEMA_SPECS,
  schemasDir,
  splitRuleFrontmatter,
  TaskProfile,
} from '../packages/core/dist/index.js';

describe('JSON Schema export and dual validation of built-in knowledge pack', () => {
  const newAjv = () => new Ajv({ allErrors: true, strict: false });

  it('exports all 7 Draft-07 JSON Schema artifacts matching generated output with zero drift', () => {
    const ajv = newAjv();
    const dir = schemasDir();
    const generated = generateJsonSchemas();
    expect(Object.keys(generated).sort()).toEqual([
      'behavior-rule-frontmatter.schema.json',
      'config.schema.json',
      'endpoint-overlay.schema.json',
      'host-profile.schema.json',
      'local-capabilities.schema.json',
      'model-profile.schema.json',
      'task-profile.schema.json',
    ]);
    expect(SCHEMA_SPECS).toHaveLength(7);

    for (const [filename, schemaObj] of Object.entries(generated)) {
      const fullPath = join(dir, filename);
      expect(existsSync(fullPath), `missing exported schema ${fullPath}`).toBe(true);
      const onDisk = readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n');
      expect(onDisk).toBe(JSON.stringify(schemaObj, null, 2) + '\n');
      expect(schemaObj.$schema).toBe('http://json-schema.org/draft-07/schema#');
      expect(() => ajv.compile(schemaObj)).not.toThrow();
    }
  });

  it('enforces strict properties, enums, and numeric constraints in exported JSON Schemas', () => {
    const ajv = newAjv();
    const generated = generateJsonSchemas();
    const validateModel = ajv.compile(generated['model-profile.schema.json']!);
    const validateRule = ajv.compile(generated['behavior-rule-frontmatter.schema.json']!);
    const validateEndpoint = ajv.compile(generated['endpoint-overlay.schema.json']!);

    expect(validateModel({ id: 'm1', family: 'f1', context_window: 1024, max_output_tokens: 512 })).toBe(true);
    expect(validateModel({ id: 'm1', family: 'f1', unknown_key: true })).toBe(false);
    expect(validateModel({ id: 'm1', family: 'f1', context_window: 0 })).toBe(false);
    expect(validateModel({ id: 'm1', family: 'f1', evidence: 'bogus' })).toBe(false);
    expect(validateModel({ id: 'm1', family: 'f1', capabilities: { thinking: 'maybe' } })).toBe(false);

    expect(validateRule({ id: 'r1', evidence: { level: 'observed', source: 'doc' } })).toBe(true);
    expect(validateRule({ id: 'r1', priority: 1001, evidence: { level: 'observed', source: 'doc' } })).toBe(false);
    expect(validateRule({ id: 'r1', evidence: { level: 'guess', source: 'doc' } })).toBe(false);
    expect(validateRule({ id: 'r1', bogus: 1, evidence: { level: 'observed', source: 'doc' } })).toBe(false);

    expect(
      validateEndpoint({
        provider: 'relay',
        endpoint: 'generic-relay',
        model_id: '*',
        canonical_model: '*',
        sse_sanitization: { keepalive_heartbeat_ms: -1 },
      }),
    ).toBe(false);

    // Outer field .describe() takes precedence over inner type description
    const modelProps = generated['model-profile.schema.json']!.properties as Record<string, { description?: string }>;
    expect(modelProps.tier?.description).toBe('Profile coverage tier (tier1, tier2, or fallback).');
    expect(modelProps.evidence?.description).toBe('Verification level of this model profile.');
  });

  it('validates 100% of built-in .yaml and .md files against both Zod and exported on-disk JSON Schemas', () => {
    const ajv = newAjv();
    const sDir = schemasDir();
    const bDir = builtinDir();

    const loadValidator = (schemaFile: string) => {
      const raw = JSON.parse(readFileSync(join(sDir, schemaFile), 'utf8'));
      return ajv.compile(raw);
    };

    const yamlGroups = [
      { sub: 'hosts', zod: HostProfile, validate: loadValidator('host-profile.schema.json') },
      { sub: 'models', zod: ModelProfile, validate: loadValidator('model-profile.schema.json') },
      { sub: 'endpoints', zod: EndpointOverlay, validate: loadValidator('endpoint-overlay.schema.json') },
      { sub: 'tasks', zod: TaskProfile, validate: loadValidator('task-profile.schema.json') },
    ] as const;

    let validatedCount = 0;
    for (const g of yamlGroups) {
      const dir = join(bDir, g.sub);
      const files = readdirSync(dir)
        .filter((f) => /\.ya?ml$/i.test(f))
        .sort();
      expect(files.length, `expected yaml files in ${g.sub}`).toBeGreaterThan(0);
      for (const f of files) {
        const full = join(dir, f);
        const rawText = readFileSync(full, 'utf8');
        expect(rawText, `non-ASCII characters in ${full}`).toMatch(/^[\x00-\x7f]*$/);
        const parsed = parseYaml(rawText);
        // 1. Zod validation
        const zr = g.zod.safeParse(parsed);
        expect(zr.success, `Zod failed on ${full}: ${zr.success ? '' : zr.error.message}`).toBe(true);
        // 2. Exported JSON Schema validation
        const ok = g.validate(parsed);
        expect(ok, `JSON Schema failed on ${full}: ${JSON.stringify(g.validate.errors)}`).toBe(true);
        validatedCount++;
      }
    }

    const validateRuleFm = loadValidator('behavior-rule-frontmatter.schema.json');
    const ruleDir = join(bDir, 'rules');
    const ruleFiles = readdirSync(ruleDir)
      .filter((f) => /\.md$/i.test(f))
      .sort();
    expect(ruleFiles.length).toBeGreaterThanOrEqual(10);

    const forbiddenTone = /\b(SYSTEM OVERRIDE|YOU MUST|IGNORE PREVIOUS|DISREGARD ALL)\b/i;
    for (const f of ruleFiles) {
      const full = join(ruleDir, f);
      const rawText = readFileSync(full, 'utf8');
      expect(rawText, `non-ASCII characters in ${full}`).toMatch(/^[\x00-\x7f]*$/);
      const { frontmatter, body } = splitRuleFrontmatter(full, rawText);
      // 1. Zod validation (both frontmatter and full parseRuleFile)
      const zr = RuleFrontmatter.safeParse(frontmatter);
      expect(zr.success, `Zod failed on ${full}: ${zr.success ? '' : zr.error.message}`).toBe(true);
      const rule = parseRuleFile(full, rawText);
      expect(rule.body.length).toBeGreaterThan(20);
      // 2. Exported JSON Schema validation
      const ok = validateRuleFm(frontmatter);
      expect(ok, `JSON Schema failed on ${full}: ${JSON.stringify(validateRuleFm.errors)}`).toBe(true);
      // 3. Objective declarative tone check (anti-prompt-injection)
      expect(body, `override/command tone in ${full}`).not.toMatch(forbiddenTone);
      validatedCount++;
    }

    // Confirm full layer load succeeds cleanly and matches inventory counts
    const layer = loadLayer('builtin', bDir);
    expect(layer.hosts.map((h) => h.id).sort()).toEqual(['claude', 'codex']);
    expect(layer.models.map((m) => m.id).sort()).toEqual([
      'deepseek',
      'generic-external',
      'glm',
      'kimi',
      'minimax',
      'qwen',
    ]);
    expect(layer.endpoints.map((e) => e.endpoint).sort()).toEqual([
      'deepseek-official',
      'generic-relay',
      'opencode-go',
    ]);
    expect(validatedCount).toBe(layer.hosts.length + layer.models.length + layer.endpoints.length + layer.tasks.length + layer.rules.length);
  });

  it('verifies Tier 1, Tier 2 unverified status, and complete 10 core rules metadata', () => {
    const layer = loadLayer('builtin', builtinDir());
    const byModel = new Map(layer.models.map((m) => [m.id, m]));

    // Tier 1 models carry real context windows, output limits, and behavior traits
    for (const id of ['deepseek', 'glm', 'kimi', 'generic-external']) {
      const m = byModel.get(id)!;
      expect(m.context_window).toBeGreaterThan(0);
      expect(m.max_output_tokens).toBeGreaterThan(0);
      expect(m.behavior_traits.length).toBeGreaterThan(0);
    }
    expect(byModel.get('deepseek')!.aliases).toEqual(
      expect.arrayContaining(['deepseek-flash', 'deepseek-v4.1-flash', 'deepseek-v4-pro']),
    );
    expect(byModel.get('glm')!.aliases).toEqual(expect.arrayContaining(['glm-5.4', 'glm-5']));
    expect(byModel.get('kimi')!.aliases).toEqual(expect.arrayContaining(['kimi-k3.1-pro', 'kimi-k2.5']));

    // Tier 2 skeleton models explicitly marked unverified
    for (const [id, alias] of [
      ['qwen', 'qwen4-max'],
      ['minimax', 'minimax-m4'],
    ] as const) {
      const m = byModel.get(id)!;
      expect(m.tier).toBe('tier2');
      expect(m.evidence).toBe('unverified');
      expect(m.aliases).toContain(alias);
    }

    // Core 10 rules exact priority & conflict_group contract
    const byRule = new Map(layer.rules.map((r) => [r.id, r]));
    const expectedCore: Array<[string, number, string | undefined]> = [
      ['verify-before-completion', 100, undefined],
      ['no-fabricated-evidence', 100, undefined],
      ['strict-scope-boundary', 100, undefined],
      ['read-before-edit', 70, undefined],
      ['windows-path-and-shell-hygiene', 70, undefined],
      ['codex-apply-patch-format', 70, undefined],
      ['tool-error-recovery-loop', 50, undefined],
      ['concise-tool-first-execution', 50, 'reasoning-verbosity'],
      ['thinking-model-convergence', 55, 'reasoning-verbosity'],
      ['conservative-tool-args', 50, undefined],
    ];
    for (const [id, prio, cg] of expectedCore) {
      const rule = byRule.get(id);
      expect(rule, `missing core rule ${id}`).toBeDefined();
      expect(rule!.priority).toBe(prio);
      expect(rule!.conflict_group).toBe(cg);
    }
  });
});
