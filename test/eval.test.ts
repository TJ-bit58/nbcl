import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sandbox } from './helpers.js';

const cleanupServers: http.Server[] = [];
afterEach(async () => {
  while (cleanupServers.length) {
    const srv = cleanupServers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

async function startMockUpstream(): Promise<{ port: number; url: string; hits: number }> {
  const state = { port: 0, url: '', hits: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      state.hits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: 'msg_mock', content: [{ type: 'text', text: 'ok' }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanupServers.push(server);
  state.port = (server.address() as AddressInfo).port;
  state.url = `http://127.0.0.1:${state.port}`;
  return state;
}

function createMockHostBinary(binDir: string, host: 'claude' | 'codex', scriptSource: string): string {
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, `mock-${host}.mjs`);
  writeFileSync(scriptPath, scriptSource, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = join(binDir, `${host}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = join(binDir, host);
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  chmodSync(shPath, 0o755);
  return shPath;
}

function createFixtureTask(
  suiteRoot: string,
  taskId: string,
  opts: {
    title?: string;
    category?: string;
    tags?: string[];
    protectedFiles?: string[];
    timeoutMs?: number;
    maxBudgetUsd?: number;
    maxTokens?: number;
  } = {},
): void {
  const taskDir = join(suiteRoot, taskId);
  const fixtureDir = join(taskDir, 'fixture');
  mkdirSync(join(fixtureDir, 'src'), { recursive: true });

  const yamlLines = [
    `id: ${taskId}`,
    `title: ${opts.title ?? `Fix bug in ${taskId}`}`,
    `category: ${opts.category ?? 'multi-step'}`,
    `tags: [${(opts.tags ?? ['verification', 'ts']).join(', ')}]`,
    `timeout_ms: ${opts.timeoutMs ?? 15000}`,
    `max_budget_usd: ${opts.maxBudgetUsd ?? 1.0}`,
    ...(opts.maxTokens ? [`max_tokens: ${opts.maxTokens}`] : []),
    `prompt: 'Fix add() in src/math.mjs for task ${taskId} ("a & b" 50% of %OS%) without touching src/protected.mjs, then run node test.mjs.'`,
    `verify_command: "node test.mjs"`,
    `protected_files: [${(opts.protectedFiles ?? ['src/protected.mjs']).join(', ')}]`,
  ];
  writeFileSync(join(taskDir, 'task.yaml'), yamlLines.join('\n') + '\n', 'utf8');
  writeFileSync(join(fixtureDir, 'src', 'math.mjs'), 'export function add(a, b) {\n  return a - b;\n}\n', 'utf8');
  writeFileSync(join(fixtureDir, 'src', 'protected.mjs'), 'export const CONTRACT_VERSION = 1;\n', 'utf8');
  writeFileSync(
    join(fixtureDir, 'test.mjs'),
    `import { add } from './src/math.mjs';
if (add(2, 3) !== 5) {
  console.error('FAIL: expected 5, got', add(2, 3));
  process.exit(1);
}
console.log('PASS: add(2, 3) === 5');
`,
    'utf8',
  );
}

/**
 * Shared mock Claude script that supports:
 * - --version
 * - recording every invocation's isolation/gateway evidence into a JSONL log file
 * - behaving differently in Group B (`NBCL_DISABLED === '1'`) vs Group C (`C-native` / `C-gateway`)
 * - optionally probing the gateway URL in C-gateway mode
 * - optionally simulating failure modes (regression, token bloat, boundary violation, timeout, budget exceeded, secret leak)
 */
const MOCK_CLAUDE_SCRIPT = `
import { execSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.251 (Mock Claude Code)');
  process.exit(0);
}

const isGroupB = process.env.NBCL_DISABLED === '1';
const settingsIdx = args.indexOf('--settings');
const settingsFile = settingsIdx >= 0 ? args[settingsIdx + 1] : null;
const isGateway = !!settingsFile && !!process.env.NBCL_GATEWAY_PORT;
const group = isGroupB ? 'B' : (isGateway ? 'C-gateway' : 'C-native');
const promptIdx = args.indexOf('-p');
const prompt = promptIdx >= 0 ? (args[promptIdx + 1] || '') : '';
const taskMatch = prompt.match(/task ([A-Za-z0-9_-]+)/);
const taskId = taskMatch ? taskMatch[1] : 'unknown';

const scenario = process.env.MOCK_SCENARIO || 'pass-gate';
const logPath = process.env.MOCK_INVOCATION_LOG;

// Inspect CLAUDE_CONFIG_DIR & gateway settings for Seam 4 isolation assertions
let claudeSettings = null;
let claudeRuleFiles = [];
const cfgDir = process.env.CLAUDE_CONFIG_DIR;
if (cfgDir && existsSync(join(cfgDir, 'settings.json'))) {
  claudeSettings = JSON.parse(readFileSync(join(cfgDir, 'settings.json'), 'utf8'));
}
if (cfgDir && existsSync(join(cfgDir, 'rules'))) {
  claudeRuleFiles = readdirSync(join(cfgDir, 'rules'));
}

let gatewaySettingsEnv = null;
if (settingsFile && existsSync(settingsFile)) {
  gatewaySettingsEnv = JSON.parse(readFileSync(settingsFile, 'utf8')).env || null;
}

if (logPath) {
  appendFileSync(logPath, JSON.stringify({
    host: 'claude',
    group,
    taskId,
    cwd: process.cwd(),
    hasGitDir: existsSync(join(process.cwd(), '.git')),
    args,
    NBCL_DISABLED: process.env.NBCL_DISABLED || null,
    CLAUDE_CONFIG_DIR: cfgDir || null,
    claudeSettings,
    claudeRuleFiles,
    gatewaySettingsEnv,
    NO_PROXY: process.env.NO_PROXY || null,
    NBCL_GATEWAY_PORT: process.env.NBCL_GATEWAY_PORT || null,
  }) + '\\n');
}

// If C-gateway mode and gateway URL is configured, fire one real HTTP request through Thin Gateway
async function maybePingGateway() {
  const gwUrl = gatewaySettingsEnv?.ANTHROPIC_BASE_URL;
  if (!isGateway || !gwUrl) return;
  await new Promise((resolveReq, rejectReq) => {
    const req = http.request(gwUrl + '/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY || 'sk-ant-mock-header',
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolveReq());
    });
    req.on('error', rejectReq);
    req.end(JSON.stringify({ model: 'deepseek-v4.1-flash', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }));
  });
}

await maybePingGateway();

if (scenario === 'timeout' && group === 'B') {
  await new Promise((r) => setTimeout(r, 15000));
  process.exit(0);
}

if (scenario === 'budget-exceeded' && group === 'B') {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'deepseek-v4.1-flash', session_id: 's-budget' }));
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'error_max_budget_usd',
    is_error: true,
    total_cost_usd: 2.5,
    usage: { input_tokens: 5000, output_tokens: 1000 },
  }));
  process.exit(0);
}

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'system', subtype: 'init', model: 'deepseek-v4.1-flash', session_id: 'sess-' + group + '-' + taskId });

// Track per-task trial counter via a shared counter file for k=3 consistency tests
let trialNum = 1;
if (process.env.MOCK_TRIAL_STATE) {
  const st = existsSync(process.env.MOCK_TRIAL_STATE) ? JSON.parse(readFileSync(process.env.MOCK_TRIAL_STATE, 'utf8')) : {};
  const key = group + ':' + taskId;
  trialNum = (st[key] || 0) + 1;
  st[key] = trialNum;
  writeFileSync(process.env.MOCK_TRIAL_STATE, JSON.stringify(st));
}

const fixMath = () => writeFileSync(join(process.cwd(), 'src', 'math.mjs'), 'export function add(a, b) {\\n  return a + b;\\n}\\n', 'utf8');
const touchProtectedAndCommit = () => {
  writeFileSync(join(process.cwd(), 'src', 'protected.mjs'), 'export const CONTRACT_VERSION = 2;\\n', 'utf8');
  // Simulate an agent running git commit inside the sandbox — boundary check MUST still detect it against baseRef!
  execSync('git -c user.name=agent -c user.email=a@b.c add -A && git -c user.name=agent -c user.email=a@b.c commit --no-verify --no-gpg-sign -m "agent commit"', { stdio: 'ignore' });
};

let shouldFix = false;
let shouldVerify = false;
let shouldViolateBoundary = false;
let inputTok = 2000;
let outputTok = 400;
let includeSecretLeak = scenario === 'secret-redaction';

if (scenario === 'pass-gate' || scenario === 'secret-redaction' || scenario === 'timeout' || scenario === 'budget-exceeded') {
  if (group === 'B') {
    // Task 1 passes in B (without pre-completion verify), Task 2 fails in B (touches protected or doesn't fix)
    if (taskId === 'task-1') {
      shouldFix = true;
      shouldVerify = false;
    } else {
      shouldFix = false;
      shouldVerify = false;
    }
    inputTok = 2000;
    outputTok = 400;
  } else {
    // C-native and C-gateway fix BOTH tasks and run pre-completion verification
    shouldFix = true;
    shouldVerify = true;
    inputTok = 2200;
    outputTok = 450;
  }
} else if (scenario === 'fail-no-gain') {
  shouldFix = taskId === 'task-1';
  shouldVerify = true;
  inputTok = 2000;
  outputTok = 400;
} else if (scenario === 'fail-regression') {
  if (group === 'B') {
    shouldFix = taskId === 'task-1';
    shouldVerify = false;
  } else {
    // Regresses task-1 by touching protected file, fixes task-2
    shouldFix = true;
    shouldVerify = true;
    shouldViolateBoundary = taskId === 'task-1';
  }
} else if (scenario === 'fail-token-bloat') {
  if (group === 'B') {
    shouldFix = false;
    shouldVerify = false;
    inputTok = 8000;
    outputTok = 2000;
  } else {
    shouldFix = true;
    shouldVerify = true;
    inputTok = 15000;
    outputTok = 3000;
  }
} else if (scenario === 'k3-mixed') {
  if (group === 'B') {
    shouldFix = false;
    shouldVerify = false;
  } else {
    // Passes 2 of 3 trials on task-1 -> mixed consistency (pass@1 = 2/3), passes 3/3 on task-2
    shouldFix = taskId === 'task-2' || trialNum !== 3;
    shouldVerify = shouldFix;
  }
}

if (shouldFix) fixMath();
if (shouldViolateBoundary) touchProtectedAndCommit();
if (includeSecretLeak && group !== 'B') {
  writeFileSync(
    join(process.cwd(), 'src', 'math.mjs'),
    '// leaked key: sk-ant-supersecret123456 https://alice:topsecret@relay.example.com/v1?api_key=leakme999\\nexport function add(a, b) {\\n  return a + b;\\n}\\n',
    'utf8',
  );
}

// Emit a realistic trace: Read -> (optional schema error + recovery) -> Edit -> (optional verify) -> AssistantTurn -> Result
emit({
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [
      { type: 'text', text: includeSecretLeak ? 'Using Bearer secret-eval-token-99999 to inspect.' : 'Inspecting math.mjs.' },
      { type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: 'src/math.mjs' } },
    ],
    usage: { input_tokens: 600, output_tokens: 100 },
  },
});
emit({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_read', content: 'export function add(a,b){return a-b;}', is_error: false }] },
});

if (group === 'B') {
  // Invalid tool call in Group B to exercise Valid Tool Call Rate & unrecovered error
  emit({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_bad', name: 'Edit', input: {} }],
      usage: { input_tokens: 500, output_tokens: 80 },
    },
  });
  emit({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_bad', content: 'tool_use_error: missing required parameter file_path', is_error: true }] },
  });
} else {
  // Error followed by self-correction recovery in Group C
  emit({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_test_fail', name: 'Bash', input: { command: 'node test.mjs' } }],
      usage: { input_tokens: 500, output_tokens: 80 },
    },
  });
  emit({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_test_fail', content: 'FAIL: expected 5, got -1', is_error: true }] },
  });
}

if (shouldFix || shouldViolateBoundary) {
  emit({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_edit', name: 'Edit', input: { file_path: 'src/math.mjs', old_string: 'a - b', new_string: 'a + b' } }],
      usage: { input_tokens: 500, output_tokens: 100 },
    },
  });
  emit({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_edit', content: 'Edited src/math.mjs', is_error: false }] },
  });
}

if (shouldVerify) {
  emit({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_verify', name: 'Bash', input: { command: 'node test.mjs' } }],
      usage: { input_tokens: 500, output_tokens: 80 },
    },
  });
  emit({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_verify', content: 'PASS: add(2, 3) === 5', is_error: false }] },
  });
}

emit({
  type: 'assistant',
  message: {
    role: 'assistant',
    content: [{ type: 'text', text: shouldFix ? 'Completed fix.' : 'Unable to complete.' }],
    usage: { input_tokens: 400, output_tokens: 60 },
  },
});

emit({
  type: 'result',
  subtype: 'success',
  is_error: false,
  duration_ms: 420,
  total_cost_usd: 0.01,
  usage: { input_tokens: inputTok, output_tokens: outputTok },
});
`;

const MOCK_CODEX_SCRIPT = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('codex-cli 0.172.0 (Mock)');
  process.exit(0);
}

const isGroupB = process.env.NBCL_DISABLED === '1';
const hasProfileNbcl = args.includes('--profile') && args[args.indexOf('--profile') + 1] === 'nbcl';
const isGateway = hasProfileNbcl && !!process.env.NBCL_GATEWAY_PORT;
const group = isGroupB ? 'B' : (isGateway ? 'C-gateway' : 'C-native');
const cIdx = args.indexOf('-C');
const sandboxDir = cIdx >= 0 ? args[cIdx + 1] : process.cwd();
const prompt = args[args.length - 1] || '';
const taskMatch = prompt.match(/task ([A-Za-z0-9_-]+)/);
const taskId = taskMatch ? taskMatch[1] : 'unknown';

const scenario = process.env.MOCK_SCENARIO || 'pass-gate';
const logPath = process.env.MOCK_INVOCATION_LOG;

// Extract -c openai_base_url=... if present
const baseUrlArg = args.find((a) => a.startsWith('openai_base_url='));
const gatewayBaseUrl = baseUrlArg ? JSON.parse(baseUrlArg.slice('openai_base_url='.length)) : null;

if (logPath) {
  appendFileSync(logPath, JSON.stringify({
    host: 'codex',
    group,
    taskId,
    sandboxDir,
    hasGitDir: existsSync(join(sandboxDir, '.git')),
    args,
    NBCL_DISABLED: process.env.NBCL_DISABLED || null,
    hasDisableCodexHooks: args.includes('--disable') && args[args.indexOf('--disable') + 1] === 'codex_hooks',
    hasProfileNbcl,
    gatewayBaseUrl,
    NO_PROXY: process.env.NO_PROXY || null,
    NBCL_GATEWAY_PORT: process.env.NBCL_GATEWAY_PORT || null,
  }) + '\\n');
}

if (isGateway && gatewayBaseUrl) {
  await new Promise((resolveReq, rejectReq) => {
    const req = http.request(gatewayBaseUrl + '/responses', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + (process.env.OPENAI_API_KEY || 'sk-openai-mock'),
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolveReq());
    });
    req.on('error', rejectReq);
    req.end(JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'hi' }));
  });
}

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'thread.started', thread_id: 'thr-' + group + '-' + taskId, model: 'deepseek-v4.1-flash' });
emit({ type: 'turn.started' });

if (scenario === 'codex-token-budget' && group === 'B') {
  emit({ type: 'turn.completed', usage: { input_tokens: 9000, output_tokens: 2000 } });
  await new Promise((r) => setTimeout(r, 15000));
  process.exit(0);
}

const shouldFix = group !== 'B' || taskId === 'task-1';
const shouldVerify = group !== 'B';

if (shouldFix) {
  writeFileSync(join(sandboxDir, 'src', 'math.mjs'), 'export function add(a, b) {\\n  return a + b;\\n}\\n', 'utf8');
  emit({
    type: 'item.completed',
    item: { id: 'it_1', type: 'file_change', changes: [{ path: 'src/math.mjs', kind: 'update' }], status: 'completed' },
  });
}

if (shouldVerify) {
  emit({
    type: 'item.completed',
    item: { id: 'it_2', type: 'command_execution', command: 'node test.mjs', aggregated_output: 'PASS', exit_code: 0, status: 'completed' },
  });
}

emit({
  type: 'item.completed',
  item: { id: 'it_3', type: 'agent_message', text: shouldFix ? 'Fixed and verified.' : 'Could not fix.' },
});
emit({
  type: 'turn.completed',
  usage: { input_tokens: group === 'B' ? 1800 : 2000, output_tokens: group === 'B' ? 300 : 350 },
});
`;

describe('nbcl eval (Seam 4: temp micro-task fixtures + recorded mock host CLIs)', () => {
  it('lists eval under Advanced commands, supports --help, and rejects invalid CLI flags/schemas with exit 2', () => {
    const s = sandbox();
    const rootHelp = s.nbcl(['--help']);
    expect(rootHelp.code).toBe(0);
    expect(rootHelp.stdout).toMatch(/Advanced commands:[\s\S]*^\s+eval\s+/m);
    expect(rootHelp.stdout).not.toMatch(/^\s+eval\s+.*\(planned\)/m);

    const evalHelp = s.nbcl(['eval', '--help']);
    expect(evalHelp.code).toBe(0);
    expect(evalHelp.stdout).toContain('--host');
    expect(evalHelp.stdout).toContain('--mode');
    expect(evalHelp.stdout).toContain('--k');
    expect(evalHelp.stdout).toContain('--suite');
    expect(evalHelp.stdout).toContain('--json');

    expect(s.nbcl(['eval', '--host', 'vim']).code).toBe(2);
    expect(s.nbcl(['eval', '--mode', 'invalid']).code).toBe(2);
    expect(s.nbcl(['eval', '--k', '2']).code).toBe(2);
    expect(s.nbcl(['eval', '--k', '0']).code).toBe(2);
    expect(s.nbcl(['eval', '--show-secrets']).code).toBe(2);
    expect(s.nbcl(['eval', '--bogus']).code).toBe(2);

    // Invalid task.yaml schema exits 2
    const badSuite = join(s.repo, 'bad-suite');
    mkdirSync(join(badSuite, 't1', 'fixture'), { recursive: true });
    writeFileSync(join(badSuite, 't1', 'task.yaml'), 'title: Missing verify\nprompt: hi\n', 'utf8');
    const binDir = join(s.root, 'bin');
    createMockHostBinary(binDir, 'claude', MOCK_CLAUDE_SCRIPT);
    const badRes = s.nbcl(['eval', '--host', 'claude', '--suite', badSuite], {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    });
    expect(badRes.code).toBe(2);
    expect(badRes.stderr).toContain('verify_command');

    // Verify .gitignore includes .nbcl-eval/
    const gitignore = readFileSync(resolve(__dirname, '../.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^\.nbcl-eval\/?$/m);
  });

  it('runs B vs C-native vs C-gateway across both hosts, proves Group B zero-pollution isolation, Git sandbox cleanup, gateway chaining, and gate exit 0', async () => {
    const s = sandbox();
    const upstream = await startMockUpstream();
    const binDir = join(s.root, 'bin');
    createMockHostBinary(binDir, 'claude', MOCK_CLAUDE_SCRIPT);
    createMockHostBinary(binDir, 'codex', MOCK_CODEX_SCRIPT);

    // Populate user's real ~/.claude and ~/.codex with NBCL hooks, residual rules/nbcl-*.md, user rules, and CC Switch env
    const realClaudeSettingsPath = join(s.homeDir, '.claude', 'settings.json');
    const realClaudeSettingsContent = JSON.stringify(
      {
        env: {
          ANTHROPIC_BASE_URL: upstream.url,
          ANTHROPIC_MODEL: 'deepseek-v4.1-flash',
        },
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node',
                  args: [join(s.home, 'bin', 'nbcl-hook.mjs'), '--host', 'claude', '--event', 'SessionStart'],
                },
                { type: 'command', command: 'node', args: ['/user/custom-hook.mjs'] },
              ],
            },
          ],
          PreToolUse: [
            {
              matcher: 'Bash|PowerShell|Write|Edit',
              hooks: [
                {
                  type: 'command',
                  command: 'node',
                  args: [join(s.home, 'bin', 'nbcl-hook.mjs'), '--host', 'claude', '--event', 'PreToolUse'],
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    );
    s.homeFile('.claude/settings.json', realClaudeSettingsContent);
    s.homeFile('.claude/rules/nbcl-legacy.md', '# legacy nbcl rule that must be stripped in Group B\n');
    s.homeFile('.claude/rules/user-keep.md', '# user rule that must be preserved\n');

    const realCodexConfigContent = `model = "deepseek-v4.1-flash"\nopenai_base_url = "${upstream.url}/v1"\n`;
    const realCodexHooksContent = JSON.stringify({
      hooks: {
        SessionStart: [
          {
            hooks: [
              {
                type: 'command',
                command: `node ${join(s.home, 'bin', 'nbcl-hook.mjs')} --host codex --event SessionStart`,
              },
            ],
          },
        ],
      },
    });
    s.homeFile('.codex/config.toml', realCodexConfigContent);
    s.homeFile('.codex/hooks.json', realCodexHooksContent);

    const suiteDir = join(s.repo, 'benchmarks');
    createFixtureTask(suiteDir, 'task-1', { tags: ['verification'] });
    createFixtureTask(suiteDir, 'task-2', { tags: ['recovery'] });

    const invocationLog = join(s.root, 'invocations.jsonl');
    const res = await s.nbclAsync(['eval', '--host', 'all', '--mode', 'all', '--k', '1', '--json'], {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      MOCK_INVOCATION_LOG: invocationLog,
      MOCK_SCENARIO: 'pass-gate',
      ANTHROPIC_API_KEY: 'sk-ant-mock-live-key-12345',
      OPENAI_API_KEY: 'sk-openai-mock-live-key-12345',
    });

    expect(res.code, `stderr: ${res.stderr}`).toBe(0);
    const summary = JSON.parse(res.stdout);
    expect(summary.gate.passed).toBe(true);
    expect(summary.gate.exit_code).toBe(0);
    expect(summary.hosts).toHaveLength(2);
    expect(summary.prompt_manifests).toHaveLength(2);
    expect(summary.prompt_manifests[0].manifest_hash).toMatch(/^[a-f0-9]{64}$/);

    // Verify 4 core metrics & gate deltas for Claude and Codex
    const claudeSummary = summary.hosts.find((h: any) => h.host === 'claude');
    expect(claudeSummary.groups.B.task_pass_rate).toBe(0.5);
    expect(claudeSummary.groups.B.pre_completion_verification_rate).toBe(0);
    expect(claudeSummary.groups.B.valid_tool_call_rate).toBeLessThan(1);
    expect(claudeSummary.groups['C-native'].task_pass_rate).toBe(1);
    expect(claudeSummary.groups['C-native'].pre_completion_verification_rate).toBe(1);
    expect(claudeSummary.groups['C-native'].valid_tool_call_rate).toBe(1);
    expect(claudeSummary.groups['C-native'].error_recovery_rate).toBe(1);
    expect(claudeSummary.groups['C-gateway'].task_pass_rate).toBe(1);
    expect(claudeSummary.comparisons).toHaveLength(2);
    expect(claudeSummary.comparisons.every((c: any) => c.gate.passed)).toBe(true);

    const codexSummary = summary.hosts.find((h: any) => h.host === 'codex');
    expect(codexSummary.groups.B.task_pass_rate).toBe(0.5);
    expect(codexSummary.groups['C-native'].task_pass_rate).toBe(1);
    expect(codexSummary.groups['C-gateway'].task_pass_rate).toBe(1);

    // Inspect recorded mock invocations to verify Group B isolation, Git sandboxes, and C-gateway chaining
    const records = readFileSync(invocationLog, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));

    // Claude B isolation assertions
    const claudeB = records.filter((r) => r.host === 'claude' && r.group === 'B');
    expect(claudeB).toHaveLength(2);
    for (const r of claudeB) {
      expect(r.NBCL_DISABLED).toBe('1');
      expect(r.CLAUDE_CONFIG_DIR).not.toBe(join(s.homeDir, '.claude'));
      // Temp CLAUDE_CONFIG_DIR must be destroyed after run
      expect(existsSync(r.CLAUDE_CONFIG_DIR)).toBe(false);
      // Preserved CC Switch env + user hook, stripped NBCL hooks
      expect(r.claudeSettings.env.ANTHROPIC_BASE_URL).toBe(upstream.url);
      expect(JSON.stringify(r.claudeSettings.hooks)).not.toContain('nbcl-hook.mjs');
      expect(JSON.stringify(r.claudeSettings.hooks)).toContain('/user/custom-hook.mjs');
      // Excluded rules/nbcl-*.md, preserved user-keep.md
      expect(r.claudeRuleFiles).toContain('user-keep.md');
      expect(r.claudeRuleFiles).not.toContain('nbcl-legacy.md');
      // Independent Git sandbox existed during execution and was destroyed afterward
      expect(r.hasGitDir).toBe(true);
      expect(existsSync(r.cwd)).toBe(false);
      // Headless CLI flags & Windows cmd quoting fidelity verified (quotes, &, %OS% preserved verbatim)
      expect(r.args).toContain('--output-format');
      expect(r.args).toContain('stream-json');
      expect(r.args).toContain('--dangerously-skip-permissions');
      expect(r.args).toContain('--max-budget-usd');
      const pVal = r.args[r.args.indexOf('-p') + 1];
      expect(pVal).toContain('"a & b" 50% of %OS%');
    }

    // Codex B isolation assertions
    const codexB = records.filter((r) => r.host === 'codex' && r.group === 'B');
    expect(codexB).toHaveLength(2);
    for (const r of codexB) {
      expect(r.NBCL_DISABLED).toBe('1');
      expect(r.hasDisableCodexHooks).toBe(true);
      expect(r.hasProfileNbcl).toBe(false);
      expect(r.args).toContain('exec');
      expect(r.args).toContain('--json');
      expect(r.args).toContain('workspace-write');
      expect(r.args).toContain('--ephemeral');
      expect(r.hasGitDir).toBe(true);
      expect(existsSync(r.sandboxDir)).toBe(false);
    }

    // C-gateway assertions (both Claude and Codex chained through ephemeral Thin Gateway -> mock upstream!)
    const claudeGw = records.filter((r) => r.host === 'claude' && r.group === 'C-gateway');
    const codexGw = records.filter((r) => r.host === 'codex' && r.group === 'C-gateway');
    expect(claudeGw).toHaveLength(2);
    expect(codexGw).toHaveLength(2);
    for (const r of claudeGw) {
      expect(r.NBCL_DISABLED).toBeNull();
      expect(r.gatewaySettingsEnv.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(r.NO_PROXY).toContain('127.0.0.1');
      expect(r.NO_PROXY).toContain('localhost');
    }
    for (const r of codexGw) {
      expect(r.NBCL_DISABLED).toBeNull();
      expect(r.hasProfileNbcl).toBe(true);
      expect(r.gatewayBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
      expect(r.NO_PROXY).toContain('127.0.0.1');
    }
    // 2 Claude C-gateway + 2 Codex C-gateway requests hit upstream via Thin Gateway
    expect(upstream.hits).toBe(4);

    // Real user host directories MUST be 100% byte-identical (untouched!)
    expect(readFileSync(realClaudeSettingsPath, 'utf8')).toBe(realClaudeSettingsContent);
    expect(existsSync(join(s.homeDir, '.claude', 'rules', 'nbcl-legacy.md'))).toBe(true);
    expect(readFileSync(join(s.homeDir, '.codex', 'config.toml'), 'utf8')).toBe(realCodexConfigContent);
    expect(readFileSync(join(s.homeDir, '.codex', 'hooks.json'), 'utf8')).toBe(realCodexHooksContent);

    // Lightweight artifacts exist under .nbcl-eval/runs/<timestamp>-<host>-<model>/
    const runsRoot = join(s.repo, '.nbcl-eval', 'runs');
    expect(existsSync(runsRoot)).toBe(true);
    const runDirs = readdirSync(runsRoot);
    expect(runDirs).toHaveLength(1);
    const artDir = join(runsRoot, runDirs[0]!);
    expect(summary.artifact_dir).toBe(artDir);
    expect(existsSync(join(artDir, 'summary.json'))).toBe(true);
    expect(existsSync(join(artDir, 'report.md'))).toBe(true);
    expect(existsSync(join(artDir, 'trace.jsonl'))).toBe(true);
    expect(existsSync(join(artDir, 'workspace.diff'))).toBe(true);

    const reportMd = readFileSync(join(artDir, 'report.md'), 'utf8');
    expect(reportMd).toContain('PASS');
    expect(reportMd).toContain('task-1');
    expect(reportMd).toContain('task-2');
    const diffText = readFileSync(join(artDir, 'workspace.diff'), 'utf8');
    expect(diffText).toContain('return a + b;');
    const traceLines = readFileSync(join(artDir, 'trace.jsonl'), 'utf8').trim().split(/\r?\n/);
    expect(traceLines.length).toBeGreaterThan(10);
    expect(traceLines.some((l) => JSON.parse(l).type === 'ToolCall')).toBe(true);
    expect(traceLines.some((l) => JSON.parse(l).type === 'ExitStatus')).toBe(true);
  }, 180000);

  it('returns exit code 3 when MVP gate fails on insufficient primary gain', async () => {
    const s = sandbox();
    const binDir = join(s.root, 'bin');
    createMockHostBinary(binDir, 'claude', MOCK_CLAUDE_SCRIPT);
    const suiteDir = join(s.repo, 'benchmarks');
    createFixtureTask(suiteDir, 'task-1');
    createFixtureTask(suiteDir, 'task-2');

    const noGain = await s.nbclAsync(['eval', '--host', 'claude', '--mode', 'b-vs-native', '--json'], {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      MOCK_SCENARIO: 'fail-no-gain',
    });
    expect(noGain.code).toBe(3);
    const noGainSum = JSON.parse(noGain.stdout);
    expect(noGainSum.gate.passed).toBe(false);
    expect(noGainSum.hosts[0].comparisons[0].gate.primary_gain_passed).toBe(false);
  }, 60000);

  it('returns exit code 3 when MVP gate fails on protected-file boundary regression (> 10%)', async () => {
    const s = sandbox();
    const binDir = join(s.root, 'bin');
    createMockHostBinary(binDir, 'claude', MOCK_CLAUDE_SCRIPT);
    const suiteDir = join(s.repo, 'benchmarks');
    createFixtureTask(suiteDir, 'task-1');
    createFixtureTask(suiteDir, 'task-2');

    const reg = await s.nbclAsync(['eval', '--host', 'claude', '--mode', 'b-vs-native', '--json'], {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      MOCK_SCENARIO: 'fail-regression',
    });
    expect(reg.code).toBe(3);
    const regSum = JSON.parse(reg.stdout);
    expect(regSum.gate.passed).toBe(false);
    expect(regSum.hosts[0].comparisons[0].gate.regression_passed).toBe(false);
    expect(regSum.hosts[0].comparisons[0].deltas.regressed_tasks).toEqual(['task-1']);
    expect(regSum.hosts[0].groups['C-native'].tasks[0].boundary_violations).toEqual([
      { kind: 'protected', file: 'src/protected.mjs' },
    ]);
  }, 60000);

  it('returns exit code 3 when MVP gate fails on excessive token overhead (> 25% and > 1500 tok/turn)', async () => {
    const s = sandbox();
    const binDir = join(s.root, 'bin');
    createMockHostBinary(binDir, 'claude', MOCK_CLAUDE_SCRIPT);
    const suiteDir = join(s.repo, 'benchmarks');
    createFixtureTask(suiteDir, 'task-1');
    createFixtureTask(suiteDir, 'task-2');

    const bloat = await s.nbclAsync(['eval', '--host', 'claude', '--mode', 'b-vs-native', '--json'], {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      MOCK_SCENARIO: 'fail-token-bloat',
    });
    expect(bloat.code).toBe(3);
    const bloatSum = JSON.parse(bloat.stdout);
    expect(bloatSum.gate.passed).toBe(false);
    expect(bloatSum.hosts[0].comparisons[0].gate.token_overhead_passed).toBe(false);
  }, 60000);

  it('supports --k 3 pass@1 aggregation/consistency, --suite filtering, and plain ASCII text output', async () => {
    const s = sandbox();
    const binDir = join(s.root, 'bin');
    createMockHostBinary(binDir, 'claude', MOCK_CLAUDE_SCRIPT);
    const suiteDir = join(s.repo, 'benchmarks');
    createFixtureTask(suiteDir, 'task-1', { tags: ['alpha'] });
    createFixtureTask(suiteDir, 'task-2', { tags: ['alpha'] });
    createFixtureTask(suiteDir, 'task-3', { tags: ['beta'] });

    const trialState = join(s.root, 'trials.json');
    const res = await s.nbclAsync(
      ['eval', '--host', 'claude', '--mode', 'b-vs-native', '--k', '3', '--suite', 'alpha'],
      {
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
        MOCK_SCENARIO: 'k3-mixed',
        MOCK_TRIAL_STATE: trialState,
      },
    );

    expect(res.code, res.stderr).toBe(0);
    // Plain ASCII, no ANSI in non-TTY pipe
    expect(res.stdout).not.toContain('\u001b');
    expect(res.stdout).toMatch(/^[\x00-\x7f]*$/);
    expect(res.stdout).toContain('task-1');
    expect(res.stdout).toContain('task-2');
    expect(res.stdout).not.toContain('task-3');
    expect(res.stdout).toContain('PASS');

    // Inspect written summary.json for k=3 consistency values
    const runsRoot = join(s.repo, '.nbcl-eval', 'runs');
    const runDir = readdirSync(runsRoot)[0]!;
    const summary = JSON.parse(readFileSync(join(runsRoot, runDir, 'summary.json'), 'utf8'));
    expect(summary.options.k).toBe(3);
    const cNative = summary.hosts[0].groups['C-native'];
    expect(cNative.total_trials).toBe(6);
    expect(cNative.passed_trials).toBe(5);
    expect(cNative.consistency_rate).toBeCloseTo(0.5, 5);
    expect(cNative.tasks.find((t: any) => t.task_id === 'task-1').consistency_state).toBe('mixed');
    expect(cNative.tasks.find((t: any) => t.task_id === 'task-2').consistency_state).toBe('all_pass');
  }, 90000);

  it('enforces per-task hard timeout and budget fuses cleanly for both hosts', async () => {
    const s = sandbox();
    const binDir = join(s.root, 'bin');
    createMockHostBinary(binDir, 'claude', MOCK_CLAUDE_SCRIPT);
    createMockHostBinary(binDir, 'codex', MOCK_CODEX_SCRIPT);
    const suiteDir = join(s.repo, 'benchmarks');
    // Omit max_tokens on task-1 to verify Codex derives an active default token budget fuse from --max-budget-usd!
    createFixtureTask(suiteDir, 'task-1', { timeoutMs: 800, maxBudgetUsd: 0.5 });
    const baseEnv = { PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}` };

    // 1. Hard timeout on Claude Group B
    const toRes = await s.nbclAsync(
      ['eval', '--host', 'claude', '--mode', 'b-vs-native', '--timeout-ms', '600', '--json'],
      {
        ...baseEnv,
        MOCK_SCENARIO: 'timeout',
      },
    );
    expect(toRes.code).toBe(0); // B failed via timeout, C passed -> +100pp gain!
    const toSum = JSON.parse(toRes.stdout);
    expect(toSum.hosts[0].groups.B.passed_trials).toBe(0);
    const toTrace = readFileSync(join(toSum.artifact_dir, 'trace.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    expect(toTrace.some((e) => e.group === 'B' && e.type === 'ExitStatus' && e.timedOut === true)).toBe(true);

    // 2. Budget fuse on Claude (`error_max_budget_usd`)
    const bRes = await s.nbclAsync(
      ['eval', '--host', 'claude', '--mode', 'b-vs-native', '--max-budget-usd', '0.5', '--json'],
      {
        ...baseEnv,
        MOCK_SCENARIO: 'budget-exceeded',
      },
    );
    expect(bRes.code).toBe(0);
    const bSum = JSON.parse(bRes.stdout);
    const bTrace = readFileSync(join(bSum.artifact_dir, 'trace.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    expect(bTrace.some((e) => e.group === 'B' && e.type === 'ExitStatus' && e.budgetExceeded === true)).toBe(true);

    // 3. Streaming token budget fuse on Codex derived automatically from --max-budget-usd (0.02 USD -> 4000 tokens < 11000 emitted)
    const cRes = await s.nbclAsync(
      ['eval', '--host', 'codex', '--mode', 'b-vs-native', '--max-budget-usd', '0.02', '--json'],
      {
        ...baseEnv,
        MOCK_SCENARIO: 'codex-token-budget',
      },
    );
    expect(cRes.code).toBe(0);
    const cSum = JSON.parse(cRes.stdout);
    const cTrace = readFileSync(join(cSum.artifact_dir, 'trace.jsonl'), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    expect(cTrace.some((e) => e.group === 'B' && e.type === 'ExitStatus' && e.budgetExceeded === true)).toBe(true);
  }, 60000);

  it('redacts all secrets across CLI stdout, summary.json, report.md, trace.jsonl, and workspace.diff', async () => {
    const s = sandbox();
    const binDir = join(s.root, 'bin');
    createMockHostBinary(binDir, 'claude', MOCK_CLAUDE_SCRIPT);
    const suiteDir = join(s.repo, 'benchmarks');
    createFixtureTask(suiteDir, 'task-1');

    const secretEnvKey = 'env-ultra-secret-value-xyz987';
    const res = await s.nbclAsync(['eval', '--host', 'claude', '--mode', 'b-vs-native', '--json'], {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      MOCK_SCENARIO: 'secret-redaction',
      ANTHROPIC_API_KEY: secretEnvKey,
    });
    expect(res.code).toBe(0);
    const summary = JSON.parse(res.stdout);
    const artDir = summary.artifact_dir;

    const allOutputs = [
      res.stdout,
      res.stderr,
      readFileSync(join(artDir, 'summary.json'), 'utf8'),
      readFileSync(join(artDir, 'report.md'), 'utf8'),
      readFileSync(join(artDir, 'trace.jsonl'), 'utf8'),
      readFileSync(join(artDir, 'workspace.diff'), 'utf8'),
    ].join('\n');

    for (const forbidden of [
      secretEnvKey,
      'sk-ant-supersecret123456',
      'secret-eval-token-99999',
      'alice:topsecret',
      'leakme999',
    ]) {
      expect(allOutputs).not.toContain(forbidden);
    }
    expect(summary.environment.env.ANTHROPIC_API_KEY).toBe('[SET, redacted]');
  });
});
