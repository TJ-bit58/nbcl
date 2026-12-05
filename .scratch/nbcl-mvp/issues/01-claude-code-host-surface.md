# 核验 Claude Code 外部模型接入、指令分层与 Hooks 真实机制

Label: wayfinder:research
Type: research
Status: resolved

## Question

基于官方一手文档与本机无副作用命令核验（`Claude Code 2.1.x`，Windows 环境，严禁读取任何用户密钥或凭据内容），查清以下技术事实并附来源引用：

1. **外部模型与自定义端点配置入口**：Claude Code 当前稳定版支持哪些环境变量与配置文件字段来指定第三方 API 地址、模型名称（主模型、快速小模型/子代理模型等）、超时与自定义请求头？优先级顺序如何？
2. **增量系统指令注入机制**：在不覆盖项目自身 `CLAUDE.md` 的前提下，宿主提供哪些公开机制注入增量行为规则（如 `~/.claude/CLAUDE.md`、`.claude/rules/*.md`、`--append-system-prompt`、Output Styles 或 Plugin/Settings 机制）？各自的作用域与优先级是什么？
3. **原生生命周期 Hooks 能力边界**：当前支持哪些 Hook 事件（如 `SessionStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUse`、`PreCompact`、`Stop` 等）？其输入输出 JSON Schema、能否向上下文追加提示信息、能否拦截或修正异常工具调用参数、以及在 Windows PowerShell/CMD 下的执行注意事项是什么？
4. **上游通信协议细节**：Claude Code 向模型端点发出的 Anthropic Messages API 请求包含哪些关键特征（工具定义结构、`thinking` 推理块回传要求、流式 SSE 事件序列、缓存控制字段 `cache_control` 等），切换到非 Anthropic 模型端点时最常见的协议报错点是什么？

## Answer

完整核验报告已归档至 [`docs/research/01-claude-code-host-surface.md`](../../docs/research/01-claude-code-host-surface.md)。核心事实结论如下：

1. **配置优先级与 `Config Switcher` 共存红线**：`settings.json` 中的 `"env"` 块会覆盖父 Shell 导出的同名环境变量；因此当 CC Switch 管理 `~/.claude/settings.json` 时，NBCL 不能仅靠外层 Shell `export` 注入路由，而应优先使用更高优先级的 CLI `--settings <file-or-json>`（或 `.claude/settings.local.json`）做无污染挂载。同时未知模型 ID 默认被假设拥有 `1M` 上下文窗口、`32000` `max_tokens`（且 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 下限锁死在 `100,000`），必须通过 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`（配合 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`）与 `CLAUDE_CODE_MAX_OUTPUT_TOKENS` 按模型画像显式收敛。
2. **零侵入 `Prompt Addendum` 最佳通道**：启动态静态增量优先使用 `--append-system-prompt[-file]`（主会话）+ `--append-subagent-system-prompt[-file]`（子代理）或 `--plugin-dir` / `~/.claude/rules/nbcl-*.md`；运行态动态增量使用 `SessionStart`、`PostModelSwitch`（v2.1.251+ 支持中途切模型后精准注入目标模型补偿规则）、`SubagentStart` 与 `UserPromptSubmit` 的 `hookSpecificOutput.additionalContext`（单字段上限 10,000 字符，须采用客观陈述句式避免触发反提示注入误判）。严禁在仅有 `AGENTS.md` 的仓库创建 `CLAUDE.local.md`（会阻断宿主读取 `AGENTS.md`），也严禁使用未开启 `keep-coding-instructions: true` 的 Output Style。此外设置 `CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=0` 可为未知外部模型恢复完整版内置软件工程与工具说明。
3. **34 个生命周期 Hooks 的能力与硬边界**：虽然 `PreToolUse` 支持 `updatedInput` 整对象替换、`Stop`/`SubagentStop` 支持完成度门禁，但**工具名合法性与 JSON Schema 校验发生在任何 Hook 触发之前**——外部模型产出的畸形工具参数会直接返回 `tool_use_error` 而不经过 `PreToolUse` 或 `PostToolUseFailure`。Windows 下 Hook 必须采用 Exec Form（`"command": "node"`, `"args": [...]`，禁填 `.cmd` shim）、同时匹配 `Bash|PowerShell` 并对反斜杠路径归一化。
4. **上游协议与 `Gateway Integration` 必要性边界**：`Claude Code` 对未识别自定义模型默认按最新旗舰模型发送实验性字段（`thinking: {"type": "adaptive"}`、`output_config.effort`、`context_management`、工具 `strict`/`defer_loading`、会话中段 `role: "system"`）。第三方中转站改写错误信封会导致宿主内置的自动剥离重试机制失效；多轮工具调用中的 `thinking`/`signature` 与 `reasoning_content` 桥接、畸形 `tool_use.input` Schema 修复及慢思考 SSE `ping` 保活均只能由 `Gateway Integration` 完成（开启 `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` 后网关可通过 `x-claude-code-request-class` 零开销区分主会话、子代理与压缩旁路请求）。
