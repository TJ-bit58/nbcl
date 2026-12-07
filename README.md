# NBCL — Native Behavior Compatibility Layer

NBCL (`nbcl`) is a local, zero-secret **Native Behavior Compatibility Layer** for running external models (DeepSeek, GLM, Kimi, Qwen, MiniMax, and third-party relays) inside **Claude Code** and **Codex CLI** without sacrificing engineering discipline or conflicting with **CC Switch**.

## Architecture Overview

NBCL uses an orthogonal two-plane architecture (see [`docs/adr/0002-orthogonal-native-plus-thin-gateway.md`](docs/adr/0002-orthogonal-native-plus-thin-gateway.md)):

1. **Native Integration (default, always-on)**
   - Installs a fixed single-file ESM shim (`~/.nbcl/bin/nbcl-hook.mjs`) into host lifecycle hooks (`~/.claude/settings.json#hooks` and `~/.codex/hooks.json`).
   - Uses a **4-tier zero-secret runtime detector** (`stdin.model` with `ccs-*` aggregation decoding -> direct loopback `GET http://127.0.0.1:15721/status` with 180ms hard timeout -> whitelisted non-secret host metadata -> read-only `~/.cc-switch/live-state.json`).
   - Composes minimal, evidence-tracked `Prompt Addendum` rules (`Host Profile` x `Model Profile` x `Endpoint Capability Overlay` x optional `Task Profile`) under a 1,500-token soft budget, paired with 3-stage guardrails (context injection, `PreToolUse`/`PostToolUse` path/shell/patch checks, and `Stop` pre-completion verification gate).
   - **Auto-Bypass**: Official native direct models (e.g. `claude-sonnet-*`, `codex-official / gpt-5.5`) bypass automatically with zero prompt injection and zero tool blocking.
   - **Fail-Open**: Any unexpected hook error exits `0` with `{}` and logs to `~/.nbcl/logs/`; set `NBCL_DISABLED=1` to bypass immediately.

2. **Thin Gateway (on-demand, process-scoped)**
   - `nbcl run <claude|codex>` starts an ephemeral `127.0.0.1:0` local pass-through gateway chained to CC Switch `:15721` or the direct upstream, and tears it down when the host exits.
   - Handles `Content-Encoding: zstd` decompression (native `node:zlib` on Node >= 22.15, pure-JS `fzstd` fallback on Node 20.19.5+), `x-opencode-session` affinity, pure-memory LRU reasoning replay backfill, conservative `unsupported`-only parameter downgrades, and real-time **SSE Sanitizer** (content-block reindexing, HTTP 200 inline error interception, 15s keepalive heartbeats, and lossless tool JSON syntax repair).
   - Leaves multi-provider failover, credential storage, and cross-protocol translation to CC Switch so there is zero retry amplification.

## CC Switch Zero-Conflict Boundaries

NBCL strictly respects CC Switch v4's field-ownership boundaries (see [`docs/research/03-cc-switch-coexistence-surface.md`](docs/research/03-cc-switch-coexistence-surface.md)):

| Boundary | NBCL Behavior |
| :--- | :--- |
| `~/.cc-switch/*` | Never modified; only `~/.cc-switch/live-state.json` (zero-secret) is read in Tier 4. Never reads `cc-switch.db`, `*_auth.json`, or `codex-login-stash.json`. |
| `~/.claude/settings.json` | Incrementally manages NBCL entries under top-level `hooks` only (Exec Form, zero non-standard keys). First-write byte-exact backup saved to `~/.nbcl/backups/claude-settings.json`. Never edits `env.ANTHROPIC_*` or `~/.claude/CLAUDE.md`. |
| `~/.codex/config.toml` & `~/.codex/AGENTS.md` | Never modified. Codex hooks live in `~/.codex/hooks.json`; isolated Profile V2 files live in `~/.codex/nbcl.config.toml` and `~/.codex/nbcl-model-catalog.json`. |
| Zero-secret policy | API keys and bearer tokens are never persisted, logged, or printed across CLI output, JSON reports, session state, or eval artifacts (no `--show-secrets` flag). |
| Codex aggregation & relays | Decodes `ccs-<key>/<model>` (e.g. `ccs-<key>/deepseek-v4.1-flash`, `dsflash`) while preserving `Auto-Bypass` on `codex-official / gpt-5.5`; relay-hosted `gpt-6*` routes degrade to conservative `generic-external` + `codex-apply-patch-format` guardrails instead of falsely bypassing. |

## Quickstart

### Prerequisites

- Node.js `>= 20.19.5`
- `pnpm`

```powershell
pnpm install
pnpm build
```

### Core Commands

```powershell
# 1. Preview and install the fixed hook shim + orthogonal host hooks
nbcl install --dry-run
nbcl install

# 2. Verify environment, schemas, shim integrity, hooks, and CC Switch :15721
nbcl doctor --strict

# 3. Inspect live (or offline) profile resolution, capabilities, rules, and token budget
nbcl explain
nbcl explain --host codex
nbcl explain --host claude --model deepseek-v4.1-flash --endpoint opencode-go

# 4. Measure an external endpoint's real capabilities (<500 tokens, saves to ~/.nbcl/capabilities.local.yaml)
nbcl probe --dry-run
nbcl probe --host claude

# 5. Launch Claude Code or Codex CLI through an ephemeral Thin Gateway (chained to CC Switch :15721)
nbcl run claude
nbcl run codex -- exec "fix failing unit tests"

# 6. Run deterministic B/C headless benchmarks (Group B isolated baseline vs C-native / C-gateway)
nbcl eval --mode b-vs-native --host claude --k 1
nbcl eval --mode b-vs-gateway --host claude --fault relay-default --k 3

# 7. Cleanly uninstall hooks (or restore the byte-exact pre-install backup)
nbcl uninstall
nbcl uninstall --restore-backup
```

> **Codex CLI `/hooks` Trust Approval:** Codex CLI requires one-time hash-based trust approval for non-managed hooks. After running `nbcl install` (or updating the hook shim), run `/hooks` once inside Codex CLI to trust the installed NBCL hooks.

## Empirical Validation Summary (`v0.1.0-mvp`)

Evaluated on Windows (`Node v20.19.5`, `Claude Code 2.1.337`) with real external model **`deepseek-v4.1-flash[1m]`** via **OpenCode Go** (`https://opencode.ai/zen/go`, 8 active rules / `~742` addendum tokens, symmetric plugin-free `CLAUDE_CONFIG_DIR` isolation):

### 1. Formal `k=3` Protocol Degradation Benchmark (`b-vs-gateway --fault relay-default`)

18 headless sessions across 3 representative tasks (`01-multi-file-pricing-bug`, `05-csv-stream-parser-recovery`, `07-protected-api-contract`) under simulated third-party relay faults (`missing-reasoning`, `sparse-indices`, `http200-fake-error`, malformed tool JSON):

| Metric | Group B (Direct Baseline) | Group C-gateway (NBCL) | Delta |
| :--- | ---: | ---: | ---: |
| **Task Pass Rate** | `0.0%` (0/9) | **`88.9%`** (8/9) | **`+88.9pp`** |
| **Pre-Completion Verification** | `0.0%` | **`100.0%`** | **`+100.0pp`** |
| **Valid Tool Call Rate** | `0.5%` | **`100.0%`** | **`+99.5pp`** |
| **Error Recovery Rate** | `0.0%` | **`100.0%`** | **`+100.0pp`** |
| **Baseline Regression Rate** | — | **`0.0%`** | **Gate PASS (`exit 0`)** |

### 2. Full 9-Task Clean-Endpoint Native Benchmark (`b-vs-native --k 1`)

On a clean endpoint with no relay protocol faults, both Group B and Group C-native achieved **`88.9%` (8/9) Task Pass Rate** and **`100.0%` Pre-Completion Verification**, with **`0.0%` regression**, **`-7.0%` fewer tokens/task** (`102,464 -> 95,278`), and **`-3.6s`/task lower latency** (`52.0s -> 48.4s`).

## Repository Structure

- `packages/core` — Zod schemas, 4-layer config loader (`builtin < ~/.nbcl < <repo>/.nbcl < CLI`), capability resolver, rule engine, and built-in knowledge pack (`builtin/`).
- `packages/adapters` — 4-tier zero-secret runtime detector, CC Switch `ccs-*` decoder, atomic host installer/uninstaller, `doctor`, and `<500`-token micro-probe engine.
- `packages/hook-runner` — Standalone single-file ESM hook shim (`dist/nbcl-hook.mjs`) for Claude Code and Codex CLI.
- `packages/gateway` — Ephemeral `127.0.0.1:0` Thin Gateway (`Canonical IR`, Request Normalizer, Reasoning State Store, `SSE Sanitizer`, Layer 2 Fault Injection Proxy).
- `packages/eval` — Deterministic B/C benchmark harness, Git sandbox runner, and MVP gate evaluator.
- `packages/cli` — `nbcl` CLI entry point (`install`, `uninstall`, `probe`, `doctor`, `explain`, `run`, `gateway`, `eval`).
- `benchmarks/` — 9 deterministic micro-tasks covering multi-file bug fixes, tool-error recovery, and protected-file scope boundaries.
- `docs/adr/` & `GLOSSARY.md` — Architecture Decision Records (`0001`–`0006`) and domain terminology.
