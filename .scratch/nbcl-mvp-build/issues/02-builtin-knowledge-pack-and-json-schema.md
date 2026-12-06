# 02: MVP 首批内置知识包补全与 JSON Schema 导出

**What to build:** 在规则引擎基础上交付开箱即用的 MVP 首批内置知识包与编辑器校验 Schema：开发者无需手工编写任何画像或规则文件，即可对主流外部模型（DeepSeek、GLM、Kimi、兜底 `generic-external` 及 Qwen/MiniMax 骨架）与三类主流端点（DeepSeek 官方、OpenCode Go、通用中转站）在 Claude Code 与 Codex CLI 下获得精准的 `Prompt Addendum` 组合与客观陈述式行为规范，同时开源贡献者在编辑自定义 `.yaml` / `.md` 配置时可获得自动导出的 JSON Schema 校验支持。

**Blocked by:** 01: 工程骨架与规则引擎纵向贯通（`nbcl explain` 基础闭环）

**Status:** resolved

- [x] 完整内置 Tier 1 `Model Profile`：`deepseek`（覆盖 `deepseek-flash`、`deepseek-v4.1-flash`、`deepseek-v4-pro` 等别名）、`glm`（`glm-5.4`、`glm-5`）、`kimi`（`kimi-k3.1-pro`、`kimi-k2.5`）与 `generic-external`（未建档或不可穿透端点保守兜底画像），均含真实上下文窗口、输出上限与行为特征元数据
- [x] 完整内置 Tier 2 骨架 `Model Profile`：`qwen`（`qwen4-max`）与 `minimax`（`minimax-m4`），显式标注未验证/假设状态供后续实测补充
- [x] 完整内置 3 套 `Endpoint Capability Overlay`：`deepseek-official`（含多轮推理回传、思考模式 `tool_choice` 与 `custom` 工具约束）、`opencode-go`（含 `x-opencode-session` 亲和头、合规 `User-Agent` 与底层模型约束）及 `generic-relay`（通用 One API / New API 保守能力集与流式净化配置项）
- [x] 完整内置 10 条高信噪比原子 `Behavior Rule`（全部采用客观陈述句式、携带 `hypothesis`/`observed`/`benchmarked` 三级 `evidence` 与来源摘要，典型单模型命中总注入控制在 `~600–900 tokens` 内）：
  - Priority 100：`verify-before-completion`、`no-fabricated-evidence`、`strict-scope-boundary`
  - Priority 70：`read-before-edit`、`windows-path-and-shell-hygiene`、`codex-apply-patch-format`（仅 Codex）
  - Priority 50：`tool-error-recovery-loop`、`concise-tool-first-execution`（`conflict_group: "reasoning-verbosity"`）、`thinking-model-convergence`（思考模型专用，`conflict_group: "reasoning-verbosity"`，`priority: 55` 覆盖通用规则）、`conservative-tool-args`（能力 `unknown` 或中转站端点）
- [x] Claude Code 与 Codex CLI 两个 `Host Profile` 完整声明 `already_covered_tags`，确保规则引擎跳过宿主原生系统提示词已强覆盖的冗余标签
- [x] 从 Zod Schema 自动导出对应各配置类型的 JSON Schema 产物，且所有内置 `.yaml` 与 `.md` 文件在构建/测试时 100% 通过 Zod 与导出 JSON Schema 双重校验
- [x] 通过 Seam 1（`nbcl explain --json`）矩阵回归测试验证双宿主 × 全内置模型 × 3 套端点的组合结果：`reasoning-verbosity` 互斥按预期生效、Codex 专属规则不泄露至 Claude Code、典型组合总 Token 不触发 `1500 tokens` 软告警

## Comments

Implemented in commit `4b4ae12` (including two-axis Standards + Spec code-review fixes: `deepseek-official` `model_overrides` materialization, wildcard `endpoint.canonical_model` canonicalization, outer field `.describe()` precedence in JSON Schema export, and PowerShell/Bash alignment in `windows-path-and-shell-hygiene`). Verified with `pnpm typecheck` and `pnpm test` (35/35 passed across 3 test files, covering 7 Draft-07 JSON Schemas, 100% dual Zod + Ajv validation of all built-in assets, and 36-combination Seam 1 matrix regression).
