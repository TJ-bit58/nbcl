## Summary

<!-- Briefly describe the problem and change. -->

## Review Checklist (`CODING_STANDARDS.md`)

- [ ] **Zero-Secret Policy**: No API keys, bearer tokens, URL userinfo, or auth headers persisted, logged, or printed; untrusted strings redacted via `redact()`.
- [ ] **CC Switch Boundaries**: No writes to `~/.cc-switch/*`, `~/.claude/CLAUDE.md`, `env.ANTHROPIC_*`, `~/.codex/config.toml`, or `~/.codex/AGENTS.md`; empty-string tombstones (`""`) treated as unset.
- [ ] **Dual-Host Hook Contracts & Auto-Bypass**: Claude 10,000-char limit & `stop_hook_active` anti-loop; Codex `PreToolUse` forbids `continue`/`suppressOutput`/`stopReason`/`ask`; official native models still Auto-Bypass; `nbcl-hook.mjs` `< 200 KB` with only `node:*` imports.
- [ ] **Fail-Open**: Hook errors degrade cleanly (`exit 0`, `{}`) and honor `NBCL_DISABLED=1`.
- [ ] **Verification**: `pnpm check` passes locally without touching host configs or making real API calls.
