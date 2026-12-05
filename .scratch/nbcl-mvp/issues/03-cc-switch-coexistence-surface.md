# 调研 CC Switch 配置接管机制及与 NBCL 的无冲突协同边界

Label: wayfinder:research
Type: research
Status: resolved

## Question

用户日常依赖 **CC Switch**（开源多宿主配置切换工具，如 `farion1231/cc-switch`）为 Claude Code 与 Codex CLI 切换不同模型与 API 端点。请基于其官方仓库源码、文档与发行说明，查清以下事实并附来源引用（严禁读取本机用户配置文件中的任何真实 API Key）：

1. **文件读写与覆盖范围**：当用户在 CC Switch 中切换 Claude Code 或 Codex CLI 的供应商（Provider）时，CC Switch 具体读写、修改或全量覆盖了哪些配置文件与字段（如 `~/.claude/settings.json`、`~/.codex/config.toml`、`~/.codex/auth.json`、全局 `CLAUDE.md` / `AGENTS.md`、MCP 配置等）？宿主配置文件中自定义写入的 `hooks` 或额外字段在切换时会被保留还是冲掉？
2. **现有内置能力盘点**：CC Switch 当前版本除了切换 Base URL 和 API Key 外，是否已经内置了本地代理网关（Local Proxy / Failover / 协议转换）、系统提示词预设管理（Prompts）或模型映射功能？边界在哪里？
3. **无冲突协同模式**：如果 NBCL 要与 CC Switch 长期和平共处（避免用户在 CC Switch 点一次切换就把 NBCL 配置冲掉，也避免重复造轮子），有哪些技术上可行且稳健的协同接入点（例如：将 NBCL 本地 Gateway 注册为 CC Switch 中的一个上游/前置端点、利用 CC Switch 不触碰的 `.claude/rules/` 或独立配置文件、或读取 CC Switch 的当前激活状态元数据）？

## Answer

完整调研报告已归档至 [`docs/research/03-cc-switch-coexistence-surface.md`](../../docs/research/03-cc-switch-coexistence-surface.md)（基于 `farion1231/cc-switch` 最新正式版 `v4.0.48` 源码与官方文档核验）。核心结论如下：

1. **字段级局部补丁与精确禁区**：自 v4.0.0 起，CC Switch 废弃了整份快照覆写，改由 `src-tauri/src/live/` 引擎仅接管各宿主的**连接/凭据/模型/协议关键字段（`floor.rs`）**与白名单内的**供应商独有字段**。切换 `Provider` 时，`~/.claude/settings.json` 顶层的 **`hooks`、`permissions`、`enabledPlugins`、`statusLine`** 以及 `~/.codex/config.toml` 的 **`[mcp_servers]`、`[projects]`、`[features]`、注释与排版**均原封不动保留，且 CC Switch 完全不触碰 `~/.claude/rules/`、`.codex/hooks.json` 及任何项目级配置目录。但**严禁 NBCL 触碰三大覆盖禁区**：① 宿主关键路由字段（`ANTHROPIC_BASE_URL`、`[model_providers.custom]`、`model_catalog_json` 等，切换即重写，且 Claude 热切换存在先写空串 `""` 再清理的两阶段墓碑窗口）；② 全局单文件 `~/.claude/CLAUDE.md` 与 `~/.codex/AGENTS.md`（CC Switch 的 Prompts 面板与 Profiles 切换会整文件覆盖或置空）；③ `~/.codex/cc-switch-model-catalog.json`。
2. **已有内置能力与 NBCL 差异化边界**：CC Switch v4.0.48 已内置本地路由网关（默认 `127.0.0.1:15721`，支持直连/路由/聚合 Stack 三模式）、Anthropic ↔ OpenAI Chat ↔ OpenAI Responses ↔ Gemini Native 双向流式转换、多供应商熔断故障转移，以及针对 `thinking` 签名报错、`budget_tokens` 约束、跨渠道 `encrypted_content` 密文拒绝与纯文本模型图片降级的**反应式整流器（Rectifiers）**。但它**完全不做**按模型动态组装的分层 `Behavior Rule` / `Prompt Addendum`、不使用宿主生命周期 Hooks、不做软件工程 Agent 循环行为补偿与工具调用参数语义修复，也没有证据驱动的 `Capability Registry` 与回归评测闭环——NBCL 应直接复用其连接切换与路由基建，专注行为规范、工具语义护栏与能力评测。
3. **无冲突协同接入架构**：
   - **默认底座（`Native Integration` 正交挂载）**：NBCL 仅写入 `settings.json#hooks`、`~/.claude/rules/nbcl-*.md` 与 Codex Hooks，通过 **Hook `stdin` 的 `model` 字段（直接解码聚合模式 `ccs-claude-<key>--<model>` 与 `ccs-<key>/<model>` 前缀）+ 本地路由无密钥只读接口 `GET http://127.0.0.1:15721/status` + `~/.cc-switch/live-state.json`** 零凭据接触地识别当前激活模型，配合 `SessionStart` 与 `PostModelSwitch` 动态注入 `Prompt Addendum`。
   - **可选深度路径（`Gateway Integration` 无状态串联）**：禁止直接改写宿主持久配置文件的 Base URL，而是采用 **① CLI 会话级临时高优先级覆盖（`nbcl claude/codex` 经 `--settings` / `-c` 前置串联至 `:15721` 或原直连端点，原样透传鉴权头）**，或 **② 在 CC Switch 中导入指向 NBCL Gateway 的无状态透传供应商卡片（API Key 仍由 CC Switch 托管）**，无缝融入其聚合选模与故障转移体系。
