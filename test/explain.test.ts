import { describe, expect, it } from 'vitest';
import { ruleIds, ruleMd, sandbox, skippedIds } from './helpers.js';

describe('nbcl explain (Seam 1: CLI subprocess)', () => {
  describe('CLI surface and exit codes', () => {
    it('--help shows core and advanced groups, exit 0', () => {
      const r = sandbox().nbcl(['--help']);
      expect(r.code).toBe(0);
      expect(r.stdout).toMatch(/Core commands:[\s\S]*explain[\s\S]*Advanced commands:[\s\S]*eval/);
    });

    it('unknown command, unknown flag and unknown host exit 2', () => {
      const s = sandbox();
      expect(s.nbcl(['bogus']).code).toBe(2);
      expect(s.nbcl(['explain', '--show-secrets']).code).toBe(2);
      const host = s.nbcl(['explain', '--host', 'vim']);
      expect(host.code).toBe(2);
      expect(host.stderr).toContain('Unknown host');
      expect(s.nbcl(['explain', '--task', 'nope']).code).toBe(2);
      expect(s.nbcl(['explain', '--endpoint', 'nowhere']).code).toBe(2);
    });

    it('planned subcommands exit 1 (runtime), not 0', () => {
      expect(sandbox().nbcl(['doctor']).code).toBe(1);
    });

    it('text output is plain ASCII without ANSI when not a TTY', () => {
      const r = sandbox().nbcl(['explain']);
      expect(r.code).toBe(0);
      expect(r.stdout).not.toContain('\u001b');
      expect(r.stdout).toMatch(/^[\x00-\x7f]*$/);
      expect(r.stdout).toContain('| Rule');
    });
  });

  describe('profile resolution', () => {
    it('maps endpoint aliases to the canonical model', () => {
      const rep = sandbox().json(['--model', 'deepseek-v4-flash', '--endpoint', 'opencode-go']);
      expect(rep.model.profile.id).toBe('deepseek');
      expect(rep.endpoint).toMatchObject({ provider: 'opencode', endpoint: 'opencode-go', model_id: 'deepseek-v4-flash' });
      expect(rep.endpoint.required_headers).toContain('x-opencode-session');
      expect(rep.diagnostics.join('\n')).toContain('Alias mapping');
    });

    it('infers the model when an endpoint has a single overlay', () => {
      const rep = sandbox().json(['--endpoint', 'deepseek-official']);
      expect(rep.model.profile.id).toBe('deepseek');
      expect(rep.endpoint.model_id).toBe('deepseek-flash');
    });

    it('applies_to filters by host, model_family, capability and task', () => {
      const s = sandbox();
      s.projectFile('rules/only-codex.md', ruleMd('only-codex', 'Codex only.', 'applies_to:\n  host: [codex]\n'));
      s.projectFile('rules/only-generic.md', ruleMd('only-generic', 'Generic only.', 'applies_to:\n  model_family: [generic]\n'));
      s.projectFile('rules/cap-supported.md', ruleMd('cap-supported', 'Needs thinking.', 'applies_to:\n  capability:\n    thinking: [supported]\n'));
      s.projectFile('rules/only-review.md', ruleMd('only-review', 'Review only.', 'applies_to:\n  task: [review]\n'));
      const claudeGeneric = ruleIds(s.json([]));
      expect(claudeGeneric).toContain('only-generic');
      expect(claudeGeneric).not.toContain('only-codex');
      expect(claudeGeneric).not.toContain('cap-supported');
      expect(claudeGeneric).not.toContain('only-review');
      const codexDeepseek = ruleIds(s.json(['--host', 'codex', '--model', 'deepseek', '--task', 'review']));
      expect(codexDeepseek).toEqual(expect.arrayContaining(['only-codex', 'cap-supported', 'only-review']));
      expect(codexDeepseek).not.toContain('only-generic');
    });

    it('falls back to generic-external for unknown models', () => {
      const rep = sandbox().json(['--model', 'mystery-9']);
      expect(rep.model.profile.id).toBe('generic-external');
      expect(rep.diagnostics.join('\n')).toContain('falling back');
    });
  });

  describe('four-layer override: builtin < user < project < CLI', () => {
    it('each layer overrides the previous one', () => {
      const s = sandbox();
      expect(s.json([]).host.id).toBe('claude'); // builtin default
      s.userFile('config.yaml', 'host: codex\n');
      expect(s.json([]).host.id).toBe('codex');
      s.projectFile('config.yaml', 'host: claude\n');
      expect(s.json([]).host.id).toBe('claude');
      expect(s.json(['--host', 'codex']).host.id).toBe('codex');
      expect(s.json([]).layers).toEqual(['builtin', 'user', 'project']);
    });

    it('project rule overrides a built-in rule with the same id', () => {
      const s = sandbox();
      const before = s.json([]).rules.find((r: any) => r.id === 'verify-before-completion');
      s.projectFile('rules/verify-before-completion.md', ruleMd('verify-before-completion', 'Custom project wording.'));
      const rep = s.json([]);
      const after = rep.rules.find((r: any) => r.id === 'verify-before-completion');
      expect(after.hash).not.toBe(before.hash);
      expect(rep.addendum).toContain('Custom project wording.');
    });

    it('local measured capabilities (capabilities.local.yaml) override overlay claims', () => {
      const s = sandbox();
      const args = ['--model', 'deepseek-v4-flash', '--endpoint', 'opencode-go'];
      expect(ruleIds(s.json(args))).toContain('conservative-tool-args'); // overlay says partial
      s.userFile(
        'capabilities.local.yaml',
        'entries:\n  - provider: opencode\n    endpoint: opencode-go\n    model_id: deepseek-v4-flash\n    capabilities:\n      tool_schema_strict:\n        status: supported\n        observed_at: "2026-12-06T00:00:00Z"\n',
      );
      const rep = s.json(args);
      expect(ruleIds(rep)).not.toContain('conservative-tool-args');
      expect(rep.capabilities.tool_schema_strict).toEqual({ status: 'supported', source: 'local-probe' });
    });
  });

  describe('rule composition', () => {
    it('dedupes rules whose tags the host already covers', () => {
      const claude = sandbox().json(['--host', 'claude']);
      expect(ruleIds(claude)).not.toContain('read-before-edit');
      expect(skippedIds(claude, 'already_covered')).toContain('read-before-edit');
      const codex = sandbox().json(['--host', 'codex']);
      expect(ruleIds(codex)).toContain('read-before-edit');
      expect(ruleIds(codex)).toContain('codex-apply-patch-format');
      expect(skippedIds(codex, 'already_covered')).toContain('strict-scope-boundary');
      expect(ruleIds(claude)).not.toContain('codex-apply-patch-format');
    });

    it('resolves conflict_group by highest priority', () => {
      const s = sandbox();
      const deepseek = s.json(['--model', 'deepseek']);
      expect(ruleIds(deepseek)).toContain('thinking-model-convergence');
      expect(skippedIds(deepseek, 'conflict_lost')).toEqual(['concise-tool-first-execution']);
      const generic = s.json([]);
      expect(ruleIds(generic)).toContain('concise-tool-first-execution');
      expect(ruleIds(generic)).not.toContain('thinking-model-convergence');
      expect(ruleIds(generic)).toContain('conservative-tool-args'); // capability unknown
    });

    it('orders by priority tier: safety > host > model > task', () => {
      const rep = sandbox().json(['--host', 'codex', '--task', 'review']);
      const prios = rep.rules.map((r: any) => r.priority);
      expect(prios).toEqual([...prios].sort((a, b) => b - a));
      expect(ruleIds(rep)).toContain('review-findings-first');
      expect(rep.rules.at(-1).id).toBe('review-findings-first');
      expect(ruleIds(sandbox().json([]))).not.toContain('review-findings-first'); // default task is implicit
    });
  });

  describe('token budget', () => {
    const big = 'x '.repeat(400); // ~200 tokens

    it('soft budget warns but never drops rules', () => {
      const s = sandbox();
      s.projectFile('config.yaml', 'budget_tokens: 100\n');
      const rep = s.json([]);
      expect(rep.manifest.over_budget).toBe(true);
      expect(rep.skipped.filter((x: any) => x.reason === 'strict_budget')).toEqual([]);
      expect(rep.diagnostics.join('\n')).toContain('soft budget');
      expect(s.nbcl(['explain']).code).toBe(0);
    });

    it('--strict-budget drops lowest priority first and records reasons', () => {
      const s = sandbox();
      s.projectFile('config.yaml', 'budget_tokens: 120\n');
      s.projectFile('rules/zz-big.md', ruleMd('zz-big', big));
      const rep = s.json(['--strict-budget']);
      const dropped = skippedIds(rep, 'strict_budget');
      expect(dropped[0]).toBe('zz-big');
      expect(rep.manifest.total_tokens).toBeLessThanOrEqual(120);
      expect(ruleIds(rep)).toContain('no-fabricated-evidence'); // safety survives
      // deterministic
      expect(s.json(['--strict-budget']).manifest.hash).toBe(rep.manifest.hash);
    });

    it('uses the 1500-token default soft threshold', () => {
      const s = sandbox();
      s.projectFile('rules/huge.md', ruleMd('huge', 'word '.repeat(1600)));
      const rep = s.json([]);
      expect(rep.manifest.budget_tokens).toBe(1500);
      expect(rep.manifest.over_budget).toBe(true);
      expect(ruleIds(rep)).toContain('huge');
    });
  });

  describe('validation errors exit 2 with locatable messages', () => {
    it('invalid YAML in config', () => {
      const s = sandbox();
      s.projectFile('config.yaml', 'host: [unclosed\n');
      const r = s.nbcl(['explain']);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('config.yaml');
      expect(r.stderr).toContain('Invalid YAML');
    });

    it('schema violation in a profile names file and field', () => {
      const s = sandbox();
      s.projectFile('models/bad.yaml', 'id: bad\nfamily: x\ncapabilities:\n  thinking: maybe\n');
      const r = s.nbcl(['explain']);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('bad.yaml');
      expect(r.stderr).toContain('capabilities.thinking');
    });

    it('rule without Frontmatter, with bad evidence level, or unknown key', () => {
      const s = sandbox();
      s.projectFile('rules/a.md', 'no frontmatter here\n');
      expect(s.nbcl(['explain']).stderr).toContain('missing YAML Frontmatter');
      s.projectFile('rules/a.md', '---\nid: a\nevidence:\n  level: guess\n  source: s\n---\nbody\n');
      const r = s.nbcl(['explain']);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('evidence.level');
      s.projectFile('rules/a.md', '---\nid: a\nbogus: 1\nevidence:\n  level: observed\n  source: s\n---\nbody\n');
      expect(s.nbcl(['explain']).code).toBe(2);
    });

    it('invalid capabilities.local.yaml', () => {
      const s = sandbox();
      s.userFile('capabilities.local.yaml', 'entries: nope\n');
      expect(s.nbcl(['explain']).code).toBe(2);
    });
  });

  describe('zero-secret redaction', () => {
    const KEY = 'sk-live-ABCDEF0123456789';

    it('reports env secrets as [SET, redacted] and never prints values', () => {
      const s = sandbox();
      const env = { ANTHROPIC_API_KEY: KEY, OPENAI_API_KEY: 'plainvalue-9876543210', MY_CUSTOM_SECRET: 'zzzz-custom-1234' };
      const text = s.nbcl(['explain'], env);
      expect(text.stdout).toContain('ANTHROPIC_API_KEY=[SET, redacted]');
      expect(text.stdout).toContain('DEEPSEEK_API_KEY=unset');
      const json = s.nbcl(['explain', '--json'], env);
      expect(JSON.parse(json.stdout).env.OPENAI_API_KEY).toBe('[SET, redacted]');
      for (const out of [text.stdout, json.stdout, text.stderr]) {
        expect(out).not.toContain(KEY);
        expect(out).not.toContain('plainvalue-9876543210');
      }
    });

    it('redacts bearer tokens, URL userinfo and sensitive query params in rule content', () => {
      const s = sandbox();
      s.projectFile(
        'rules/leaky.md',
        ruleMd(
          'leaky',
          'Call https://user:hunter2pass@api.example.com/v1?api_key=abc123def456&model=x with Authorization: Bearer abcdefghijklmnop1234 and key sk-zzzzzzzzzzzz9999.',
        ),
      );
      for (const args of [['explain'], ['explain', '--json']]) {
        const out = s.nbcl(args).stdout;
        expect(out).toContain('leaky');
        for (const secret of ['hunter2pass', 'abc123def456', 'abcdefghijklmnop1234', 'sk-zzzzzzzzzzzz9999']) {
          expect(out).not.toContain(secret);
        }
        if (args.includes('--json')) expect(out).toContain('model=x');
      }
    });

    it('redacts secrets inside error messages', () => {
      const s = sandbox();
      s.projectFile('config.yaml', `host: [unclosed\napi_key: ${KEY}\n`);
      const r = s.nbcl(['explain'], { ANTHROPIC_API_KEY: KEY });
      expect(r.code).toBe(2);
      expect(r.stderr).not.toContain(KEY);
    });

    it('offers no --show-secrets escape hatch', () => {
      const s = sandbox();
      expect(s.nbcl(['--help']).stdout).not.toContain('show-secrets');
      expect(s.nbcl(['explain', '--show-secrets']).code).toBe(2);
    });
  });
});
