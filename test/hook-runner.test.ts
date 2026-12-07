import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const BUNDLE = resolve(__dirname, '../packages/hook-runner/dist/nbcl-hook.mjs');

const cleanupDirs: string[] = [];
const cleanupServers: http.Server[] = [];

afterEach(async () => {
  while (cleanupServers.length) {
    const srv = cleanupServers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
  while (cleanupDirs.length) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

interface HookSandbox {
  root: string;
  homeDir: string;
  nbclHome: string;
  repoDir: string;
  writeHome(rel: string, content: string): void;
  writeNbcl(rel: string, content: string): void;
  writeRepo(rel: string, content: string): void;
  runHook(opts: {
    host: 'claude' | 'codex';
    event: string;
    stdin?: string | object;
    env?: Record<string, string>;
  }): Promise<{ code: number; stdout: string; stderr: string; json: any; ms: number }>;
}

function hookSandbox(): HookSandbox {
  const root = mkdtempSync(join(tmpdir(), 'nbcl-hook-test-'));
  cleanupDirs.push(root);
  const homeDir = join(root, 'home');
  const nbclHome = join(homeDir, '.nbcl');
  const repoDir = join(root, 'repo');
  mkdirSync(nbclHome, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  const put = (base: string) => (rel: string, content: string) => {
    const p = join(base, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content, 'utf8');
  };

  return {
    root,
    homeDir,
    nbclHome,
    repoDir,
    writeHome: put(homeDir),
    writeNbcl: put(nbclHome),
    writeRepo: put(repoDir),
    runHook({ host, event, stdin = {}, env = {} }) {
      const input = typeof stdin === 'string' ? stdin : JSON.stringify(stdin);
      const childEnv: Record<string, string> = {
        PATH: process.env.PATH ?? '',
        SystemRoot: process.env.SystemRoot ?? '',
        HOME: homeDir,
        USERPROFILE: homeDir,
        NBCL_HOME: nbclHome,
        NBCL_CC_SWITCH_PORT: '0',
        ...env,
      };
      return new Promise((resolvePromise, rejectPromise) => {
        const t0 = performance.now();
        const child = spawn(process.execPath, [BUNDLE, '--host', host, '--event', event], {
          cwd: repoDir,
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (c: string) => (stdout += c));
        child.stderr.on('data', (c: string) => (stderr += c));
        child.on('error', rejectPromise);
        child.on('close', (code) => {
          const ms = Math.round(performance.now() - t0);
          let json: any = null;
          try {
            json = JSON.parse(stdout);
          } catch {
            // leave null so assertion can report raw stdout
          }
          resolvePromise({ code: code ?? -1, stdout, stderr, json, ms });
        });
        child.stdin.end(input, 'utf8');
      });
    },
  };
}

async function startMockCcSwitch(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ port: number }> {
  const srv = http.createServer(handler);
  cleanupServers.push(srv);
  await new Promise<void>((resolvePromise) => srv.listen(0, '127.0.0.1', resolvePromise));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('Unexpected mock server address');
  return { port: addr.port };
}

describe('Hook Runner single-file ESM bundle & 4-tier zero-secret detection (Seam 2)', () => {
  it('ships a standalone single-file ESM bundle with zero heavy runtime imports', () => {
    expect(existsSync(BUNDLE)).toBe(true);
    const src = readFileSync(BUNDLE, 'utf8');
    // Only node:* built-in imports are allowed in the standalone bundle
    const importSpecs = [...src.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((m) => m[1]!);
    for (const spec of importSpecs) {
      expect(spec.startsWith('node:'), `unexpected external import: ${spec}`).toBe(true);
    }
    expect(src).not.toContain('tsx');
    expect(src).not.toContain('ZodError');
  });

  it('Tier 1: decodes CC Switch aggregation prefixes for Claude and Codex', async () => {
    const s = hookSandbox();

    const claude = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 's1', model: 'ccs-claude-deepseek--deepseek-v4-pro[1m]' },
    });
    expect(claude.code).toBe(0);
    expect(claude.json.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(claude.json.hookSpecificOutput.additionalContext).toContain('deepseek');
    expect(claude.json.hookSpecificOutput.additionalContext).toContain('thinking-model-convergence');

    const codex = await s.runHook({
      host: 'codex',
      event: 'SessionStart',
      stdin: { session_id: 's2', model: 'ccs-opencode/deepseek-v4.1-flash' },
    });
    expect(codex.code).toBe(0);
    expect(codex.json.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(codex.json.hookSpecificOutput.additionalContext).toContain('deepseek');
    expect(codex.json.hookSpecificOutput.additionalContext).toContain('codex-apply-patch-format');
  });

  it('Tier 2: queries local CC Switch /status via direct node:http and enforces 150-200ms timeout', async () => {
    const mock = await startMockCcSwitch((req, res) => {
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

    const s = hookSandbox();
    const res = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      // Claude routing mode often sends a native tier alias while pointing at 127.0.0.1:<port>
      stdin: { session_id: 's-t2', model: 'claude-sonnet-4-6' },
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.port}`,
        NBCL_CC_SWITCH_PORT: String(mock.port),
        // Even if HTTP_PROXY points to a dead proxy, node:http direct loopback bypasses it!
        HTTP_PROXY: 'http://127.0.0.1:1',
        http_proxy: 'http://127.0.0.1:1',
      },
    });
    expect(res.code).toBe(0);
    expect(res.json.hookSpecificOutput.additionalContext).toContain('deepseek');
    expect(res.json.hookSpecificOutput.additionalContext).toContain('thinking-model-convergence');

    // Slow/hanging /status server must abort within hard timeout (~150-200ms) and degrade cleanly
    const slow = await startMockCcSwitch((_req, res) => {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('{}');
        }
      }, 2500);
    });
    const slowRes = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 's-slow', model: 'claude-sonnet-4-6' },
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${slow.port}`,
        NBCL_CC_SWITCH_PORT: String(slow.port),
      },
    });
    expect(slowRes.code).toBe(0);
    // Should finish well under 1500ms (never waiting the 2500ms server delay)
    expect(slowRes.ms).toBeLessThan(1500);
    // Confirmed loopback proxy route whose model could not be penetrated -> generic-external + probe hint + timeout log
    expect(slowRes.json.hookSpecificOutput.additionalContext).toContain('generic-external');
    expect(slowRes.json.hookSpecificOutput.additionalContext).toContain('nbcl probe');
    const logAfterTimeout = readFileSync(join(s.nbclHome, 'logs', 'hook-runner.log'), 'utf8');
    expect(logAfterTimeout).toContain('/status timeout');

    // Uncataloged endpoint name from /status degrades cleanly to generic-relay instead of crashing
    const uncataloged = await startMockCcSwitch((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          running: true,
          active_targets: [
            {
              app_type: 'claude',
              provider_name: 'MyCustomRelay',
              endpoint: 'unregistered-relay-endpoint',
              model: 'mystery-x-1',
            },
          ],
        }),
      );
    });
    const uncRes = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 's-uncat', model: 'claude-sonnet-4-6' },
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${uncataloged.port}`,
        NBCL_CC_SWITCH_PORT: String(uncataloged.port),
      },
    });
    expect(uncRes.code).toBe(0);
    expect(uncRes.json.hookSpecificOutput.additionalContext).toContain('generic-external');

    // Official provider behind loopback :15721 Auto-Bypasses
    const officialProxy = await startMockCcSwitch((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          running: true,
          active_targets: [
            {
              app_type: 'claude',
              provider_name: 'Anthropic',
              model: 'claude-sonnet-4-6',
            },
          ],
        }),
      );
    });
    const offRes = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 's-off-proxy', model: 'claude-sonnet-4-6' },
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${officialProxy.port}`,
        NBCL_CC_SWITCH_PORT: String(officialProxy.port),
      },
    });
    expect(offRes.code).toBe(0);
    expect(offRes.json).toEqual({});
  });

  it('Tier 3: extracts whitelisted host metadata, treats "" tombstones as unset, and never leaks secrets', async () => {
    const s = hookSandbox();
    const SECRET_ANTHROPIC = 'sk-ant-secret-DO-NOT-LEAK-9999';
    const SECRET_CODEX = 'sk-codex-secret-DO-NOT-LEAK-8888';

    // Claude settings.json with routing description metadata + secret key that MUST be ignored
    s.writeHome(
      '.claude/settings.json',
      JSON.stringify({
        env: {
          ANTHROPIC_API_KEY: SECRET_ANTHROPIC,
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721',
          ANTHROPIC_MODEL: '', // empty-string tombstone -> unset
          ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION: 'OpenCode Go · kimi-k3.1-pro · 1M',
        },
      }),
    );

    const claudeRes = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 's-t3-claude', model: 'claude-sonnet-4-6' },
      env: { ANTHROPIC_API_KEY: SECRET_ANTHROPIC, ANTHROPIC_MODEL: '' },
    });
    expect(claudeRes.code).toBe(0);
    expect(claudeRes.json.hookSpecificOutput.additionalContext).toContain('kimi');
    expect(claudeRes.stdout).not.toContain(SECRET_ANTHROPIC);

    // Codex config.toml with external provider + bearer token that MUST be ignored
    s.writeHome(
      '.codex/config.toml',
      [
        'model = "glm-5.4"',
        'model_provider = "custom"',
        '',
        '[model_providers.custom]',
        'name = "OpenCode Go"',
        'base_url = "https://opencode.ai/inference/go/v1"',
        `experimental_bearer_token = "${SECRET_CODEX}"`,
      ].join('\n'),
    );
    const codexRes = await s.runHook({
      host: 'codex',
      event: 'SessionStart',
      stdin: { session_id: 's-t3-codex' },
      env: { OPENAI_API_KEY: SECRET_CODEX },
    });
    expect(codexRes.code).toBe(0);
    expect(codexRes.json.hookSpecificOutput.additionalContext).toContain('glm');
    expect(codexRes.stdout).not.toContain(SECRET_CODEX);
  });

  it('Tier 4: falls back to read-only ~/.cc-switch/live-state.json', async () => {
    const s = hookSandbox();
    s.writeHome(
      '.cc-switch/live-state.json',
      JSON.stringify({
        apps: {
          claude: {
            mode: 'proxy',
            attached: true,
            proxy_route: 'opencode-go',
            model: 'deepseek-v4.1-flash',
          },
        },
      }),
    );

    const res = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 's-t4' },
    });
    expect(res.code).toBe(0);
    expect(res.json.hookSpecificOutput.additionalContext).toContain('deepseek');
  });

  it('Auto-Bypass on official native direct models unless force_on_native is enabled', async () => {
    const s = hookSandbox();

    // Native Claude direct (with "" tombstone on ANTHROPIC_BASE_URL) -> Auto-Bypass
    const claudeNative = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 's-native-c', model: 'claude-sonnet-4-6' },
      env: { ANTHROPIC_BASE_URL: '' },
    });
    expect(claudeNative.code).toBe(0);
    expect(claudeNative.json).toEqual({});

    // Native Codex direct -> Auto-Bypass
    const codexNative = await s.runHook({
      host: 'codex',
      event: 'SessionStart',
      stdin: { session_id: 's-native-x', model: 'gpt-5.5' },
      env: { OPENAI_BASE_URL: 'https://api.openai.com/v1' },
    });
    expect(codexNative.code).toBe(0);
    expect(codexNative.json).toEqual({});

    // Explicit user config force_on_native: true overrides Auto-Bypass
    s.writeNbcl('config.yaml', 'force_on_native: true\n');
    const forced = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 's-forced', model: 'claude-sonnet-4-6' },
      env: { ANTHROPIC_BASE_URL: '' },
    });
    expect(forced.code).toBe(0);
    expect(forced.json.hookSpecificOutput.additionalContext).toContain('verify-before-completion');
  });

  it('degrades unknown external endpoint models to generic-external with first-turn nbcl probe hint', async () => {
    const s = hookSandbox();
    const res = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 's-unknown-ext', model: 'mystery-relay-model-7' },
      env: { ANTHROPIC_BASE_URL: 'https://relay.example.com/v1' },
    });
    expect(res.code).toBe(0);
    const ctx: string = res.json.hookSpecificOutput.additionalContext;
    expect(ctx).toContain('generic-external');
    expect(ctx).toContain('conservative-tool-args');
    expect(ctx).toContain('nbcl probe');
  });

  it('silently Auto-Bypasses and logs when no detection signal exists', async () => {
    const s = hookSandbox();
    const res = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 's-nosignal' },
    });
    expect(res.code).toBe(0);
    expect(res.json).toEqual({});
    const logPath = join(s.nbclHome, 'logs', 'hook-runner.log');
    expect(existsSync(logPath)).toBe(true);
    expect(readFileSync(logPath, 'utf8')).toContain('no-signal');
  });
});

describe('Session state dedupe, model switch, compaction, and TTL cleanup (Seam 2)', () => {
  it('skips UserPromptSubmit when model and manifest hash are unchanged, and re-injects on Codex mid-session model switch', async () => {
    const s = hookSandbox();
    const secret = 'sk-secret-session-state-9999';

    // Turn 1: SessionStart injects deepseek addendum and persists lightweight secret-free state
    const start = await s.runHook({
      host: 'codex',
      event: 'SessionStart',
      stdin: { session_id: 'codex-sess-1', model: 'ccs-deepseek/deepseek-v4-pro', prompt: secret },
      env: { OPENAI_API_KEY: secret },
    });
    expect(start.code).toBe(0);
    expect(start.json.hookSpecificOutput.additionalContext).toContain('deepseek');

    // Verify session state file exists under ~/.nbcl/runtime/sessions/<hash>.json and has zero secrets
    const sessionsDir = join(s.nbclHome, 'runtime', 'sessions');
    const files = readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBe(1);
    const stateRaw = readFileSync(join(sessionsDir, files[0]!), 'utf8');
    expect(stateRaw).not.toContain(secret);
    const stateObj = JSON.parse(stateRaw);
    expect(stateObj.canonicalModel).toBe('deepseek');
    expect(typeof stateObj.manifestHash).toBe('string');

    // Turn 2: UserPromptSubmit with same model -> zero-overhead skip ({})
    const sameTurn = await s.runHook({
      host: 'codex',
      event: 'UserPromptSubmit',
      stdin: { session_id: 'codex-sess-1', model: 'ccs-deepseek/deepseek-v4-pro', prompt: 'continue' },
    });
    expect(sameTurn.code).toBe(0);
    expect(sameTurn.json).toEqual({});

    // Turn 3: Codex user switches model mid-session (no PostModelSwitch event in Codex) -> UserPromptSubmit re-injects!
    const switched = await s.runHook({
      host: 'codex',
      event: 'UserPromptSubmit',
      stdin: { session_id: 'codex-sess-1', model: 'ccs-opencode/glm-5.4', prompt: 'now use glm' },
    });
    expect(switched.code).toBe(0);
    expect(switched.json.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(switched.json.hookSpecificOutput.additionalContext).toContain('glm');

    // Turn 4: Subsequent UserPromptSubmit on glm-5.4 skips again
    const sameAfterSwitch = await s.runHook({
      host: 'codex',
      event: 'UserPromptSubmit',
      stdin: { session_id: 'codex-sess-1', model: 'ccs-opencode/glm-5.4', prompt: 'another turn' },
    });
    expect(sameAfterSwitch.code).toBe(0);
    expect(sameAfterSwitch.json).toEqual({});
  });

  it('re-injects on Claude PostModelSwitch and after PreCompact, and shows generic-external probe hint only on first turn', async () => {
    const s = hookSandbox();

    // First turn on uncataloged external model shows nbcl probe hint
    const first = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 'claude-sess-1', model: 'mystery-external-1' },
      env: { ANTHROPIC_BASE_URL: 'https://relay.example.com/v1' },
    });
    expect(first.code).toBe(0);
    expect(first.json.hookSpecificOutput.additionalContext).toContain('nbcl probe');

    // PreCompact marks session for re-injection and outputs retention guidance
    const preCompact = await s.runHook({
      host: 'claude',
      event: 'PreCompact',
      stdin: { session_id: 'claude-sess-1', model: 'mystery-external-1', trigger: 'auto' },
      env: { ANTHROPIC_BASE_URL: 'https://relay.example.com/v1' },
    });
    expect(preCompact.code).toBe(0);
    expect(preCompact.json.hookSpecificOutput.hookEventName).toBe('PreCompact');

    // Next UserPromptSubmit after PreCompact immediately re-injects addendum, without repeating first-turn probe hint
    const afterCompact = await s.runHook({
      host: 'claude',
      event: 'UserPromptSubmit',
      stdin: { session_id: 'claude-sess-1', model: 'mystery-external-1' },
      env: { ANTHROPIC_BASE_URL: 'https://relay.example.com/v1' },
    });
    expect(afterCompact.code).toBe(0);
    expect(afterCompact.json.hookSpecificOutput.additionalContext).toContain('generic-external');
    expect(afterCompact.json.hookSpecificOutput.additionalContext).not.toContain('nbcl probe');

    // PostModelSwitch injects newly switched model profile
    const switched = await s.runHook({
      host: 'claude',
      event: 'PostModelSwitch',
      stdin: { session_id: 'claude-sess-1', model: 'ccs-claude-deepseek--deepseek-v4-pro[1m]' },
    });
    expect(switched.code).toBe(0);
    expect(switched.json.hookSpecificOutput.hookEventName).toBe('PostModelSwitch');
    expect(switched.json.hookSpecificOutput.additionalContext).toContain('deepseek');
  });

  it('prunes expired session state files based on TTL', async () => {
    const s = hookSandbox();
    const sessionsDir = join(s.nbclHome, 'runtime', 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    const staleFile = join(sessionsDir, '000000000000stale.json');
    writeFileSync(
      staleFile,
      JSON.stringify({
        version: 1,
        host: 'claude',
        canonicalModel: 'deepseek',
        manifestHash: 'abc',
        probeHintShown: false,
        needsReinject: false,
        hasMutations: false,
        verifiedSinceMutation: false,
        updatedAt: Date.now() - 10_000,
      }),
    );

    const res = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 'fresh-session', model: 'deepseek-v4-pro' },
      env: { NBCL_SESSION_TTL_MS: '1000' },
    });
    expect(res.code).toBe(0);
    expect(existsSync(staleFile)).toBe(false);
    const remaining = readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
    expect(remaining.length).toBe(1);
  });
});

describe('Dual-host 3-stage guardrails, contracts, Fail-Open, and cold-start budget (Seam 2)', () => {
  it('Claude Code: enforces 10,000-char additionalContext limit with objective phrasing', async () => {
    const s = hookSandbox();
    // Inject a massive project rule exceeding 10,000 characters
    s.writeRepo(
      '.nbcl/rules/giant-rule.md',
      [
        '---',
        'id: giant-rule',
        'priority: 40',
        'evidence:',
        '  level: hypothesis',
        '  source: test',
        '---',
        'Repository guideline line: ' + 'detail '.repeat(2200),
      ].join('\n'),
    );

    const res = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 'claude-limit', model: 'deepseek-v4-pro' },
    });
    expect(res.code).toBe(0);
    const ctx: string = res.json.hookSpecificOutput.additionalContext;
    expect(ctx.length).toBeLessThanOrEqual(10_000);
    expect(ctx).not.toMatch(/SYSTEM OVERRIDE|YOU MUST IGNORE/i);
  });

  it('Claude Code: normalizes Windows paths in PreToolUse (Write|Edit), checks Bash|PowerShell, handles PostToolUseFailure and Stop gate', async () => {
    const s = hookSandbox();
    const sid = 'claude-guard-1';

    // 1. PreToolUse Edit with mixed / POSIX-drive Windows path -> normalized backslash path + full updatedInput + allow
    const edit = await s.runHook({
      host: 'claude',
      event: 'PreToolUse',
      stdin: {
        session_id: sid,
        model: 'deepseek-v4-pro',
        tool_name: 'Edit',
        tool_input: {
          file_path: 'D:/project/src//index.ts',
          old_string: 'foo',
          new_string: 'bar',
          replace_all: false,
        },
      },
    });
    expect(edit.code).toBe(0);
    expect(edit.json.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: {
        file_path: 'D:\\project\\src\\index.ts',
        old_string: 'foo',
        new_string: 'bar',
        replace_all: false,
      },
    });

    // 2. PreToolUse PowerShell with bash-style && chaining -> non-blocking PowerShell 5.1 hint
    const ps = await s.runHook({
      host: 'claude',
      event: 'PreToolUse',
      stdin: {
        session_id: sid,
        model: 'deepseek-v4-pro',
        tool_name: 'PowerShell',
        tool_input: { command: 'pnpm build && pnpm test' },
      },
    });
    expect(ps.code).toBe(0);
    expect(ps.json.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(ps.json.hookSpecificOutput.additionalContext).toContain('PowerShell');

    // 3. Stop before running verification -> blocks completion
    const stopBlocked = await s.runHook({
      host: 'claude',
      event: 'Stop',
      stdin: { session_id: sid, model: 'deepseek-v4-pro', stop_hook_active: false },
    });
    expect(stopBlocked.code).toBe(0);
    expect(stopBlocked.json.decision).toBe('block');
    expect(stopBlocked.json.reason).toMatch(/verif/i);

    // 4. Stop with stop_hook_active=true -> never loops, returns {}
    const stopAntiLoop = await s.runHook({
      host: 'claude',
      event: 'Stop',
      stdin: { session_id: sid, model: 'deepseek-v4-pro', stop_hook_active: true },
    });
    expect(stopAntiLoop.code).toBe(0);
    expect(stopAntiLoop.json).toEqual({});

    // 5. Run verification command via Bash, then simulate PostToolUseFailure -> resets verified & gives recovery guidance
    await s.runHook({
      host: 'claude',
      event: 'PreToolUse',
      stdin: {
        session_id: sid,
        model: 'deepseek-v4-pro',
        tool_name: 'Bash',
        tool_input: { command: 'pnpm test' },
      },
    });
    const fail = await s.runHook({
      host: 'claude',
      event: 'PostToolUseFailure',
      stdin: {
        session_id: sid,
        model: 'deepseek-v4-pro',
        tool_name: 'Bash',
        tool_input: { command: 'pnpm test' },
        error: 'AssertionError: expected 1 to be 2',
        is_interrupt: false,
      },
    });
    expect(fail.code).toBe(0);
    expect(fail.json.hookSpecificOutput.hookEventName).toBe('PostToolUseFailure');
    expect(fail.json.hookSpecificOutput.additionalContext).toMatch(/diagnose|error/i);

    // Stop still blocks because verification failed
    const stopAfterFail = await s.runHook({
      host: 'claude',
      event: 'Stop',
      stdin: { session_id: sid, model: 'deepseek-v4-pro', stop_hook_active: false },
    });
    expect(stopAfterFail.json.decision).toBe('block');

    // 6. Successful verification command -> Stop now allows completion ({})
    await s.runHook({
      host: 'claude',
      event: 'PreToolUse',
      stdin: {
        session_id: sid,
        model: 'deepseek-v4-pro',
        tool_name: 'Bash',
        tool_input: { command: 'pnpm test' },
      },
    });
    const stopAllowed = await s.runHook({
      host: 'claude',
      event: 'Stop',
      stdin: { session_id: sid, model: 'deepseek-v4-pro', stop_hook_active: false },
    });
    expect(stopAllowed.code).toBe(0);
    expect(stopAllowed.json).toEqual({});
  });

  it('Codex CLI: parses apply_patch headers, strictly forbids continue/suppressOutput/stopReason/ask in PreToolUse, and handles PostToolUse + Stop', async () => {
    const s = hookSandbox();
    const sid = 'codex-guard-1';

    const assertCodexPreToolContract = (raw: string, obj: Record<string, unknown>) => {
      expect('continue' in obj).toBe(false);
      expect('suppressOutput' in obj).toBe(false);
      expect('stopReason' in obj).toBe(false);
      expect(raw).not.toContain('"permissionDecision":"ask"');
      expect(raw).not.toContain('"permissionDecision": "ask"');
    };

    // 1. Malformed apply_patch (missing *** Begin Patch / headers) -> denied with clear format guidance, respecting Codex contract
    const badPatch = await s.runHook({
      host: 'codex',
      event: 'PreToolUse',
      stdin: {
        session_id: sid,
        model: 'ccs-deepseek/deepseek-v4-pro',
        tool_name: 'apply_patch',
        tool_input: { command: 'just raw text without patch headers' },
      },
    });
    expect(badPatch.code).toBe(0);
    assertCodexPreToolContract(badPatch.stdout, badPatch.json);
    expect(badPatch.json.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(badPatch.json.hookSpecificOutput.permissionDecisionReason).toContain('*** Begin Patch');

    // 1b. apply_patch missing *** End Patch is also denied
    const unclosedPatch = await s.runHook({
      host: 'codex',
      event: 'PreToolUse',
      stdin: {
        session_id: sid,
        model: 'ccs-deepseek/deepseek-v4-pro',
        tool_name: 'apply_patch',
        tool_input: { command: '*** Begin Patch\n*** Update File: src/index.ts\n@@\n-a\n+b' },
      },
    });
    expect(unclosedPatch.code).toBe(0);
    assertCodexPreToolContract(unclosedPatch.stdout, unclosedPatch.json);
    expect(unclosedPatch.json.hookSpecificOutput.permissionDecision).toBe('deny');

    // 2. Valid apply_patch with Windows backslash in header path -> normalized to forward slashes via updatedInput + allow
    const patchWithBackslash = [
      '*** Begin Patch',
      '*** Update File: src\\index.ts',
      '@@',
      '-old',
      '+new',
      '*** End Patch',
    ].join('\n');
    const goodPatch = await s.runHook({
      host: 'codex',
      event: 'PreToolUse',
      stdin: {
        session_id: sid,
        model: 'ccs-deepseek/deepseek-v4-pro',
        tool_name: 'apply_patch',
        tool_input: { command: patchWithBackslash },
      },
    });
    expect(goodPatch.code).toBe(0);
    assertCodexPreToolContract(goodPatch.stdout, goodPatch.json);
    expect(goodPatch.json.hookSpecificOutput.permissionDecision).toBe('allow');
    expect(goodPatch.json.hookSpecificOutput.updatedInput.command).toContain('*** Update File: src/index.ts');

    // 3. Stop before verification -> blocks
    const stopBlocked = await s.runHook({
      host: 'codex',
      event: 'Stop',
      stdin: { session_id: sid, model: 'ccs-deepseek/deepseek-v4-pro', stop_hook_active: false },
    });
    expect(stopBlocked.code).toBe(0);
    expect(stopBlocked.json.decision).toBe('block');

    // 4. PostToolUse Bash failure -> recovery guidance, still unverified
    const failedBash = await s.runHook({
      host: 'codex',
      event: 'PostToolUse',
      stdin: {
        session_id: sid,
        model: 'ccs-deepseek/deepseek-v4-pro',
        tool_name: 'Bash',
        tool_input: { command: 'pnpm test' },
        tool_response: { exit_code: 1, stderr: 'Test failed' },
      },
    });
    expect(failedBash.code).toBe(0);
    expect(failedBash.json.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(failedBash.json.hookSpecificOutput.additionalContext).toMatch(/diagnose|error/i);

    // 5. PostToolUse Bash verification success (exit_code: 0) -> marks verified -> Stop allows completion
    const okBash = await s.runHook({
      host: 'codex',
      event: 'PostToolUse',
      stdin: {
        session_id: sid,
        model: 'ccs-deepseek/deepseek-v4-pro',
        tool_name: 'Bash',
        tool_input: { command: 'pnpm test' },
        tool_response: { exit_code: 0, stdout: 'All passed' },
      },
    });
    expect(okBash.code).toBe(0);

    const stopAllowed = await s.runHook({
      host: 'codex',
      event: 'Stop',
      stdin: { session_id: sid, model: 'ccs-deepseek/deepseek-v4-pro', stop_hook_active: false },
    });
    expect(stopAllowed.code).toBe(0);
    expect(stopAllowed.json).toEqual({});
  });

  it('Fail-Open and circuit breaker: NBCL_DISABLED=1, malformed JSON with secret redaction, and unwritable NBCL_HOME', async () => {
    const s = hookSandbox();

    // 1. NBCL_DISABLED=1 circuit breaker immediately outputs {} with exit 0
    const disabled = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 'disabled-1', model: 'deepseek-v4-pro' },
      env: { NBCL_DISABLED: '1' },
    });
    expect(disabled.code).toBe(0);
    expect(disabled.json).toEqual({});

    // 2. Malformed stdin JSON containing a secret -> exit 0 + {} + redacted log
    const secret = 'sk-leak-malformed-9876543210';
    const malformed = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: `{broken json ${secret}`,
      env: { ANTHROPIC_API_KEY: secret },
    });
    expect(malformed.code).toBe(0);
    expect(malformed.json).toEqual({});
    const logContent = readFileSync(join(s.nbclHome, 'logs', 'hook-runner.log'), 'utf8');
    expect(logContent).toContain('Malformed stdin JSON');
    expect(logContent).not.toContain(secret);

    // 3. Unwritable NBCL_HOME (points to a regular file instead of directory) -> still exits 0 Fail-Open!
    const blockingFile = join(s.root, 'not-a-directory');
    writeFileSync(blockingFile, 'blocker', 'utf8');
    const unwritable = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 'unwritable-1', model: 'deepseek-v4-pro' },
      env: { NBCL_HOME: blockingFile },
    });
    expect(unwritable.code).toBe(0);
    expect(unwritable.json.hookSpecificOutput.additionalContext).toContain('deepseek');
  });

  it('stays within lightweight Windows cold-start latency and bundle size budget', async () => {
    // Standalone single-file bundle must stay compact (zero zod / tsx / CLI bloat)
    const bundleBytes = readFileSync(BUNDLE).byteLength;
    expect(bundleBytes).toBeLessThan(200 * 1024);

    const s = hookSandbox();
    const measureBareNode = (): Promise<number> =>
      new Promise((resolvePromise, rejectPromise) => {
        const t0 = performance.now();
        const child = spawn(process.execPath, ['-e', "process.stdout.write('{}')"], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.on('error', rejectPromise);
        child.on('close', () => resolvePromise(Math.round(performance.now() - t0)));
      });

    // Warm up OS file/process caches before sampling to avoid first-hit NTFS/AV spikes
    await measureBareNode();
    const warmup = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 'bench-warmup', model: 'deepseek-v4-pro' },
      env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' },
    });
    expect(warmup.code).toBe(0);

    const bareTimings: number[] = [];
    const hookTimings: number[] = [];
    for (let i = 0; i < 5; i++) {
      bareTimings.push(await measureBareNode());
      const r = await s.runHook({
        host: 'claude',
        event: 'SessionStart',
        stdin: { session_id: `bench-${i}`, model: 'deepseek-v4-pro' },
        env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' },
      });
      expect(r.code).toBe(0);
      hookTimings.push(r.ms);
    }

    // Use least-contended sample (min) so sibling Vitest worker CPU/IO spikes do not flake;
    // any genuine startup regression raises every sample above the budget.
    const bareMin = Math.min(...bareTimings);
    const hookMin = Math.min(...hookTimings);
    const overheadMs = hookMin - bareMin;
    const isCI = Boolean(process.env.CI);

    expect(overheadMs).toBeLessThan(isCI ? 500 : 350);
    expect(hookMin).toBeLessThan(isCI ? 2500 : 1200);
  });

  it('normalizes minimal user endpoint model_overrides missing aliases/required_headers without failing open', async () => {
    const s = hookSandbox();
    s.writeNbcl(
      'endpoints/custom-minimal.yaml',
      [
        'provider: custom',
        'endpoint: custom-minimal',
        'base_url: https://custom-minimal.example.com/v1',
        'model_id: "*"',
        'canonical_model: "*"',
        'model_overrides:',
        '  my-ds-alias:',
        '    canonical_model: deepseek',
        '    capabilities:',
        '      tool_schema_strict: supported',
      ].join('\n') + '\n',
    );
    const res = await s.runHook({
      host: 'claude',
      event: 'SessionStart',
      stdin: { session_id: 'minimal-override-1', model: 'my-ds-alias' },
      env: { ANTHROPIC_BASE_URL: 'https://custom-minimal.example.com/v1' },
    });
    expect(res.code).toBe(0);
    const ctx = String(res.json?.hookSpecificOutput?.additionalContext ?? '');
    expect(ctx).toContain('NBCL behavior addendum:');
    expect(ctx).toContain('thinking-model-convergence');
    expect(ctx).not.toContain('conservative-tool-args');
  });

  it('Codex aggregation (DSflash) resolves deepseek + codex-apply-patch-format while preserving strict Auto-Bypass on codex-official / gpt-5.5', async () => {
    const s = hookSandbox();
    const mock = await startMockCcSwitch((req, res) => {
      if (req.url === '/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            running: true,
            active_targets: [
              {
                app_type: 'codex',
                provider_name: 'Codex Official',
                provider_id: 'codex-official',
                model: 'gpt-5.5',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    // Simulate real CC Switch Codex aggregation state where default provider is codex-official
    s.writeHome(
      '.codex/config.toml',
      [
        'model = "gpt-5.5"',
        'model_provider = "custom"',
        '',
        '[model_providers.custom]',
        'name = "CC Switch Proxy"',
        `base_url = "http://127.0.0.1:${mock.port}/v1"`,
      ].join('\n'),
    );
    s.writeHome(
      '.cc-switch/live-state.json',
      JSON.stringify({
        apps: {
          codex: {
            mode: 'proxy',
            attached: true,
            provider_id: 'codex-official',
            provider_name: 'Codex Official',
            model: 'gpt-5.5',
            stack: {
              keys: {
                oc: 'opencode-go',
              },
            },
          },
        },
      }),
    );

    const env = { NBCL_CC_SWITCH_PORT: String(mock.port) };

    // 1. Aggregation calls to DSflash variants resolve deepseek + opencode-go + codex-apply-patch-format
    for (const model of ['ccs-oc/deepseek-v4.1-flash', 'ccs-oc/deepseek-flash', 'ccs-oc/dsflash', 'ccs-oc/DSflash']) {
      const res = await s.runHook({
        host: 'codex',
        event: 'SessionStart',
        stdin: { session_id: `codex-agg-${model}`, model },
        env,
      });
      expect(res.code, model).toBe(0);
      const ctx = String(res.json?.hookSpecificOutput?.additionalContext ?? '');
      expect(ctx, model).toContain('model profile "deepseek"');
      expect(ctx, model).toContain('via endpoint opencode-go');
      expect(ctx, model).toContain('codex-apply-patch-format');
      expect(ctx, model).not.toContain('nbcl probe');
    }

    // 2. Switching back to official native gpt-5.5 strictly Auto-Bypasses (zero prompt injection, zero tool blocking)
    const officialStart = await s.runHook({
      host: 'codex',
      event: 'SessionStart',
      stdin: { session_id: 'codex-official-1', model: 'gpt-5.5' },
      env,
    });
    expect(officialStart.code).toBe(0);
    expect(officialStart.json).toEqual({});

    const officialPreTool = await s.runHook({
      host: 'codex',
      event: 'PreToolUse',
      stdin: {
        session_id: 'codex-official-1',
        model: 'gpt-5.5',
        tool_name: 'apply_patch',
        tool_input: { command: 'raw text not checked on official native bypass' },
      },
      env,
    });
    expect(officialPreTool.code).toBe(0);
    expect(officialPreTool.json).toEqual({});
  });

  it('Relay-hosted gpt-6 series never falsely Auto-Bypasses and applies generic-external + codex-apply-patch-format guardrails', async () => {
    // Case A: Direct third-party relay URL in ~/.codex/config.toml
    const sDirect = hookSandbox();
    sDirect.writeHome(
      '.codex/config.toml',
      [
        'model = "gpt-6"',
        'model_provider = "my_relay"',
        '',
        '[model_providers.my_relay]',
        'name = "Third-Party Relay"',
        'base_url = "https://relay.example.com/v1"',
      ].join('\n'),
    );
    const directRes = await sDirect.runHook({
      host: 'codex',
      event: 'SessionStart',
      stdin: { session_id: 'gpt6-direct', model: 'gpt-6' },
    });
    expect(directRes.code).toBe(0);
    const directCtx = String(directRes.json?.hookSpecificOutput?.additionalContext ?? '');
    expect(directCtx).toContain('model profile "generic-external"');
    expect(directCtx).toContain('codex-apply-patch-format');
    expect(directCtx).toContain('conservative-tool-args');
    expect(directCtx).toContain('nbcl probe');

    // Case B: Non-official CC Switch proxy route serving gpt-6.1-codex
    const sProxy = hookSandbox();
    const mockRelay = await startMockCcSwitch((req, res) => {
      if (req.url === '/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            running: true,
            active_targets: [
              {
                app_type: 'codex',
                provider_name: 'External GPT Relay',
                provider_id: 'ext-gpt-relay',
                model: 'gpt-6.1-codex',
                base_url: 'https://relay.example.com/v1',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    sProxy.writeHome(
      '.codex/config.toml',
      [
        'model = "gpt-6.1-codex"',
        'model_provider = "custom"',
        '',
        '[model_providers.custom]',
        `base_url = "http://127.0.0.1:${mockRelay.port}/v1"`,
      ].join('\n'),
    );
    const proxyRes = await sProxy.runHook({
      host: 'codex',
      event: 'SessionStart',
      stdin: { session_id: 'gpt6-proxy', model: 'gpt-6.1-codex' },
      env: { NBCL_CC_SWITCH_PORT: String(mockRelay.port) },
    });
    expect(proxyRes.code).toBe(0);
    const proxyCtx = String(proxyRes.json?.hookSpecificOutput?.additionalContext ?? '');
    expect(proxyCtx).toContain('model profile "generic-external"');
    expect(proxyCtx).toContain('codex-apply-patch-format');
    expect(proxyCtx).toContain('conservative-tool-args');

    // Case C: Aggregation route ccs-myrelay/gpt-6 while default provider is codex-official
    const sAgg = hookSandbox();
    const mockOfficial = await startMockCcSwitch((req, res) => {
      if (req.url === '/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            running: true,
            active_targets: [
              {
                app_type: 'codex',
                provider_name: 'Codex Official',
                provider_id: 'codex-official',
                model: 'gpt-5.5',
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    sAgg.writeHome(
      '.cc-switch/live-state.json',
      JSON.stringify({
        apps: {
          codex: {
            mode: 'proxy',
            attached: true,
            provider_id: 'codex-official',
            provider_name: 'Codex Official',
            model: 'gpt-5.5',
            stack: { keys: { myrelay: 'relay-gpt6' } },
          },
        },
      }),
    );
    const aggRes = await sAgg.runHook({
      host: 'codex',
      event: 'SessionStart',
      stdin: { session_id: 'gpt6-agg', model: 'ccs-myrelay/gpt-6' },
      env: { NBCL_CC_SWITCH_PORT: String(mockOfficial.port) },
    });
    expect(aggRes.code).toBe(0);
    const aggCtx = String(aggRes.json?.hookSpecificOutput?.additionalContext ?? '');
    expect(aggCtx).toContain('model profile "generic-external"');
    expect(aggCtx).toContain('codex-apply-patch-format');
    expect(aggCtx).toContain('conservative-tool-args');

    // PreToolUse guardrail remains active on relay-hosted gpt-6
    const aggBadPatch = await sAgg.runHook({
      host: 'codex',
      event: 'PreToolUse',
      stdin: {
        session_id: 'gpt6-agg',
        model: 'ccs-myrelay/gpt-6',
        tool_name: 'apply_patch',
        tool_input: { command: 'invalid patch without begin header' },
      },
      env: { NBCL_CC_SWITCH_PORT: String(mockOfficial.port) },
    });
    expect(aggBadPatch.code).toBe(0);
    expect(aggBadPatch.json.hookSpecificOutput.permissionDecision).toBe('deny');

    // Case D: Tier 3 ~/.codex/config.toml pins ccs-myrelay/gpt-6 without stdin.model (e.g. explain / run)
    sAgg.writeHome(
      '.codex/config.toml',
      [
        'model = "ccs-myrelay/gpt-6"',
        'model_provider = "custom"',
        '',
        '[model_providers.custom]',
        `base_url = "http://127.0.0.1:${mockOfficial.port}/v1"`,
      ].join('\n'),
    );
    const tier3AggRes = await sAgg.runHook({
      host: 'codex',
      event: 'SessionStart',
      stdin: { session_id: 'gpt6-tier3-agg' },
      env: { NBCL_CC_SWITCH_PORT: String(mockOfficial.port) },
    });
    expect(tier3AggRes.code).toBe(0);
    const tier3Ctx = String(tier3AggRes.json?.hookSpecificOutput?.additionalContext ?? '');
    expect(tier3Ctx).toContain('model profile "generic-external"');
    expect(tier3Ctx).toContain('codex-apply-patch-format');
    expect(tier3Ctx).toContain('conservative-tool-args');
  });
});
