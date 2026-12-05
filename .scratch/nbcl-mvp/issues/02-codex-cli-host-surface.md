# 核验 Codex CLI 自定义 Provider、指令分层与 Hooks 扩展边界

Label: wayfinder:research
Type: research
Status: resolved

## Question

基于 OpenAI 官方文档、`openai/codex` 开源仓库源码/文档及本机无副作用命令核验（`codex-cli 0.172.x`，Windows 环境，严禁读取任何用户密钥或凭据内容），查清以下技术事实并附来源引用：

1. **自定义 Provider 与协议配置**：`~/.codex/config.toml`（及项目级配置）中 `model_providers`、Profile、环境变量注入的完整规范是什么？支持哪些 `wire_api` 协议（`responses` vs `chat` completions）？各协议下支持或不支持哪些参数与特性？
2. **增量行为指令注入机制**：在不破坏项目仓库自身 `AGENTS.md` 的前提下，Codex CLI 支持哪些分层指令加载路径或配置项（如全局 `~/.codex/AGENTS.md`、`AGENTS.override.md`、`model_instructions_file`、`developer_instructions` 或命令行参数）？它是“追加”还是“替换”内置系统指令？
3. **生命周期扩展点（Hooks / Notify）**：`codex-cli` 当前版本是否支持类似 Claude Code 的生命周期 Hooks（或仅支持 `notify` 等有限回调）？能否在会话启动、工具调用前后或上下文压缩前介入？与 Claude Code 的能力差距在哪里？
4. **外部模型适配痛点**：将 Codex CLI 指向 DeepSeek、中转站或第三方兼容端点时，在 OpenAI Responses API 与 Chat Completions API 转换、工具调用 Schema（如 `strict` 模式）、推理 token 状态及 Windows 本地沙箱/Shell 工具调用上存在哪些已知限制或常见故障？

## Answer

完整核验报告已归档至 [`docs/research/02-codex-cli-host-surface.md`](../../docs/research/02-codex-cli-host-surface.md)。核心事实结论如下：

1. **自定义 `Provider`、Profile V2 与纯 Responses 协议约束**：`wire_api = "chat"` 已于 2026 年 2 月硬性移除（本机 `0.172.0` 实测立即报错退出），`wire_api = "responses"`（`POST <base_url>/responses`）是唯一合法值；同时自 `0.134.0+` 起，`config.toml` 内嵌的旧式 `[profiles.<name>]` 已废弃，现行 **Profile V2** 采用独立文件 `$CODEX_HOME/<name>.config.toml`（通过 `--profile <name>` 叠加在用户主配置之上，可与 CC Switch 等 `Config Switcher` 零冲突共存）。安全上，项目级 `.codex/config.toml` 中的 `model_provider`、`model_providers`、`openai_base_url`、`notify`、`profile`、`profiles`、`otel` 会被宿主强制忽略并报警。
2. **零侵入 `Prompt Addendum` 的“追加 vs 替换”边界**：本机 `codex debug prompt-input` 实测证实，**`model_instructions_file` 会整段替换内置的 25.9 KB `You are Codex...` 底座指令**，`AGENTS.override.md` 会屏蔽同目录的 `AGENTS.md`，`project_doc_fallback_filenames` 仅在目录缺失 `AGENTS.md` 时生效——三者均不可用于常规增量注入。真正零侵入且不挤占仓库 `AGENTS.md`（默认 32 KiB 预算）的追加通道是：① Profile V2 或 `-c` 中的 **`developer_instructions`**（注入为独立 `role=developer` 消息首分片，完整保留内置底座与全局/项目 `AGENTS.md`）；② `SessionStart` / `SubagentStart` / `UserPromptSubmit` Hooks 的 **`additionalContext`**（默认阈值约 `2,500` tokens，可按 Handler 调高 `additionalContextLimit`）。
3. **14 事件原生 `Hooks` 已默认稳定开启（与 `Claude Code` 的核心差距）**：`0.172.0` 中 `features.hooks = true` 默认启用，除旧版单向 `notify` 外已原生支持 `SessionStart`、`PreToolUse`（支持 `updatedInput`）、`PermissionRequest`、`PostToolUse`、`PreCompact`、`PostCompact`、`Stop` 等 14 个事件，并提供原生 `mcp_tool` Handler 与 Windows 专用 `commandWindows` 字段。但与 `Claude Code`（34 事件）相比：① 所有非托管 Hook（含 `~/.codex/hooks.json`）均须经过 `/hooks` 内容哈希信任审批后才运行；② 缺少 `PostModelSwitch`（需在 `UserPromptSubmit` 中对比输入 JSON 的 `"model"` 字段感知切模型），`prompt`/`agent` 型 Handler 会被跳过；③ `PreToolUse` 若返回 `"continue"`、`"suppressOutput"` 或 `"ask"` 会直接按钩子报错并放行工具；④ 文件编辑统一走 `apply_patch`（补丁在 `tool_input.command` 中），且 `write_stdin` 后续轮询与语法解析失败的工具调用均无法被 `PreToolUse` 拦截。
4. **外部模型与 Windows 本机五大摩擦点**：① 非 Responses 原生端点（如 DeepSeek 官方 `/v1/chat/completions`、部分 OpenCode Go 路由）无法直连，且客户端默认开启 **`features.enable_request_compression = true`（`zstd` 压缩请求体）**，未支持 `zstd` 解压的网关会直接报 400/415；② 未知模型 ID 会丢失内置 `You are Codex...` 底座指令，而借用内置 `gpt-6.2-sol`/`gpt-5.5` 名称又会下发专有 `code_mode_only`（V8 JS `custom` `exec` + `namespace` 工具）与 `freeform` `apply_patch`（Lark CFG 文法），必须由 NBCL 生成配套本地 **`model_catalog_json`** 统一收敛为标准 JSON `function` 工具与真实上下文窗口；③ 多轮工具调用中 Responses `reasoning.encrypted_content` 与 DeepSeek 强制要求回传的明文 `reasoning_content` 冲突，无状态中转站会在第 2 轮必现 400 报错，须由 `Gateway Integration` 做双向无损封装；④ Windows 本机固定使用 `<shell>powershell</shell>` + `unified_exec`（ConPTY）及三态沙箱（`mxc` [CLI 默认未开启 `prefer_mxc`] / `elevated` [域控易报 Error `1385`] / `unelevated`），且 `workspace-write` 下 `.git/`、`.agents/`、`.codex/` 仍为只读。
