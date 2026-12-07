# NBCL MVP Code Review & Remediation Log (`b049e48...HEAD`)

- **Review date**: 2026-12-07
- **Baseline diff**: `b049e48...a8399ac` (21 commits covering tickets `01`–`10`, 245 files)
- **Reference docs**: `.scratch/nbcl-mvp-build/spec.md`, `.scratch/nbcl-mvp/issues/10-mvp-behavior-rules-and-cli-surface.md`, `GLOSSARY.md`, `docs/adr/0001`–`0006`
- **Pre-review verification**: `pnpm build`, `pnpm typecheck`, `pnpm test` all green (16 test files / 173 tests)
- **Post-fix verification**: `pnpm build`, `pnpm typecheck`, `pnpm test` all green (16 test files / 175 tests)

## Fixed Findings

### Standards Axis

1. **[Hard] `ADR-0003` — `packages/hook-runner/src/profiles-runtime.ts`**
   - **Finding**: `applyDirLayer` skipped Zod for fast Hook Runner startup and manually filled top-level defaults, but did not normalize nested `model_overrides.*.{aliases,capabilities,required_headers,quirks}` defaults. Minimal user overrides in `~/.nbcl/endpoints/*.yaml` could throw `TypeError` inside `resolve.ts` and trigger silent Fail-Open.
   - **Fix**: Added defensive normalization (`normalizeStringArray`, `normalizeRecord`, `normalizeModelOverrides`) matching Zod defaults in `packages/core/src/schemas.ts`, plus a Seam 2 regression test in `test/hook-runner.test.ts`.
2. **[Borderline] `ADR-0003` / `ADR-0006` — `packages/core/src/resolve.ts`, `packages/gateway/src/server.ts`, `packages/core/src/loader.ts`**
   - **Finding**: Invalid URL errors in `resolve.ts` and `server.ts` did not run `redact(...)` on library-direct calls; `loader.ts`'s `userDir()` did not trim `NBCL_HOME` or check `HOME`/`USERPROFILE` consistently with `atomic-fs.ts`.
   - **Fix**: Wrapped invalid URL error values with `redact(...)` in both `resolve.ts` and `server.ts`; aligned `userDir()` in `loader.ts` to trim `NBCL_HOME` and fall back via `HOME`/`USERPROFILE` before `homedir()`.
3. **[Minor] `GLOSSARY.md` (`_Avoid_: Direct Mode`) — `packages/adapters/src/detect.ts`**
   - **Finding**: Comment at `detect.ts:530` used the avoided phrase `(direct mode)`.
   - **Fix**: Replaced with `(non-proxy remote endpoint)`.

### Spec Axis

4. **[Deviation] Core safety/alignment rules skipped by default via `already_covered_tags` — `packages/core/builtin/hosts/{claude,codex}.yaml`**
   - **Finding**: `codex.yaml` listed `scope-boundary` (skipping Priority 100 `strict-scope-boundary`) and `claude.yaml` listed `read-before-edit` (skipping Priority 70 `read-before-edit`).
   - **Fix**: Removed `read-before-edit` from `claude.yaml` and `scope-boundary` from `codex.yaml` (retaining genuinely host-covered native tags `native-tool-search`, `claude-permission-prompts`, `codex-sandbox-permissions`, `codex-approval-policy`); updated `test/knowledge-pack.test.ts` and `test/explain.test.ts`.
5. **[Deviation] `nbcl explain` rendered `generic-external` rules during live bypass — `packages/cli/src/explain.ts`**
   - **Finding**: When live 4-tier detection returned `auto-bypass` or `no-signal-bypass`, `explain.ts` still fell back to `generic-external` and printed non-empty `rules`/`addendum`, contradicting `Hook Runner`'s 0-injection behavior.
   - **Fix**: In both `auto-bypass` and `no-signal-bypass`, `explain.ts` now reports `model.profile: null`, `rules: []`, `addendum: ''`, `manifest.total_tokens: 0`, and explicit diagnostics; added regression assertions in `test/explain.test.ts`.
6. **[Deviation] `nbcl eval` token overhead guardrail penalized multi-turn tasks — `packages/eval/src/metrics.ts`, `packages/eval/src/types.ts`**
   - **Finding**: When `baseline.avg_total_tokens > 0`, `compareGroups` checked total multi-turn task delta `<= 1500` instead of single-turn instruction overhead (`spec.md` L179).
   - **Fix**: Recorded `avg_assistant_turns` on `GroupSummary` and evaluated the absolute guardrail as `extraTokensPerBaselineTurn <= 1500 && addendumTokens <= 1500` (anchored to baseline turns so candidate turn-bloat still fails); added unit tests in `test/eval-metrics-unit.test.ts`.
7. **[Partial] `nbcl probe` Probe 4 did not distinguish `tool_choice: required/any` from named rejection — `packages/adapters/src/probe.ts`**
   - **Finding**: When named `tool_choice` returned HTTP 400/422 with a generic error message, Probe 4 marked both `tool_choice_named` and `tool_choice_required` as `unsupported`.
   - **Fix**: When named `tool_choice` returns 400/422 without explicitly rejecting `required`/`any`/`only auto`, Probe 4 now sends a tiny follow-up `tool_choice: { type: 'any' }` (Anthropic) or `'required'` (OpenAI Responses / Chat Completions) within the 500-token budget to classify `tool_choice_required` empirically; added a Seam 1 regression test in `test/probe.test.ts`.

## Explicitly Retained / Deferred Items

- **ADR-0005 `custom_tools` partial-capability quirks (`packages/gateway/src/normalizer.ts`)**: Retained intentionally for DeepSeek official (`custom_tools: partial` with explicit `anthropic_rejects_custom_tool_type` / `custom_tools_apply_patch_only` quirks); track ADR-0005 wording sync if additional partial-capability quirks are added.
- **Built-in `review` task profile + `review-findings-first.md` & extra `nbcl eval` flags (`--fault`, `--timeout-ms`, `--max-budget-usd`)**: Retained intentionally; `review` only activates on explicit `--task review` (zero impact on default injection) and the `nbcl eval` flags wire Layer 2 fault injection and per-task budget/timeout fuses from `spec.md`.
- **Baseline Code Smells (Duplicated Code / Divergent Change / Speculative Generality)**: Deferred to post-MVP acceptance cleanup (extract shared TOML parser, atomic write helper, gateway proxy/replay helpers; split `probe.ts` and `sse-sanitizer.ts` by protocol/responsibility).
