import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sandbox } from './helpers.js';

const mockServers: http.Server[] = [];
afterEach(async () => {
  while (mockServers.length) {
    const srv = mockServers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

/** Creates an isolated PATH directory containing only the specified fake executables. */
function makeIsolatedBinDir(root: string, names: string[]): string {
  const binDir = join(root, 'isolated-bin');
  mkdirSync(binDir, { recursive: true });
  for (const name of names) {
    const fileName = process.platform === 'win32' && !name.includes('.') ? `${name}.exe` : name;
    writeFileSync(join(binDir, fileName), 'stub', { mode: 0o755 });
  }
  return binDir;
}

const CLAUDE_EXPECTED_EVENTS = [
  'SessionStart',
  'PostModelSwitch',
  'SubagentStart',
  'UserPromptSubmit',
  'PreCompact',
  'PreToolUse',
  'PostToolUseFailure',
  'Stop',
];

const CODEX_EXPECTED_EVENTS = [
  'SessionStart',
  'SubagentStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'Stop',
];

describe('nbcl install (Seam 1: CLI subprocess)', () => {
  it('auto-detects installed hosts under default --host all, skips uninstalled host, and deploys runnable shim', () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    s.homeFile(
      '.claude/settings.json',
      JSON.stringify(
        {
          env: {
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721',
            ANTHROPIC_AUTH_TOKEN: 'PROXY_MANAGED',
          },
          permissions: { allow: ['Read'] },
          enabledPlugins: { 'my-plugin': true },
          hooks: {
            SessionStart: [
              {
                hooks: [{ type: 'command', command: 'echo', args: ['user-existing-hook'] }],
              },
            ],
          },
        },
        null,
        2,
      ) + '\n',
    );
    s.homeFile('.claude/CLAUDE.md', '# User Global Claude Instructions\n');

    const res = s.nbcl(['install'], { PATH: isolatedBin });
    expect(res.code).toBe(0);
    // Should clearly report skipping codex
    expect(res.stdout).toMatch(/codex\s*\|\s*skipped/i);

    // Shim deployed to fixed ~/.nbcl/bin/nbcl-hook.mjs and is directly executable
    const shimPath = join(s.home, 'bin', 'nbcl-hook.mjs');
    expect(existsSync(shimPath)).toBe(true);
    const shimRun = spawnSync(process.execPath, [shimPath, '--host', 'claude', '--event', 'SessionStart'], {
      input: JSON.stringify({ model: 'deepseek-v4-pro' }),
      encoding: 'utf8',
      env: {
        PATH: isolatedBin,
        HOME: s.homeDir,
        USERPROFILE: s.homeDir,
        NBCL_HOME: s.home,
        NBCL_CC_SWITCH_PORT: '0',
      },
    });
    expect(shimRun.status).toBe(0);
    const shimOut = JSON.parse(shimRun.stdout);
    expect(shimOut.hookSpecificOutput?.additionalContext).toContain('deepseek');

    // Claude settings.json updated incrementally
    const claudeSettings = JSON.parse(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8'));
    // Preserves CC Switch env, permissions, enabledPlugins, and user's existing hooks
    expect(claudeSettings.env).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721',
      ANTHROPIC_AUTH_TOKEN: 'PROXY_MANAGED',
    });
    expect(claudeSettings.permissions).toEqual({ allow: ['Read'] });
    expect(claudeSettings.enabledPlugins).toEqual({ 'my-plugin': true });
    expect(claudeSettings.hooks.SessionStart.length).toBe(2);
    expect(claudeSettings.hooks.SessionStart[0].hooks[0]).toEqual({
      type: 'command',
      command: 'echo',
      args: ['user-existing-hook'],
    });

    // All 8 Claude events registered with strict Exec Form ("command" + "args"), no .cmd shim, zero custom JSON keys
    for (const ev of CLAUDE_EXPECTED_EVENTS) {
      const groups = claudeSettings.hooks[ev];
      expect(Array.isArray(groups), `Missing Claude event ${ev}`).toBe(true);
      const nbclGroup = groups.find((g: any) =>
        g.hooks?.some((h: any) => Array.isArray(h.args) && h.args.some((a: string) => a.endsWith('nbcl-hook.mjs'))),
      );
      expect(nbclGroup, `Missing NBCL hook in Claude ${ev}`).toBeDefined();
      for (const k of Object.keys(nbclGroup)) {
        expect(['matcher', 'hooks']).toContain(k);
      }
      const handler = nbclGroup.hooks[0];
      expect(Object.keys(handler).sort()).toEqual(['args', 'command', 'type']);
      expect(handler.type).toBe('command');
      expect(handler.command).toBe('node');
      expect(handler.command).not.toMatch(/\.(cmd|bat)$/i);
      expect(handler.args).toEqual([shimPath, '--host', 'claude', '--event', ev]);
    }
    const preToolGroup = claudeSettings.hooks.PreToolUse.find((g: any) =>
      g.hooks?.some((h: any) => Array.isArray(h.args) && h.args.some((a: string) => a.endsWith('nbcl-hook.mjs'))),
    );
    expect(preToolGroup.matcher).toContain('Bash|PowerShell');
    expect(preToolGroup.matcher).toContain('Write|Edit');

    // Never creates static ~/.claude/rules/nbcl-*.md and never modifies ~/.claude/CLAUDE.md
    expect(existsSync(join(s.homeDir, '.claude', 'rules'))).toBe(false);
    expect(readFileSync(join(s.homeDir, '.claude', 'CLAUDE.md'), 'utf8')).toBe('# User Global Claude Instructions\n');

    // Codex was skipped, so no .codex directory created
    expect(existsSync(join(s.homeDir, '.codex'))).toBe(false);
  });

  it('installs Codex hooks with command + commandWindows + additionalContextLimit and isolated Profile V2 + model_catalog_json without touching CC Switch files', () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    const originalConfigToml = 'model = "deepseek-reasoner"\nmodel_provider = "custom"\n';
    const originalAgentsMd = '# User Codex AGENTS.md\n';
    const originalCcSwitchCatalog = '{"models":[{"slug":"cc-switch-owned"}]}\n';

    s.homeFile('.codex/config.toml', originalConfigToml);
    s.homeFile('.codex/AGENTS.md', originalAgentsMd);
    s.homeFile('.codex/cc-switch-model-catalog.json', originalCcSwitchCatalog);
    s.homeFile(
      '.codex/hooks.json',
      JSON.stringify(
        {
          hooks: {
            Stop: [
              {
                hooks: [{ type: 'command', command: 'echo user-codex-stop' }],
              },
            ],
          },
        },
        null,
        2,
      ) + '\n',
    );

    const res = s.nbcl(['install', '--host', 'codex'], { PATH: isolatedBin });
    expect(res.code).toBe(0);
    // Must explicitly guide user to run /hooks trust approval
    expect(res.stdout).toContain('/hooks');

    const shimPath = join(s.home, 'bin', 'nbcl-hook.mjs');
    expect(existsSync(shimPath)).toBe(true);

    const hooksJson = JSON.parse(readFileSync(join(s.homeDir, '.codex', 'hooks.json'), 'utf8'));
    // Preserves existing user Stop hook
    expect(hooksJson.hooks.Stop[0].hooks[0]).toEqual({ type: 'command', command: 'echo user-codex-stop' });

    const contextEvents = new Set(['SessionStart', 'SubagentStart', 'UserPromptSubmit']);
    for (const ev of CODEX_EXPECTED_EVENTS) {
      const groups = hooksJson.hooks[ev];
      expect(Array.isArray(groups), `Missing Codex event ${ev}`).toBe(true);
      const nbclGroup = groups.find((g: any) =>
        g.hooks?.some((h: any) => typeof h.command === 'string' && h.command.includes('nbcl-hook.mjs')),
      );
      expect(nbclGroup, `Missing NBCL hook in Codex ${ev}`).toBeDefined();
      for (const k of Object.keys(nbclGroup)) {
        expect(['matcher', 'hooks']).toContain(k);
      }
      const handler = nbclGroup.hooks[0];
      expect(handler.type).toBe('command');
      expect(handler.command).toContain('nbcl-hook.mjs');
      expect(handler.command).toContain(`--host codex --event ${ev}`);
      expect(handler.commandWindows).toContain('nbcl-hook.mjs');
      expect(handler.commandWindows).toContain(`--host codex --event ${ev}`);
      if (contextEvents.has(ev)) {
        expect(handler.additionalContextLimit).toBeGreaterThanOrEqual(6000);
        expect(Object.keys(handler).sort()).toEqual(['additionalContextLimit', 'command', 'commandWindows', 'type']);
      } else {
        expect(Object.keys(handler).sort()).toEqual(['command', 'commandWindows', 'type']);
      }
    }

    const preToolGroup = hooksJson.hooks.PreToolUse.find((g: any) =>
      g.hooks?.some((h: any) => typeof h.command === 'string' && h.command.includes('nbcl-hook.mjs')),
    );
    expect(preToolGroup.matcher).toContain('Bash');
    expect(preToolGroup.matcher).toContain('apply_patch');

    // Profile V2 file $CODEX_HOME/nbcl.config.toml + external model_catalog_json
    const profilePath = join(s.homeDir, '.codex', 'nbcl.config.toml');
    const catalogPath = join(s.homeDir, '.codex', 'nbcl-model-catalog.json');
    expect(existsSync(profilePath)).toBe(true);
    expect(existsSync(catalogPath)).toBe(true);

    const profileToml = readFileSync(profilePath, 'utf8');
    expect(profileToml).toContain('model_catalog_json');
    expect(profileToml).toContain('developer_instructions');
    expect(profileToml).not.toContain('model_instructions_file');
    expect(profileToml).not.toContain('[profiles.');
    expect(profileToml).not.toContain('web_search');

    const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
    expect(Array.isArray(catalog.models)).toBe(true);
    expect(catalog.models.length).toBeGreaterThan(0);
    expect(catalog.models.every((m: any) => m.apply_patch_tool_type === 'function')).toBe(true);

    // Strictly untouched CC Switch / Codex owned files
    expect(readFileSync(join(s.homeDir, '.codex', 'config.toml'), 'utf8')).toBe(originalConfigToml);
    expect(readFileSync(join(s.homeDir, '.codex', 'AGENTS.md'), 'utf8')).toBe(originalAgentsMd);
    expect(readFileSync(join(s.homeDir, '.codex', 'cc-switch-model-catalog.json'), 'utf8')).toBe(
      originalCcSwitchCatalog,
    );
  });

  it('falls back to process.execPath when node is not on PATH, and supports --node-path override', () => {
    const s = sandbox();
    s.homeFile('.claude/settings.json', '{}\n');

    const fallbackRes = s.nbcl(['install', '--host', 'claude'], { PATH: '' });
    expect(fallbackRes.code).toBe(0);
    const settings1 = JSON.parse(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8'));
    expect(settings1.hooks.SessionStart[0].hooks[0].command).toBe(process.execPath);

    const customNode = 'C:\\Custom Node\\node.exe';
    const overrideRes = s.nbcl(['install', '--host', 'claude', '--node-path', customNode], { PATH: '' });
    expect(overrideRes.code).toBe(0);
    const settings2 = JSON.parse(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8'));
    expect(settings2.hooks.SessionStart[0].hooks[0].command).toBe(customNode);

    // Spaced --node-path on Codex must use PowerShell call operator `& "..."` in commandWindows
    s.homeFile('.codex/hooks.json', '{}\n');
    const codexSpacedRes = s.nbcl(['install', '--host', 'codex', '--node-path', customNode], { PATH: '' });
    expect(codexSpacedRes.code).toBe(0);
    const codexHooks = JSON.parse(readFileSync(join(s.homeDir, '.codex', 'hooks.json'), 'utf8'));
    const codexHandler = codexHooks.hooks.SessionStart[0].hooks[0];
    expect(codexHandler.commandWindows.startsWith(`& "${customNode}" `)).toBe(true);
    expect(codexHandler.command).toContain(`'C:/Custom Node/node.exe'`);

    // Forbidden .cmd/.bat shim in --node-path must be rejected with exit code 2
    const badShimRes = s.nbcl(['install', '--host', 'claude', '--node-path', 'C:\\tools\\node.cmd'], { PATH: '' });
    expect(badShimRes.code).toBe(2);
    expect(badShimRes.stderr).toMatch(/\.cmd|\.bat/i);
  });

  it('is strictly idempotent on repeated install and preserves first-write byte-exact backups', () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    // Distinctive formatting/CRLF to verify byte-exact backup preservation
    const originalClaudeBytes = '{\r\n  "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:15721" },\r\n  "permissions": { "allow": ["Read"] }\r\n}\r\n';
    const originalCodexBytes = '{\r\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "echo keep" }] }] }\r\n}\r\n';
    s.homeFile('.claude/settings.json', originalClaudeBytes);
    s.homeFile('.codex/hooks.json', originalCodexBytes);

    const r1 = s.nbcl(['install'], { PATH: isolatedBin });
    expect(r1.code).toBe(0);

    const claudeBackupPath = join(s.home, 'backups', 'claude-settings.json');
    const codexBackupPath = join(s.home, 'backups', 'codex-hooks.json');
    expect(existsSync(claudeBackupPath)).toBe(true);
    expect(existsSync(codexBackupPath)).toBe(true);
    expect(readFileSync(claudeBackupPath, 'utf8')).toBe(originalClaudeBytes);
    expect(readFileSync(codexBackupPath, 'utf8')).toBe(originalCodexBytes);

    const afterFirstClaude = readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8');
    const afterFirstCodex = readFileSync(join(s.homeDir, '.codex', 'hooks.json'), 'utf8');

    // Second install must be a complete no-op with zero duplicate entries
    const r2 = s.nbcl(['install'], { PATH: isolatedBin });
    expect(r2.code).toBe(0);
    expect(r2.stdout).toMatch(/claude\s*\|\s*unchanged/i);
    expect(r2.stdout).toMatch(/codex\s*\|\s*unchanged/i);
    expect(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8')).toBe(afterFirstClaude);
    expect(readFileSync(join(s.homeDir, '.codex', 'hooks.json'), 'utf8')).toBe(afterFirstCodex);

    // Third install with changed --node-path updates configs in place WITHOUT duplicating entries and WITHOUT overwriting first-write backup
    const r3 = s.nbcl(['install', '--node-path', 'C:\\Alt\\node.exe'], { PATH: isolatedBin });
    expect(r3.code).toBe(0);
    const updatedClaude = JSON.parse(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8'));
    expect(updatedClaude.hooks.SessionStart.length).toBe(1);
    expect(updatedClaude.hooks.SessionStart[0].hooks[0].command).toBe('C:\\Alt\\node.exe');
    expect(readFileSync(claudeBackupPath, 'utf8')).toBe(originalClaudeBytes);
  });

  it('aborts safely with non-zero exit code on corrupted host JSON, leaving original bytes untouched and no .tmp files', () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    const corruptClaude = '{ "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:15721" }, BROKEN_JSON';
    s.homeFile('.claude/settings.json', corruptClaude);

    const res = s.nbcl(['install', '--host', 'claude'], { PATH: isolatedBin });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/invalid JSON|abort/i);
    // Original file bytes remain 100% untouched
    expect(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8')).toBe(corruptClaude);
    // No .tmp files left in .claude/, no backup written, no shim deployed
    const claudeFiles = readdirSync(join(s.homeDir, '.claude'));
    expect(claudeFiles.filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(existsSync(join(s.home, 'backups', 'claude-settings.json'))).toBe(false);
    expect(existsSync(join(s.home, 'bin', 'nbcl-hook.mjs'))).toBe(false);

    // Same safety guarantee for corrupted Codex hooks.json
    const s2 = sandbox();
    const corruptCodex = '{ "hooks": [not-valid';
    s2.homeFile('.codex/hooks.json', corruptCodex);
    const res2 = s2.nbcl(['install', '--host', 'codex'], { PATH: isolatedBin });
    expect(res2.code).not.toBe(0);
    expect(readFileSync(join(s2.homeDir, '.codex', 'hooks.json'), 'utf8')).toBe(corruptCodex);
    expect(readdirSync(join(s2.homeDir, '.codex')).filter((f) => f.endsWith('.tmp'))).toEqual([]);

    // Non-object "hooks" field (e.g. array) must also abort safely without overwriting
    const s3 = sandbox();
    const badHooksShape = JSON.stringify({ hooks: ['unexpected-array'] });
    s3.homeFile('.claude/settings.json', badHooksShape);
    const res3 = s3.nbcl(['install', '--host', 'claude'], { PATH: isolatedBin });
    expect(res3.code).not.toBe(0);
    expect(readFileSync(join(s3.homeDir, '.claude', 'settings.json'), 'utf8')).toBe(badHooksShape);
  });

  it('supports --dry-run with exact change preview and zero file writes', () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    const originalClaude = JSON.stringify({ permissions: { allow: ['Read'] } }, null, 2) + '\n';
    s.homeFile('.claude/settings.json', originalClaude);
    s.homeFile('.codex/config.toml', 'model = "gpt-5"\n');

    const res = s.nbcl(['install', '--dry-run'], { PATH: isolatedBin });
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/dry-run/i);
    expect(res.stdout).toContain('nbcl-hook.mjs');
    expect(res.stdout).toContain('settings.json');
    expect(res.stdout).toContain('hooks.json');
    expect(res.stdout).toContain('nbcl.config.toml');
    expect(res.stdout).toContain('/hooks');
    // Dry-run previews must preserve multiline JSON/TOML newlines (never flatten newlines to "?")
    expect(res.stdout).toContain('{\n  "hooks": {');
    expect(res.stdout).not.toContain('{?  "hooks":');

    // Zero filesystem writes anywhere
    expect(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8')).toBe(originalClaude);
    expect(existsSync(join(s.home, 'bin', 'nbcl-hook.mjs'))).toBe(false);
    expect(existsSync(join(s.home, 'backups'))).toBe(false);
    expect(existsSync(join(s.homeDir, '.codex', 'hooks.json'))).toBe(false);
    expect(existsSync(join(s.homeDir, '.codex', 'nbcl.config.toml'))).toBe(false);
    expect(existsSync(join(s.homeDir, '.codex', 'nbcl-model-catalog.json'))).toBe(false);
  });
});

describe('nbcl uninstall (Seam 1: CLI subprocess)', () => {
  it('surgically removes NBCL hooks while preserving user hooks, CC Switch fields, and ~/.nbcl/capabilities.local.yaml', () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    s.homeFile(
      '.claude/settings.json',
      JSON.stringify(
        {
          env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721' },
          permissions: { allow: ['Read'] },
          hooks: {
            SessionStart: [
              { hooks: [{ type: 'command', command: 'echo', args: ['user-claude-hook'] }] },
            ],
            Notification: [
              { hooks: [{ type: 'command', command: 'echo', args: ['user-notify'] }] },
            ],
          },
        },
        null,
        2,
      ) + '\n',
    );
    s.homeFile(
      '.codex/hooks.json',
      JSON.stringify(
        {
          hooks: {
            Stop: [{ hooks: [{ type: 'command', command: 'echo user-codex-stop' }] }],
          },
        },
        null,
        2,
      ) + '\n',
    );
    const localCaps = 'entries:\n  - provider: deepseek\n    endpoint: deepseek-official\n    model_id: deepseek-v4-pro\n    capabilities:\n      thinking:\n        status: supported\n';
    s.userFile('capabilities.local.yaml', localCaps);

    expect(s.nbcl(['install'], { PATH: isolatedBin }).code).toBe(0);

    // Uninstall --host claude first: Codex hooks and shared shim must stay intact
    const partialRes = s.nbcl(['uninstall', '--host', 'claude'], { PATH: isolatedBin });
    expect(partialRes.code).toBe(0);
    expect(existsSync(join(s.home, 'bin', 'nbcl-hook.mjs'))).toBe(true);
    expect(existsSync(join(s.homeDir, '.codex', 'nbcl.config.toml'))).toBe(true);

    // Full uninstall removes remaining Codex hooks, Codex Profile V2/catalog, and shim
    const fullRes = s.nbcl(['uninstall'], { PATH: isolatedBin });
    expect(fullRes.code).toBe(0);

    const claudeAfter = JSON.parse(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8'));
    expect(claudeAfter.env).toEqual({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721' });
    expect(claudeAfter.permissions).toEqual({ allow: ['Read'] });
    expect(claudeAfter.hooks.SessionStart).toEqual([
      { hooks: [{ type: 'command', command: 'echo', args: ['user-claude-hook'] }] },
    ]);
    expect(claudeAfter.hooks.Notification).toEqual([
      { hooks: [{ type: 'command', command: 'echo', args: ['user-notify'] }] },
    ]);
    // All NBCL-only events cleanly removed
    expect(claudeAfter.hooks.PreToolUse).toBeUndefined();
    expect(claudeAfter.hooks.PostModelSwitch).toBeUndefined();
    expect(claudeAfter.hooks.Stop).toBeUndefined();

    const codexAfter = JSON.parse(readFileSync(join(s.homeDir, '.codex', 'hooks.json'), 'utf8'));
    expect(codexAfter.hooks.Stop).toEqual([{ hooks: [{ type: 'command', command: 'echo user-codex-stop' }] }]);
    expect(codexAfter.hooks.SessionStart).toBeUndefined();
    expect(codexAfter.hooks.PreToolUse).toBeUndefined();

    expect(existsSync(join(s.homeDir, '.codex', 'nbcl.config.toml'))).toBe(false);
    expect(existsSync(join(s.homeDir, '.codex', 'nbcl-model-catalog.json'))).toBe(false);
    expect(existsSync(join(s.home, 'bin', 'nbcl-hook.mjs'))).toBe(false);

    // capabilities.local.yaml preserved by default
    expect(readFileSync(join(s.home, 'capabilities.local.yaml'), 'utf8')).toBe(localCaps);
  });

  it('supports --restore-backup for byte-exact restoration and --purge for complete ~/.nbcl cleanup', () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    const originalClaude = '{\r\n  "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:15721" }\r\n}\r\n';
    const originalCodex = '{\r\n  "hooks": {}\r\n}\r\n';
    s.homeFile('.claude/settings.json', originalClaude);
    s.homeFile('.codex/hooks.json', originalCodex);
    s.userFile('capabilities.local.yaml', 'entries: []\n');

    expect(s.nbcl(['install'], { PATH: isolatedBin }).code).toBe(0);

    // Simulate post-install corruption in settings.json; --restore-backup should still cleanly restore original bytes
    writeFileSync(join(s.homeDir, '.claude', 'settings.json'), '{CORRUPTED_LATER', 'utf8');

    const restoreRes = s.nbcl(['uninstall', '--restore-backup'], { PATH: isolatedBin });
    expect(restoreRes.code).toBe(0);
    expect(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8')).toBe(originalClaude);
    expect(readFileSync(join(s.homeDir, '.codex', 'hooks.json'), 'utf8')).toBe(originalCodex);
    expect(existsSync(join(s.homeDir, '.codex', 'nbcl.config.toml'))).toBe(false);
    expect(existsSync(join(s.home, 'capabilities.local.yaml'))).toBe(true);

    // Re-install then verify --purge refuses single-host uninstall while the other host still has NBCL hooks
    expect(s.nbcl(['install'], { PATH: isolatedBin }).code).toBe(0);
    const blockedPurge = s.nbcl(['uninstall', '--host', 'claude', '--purge'], { PATH: isolatedBin });
    expect(blockedPurge.code).toBe(2);
    expect(existsSync(s.home)).toBe(true);

    // Full --purge removes ~/.nbcl completely
    const purgeRes = s.nbcl(['uninstall', '--purge'], { PATH: isolatedBin });
    expect(purgeRes.code).toBe(0);
    expect(existsSync(s.home)).toBe(false);
  });

  it('supports --dry-run on uninstall (including --purge) with zero side effects', () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    s.homeFile('.claude/settings.json', '{}\n');
    s.homeFile('.codex/hooks.json', '{}\n');
    s.userFile('capabilities.local.yaml', 'entries: []\n');

    expect(s.nbcl(['install'], { PATH: isolatedBin }).code).toBe(0);
    const beforeClaude = readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8');
    const beforeCodex = readFileSync(join(s.homeDir, '.codex', 'hooks.json'), 'utf8');

    const dryRes = s.nbcl(['uninstall', '--purge', '--dry-run'], { PATH: isolatedBin });
    expect(dryRes.code).toBe(0);
    expect(dryRes.stdout).toMatch(/dry-run/i);

    expect(readFileSync(join(s.homeDir, '.claude', 'settings.json'), 'utf8')).toBe(beforeClaude);
    expect(readFileSync(join(s.homeDir, '.codex', 'hooks.json'), 'utf8')).toBe(beforeCodex);
    expect(existsSync(join(s.home, 'bin', 'nbcl-hook.mjs'))).toBe(true);
    expect(existsSync(join(s.home, 'capabilities.local.yaml'))).toBe(true);
    expect(existsSync(join(s.homeDir, '.codex', 'nbcl.config.toml'))).toBe(true);
  });
});

async function startMockCcSwitchServer(): Promise<{ port: number; server: http.Server }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          running: true,
          active_targets: [
            { app_type: 'claude', provider_name: 'DeepSeek', provider_id: 'deepseek-official' },
            { app_type: 'codex', provider_name: 'OpenCode Go', provider_id: 'opencode-go' },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  mockServers.push(server);
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { port, server };
}

async function getUnusedPort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

describe('nbcl doctor (Seam 1: CLI subprocess + Mock :15721)', () => {
  it('exits 0 (even with --strict) on a healthy dual-host setup and bypasses HTTP_PROXY for :15721', async () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    s.homeFile('.claude/settings.json', '{}\n');
    s.homeFile('.codex/hooks.json', '{}\n');
    expect(s.nbcl(['install'], { PATH: isolatedBin }).code).toBe(0);

    const { port } = await startMockCcSwitchServer();
    const env = {
      PATH: isolatedBin,
      NBCL_CC_SWITCH_PORT: String(port),
      // Poisoned proxy settings: direct node:http loopback probe must ignore these
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'http://127.0.0.1:1',
    };

    const strictText = await s.nbclAsync(['doctor', '--strict'], env);
    expect(strictText.code).toBe(0);
    expect(strictText.stdout).toContain('/hooks');
    expect(strictText.stdout).not.toContain('\u001b');

    const jsonRes = await s.nbclAsync(['doctor', '--strict', '--json'], env);
    expect(jsonRes.code).toBe(0);
    const rep = JSON.parse(jsonRes.stdout);
    expect(rep.summary.errors).toBe(0);
    expect(rep.summary.warnings).toBe(0);
    const byId = new Map<string, any>(rep.checks.map((c: any) => [c.id, c]));
    expect(byId.get('node-version')?.status).toBe('ok');
    expect(byId.get('shim-integrity')?.status).toBe('ok');
    expect(byId.get('claude-hooks')?.status).toBe('ok');
    expect(byId.get('codex-hooks')?.status).toBe('ok');
    expect(byId.get('codex-hooks-trust')?.detail).toContain('/hooks');
    expect(byId.get('cc-switch-status')?.status).toBe('ok');
    expect(byId.get('profiles-schema')?.status).toBe('ok');
  });

  it('exits 0 by default and exits 3 with --strict when only warnings exist', async () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    s.homeFile('.claude/settings.json', '{}\n');
    expect(s.nbcl(['install', '--host', 'claude'], { PATH: isolatedBin }).code).toBe(0);

    const deadPort = await getUnusedPort();
    const env = {
      PATH: isolatedBin,
      NBCL_CC_SWITCH_PORT: String(deadPort),
    };

    const normalRes = await s.nbclAsync(['doctor', '--json'], env);
    expect(normalRes.code).toBe(0);
    const normalRep = JSON.parse(normalRes.stdout);
    expect(normalRep.summary.errors).toBe(0);
    expect(normalRep.summary.warnings).toBeGreaterThan(0);

    const strictRes = await s.nbclAsync(['doctor', '--strict', '--json'], env);
    expect(strictRes.code).toBe(3);
    const strictRep = JSON.parse(strictRes.stdout);
    expect(strictRep.strict).toBe(true);
    expect(strictRep.summary.warnings).toBeGreaterThan(0);
  });

  it('exits 3 on errors (corrupted shim, invalid Profile/Rule schema, or corrupted host JSON)', async () => {
    const isolatedBin = makeIsolatedBinDir(sandbox().root, ['node']);

    // Case 1: Shim corrupted while hooks are registered
    const s1 = sandbox();
    s1.homeFile('.claude/settings.json', '{}\n');
    expect(s1.nbcl(['install', '--host', 'claude'], { PATH: isolatedBin }).code).toBe(0);
    writeFileSync(join(s1.home, 'bin', 'nbcl-hook.mjs'), '', 'utf8');
    const r1 = await s1.nbclAsync(['doctor', '--json'], { PATH: isolatedBin });
    expect(r1.code).toBe(3);
    const rep1 = JSON.parse(r1.stdout);
    expect(rep1.checks.find((c: any) => c.id === 'shim-integrity')?.status).toBe('error');

    // Case 2: Invalid Profile/Rule YAML schema
    const s2 = sandbox();
    s2.homeFile('.claude/settings.json', '{}\n');
    expect(s2.nbcl(['install', '--host', 'claude'], { PATH: isolatedBin }).code).toBe(0);
    s2.projectFile('models/bad.yaml', 'id: bad\nfamily: deepseek\nunknown_bad_key: true\n');
    const r2 = await s2.nbclAsync(['doctor', '--json'], { PATH: isolatedBin });
    expect(r2.code).toBe(3);
    const rep2 = JSON.parse(r2.stdout);
    expect(rep2.checks.find((c: any) => c.id === 'profiles-schema')?.status).toBe('error');

    // Case 3: Corrupted ~/.claude/settings.json & unreadable directory at shimPath -> exit 3 (never crash with exit 1)
    const s3 = sandbox();
    s3.homeFile('.claude/settings.json', '{ broken json');
    mkdirSync(join(s3.home, 'bin', 'nbcl-hook.mjs'), { recursive: true });
    const r3 = await s3.nbclAsync(['doctor', '--json'], { PATH: isolatedBin });
    expect(r3.code).toBe(3);
    const rep3 = JSON.parse(r3.stdout);
    expect(rep3.checks.find((c: any) => c.id === 'claude-hooks')?.status).toBe('error');
    expect(rep3.checks.find((c: any) => c.id === 'shim-integrity')?.status).toBe('error');
  });

  it('strictly enforces zero-secret redaction in doctor text/JSON output and rejects --show-secrets', async () => {
    const s = sandbox();
    const isolatedBin = makeIsolatedBinDir(s.root, ['node']);
    s.homeFile('.claude/settings.json', '{}\n');
    expect(s.nbcl(['install', '--host', 'claude'], { PATH: isolatedBin }).code).toBe(0);

    const secretKey = 'sk-super-secret-doctor-key-999999';
    const secretCodex = 'sk-codex-secret-555555';
    const secretPass = 'mySecretPass42';
    const secretQuery = 'tok-query-secret-88888';
    const env = {
      PATH: isolatedBin,
      ANTHROPIC_API_KEY: secretKey,
      OPENAI_API_KEY: 'sk-openai-secret-777777',
      CODEX_API_KEY: secretCodex,
      ANTHROPIC_BASE_URL: `https://alice:${secretPass}@relay.example.com/v1?api_key=${secretQuery}`,
    };

    const textRes = await s.nbclAsync(['doctor'], env);
    expect(textRes.stdout).not.toContain(secretKey);
    expect(textRes.stdout).not.toContain('sk-openai-secret-777777');
    expect(textRes.stdout).not.toContain(secretCodex);
    expect(textRes.stdout).not.toContain(secretPass);
    expect(textRes.stdout).not.toContain(secretQuery);
    expect(textRes.stdout).toContain('[SET, redacted]');

    const jsonRes = await s.nbclAsync(['doctor', '--json'], env);
    expect(jsonRes.stdout).not.toContain(secretKey);
    expect(jsonRes.stdout).not.toContain('sk-openai-secret-777777');
    expect(jsonRes.stdout).not.toContain(secretCodex);
    expect(jsonRes.stdout).not.toContain(secretPass);
    expect(jsonRes.stdout).not.toContain(secretQuery);
    const rep = JSON.parse(jsonRes.stdout);
    expect(rep.env.ANTHROPIC_API_KEY).toBe('[SET, redacted]');
    expect(rep.env.OPENAI_API_KEY).toBe('[SET, redacted]');
    expect(rep.env.CODEX_API_KEY).toBe('[SET, redacted]');

    // No --show-secrets escape hatch
    expect(s.nbcl(['doctor', '--show-secrets'], env).code).toBe(2);
  });
});
