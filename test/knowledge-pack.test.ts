import { describe, expect, it } from 'vitest';
import { ruleIds, sandbox, skippedIds } from './helpers.js';

const HOSTS = ['claude', 'codex'] as const;

const BUILTIN_MODELS = [
  { input: 'deepseek-v4.1-flash', canonical: 'deepseek', thinking: true },
  { input: 'glm-5.4', canonical: 'glm', thinking: true },
  { input: 'kimi-k3.1-pro', canonical: 'kimi', thinking: true },
  { input: 'generic-external', canonical: 'generic-external', thinking: false },
  { input: 'qwen4-max', canonical: 'qwen', thinking: true },
  { input: 'minimax-m4', canonical: 'minimax', thinking: true },
] as const;

const ENDPOINTS = ['deepseek-official', 'opencode-go', 'generic-relay'] as const;

describe('Knowledge pack schemas & endpoint resolution (Seam 1)', () => {
  it('accepts extended ModelProfile metadata and rejects invalid evidence values', () => {
    const s = sandbox();
    s.projectFile(
      'models/test-model.yaml',
      [
        'id: test-model',
        'family: testfam',
        'tier: tier2',
        'aliases: [test-model-v1]',
        'context_window: 262144',
        'max_output_tokens: 65536',
        'evidence: unverified',
        'behavior_traits: [default-thinking, tier2-unverified-skeleton]',
        'known_limitations: [tool-choice-required-unsupported]',
        'capabilities:',
        '  thinking: supported',
        'notes: Skeleton profile awaiting benchmark verification.',
      ].join('\n') + '\n',
    );
    const rep = s.json(['--model', 'test-model-v1']);
    expect(rep.model.profile).toMatchObject({
      id: 'test-model',
      family: 'testfam',
      tier: 'tier2',
      context_window: 262144,
      max_output_tokens: 65536,
      evidence: 'unverified',
      behavior_traits: ['default-thinking', 'tier2-unverified-skeleton'],
      known_limitations: ['tool-choice-required-unsupported'],
    });

    s.projectFile('models/bad-evidence.yaml', 'id: bad-ev\nfamily: x\nevidence: bogus\n');
    const bad = s.nbcl(['explain', '--model', 'bad-ev']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('bad-evidence.yaml');
    expect(bad.stderr).toContain('evidence');
  });

  it('resolves multi-model endpoint overlays with model_overrides, aliases, sse_sanitization, and wildcard fallback', () => {
    const s = sandbox();
    s.projectFile(
      'models/alpha.yaml',
      'id: alpha\nfamily: alpha\naliases: [alpha-2]\ncapabilities:\n  thinking: supported\n  tool_schema_strict: supported\n',
    );
    s.projectFile(
      'endpoints/hub.yaml',
      [
        'provider: hub',
        'endpoint: hub',
        'base_url: https://hub.example.com',
        'protocols: [anthropic-messages, openai-responses]',
        'model_id: "*"',
        'canonical_model: "*"',
        'capabilities:',
        '  tool_schema_strict: unknown',
        'required_headers: [x-hub-session, User-Agent]',
        'quirks:',
        '  requires_session: true',
        'sse_sanitization:',
        '  reindex_content_blocks: true',
        '  intercept_http200_errors: true',
        '  keepalive_heartbeat_ms: 15000',
        '  thinking_to_content: false',
        '  repair_tool_json_syntax: true',
        'model_overrides:',
        '  alpha-pro:',
        '    canonical_model: alpha',
        '    aliases: [alpha-fast]',
        '    capabilities:',
        '      tool_schema_strict: partial',
        '      tool_choice_required: unsupported',
        '    quirks:',
        '      alpha_special: true',
      ].join('\n') + '\n',
    );

    const byAlias = s.json(['--model', 'alpha-fast', '--endpoint', 'hub']);
    expect(byAlias.model.profile.id).toBe('alpha');
    expect(byAlias.endpoint).toMatchObject({
      provider: 'hub',
      endpoint: 'hub',
      model_id: 'alpha-fast',
      canonical_model: 'alpha',
      required_headers: ['x-hub-session', 'User-Agent'],
      quirks: { requires_session: true, alpha_special: true },
      sse_sanitization: {
        reindex_content_blocks: true,
        intercept_http200_errors: true,
        keepalive_heartbeat_ms: 15000,
        thinking_to_content: false,
        repair_tool_json_syntax: true,
      },
    });
    expect(byAlias.capabilities.tool_schema_strict).toEqual({ status: 'partial', source: 'endpoint-overlay' });
    expect(byAlias.capabilities.tool_choice_required).toEqual({ status: 'unsupported', source: 'endpoint-overlay' });
    expect(ruleIds(byAlias)).toContain('conservative-tool-args');

    // ModelProfile.aliases fallback matches canonical model_overrides without duplicating aliases in endpoint YAML
    const byProfileAlias = s.json(['--model', 'alpha-2', '--endpoint', 'hub']);
    expect(byProfileAlias.model.profile.id).toBe('alpha');
    expect(byProfileAlias.endpoint).toMatchObject({
      provider: 'hub',
      endpoint: 'hub',
      model_id: 'alpha-2',
      canonical_model: 'alpha',
      quirks: { requires_session: true, alpha_special: true },
    });
    expect(byProfileAlias.capabilities.tool_choice_required).toEqual({
      status: 'unsupported',
      source: 'endpoint-overlay',
    });

    const wildcard = s.json(['--model', 'unknown-99', '--endpoint', 'hub']);
    expect(wildcard.model.profile.id).toBe('generic-external');
    expect(wildcard.endpoint.endpoint).toBe('hub');
    expect(wildcard.capabilities.tool_schema_strict).toEqual({ status: 'unknown', source: 'endpoint-overlay' });
    expect(ruleIds(wildcard)).toContain('conservative-tool-args');
  });

  it('resolves Tier 1 & Tier 2 aliases and endpoint-specific quirks accurately', () => {
    const s = sandbox();

    // deepseek-v4-pro on deepseek-official carries text-only & responses developer_as_user quirks
    const dsPro = s.json(['--host', 'codex', '--model', 'deepseek-v4-pro', '--endpoint', 'deepseek-official']);
    expect(dsPro.model.profile.id).toBe('deepseek');
    expect(dsPro.endpoint.endpoint).toBe('deepseek-official');
    expect(dsPro.endpoint.quirks).toMatchObject({
      reasoning_replay_required: true,
      thinking_disallows_forced_tool_choice: true,
      custom_tools_apply_patch_only: true,
      responses_developer_as_user: true,
    });
    expect(dsPro.capabilities.vision).toEqual({ status: 'unsupported', source: 'endpoint-overlay' });

    // deepseek-flash (and inferred --endpoint deepseek-official) materialize model_overrides
    const dsFlash = s.json(['--host', 'claude', '--model', 'deepseek-flash', '--endpoint', 'deepseek-official']);
    expect(dsFlash.capabilities.vision).toEqual({ status: 'supported', source: 'endpoint-overlay' });
    expect(dsFlash.capabilities.deferred_tool_loading).toEqual({ status: 'supported', source: 'endpoint-overlay' });
    expect(dsFlash.endpoint.model_overrides).toEqual({});

    // Wildcard overlay (generic-relay) resolves endpoint.canonical_model to canonical profile id
    const dsRelay = s.json(['--host', 'claude', '--model', 'deepseek-flash', '--endpoint', 'generic-relay']);
    expect(dsRelay.model.profile.id).toBe('deepseek');
    expect(dsRelay.endpoint.canonical_model).toBe('deepseek');
    expect(dsRelay.diagnostics.join('\n')).toContain('Alias mapping: generic-relay/deepseek-flash -> deepseek');

    // deepseek-flash, glm-5, kimi-k2.5 resolve to canonical profiles (and fall back cleanly on opencode-go)
    expect(s.json(['--model', 'deepseek-flash']).model.profile.id).toBe('deepseek');
    expect(s.json(['--model', 'glm-5']).model.profile.id).toBe('glm');
    expect(s.json(['--model', 'kimi-k2.5']).model.profile.id).toBe('kimi');
    const glmOnOpencode = s.json(['--model', 'glm-5', '--endpoint', 'opencode-go']);
    expect(glmOnOpencode.endpoint.model_id).toBe('glm-5');
    expect(glmOnOpencode.capabilities.tool_choice_none).toEqual({ status: 'unsupported', source: 'endpoint-overlay' });
    const kimiOnOpencode = s.json(['--model', 'kimi-k2.5', '--endpoint', 'opencode-go']);
    expect(kimiOnOpencode.endpoint.model_id).toBe('kimi-k2.5');
    expect(kimiOnOpencode.capabilities.temperature_control).toEqual({
      status: 'unsupported',
      source: 'endpoint-overlay',
    });
  });
});

describe('Seam 1 matrix regression: 2 hosts x 6 built-in models x 3 endpoints (36 combinations)', () => {
  for (const endpoint of ENDPOINTS) {
    it(`verifies all 2 hosts x 6 models on endpoint "${endpoint}"`, () => {
      const s = sandbox();
      for (const host of HOSTS) {
        for (const m of BUILTIN_MODELS) {
          const label = `${host} / ${m.input} / ${endpoint}`;
          const rep = s.json(['--host', host, '--model', m.input, '--endpoint', endpoint]);
          const applied = ruleIds(rep);
          const conflictLost = skippedIds(rep, 'conflict_lost');
          const alreadyCovered = skippedIds(rep, 'already_covered');

          // 1. Canonical profile resolution
          expect(rep.host.id, label).toBe(host);
          expect(rep.model.profile.id, label).toBe(m.canonical);

          // 2. Core baseline rules always present on both hosts (including Priority 100 strict-scope-boundary & Priority 70 read-before-edit)
          expect(applied, label).toEqual(
            expect.arrayContaining([
              'verify-before-completion',
              'no-fabricated-evidence',
              'strict-scope-boundary',
              'read-before-edit',
              'windows-path-and-shell-hygiene',
              'tool-error-recovery-loop',
            ]),
          );

          // 3. Host exclusivity (codex-apply-patch-format is Codex-only)
          if (host === 'claude') {
            expect(applied, label).not.toContain('codex-apply-patch-format');
            expect(alreadyCovered, label).not.toContain('read-before-edit');
          } else {
            expect(applied, label).toContain('codex-apply-patch-format');
            expect(alreadyCovered, label).not.toContain('strict-scope-boundary');
          }

          // 4. reasoning-verbosity mutual exclusion
          if (m.thinking) {
            expect(applied, label).toContain('thinking-model-convergence');
            expect(applied, label).not.toContain('concise-tool-first-execution');
            expect(conflictLost, label).toContain('concise-tool-first-execution');
          } else {
            expect(applied, label).toContain('concise-tool-first-execution');
            expect(applied, label).not.toContain('thinking-model-convergence');
            expect(conflictLost, label).not.toContain('concise-tool-first-execution');
          }

          // 5. Endpoint-specific overlays & capability constraints
          if (endpoint === 'deepseek-official') {
            if (m.canonical === 'deepseek') {
              expect(rep.endpoint?.endpoint, label).toBe('deepseek-official');
              expect(rep.capabilities.reasoning_replay.status, label).toBe('partial');
              expect(rep.capabilities.tool_choice_required.status, label).toBe('unsupported');
              expect(rep.capabilities.custom_tools.status, label).toBe('partial');
              expect(applied, label).not.toContain('conservative-tool-args');
            } else {
              expect(rep.endpoint, label).toBeNull();
            }
          } else if (endpoint === 'opencode-go') {
            expect(rep.endpoint?.endpoint, label).toBe('opencode-go');
            expect(rep.endpoint.required_headers, label).toEqual(
              expect.arrayContaining(['x-opencode-session', 'User-Agent']),
            );
            expect(applied, label).toContain('conservative-tool-args');
            if (m.canonical === 'glm' || m.canonical === 'minimax') {
              expect(rep.capabilities.tool_choice_required.status, label).toBe('unsupported');
              expect(rep.capabilities.tool_choice_named.status, label).toBe('unsupported');
            }
            if (m.canonical === 'kimi') {
              expect(rep.capabilities.temperature_control.status, label).toBe('unsupported');
            }
          } else if (endpoint === 'generic-relay') {
            expect(rep.endpoint?.endpoint, label).toBe('generic-relay');
            expect(rep.capabilities.tool_schema_strict.status, label).toBe('unknown');
            expect(applied, label).toContain('conservative-tool-args');
            expect(rep.endpoint.sse_sanitization, label).toMatchObject({
              reindex_content_blocks: true,
              intercept_http200_errors: true,
              keepalive_heartbeat_ms: 15000,
              thinking_to_content: false,
              repair_tool_json_syntax: true,
            });
          }

          // 6. Priority ordering and ~600-900 token budget (never triggers 1500-token soft warning)
          const prios = rep.rules.map((r: { priority: number }) => r.priority);
          expect(prios, label).toEqual([...prios].sort((a: number, b: number) => b - a));
          expect(rep.manifest.over_budget, label).toBe(false);
          expect(rep.manifest.total_tokens, label).toBeGreaterThanOrEqual(600);
          expect(rep.manifest.total_tokens, label).toBeLessThanOrEqual(900);
          expect(rep.manifest.total_tokens, label).toBeLessThan(1500);
        }
      }
    });
  }
});
