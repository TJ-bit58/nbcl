import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ruleIds, ruleMd, sandbox, skippedIds } from './helpers.js';

const mockServers: http.Server[] = [];
afterEach(async () => {
  while (mockServers.length) {
    const srv = mockServers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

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

    it('all 8 MVP subcommands are wired (no planned placeholders in --help)', () => {
      const help = sandbox().nbcl(['--help']);
      expect(help.code).toBe(0);
      expect(help.stdout).not.toContain('(planned)');
    });

    it('text output is plain ASCII without ANSI when not a TTY', () => {
      const r = sandbox().nbcl(['explain', '--model', 'generic-external']);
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
      const claudeGeneric = ruleIds(s.json(['--model', 'generic-external']));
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
      const before = s.json(['--model', 'generic-external']).rules.find((r: any) => r.id === 'verify-before-completion');
      s.projectFile('rules/verify-before-completion.md', ruleMd('verify-before-completion', 'Custom project wording.'));
      const rep = s.json(['--model', 'generic-external']);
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
    it('dedupes rules whose tags the host already covers without skipping core safety/read-before-edit rules', () => {
      const s = sandbox();
      s.projectFile('rules/claude-covered.md', ruleMd('claude-covered', 'Covered on Claude.', 'tags: [native-tool-search]\n'));
      s.projectFile('rules/codex-covered.md', ruleMd('codex-covered', 'Covered on Codex.', 'tags: [codex-sandbox-permissions]\n'));
      const claude = s.json(['--host', 'claude', '--model', 'generic-external']);
      expect(ruleIds(claude)).toContain('read-before-edit');
      expect(ruleIds(claude)).toContain('strict-scope-boundary');
      expect(ruleIds(claude)).not.toContain('claude-covered');
      expect(skippedIds(claude, 'already_covered')).toContain('claude-covered');
      expect(ruleIds(claude)).toContain('codex-covered');
      expect(ruleIds(claude)).not.toContain('codex-apply-patch-format');

      const codex = s.json(['--host', 'codex', '--model', 'generic-external']);
      expect(ruleIds(codex)).toContain('read-before-edit');
      expect(ruleIds(codex)).toContain('strict-scope-boundary');
      expect(ruleIds(codex)).toContain('codex-apply-patch-format');
      expect(ruleIds(codex)).toContain('claude-covered');
      expect(ruleIds(codex)).not.toContain('codex-covered');
      expect(skippedIds(codex, 'already_covered')).toContain('codex-covered');
    });

    it('resolves conflict_group by highest priority', () => {
      const s = sandbox();
      const deepseek = s.json(['--model', 'deepseek']);
      expect(ruleIds(deepseek)).toContain('thinking-model-convergence');
      expect(skippedIds(deepseek, 'conflict_lost')).toEqual(['concise-tool-first-execution']);
      const generic = s.json(['--model', 'generic-external']);
      expect(ruleIds(generic)).toContain('concise-tool-first-execution');
      expect(ruleIds(generic)).not.toContain('thinking-model-convergence');
      expect(ruleIds(generic)).toContain('conservative-tool-args'); // capability unknown
    });

    it('orders by priority tier: safety > host > model > task', () => {
      const rep = sandbox().json(['--host', 'codex', '--model', 'generic-external', '--task', 'review']);
      const prios = rep.rules.map((r: any) => r.priority);
      expect(prios).toEqual([...prios].sort((a, b) => b - a));
      expect(ruleIds(rep)).toContain('review-findings-first');
      expect(rep.rules.at(-1).id).toBe('review-findings-first');
      expect(ruleIds(sandbox().json(['--model', 'generic-external']))).not.toContain('review-findings-first'); // default task is implicit
    });
  });

  describe('token budget', () => {
    const big = 'x '.repeat(400); // ~200 tokens

    it('soft budget warns but never drops rules', () => {
      const s = sandbox();
      s.projectFile('config.yaml', 'budget_tokens: 100\n');
      const rep = s.json(['--model', 'generic-external']);
      expect(rep.manifest.over_budget).toBe(true);
      expect(rep.skipped.filter((x: any) => x.reason === 'strict_budget')).toEqual([]);
      expect(rep.diagnostics.join('\n')).toContain('soft budget');
      expect(s.nbcl(['explain', '--model', 'generic-external']).code).toBe(0);
    });

    it('--strict-budget drops lowest priority first and records reasons', () => {
      const s = sandbox();
      s.projectFile('config.yaml', 'budget_tokens: 120\n');
      s.projectFile('rules/zz-big.md', ruleMd('zz-big', big));
      const rep = s.json(['--model', 'generic-external', '--strict-budget']);
      const dropped = skippedIds(rep, 'strict_budget');
      expect(dropped[0]).toBe('zz-big');
      expect(rep.manifest.total_tokens).toBeLessThanOrEqual(120);
      expect(ruleIds(rep)).toContain('no-fabricated-evidence'); // safety survives
      // deterministic
      expect(s.json(['--model', 'generic-external', '--strict-budget']).manifest.hash).toBe(rep.manifest.hash);
    });

    it('uses the 1500-token default soft threshold', () => {
      const s = sandbox();
      s.projectFile('rules/huge.md', ruleMd('huge', 'word '.repeat(1600)));
      const rep = s.json(['--model', 'generic-external']);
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
      for (const args of [
        ['explain', '--model', 'generic-external'],
        ['explain', '--model', 'generic-external', '--json'],
      ]) {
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

  describe('live 4-tier runtime detection reuse (when offline overrides are omitted)', () => {
    it('uses live Tier 2 CC Switch /status when --model and --endpoint are omitted', async () => {
      const srv = http.createServer((req, res) => {
        if (req.url === '/status') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              running: true,
              port: 15721,
              active_targets: [
                {
                  app_type: 'claude',
                  provider_name: 'DeepSeek',
                  provider_id: 'deepseek-official',
                  model: 'deepseek-v4-pro',
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      mockServers.push(srv);
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      const port = (srv.address() as { port: number }).port;

      const s = sandbox();
      const rep = await s.jsonAsync([], {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        NBCL_CC_SWITCH_PORT: String(port),
      });
      expect(rep.detection).toMatchObject({
        mode: 'live',
        decision: 'apply',
        tier: 2,
        canonical_model: 'deepseek-v4-pro',
      });
      expect(rep.model.profile.id).toBe('deepseek');
      expect(rep.endpoint?.endpoint).toBe('deepseek-official');
      expect(ruleIds(rep)).toContain('thinking-model-convergence');

      // Text output remains strict 7-bit ASCII and displays live detection summary
      const txt = await s.nbclAsync(['explain'], {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        NBCL_CC_SWITCH_PORT: String(port),
      });
      expect(txt.code).toBe(0);
      expect(txt.stdout).toMatch(/^[\x00-\x7f]*$/);
      expect(txt.stdout).toContain('Detection:');
      expect(txt.stdout).toContain('Detection Chain');
      expect(txt.stdout).toContain('tier 2');
      expect(txt.stdout).toContain('T2');
    });

    it('uses live Tier 3 host metadata (and Tier 4 live-state.json) without leaking secrets', () => {
      const s = sandbox();
      const secret = 'sk-explain-live-secret-9999';
      s.homeFile(
        '.claude/settings.json',
        JSON.stringify({
          env: {
            ANTHROPIC_API_KEY: secret,
            ANTHROPIC_BASE_URL: 'https://opencode.ai/inference/go',
            ANTHROPIC_MODEL: '', // empty tombstone
            ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION: 'OpenCode Go · kimi-k3.1-pro',
          },
        }),
      );
      const rep = s.json([], { ANTHROPIC_API_KEY: secret });
      expect(rep.detection).toMatchObject({
        mode: 'live',
        decision: 'apply',
        tier: 3,
      });
      expect(rep.model.profile.id).toBe('kimi');
      expect(rep.endpoint?.endpoint).toBe('opencode-go');
      expect(JSON.stringify(rep)).not.toContain(secret);

      // Offline --model override skips live detection
      const offline = s.json(['--model', 'glm-5.4']);
      expect(offline.detection.mode).toBe('offline');
      expect(offline.model.profile.id).toBe('glm');
    });

    it('reports Auto-Bypass with zero injected rules on official native direct model and no-signal-bypass', () => {
      const s = sandbox();
      const nativeRep = s.json([], { ANTHROPIC_MODEL: 'claude-sonnet-4-6', ANTHROPIC_BASE_URL: '' });
      expect(nativeRep.detection).toMatchObject({
        mode: 'live',
        decision: 'auto-bypass',
      });
      expect(nativeRep.model.profile).toBeNull();
      expect(nativeRep.rules).toEqual([]);
      expect(nativeRep.addendum).toBe('');
      expect(nativeRep.manifest.total_tokens).toBe(0);
      expect(nativeRep.diagnostics.join('\n')).toMatch(/Auto-Bypass/i);

      const noSignalRep = s.json([]);
      expect(noSignalRep.detection).toMatchObject({
        mode: 'live',
        decision: 'no-signal-bypass',
      });
      expect(noSignalRep.model.profile).toBeNull();
      expect(noSignalRep.rules).toEqual([]);
      expect(noSignalRep.addendum).toBe('');
      expect(noSignalRep.manifest.total_tokens).toBe(0);
      expect(noSignalRep.diagnostics.join('\n')).toMatch(/silent Auto-Bypass/i);

      const noSignalTxt = s.nbcl(['explain']);
      expect(noSignalTxt.code).toBe(0);
      expect(noSignalTxt.stdout).toContain('(bypassed)');
      expect(noSignalTxt.stdout).toContain('(none)');
    });

    it('prefers explicit primary ANTHROPIC_MODEL over unrelated slot defaults and auto-bypasses codex-official', () => {
      const s = sandbox();
      s.homeFile(
        '.claude/settings.json',
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: 'https://opencode.ai/zen/go',
            ANTHROPIC_MODEL: 'deepseek-v4.1-flash[1M]',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.4[1m]',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3-flash[1m]',
          },
        }),
      );
      const claudeRep = s.json(['--host', 'claude']);
      expect(claudeRep.detection).toMatchObject({
        mode: 'live',
        decision: 'apply',
        tier: 3,
        canonical_model: 'deepseek-v4.1-flash',
      });
      expect(claudeRep.model.profile.id).toBe('deepseek');
      expect(claudeRep.endpoint?.endpoint).toBe('opencode-go');

      // Codex with gpt-5.5 + CC Switch live-state proxy_route "codex-official" must Auto-Bypass
      s.homeFile('.codex/config.toml', 'model = "gpt-5.5"\n');
      s.homeFile(
        '.cc-switch/live-state.json',
        JSON.stringify({
          apps: {
            codex: {
              mode: 'proxy',
              attached: true,
              proxy_route: 'codex-official',
            },
          },
        }),
      );
      const codexRep = s.json(['--host', 'codex']);
      expect(codexRep.detection).toMatchObject({
        mode: 'live',
        decision: 'auto-bypass',
        canonical_model: 'gpt-5.5',
      });
      expect(codexRep.model.profile).toBeNull();
      expect(codexRep.rules).toEqual([]);
      expect(codexRep.manifest.total_tokens).toBe(0);
    });
  });
});
