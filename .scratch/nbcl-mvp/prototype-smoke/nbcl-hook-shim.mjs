// PROTOTYPE - THROWAWAY (Ticket 11 Smoke Test: Fixed Shim Hook Runner)
// Simulates ~/.nbcl/bin/nbcl-hook.mjs invoked via Windows Exec Form / commandWindows.

import http from 'node:http';

const args = process.argv.slice(2);
const getArg = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

const host = getArg('--host') || 'claude';
const event = getArg('--event') || 'SessionStart';

// Helper: treat empty string tombstone "" as unset
const envVal = (k) => {
  const v = process.env[k];
  return v && v.trim() !== '' ? v.trim() : undefined;
};

// Decode CC Switch aggregation prefixes:
// ccs-claude-<key>--<model>[1m]  or  ccs-<key>/<model>
function decodeModelId(rawModel) {
  if (!rawModel) return { raw: undefined, canonical: undefined, viaAggregation: false };
  const m1 = rawModel.match(/^ccs-[a-z0-9_-]+--(.+?)(?:\[[^\]]+\])?$/i);
  if (m1) return { raw: rawModel, canonical: m1[1], viaAggregation: true };
  const m2 = rawModel.match(/^ccs-[a-z0-9_-]+\/(.+)$/i);
  if (m2) return { raw: rawModel, canonical: m2[1], viaAggregation: true };
  return { raw: rawModel, canonical: rawModel, viaAggregation: false };
}

function probeCcSwitchStatus(port = 15721, timeoutMs = 150) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/status`, { timeout: timeoutMs }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ reachable: res.statusCode === 200 }));
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ reachable: false, reason: 'timeout' });
    });
    req.on('error', (e) => resolve({ reachable: false, reason: e.code || 'error' }));
  });
}

function isNativeOfficial(hostName, canonicalModel, baseUrl) {
  const isOfficialUrl =
    !baseUrl ||
    baseUrl.includes('api.anthropic.com') ||
    baseUrl.includes('api.openai.com');
  if (!isOfficialUrl) return false;
  if (!canonicalModel) return true;
  if (hostName === 'claude') return /^claude-/i.test(canonicalModel);
  if (hostName === 'codex') return /^(gpt-|o1|o3|o4|codex-)/i.test(canonicalModel);
  return false;
}

async function main() {
  if (envVal('NBCL_DISABLED') === '1') {
    process.stdout.write('{}');
    return;
  }

  let rawStdin = '';
  for await (const chunk of process.stdin) rawStdin += chunk;

  let payload;
  try {
    payload = rawStdin.trim() ? JSON.parse(rawStdin) : {};
  } catch {
    // Fail-Open: never block host on malformed stdin
    process.stdout.write('{}');
    return;
  }

  // Tier 1: stdin.model (with CC Switch aggregation decoding)
  const decoded = decodeModelId(payload.model || envVal('ANTHROPIC_MODEL'));
  // Tier 2: fast non-blocking localhost probe only if needed
  const baseUrl = host === 'claude' ? envVal('ANTHROPIC_BASE_URL') : envVal('OPENAI_BASE_URL');
  let ccSwitchChecked = false;
  if (!decoded.canonical && !baseUrl) {
    await probeCcSwitchStatus(15721, 150);
    ccSwitchChecked = true;
  }

  // Auto-Bypass for native official models
  if (isNativeOfficial(host, decoded.canonical, baseUrl)) {
    process.stdout.write('{}');
    return;
  }

  const profile = /deepseek/i.test(decoded.canonical || '')
    ? 'deepseek'
    : 'generic-external';

  if (event === 'PreToolUse') {
    // Codex PreToolUse MUST NOT emit continue, suppressOutput, stopReason, or permissionDecision: "ask"
    if (host === 'codex') {
      process.stdout.write(JSON.stringify({}));
      return;
    }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse' } }));
    return;
  }

  const addendum = `[NBCL profile=${profile} host=${host} agg=${decoded.viaAggregation} probe=${ccSwitchChecked}] Verify changes with tests before completion; never fabricate command output.`;
  const out = {
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: addendum,
    },
  };
  process.stdout.write(JSON.stringify(out));
}

main().catch(() => {
  // Global Fail-Open
  process.stdout.write('{}');
  process.exit(0);
});
