# NBCL Coding Standards (Review Invariants)

Concise review-time criteria for all changes in this repository. For architecture rationale and domain terms, see `docs/adr/` and `GLOSSARY.md`.

## 1. Zero-Secret Policy

- Never persist, log, print, or expose API keys, bearer tokens, URL userinfo, or auth headers in CLI stdout/stderr, JSON reports, `~/.nbcl/logs/`, `~/.nbcl/runtime/sessions/`, `~/.nbcl/capabilities.local.yaml`, or eval artifacts.
- Never add `--show-secrets` or any secret-dump escape hatch.
- Redact untrusted inputs, URLs, and error messages through `@nbcl/core` `redact()` before printing or logging.
- Read host configs strictly via non-secret allowlists; never read `~/.cc-switch/cc-switch.db`, `~/.cc-switch/*_auth.json`, `~/.cc-switch/codex-login-stash.json`, or `~/.codex/auth.json`.
- Keep Thin Gateway's `Reasoning State Store` strictly in-memory LRU (never written to disk).

## 2. CC Switch Zero-Conflict Boundaries

- Never modify `~/.cc-switch/*`. Only `~/.cc-switch/live-state.json` is read-only (Tier 4), and `GET http://127.0.0.1:<port>/status` is queried via direct loopback `node:http` (bypassing `HTTP_PROXY`) with a hard `150–200ms` timeout (Tier 2).
- **Claude Code (`~/.claude/settings.json`)**: manage only NBCL entries under top-level `hooks` (Exec Form, zero non-standard JSON keys), matched solely by the fixed `nbcl-hook.mjs` shim path. Never touch `env.ANTHROPIC_*`, CC Switch floor/exclusive keys, or `~/.claude/CLAUDE.md`.
- **Codex CLI**: never modify `~/.codex/config.toml` or `~/.codex/AGENTS.md`. Manage hooks only in `~/.codex/hooks.json`, and isolated Profile V2 files only in `~/.codex/nbcl.config.toml` and `~/.codex/nbcl-model-catalog.json`.
- Host config writes must validate JSON before writing (fail-fast on syntax errors), create a byte-exact first-write backup in `~/.nbcl/backups/`, and commit via temp-file + atomic `rename`. `--dry-run` must perform zero writes.
- Treat empty-string tombstones (`""`) in env vars and host configs as unset (`cleanValue`).
- Do not rely on `_`-prefixed JSON body fields across CC Switch hops; strip `x-nbcl-*` headers before forwarding upstream.

## 3. Dual-Host Hook Contracts & Auto-Bypass

- **Claude Code**: cap `additionalContext` at `10,000` chars with objective phrasing; match `PreToolUse` on `Bash|PowerShell|Write|Edit` and preserve all original `tool_input` fields in `updatedInput`; immediately return `{}` on `Stop` when `stop_hook_active === true`.
- **Codex CLI**: `PreToolUse` must never emit top-level `continue`, `suppressOutput`, `stopReason`, or `permissionDecision: "ask"`; validate `apply_patch` (`*** Begin Patch` / `*** End Patch`) and normalize header paths to forward slashes; set `additionalContextLimit` on context hooks.
- **Auto-Bypass**: official native direct models (e.g. Claude native, `codex-official / gpt-5.5`) must bypass with `{}` unless `force_on_native: true`; relay-hosted models (e.g. third-party `gpt-6*`) must never falsely Auto-Bypass.
- **Bundle Budget**: `packages/hook-runner/dist/nbcl-hook.mjs` must remain a standalone single-file ESM bundle importing only `node:*` built-ins (no `zod`/`tsx`), `< 200 KB`.

## 4. Fail-Open & Conservative Degradation

- Hook Runner must never crash or block the host on unexpected errors, malformed stdin JSON, unwritable `NBCL_HOME`, or `/status` timeouts: log redacted diagnostics and exit `0` with `{}`.
- Honor `NBCL_DISABLED=1` immediately as a circuit breaker returning `{}`.
- Thin Gateway downgrades request parameters only when `Capability Registry` explicitly marks a capability `unsupported` (never guess-drop on `unknown`/`partial`), repairs tool JSON syntax losslessly without guessing truncated semantics, and delegates retries/failover to CC Switch or the host.

## 5. Knowledge Pack & Verification Hygiene

- Keep canonical model aliases in `packages/core/builtin/models/*.yaml`; `endpoints/*.yaml` `model_overrides` should declare only endpoint-specific aliases and overrides (`matchEndpointOverlay` falls back to `ModelProfile.aliases`).
- All unit/integration tests and CI must run offline without modifying local host/CC Switch configs or making real API calls. Verify changes with `pnpm check`.
