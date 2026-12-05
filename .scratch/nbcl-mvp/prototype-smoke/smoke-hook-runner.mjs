// PROTOTYPE - THROWAWAY (Ticket 11 Smoke Test: Driver for Windows Shim Hook Runner)
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shimPath = path.join(__dirname, 'nbcl-hook-shim.mjs');

function runCase({ name, host, event, stdin, env = {}, assert }) {
  const t0 = performance.now();
  const res = spawnSync(process.execPath, [shimPath, '--host', host, '--event', event], {
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, ANTHROPIC_BASE_URL: '', ANTHROPIC_MODEL: '', OPENAI_BASE_URL: '', NBCL_DISABLED: '', ...env },
  });
  const ms = Math.round(performance.now() - t0);
  const ok = res.status === 0 && assert(res.stdout, res.stderr);
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name} (${ms}ms, exit=${res.status}) -> ${res.stdout}`);
  if (!ok && res.stderr) console.log('  stderr:', res.stderr);
}

// 1. Claude Code + CC Switch Direct Mode (with empty string tombstone on ANTHROPIC_MODEL)
runCase({
  name: 'Claude SessionStart (CC Switch Direct + empty tombstone)',
  host: 'claude',
  event: 'SessionStart',
  stdin: JSON.stringify({ model: 'deepseek-v4-pro' }),
  env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_MODEL: '' },
  assert: (out) => {
    const j = JSON.parse(out);
    return j.hookSpecificOutput?.additionalContext?.includes('profile=deepseek');
  },
});

// 2. Claude Code Native Official -> Auto-Bypass
runCase({
  name: 'Claude SessionStart (Native Anthropic Auto-Bypass)',
  host: 'claude',
  event: 'SessionStart',
  stdin: JSON.stringify({ model: 'claude-sonnet-4-6' }),
  env: { ANTHROPIC_BASE_URL: '' },
  assert: (out) => out.trim() === '{}',
});

// 3. Codex CLI + CC Switch Aggregation prefix decoding
runCase({
  name: 'Codex SessionStart (CC Switch Aggregation ccs-codex-deepseek/...)',
  host: 'codex',
  event: 'SessionStart',
  stdin: JSON.stringify({ model: 'ccs-codex-deepseek/deepseek-v4-pro' }),
  env: { OPENAI_BASE_URL: 'http://127.0.0.1:15721/v1' },
  assert: (out) => {
    const j = JSON.parse(out);
    return (
      j.hookSpecificOutput?.additionalContext?.includes('profile=deepseek') &&
      j.hookSpecificOutput?.additionalContext?.includes('agg=true') &&
      !('continue' in j) &&
      !('suppressOutput' in j)
    );
  },
});

// 4. Codex CLI PreToolUse output contract (no forbidden keys)
runCase({
  name: 'Codex PreToolUse (Strict contract: no continue/suppressOutput/ask)',
  host: 'codex',
  event: 'PreToolUse',
  stdin: JSON.stringify({ model: 'ccs-codex-deepseek/deepseek-v4-pro', tool_name: 'apply_patch' }),
  assert: (out) => {
    const j = JSON.parse(out);
    return !('continue' in j) && !('suppressOutput' in j) && !('stopReason' in j) && !out.includes('"ask"');
  },
});

// 5. Unknown signal -> fast :15721 probe fail-fast + Auto-Bypass
runCase({
  name: 'Unknown Signal (:15721 ECONNREFUSED fast fallback + Auto-Bypass)',
  host: 'claude',
  event: 'SessionStart',
  stdin: JSON.stringify({}),
  assert: (out) => out.trim() === '{}',
});

// 6. Fail-Open on malformed JSON stdin
runCase({
  name: 'Fail-Open (Malformed stdin JSON -> exit 0)',
  host: 'claude',
  event: 'SessionStart',
  stdin: '{not-valid-json',
  assert: (out) => out.trim() === '{}',
});
