# Claude Code 宿主接入表面核验报告：外部模型配置、指令分层、原生 Hooks 与上游协议

- **对应决策单**：[`.scratch/nbcl-mvp/issues/01-claude-code-host-surface.md`](../../.scratch/nbcl-mvp/issues/01-claude-code-host-surface.md)
- **核验基准环境**：Windows 本机 `Claude Code 2.1.337`（通过无副作用只读命令 `claude --version` 与 `claude --help` 实测核验，未读取任何用户凭据或配置文件）
- **核验日期**：2026-12-05
- **术语约定**：严格遵循仓库根目录 [`GLOSSARY.md`](../../GLOSSARY.md)（统一使用 `Host`、`Provider`、`Endpoint`、`Config Switcher`、`Native Integration`、`Gateway Integration`、`Host Config Adapter`、`Host Protocol Adapter`、`Provider Adapter`、`Canonical IR`、`Behavior Rule`、`Capability Registry`、`Prompt Addendum` 等领域术语）。

---

## 执行摘要（Executive Summary）

针对 `Claude Code`（v2.1.337）作为 NBCL 核心目标 `Host` 的一手官方文档与本机 CLI 核验表明，`Claude Code` 具备高度结构化的配置分层、多通道增量指令面与多达 **34 个生命周期事件** 的 Hooks 体系，但同时也存在若干直接决定 NBCL 架构边界的硬约束：

1. **配置与 `Config Switcher` 共存红线**：当同一环境变量同时出现在 Shell 进程环境与 `settings.json` 的 `"env"` 块中时，**`settings.json` 中的 `"env"` 值会覆盖 Shell 导出的同名变量**（[Environment variables - Precedence](https://code.claude.com/docs/en/env-vars#precedence)）。若用户通过 CC Switch 等 `Config Switcher` 在 `~/.claude/settings.json` 中写入了 `ANTHROPIC_BASE_URL` 与密钥，NBCL 的 `Host Config Adapter` 不能仅依赖外层 Shell `export` 注入本地代理地址，而必须利用更高优先级的 CLI `--settings <file-or-json>`、项目本地 `.claude/settings.local.json`，或与用户级配置做显式协同备份/合并。
2. **无侵入 `Prompt Addendum` 最佳分层组合**：`Claude Code` 支持完全不触碰项目 `./CLAUDE.md`（及 v2.1.277+ 原生支持的 `./AGENTS.md`）的增量注入通道——启动态静态增量优先使用 `--append-system-prompt[-file]`（或 `--add-dir` + `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` / `~/.claude/rules/*.md`），运行态动态增量优先使用 `SessionStart`、`PostModelSwitch`（v2.1.251+，模型切换后精准按目标模型注入 `Behavior Rule`）与 `UserPromptSubmit` 的 `hookSpecificOutput.additionalContext`。切勿滥用未设 `keep-coding-instructions: true` 的自定义 Output Style，否则会剔除宿主内置的软件工程编码指令；在包含 `AGENTS.md` 但无 `CLAUDE.md` 的仓库中也切勿盲目创建 `CLAUDE.local.md`，否则会阻断宿主对 `AGENTS.md` 的默认读取。
3. **`Native Integration` 与 `Gateway Integration` 的精确能力分水岭**：`PreToolUse` Hook 虽可通过 `hookSpecificOutput.updatedInput` 整对象替换工具入参，但**工具名称合法性与参数 JSON Schema 校验发生在任何 Hook 触发之前**——一旦外部模型输出畸形 JSON 或类型不匹配的参数，宿主直接返回 `tool_use_error` 而不触发 `PreToolUse` 或 `PostToolUseFailure`（[Hooks reference - PostToolUseFailure](https://code.claude.com/docs/en/hooks#posttoolusefailure)）。同时，`Claude Code` 对所有**未识别的自定义模型 ID** 默认按最新旗舰 Claude 模型发送全套实验性协议字段（`thinking: {"type": "adaptive"}`、`output_config.effort`、`context_management`、`messages` 内嵌 `role: "system"`、工具 `defer_loading`/`strict`），并默认假设 `1M` 上下文窗口（且 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 下限锁死为 `100,000` tokens）。因此：**轻量行为对齐可由 `Native Integration` 独立完成，而跨协议转换、畸形工具调用修复、未知实验字段裁剪、推理块（`thinking`/`signature`）双向桥接及 <100K 窗口管理必须由 `Gateway Integration` 承担**。

---

## 1. 外部模型与自定义端点配置入口及优先级

### 1.1 自定义 `Endpoint` 路由与认证凭据入口

`Claude Code` 支持三类上游 API 协议表面，通过环境变量选择路由目标与认证头格式（来源：[Connect Claude Code to an LLM gateway](https://code.claude.com/docs/en/llm-gateway-connect)、[Gateway compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol#api-formats)、[Environment variables](https://code.claude.com/docs/en/env-vars)，核验日期：2026-12-05）：

| 配置项 / 环境变量 | 位置 | 作用与 HTTP 映射行为 | 关键注意事项 |
| :--- | :--- | :--- | :--- |
| `ANTHROPIC_BASE_URL` | Shell 或 `settings.json` `"env"` | 覆盖默认 `https://api.anthropic.com`，以 **Anthropic Messages** 格式将推理请求路由至 `<BASE_URL>/v1/messages?beta=true`（及可选 `/v1/messages/count_tokens`） | 指向非官方域名时自动禁用 Remote Control；仅设该变量而不设凭据变量时，仍沿用本机已登录的 `claude.ai` OAuth 令牌 |
| `ANTHROPIC_AUTH_TOKEN` | Shell 或 `settings.json` `"env"` | 作为 `Authorization: Bearer <token>` 请求头发送 | **立即接管**已保存的 `claude.ai` 订阅登录，交互模式下**无需**弹框确认；最适合第三方中转站或本地网关 |
| `ANTHROPIC_API_KEY` | Shell 或 `settings.json` `"env"` | 作为 `X-Api-Key: <key>` 请求头发送 | `-p` 非交互模式下直接生效；**交互模式下首次使用需用户一次性确认**（或在 `/config` 开启 `Use custom API key`），曾拒绝过的 Key 会被静默忽略 |
| `apiKeyHelper` | `settings.json` 顶层字段 | 执行 Shell 命令读取 `stdout` 动态获取凭据，**同时写入 `Authorization` 与 `x-api-key` 两个请求头** | 默认缓存 5 分钟（可通过 `CLAUDE_CODE_API_KEY_HELPER_TTL_MS` 调整）；v2.1.227+ 要求 `stdout` 仅输出纯凭据字符串，任何额外日志行均判定为失败 |
| `ANTHROPIC_CUSTOM_HEADERS` | Shell 或 `settings.json` `"env"` | 附加自定义 HTTP 请求头，每行一个 `Name: Value`（JSON `"env"` 中用 `\n` 分隔） | v2.1.227+ 严格校验非法 HTTP 头字符；项目级 `.claude/settings.json` 中配置的路由/凭据类头需通过工作区信任（Workspace Trust）后才生效 |
| `CLAUDE_CODE_EXTRA_BODY` | Shell 或 `settings.json` `"env"` | JSON 对象字符串，合并至模型请求体顶层 | 可用于向特定 `Endpoint` 注入 Claude Code 原生未暴露的供应商扩展参数 |
| `ANTHROPIC_BEDROCK_BASE_URL` / `ANTHROPIC_VERTEX_BASE_URL` / `ANTHROPIC_FOUNDRY_BASE_URL` / `ANTHROPIC_AWS_BASE_URL` | Shell 或 `settings.json` `"env"` | 配合对应的 `CLAUDE_CODE_USE_BEDROCK=1` / `USE_VERTEX=1` / `USE_FOUNDRY=1` / `USE_ANTHROPIC_AWS=1` 路由至云厂商网关 | 切换到 Bedrock / Vertex 模式会让客户端收敛所发的 `anthropic-beta` 与实验字段集合；网关自带鉴权时需配 `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1` 等跳过本地云签名 |
| `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` | 宿主启动进程环境 | 嵌入 Claude Code 的上层宿主声明由宿主接管路由 | 设为 `1` 时，忽略所有 `settings.json` 中的 `ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY` 等路由/鉴权变量，以及 Managed Settings 中的 `model`/`modelOverrides` |

> **桌面端（Claude Desktop）与 VS Code 差异**：CLI 与 IDE 扩展共享 `settings.json`，VS Code 扩展还支持在用户设置 `claudeCode.environmentVariables` 数组中配置；但 **Claude Desktop 独立版不从 `ANTHROPIC_BASE_URL` 或 `settings.json` 读取网关路由**，而是读取专属的 Third-Party Inference 配置（[Connect Claude Code to an LLM gateway - Desktop app](https://code.claude.com/docs/en/llm-gateway-connect#desktop-app)）。此外，若仅在终端 Shell 中 `export` 网关变量，由后台 supervisor 托管的后台会话（`claude --bg`）可能无法可靠继承，持久化路由应写入 `settings.json` 的 `"env"` 块。

### 1.2 模型配置入口（主模型、档位别名、快速小模型、子代理模型）与优先级

#### （1）主会话模型解析优先级（由高到低）
来源：[Model configuration - Setting your model](https://code.claude.com/docs/en/model-config#setting-your-model)（核验日期：2026-12-05）：

1. **会话内实时切换**：`/model <alias|name>`（在交互 picker 中按 `Enter` 或直接带参数执行会将选择持久化写入 `~/.claude/settings.json` 的 `"model"` 字段；按 `s` 键仅当前会话生效；`-p` 非交互模式下仅当前会话生效）。切换主模型会同步影响所有 `model: inherit` 的子代理。
2. **CLI 启动标志**：`claude --model <alias|name>`（仅当前启动会话生效；本机 `claude --help` 第 140 行实测确认）。
3. **强覆盖环境变量**：`ANTHROPIC_MODEL=<alias|name>`（仅当前会话生效，优先级高于任何 `settings.json` 中的 `"model"` 字段，每次重启都会压过用户上次通过 `/model` 保存的值）。
4. **配置文件 `"model"` 字段**：按 `settings.json` 作用域优先级解析（见 1.4 节）。
5. **新会话默认环境变量**：`ANTHROPIC_DEFAULT_MODEL=<alias|name>`（v2.1.236+ 引入；仅当上述 1–4 项及企业管理后台默认模型均未指定时生效，且显式忽略 `default`、`inherit`、`opusplan`、`haiku` 四个值）。

> **恢复会话（`--resume` / `--continue`）的特殊规则**：默认保留会话保存时的模型，除非显式传了 `--model` / `ANTHROPIC_MODEL`，或配置了 `ANTHROPIC_DEFAULT_*_MODEL` 档位映射变量（[Which model a resumed session uses](https://code.claude.com/docs/en/model-config#which-model-a-resumed-session-uses)）。

#### （2）档位别名、后台小模型、子代理与自定义模型映射变量
来源：[Model configuration - Environment variables](https://code.claude.com/docs/en/model-config#environment-variables)、[Environment variables](https://code.claude.com/docs/en/env-vars)（核验日期：2026-12-05）：

| 变量 / 配置键 | 作用范围与机制 | 对接入第三方外部模型的意义 |
| :--- | :--- | :--- |
| `ANTHROPIC_DEFAULT_SONNET_MODEL` | 重定向 `sonnet` 别名及 `opusplan` 执行阶段使用的模型 ID | 将日常编码档位映射到外部主力编码模型（如 `deepseek-chat` / `glm-4.7` 等） |
| `ANTHROPIC_DEFAULT_OPUS_MODEL` | 重定向 `opus`、`best` 别名及 `opusplan` 规划阶段（Plan Mode）使用的模型 ID | 将深度推理/规划档位映射到外部推理模型（如 `deepseek-reasoner` 等） |
| `ANTHROPIC_DEFAULT_HAIKU_MODEL` | 重定向 `haiku` 别名，**同时接管会话标题生成、压缩摘要辅助、Prompt Hook 默认评估等后台轻量任务** | **极其关键**：替代已废弃的 `ANTHROPIC_SMALL_FAST_MODEL`。若不设置，在 `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` 模式下后台任务默认退回使用主模型；但若使用 `ANTHROPIC_API_KEY` 且未设此变量，可能尝试请求官方默认 Haiku ID 导致第三方端点报 404 |
| `ANTHROPIC_DEFAULT_FABLE_MODEL` | 重定向 `fable` 别名（长程自主任务档位） | 避免用户误选 `fable` 时向不支持 `claude-fable-5-2` 的网关发起失败请求 |
| `CLAUDE_CODE_SUBAGENT_MODEL` | 未显式指定模型的 Subagent、Agent Team 成员与 Workflow Agent 的默认模型 | 默认低于单次 Agent 工具调用传入的 `model` 及子代理定义 frontmatter 的 `model`（含 `inherit`）；配合 `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`（v2.1.257+）可强制全局所有子代理统一使用单一外部模型 |
| `CLAUDE_CODE_AUTO_MODE_MODEL` | 指定 `auto` 权限模式下客户端安全分类器请求所使用的模型 ID（v2.1.302+） | 配合 `CLAUDE_CODE_AUTO_MODE_SERVER=0` 防止向不支持服务端分类审查的网关发送 `safeguards` 字段 |
| `--fallback-model` / `fallbackModel` | 主模型过载或不可用时的按序回退链（最多保留去重后前 3 个模型，单轮有效） | CLI 标志优先于 `settings.json` 的 `fallbackModel` 数组；注意鉴权、计费、429 限流与请求超长错误**不会**触发该回退链 |
| `modelOverrides`（`settings.json`） | 将具体 Anthropic 模型 ID（如 `"claude-opus-4-8": "my-gw-model"`）一对一映射为上游发送字符串 | 除重命名请求 ID 外，还能让 Claude Code 将自定义网关模型识别为已知 Claude 版本以继承其窗口与能力假设 |
| `ANTHROPIC_CUSTOM_MODEL_OPTION`（及 `_NAME` / `_DESCRIPTION`） | 向 `/model` 选择器追加单个自定义模型条目，**跳过本地模型 ID 校验** | 允许向自定义端点发送任意非 `claude-` 字符串 |
| `modelPicker`（`settings.json`，v2.1.242+） | 自定义 `/model` 选择器列表顺序、标签及 `behavesAs` 行为继承（仅从 Managed、`--settings`、User 三层读取，忽略项目级） | 多外部模型共存时的 UI 展示入口 |
| `CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1` | 启动时请求网关 `GET /v1/models?limit=1000`（默认 3 秒超时，禁重定向）自动填充 `/model` 列表 | **重要限制**：客户端硬编码过滤规则——**仅保留 `id` 中不区分大小写包含 `claude` 或 `anthropic` 子串的条目**，纯第三方命名（如 `deepseek-v3`、`qwen-max`）会被直接忽略（[Model discovery](https://code.claude.com/docs/en/llm-gateway-protocol#request-and-response)） |
| `ANTHROPIC_DEFAULT_*_MODEL_SUPPORTED_CAPABILITIES` | 逗号分隔声明能力（`effort,xhigh_effort,max_effort,thinking,adaptive_thinking,interleaved_thinking`） | **重要限制**：官方文档明确指出该系列变量**仅在 `CLAUDE_CODE_USE_BEDROCK` / `VERTEX` / `FOUNDRY` / `MANTLE` 下生效，在 `ANTHROPIC_BASE_URL` 网关模式下无效**（[Feature pass-through](https://code.claude.com/docs/en/llm-gateway-protocol#beta-header-and-body-field-pairs)） |

### 1.3 超时、流式看门狗与上下文/输出预算控制

外部推理模型（如长思维链模型或高延迟中转站）与原生 Claude 在首字延迟、思考停顿及窗口尺寸上差异显著，`Claude Code` 提供以下控制变量（来源：[Environment variables](https://code.claude.com/docs/en/env-vars)、[Model configuration - Context window](https://code.claude.com/docs/en/model-config#context-window-and-auto-compaction)，核验日期：2026-12-05）：

- **HTTP 响应头超时 `API_TIMEOUT_MS`**：默认 `600000`（10 分钟），上限 `2147483647`；控制每次请求尝试等待响应头的超时（及非流式请求总超时）。v2.1.305+ 设 `0` 可移除流式响应头超时限制。
- **流式空闲看门狗（极易导致慢思考外部模型断流）**：
  - `API_FORCE_IDLE_TIMEOUT`：非官方直连端点默认激活 5 分钟字节空闲超时（无任何字节到达即中止流）；慢速网关或本地大模型暂停超 5 分钟时需设为 `0` 关闭。
  - `CLAUDE_ENABLE_STREAM_WATCHDOG` / `CLAUDE_STREAM_IDLE_TIMEOUT_MS` / `CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS`：事件级与字节级流式看门狗默认对所有 Provider 开启（`API_FORCE_IDLE_TIMEOUT=0` 不会关闭此看门狗！）。`CLAUDE_STREAM_IDLE_TIMEOUT_MS` 显式设置时最低被钳制为 `300000`（5 分钟），字节看门狗范围 10 秒–30 分钟；彻底关闭事件级看门狗需设 `CLAUDE_ENABLE_STREAM_WATCHDOG=0`。
  - `CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS`：子代理与 Workflow Agent 停滞超时，默认 `600000`（10 分钟）。
- **上下文窗口与自动压缩（未知模型 ID 的大坑）**：
  - 自 v2.1.323 起，对于**无法识别的模型 ID**，`Claude Code` 默认假设其拥有 **`1M`（1,000,000）tokens** 上下文窗口（v2.1.323 之前默认假设 `200K`）！
  - `CLAUDE_CODE_MAX_CONTEXT_TOKENS`：为未识别且不含 `[1m]` 后缀的模型 ID 声明真实上下文窗口大小（例如 `128000` 或 `64000`），主动压缩会按该声明窗口工作（v2.1.324+）。
  - `CLAUDE_CODE_AUTO_COMPACT_WINDOW` / `--autocompact` / `autoCompactWindow`：设置触发自动压缩的窗口阈值（优先级：环境变量 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` > CLI `--autocompact` > `settings.json` `autoCompactWindow` / `modelSettings`）。**硬限制**：客户端将此值下限钳制在 **`100,000` tokens**，无法通过此变量匹配小于 100K（如 64K）的模型窗口；小于 100K 窗口必须用 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 搭配 `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`（1–100 百分比覆盖）。
  - `CLAUDE_CODE_MAX_OUTPUT_TOKENS`：控制请求中的 `max_tokens`。未识别模型 ID 默认发送 `32000`（上限 `128000`）——**若外部模型（如部分 8K/16K 输出上限模型或中转站）拒绝 `max_tokens: 32000`，每次请求都会直接报 400 错误**，必须显式下调此变量或由网关裁剪！
- **旁路流量静默**：`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`（注意：此变量为“只要非空即开启，哪怕设为 `"0"` 也会开启”，关闭必须 `unset` 或设为空串 `""`！）可停用自动更新、版本检查与遥测，但 `WebFetch` 域名安全预检仍会直连 `api.anthropic.com`，彻底离线/纯网关环境需在 `settings.json` 额外设 `"skipWebFetchPreflight": true`。

### 1.4 配置文件体系、合并规则与 `env` 覆盖优先级

来源：[Settings files and precedence](https://code.claude.com/docs/en/settings#settings-precedence)、[All settings - `env`](https://code.claude.com/docs/en/settings-reference#env)（核验日期：2026-12-05）：

1. **五层配置优先级（由高到低）**：
   1. **Managed settings**（企业管理策略：`managed-settings.json`、MDM/注册表策略或 `claude.ai` 服务端下发配置）
   2. **CLI 单次会话参数**：`claude --settings <file-or-json>`（文件上限 2 MiB，仅当次会话生效，不落盘）
   3. **Project local settings**：`<repo>/.claude/settings.local.json`（个人单项目覆盖，Claude Code 写入时自动加入全局 git excludes；注意在 Windows 上该文件固定跟随启动工作目录而非自动上浮至子目录所在的 Git 根目录）
   4. **Shared project settings**：`<repo>/.claude/settings.json`（团队入库共享，其中 `env`、`permissions.allow` 与 `hooks` 在交互模式下须通过首次目录信任确认后生效；`-p` 模式跳过信任弹框直接生效）
   5. **User settings**：`~/.claude/settings.json`（Windows 下为 `%USERPROFILE%\.claude\settings.json`，可通过 `CLAUDE_CONFIG_DIR` 迁移整个配置根目录；另有内部状态文件 `~/.claude.json` 存储 MCP、信任状态与全局 UI 配置）
2. **标量覆盖 vs 数组合并**：标量键取最高优先级层的值；**数组与映射类键（如 `permissions.allow`、`permissions.deny`、`hooks`、`claudeMdExcludes`）跨层合并而非覆盖**（例外：`fallbackModel`、`modelPicker` 取最高优先级整值；Managed 层若定义了 `availableModels` 则独占生效）。
3. **极易踩坑的 Shell 与 `settings.json` `"env"` 交互规则**：
   - 在绝大多数本地 CLI 会话中，**`settings.json` 的 `"env"` 块会将键值直接写入当前进程环境，覆盖从父 Shell 继承的同名环境变量**（仅 Claude Desktop 或 self-hosted runner 构建的启动环境例外）。
   - 在 `"env"` 中无法删除键，但设为空字符串 `""`（如 `"CLAUDE_CODE_USE_VERTEX": ""`）会被宿主在 Provider 判定时视为 `unset`。
   - 项目级（`.claude/settings.json` / `.claude/settings.local.json`）出于安全隔离，禁止设置 `CLAUDE_CONFIG_DIR`、`HOME`/`TEMP`、Windows 系统目录变量（`SystemRoot`/`ComSpec`/`PATHEXT`/`PSModulePath` 等）及开启型 OpenTelemetry 导出变量。

---

## 2. 增量系统指令注入机制（不破坏项目 `CLAUDE.md` / `AGENTS.md`）

`Claude Code` 的内置基础 System Prompt 不公开，但提供了完整的公开指令分层接口。下表对比所有可用于承载 NBCL `Prompt Addendum` 而不篡改用户仓库 `./CLAUDE.md` 的公开机制（来源：[How Claude remembers your project](https://code.claude.com/docs/en/memory)、[CLI reference](https://code.claude.com/docs/en/cli-reference)、[Output styles](https://code.claude.com/docs/en/output-styles)、[Prompt caching](https://code.claude.com/docs/en/prompt-caching)，核验日期：2026-12-05）：

| 注入机制 | 作用域 | 加载时机与上下文位置 | 对主会话 / 子代理覆盖面 | Prompt Cache 与会话恢复特征 | NBCL 适用性评估与坑点 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `--append-system-prompt` / `--append-system-prompt-file` | 单次 CLI 启动会话 | 会话首轮请求拼入 **System Prompt 层末尾** | 主会话及 `fork` 子代理（其他独立子代理在 `-p` 模式下需配合 `--append-subagent-system-prompt[-file]`，v2.1.205+/v2.1.261+） | 默认受 `--system-prompt-snapshot on` 保护：首轮录制快照，后续轮次与 `--resume` 复用同一前缀直至 `/compact`（调试迭代可传 `--system-prompt-snapshot off`） | **CLI 包装启动首选**：零磁盘污染、位于高权重 System Prompt 层、完美亲和缓存；注：`--append-system-prompt-file` 未列于 `--help` 简表但在官方 CLI 参考中正式支持 |
| `--add-dir <dir>` + `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` | 单次会话或配置持久化 | 会话启动时注入 **Project Context 层** | 主会话 | 稳定位于静态前缀，缓存友好 | **无侵入外挂规则目录利器**：可将 NBCL 编译好的兼容规则目录挂载进来，自动加载其中的 `CLAUDE.md` 与无 `paths:` 的 `.claude/rules/*.md`，完全不碰用户仓库文件 |
| `~/.claude/CLAUDE.md` 与 `~/.claude/rules/*.md` | 当前机器所有项目（User 级） | 无 `paths:` 的文件启动加载；带 `paths:` YAML frontmatter 的文件在读写匹配文件时按需懒加载。**先于项目级指令拼入上下文** | 主会话（独立子代理按其定义决定是否加载项目/用户指令） | 启动加载部分进入缓存前缀；会话中途编辑 `~/.claude/CLAUDE.md` 不会使当前缓存失效（重启或 `/compact` 后重读） | 适合 `Native Integration` 全局常驻基础规则；但因加载顺序早于项目 `CLAUDE.md`，冲突时后出现的项目规则往往权重更高，且需注意与其他全局规则解耦（可放在独立文件 `~/.claude/rules/nbcl-*.md` 便于干净卸载） |
| `./.claude/rules/*.md`（或符号链接） | 单项目 | 同项目 `.claude/CLAUDE.md` 层级，递归发现所有 `.md`，支持 `paths:` 按需加载 | 主会话 | 无 `paths:` 启动缓存；有 `paths:` 首次触发时作为对话历史追加，不破坏既有前缀 | 会写入项目 `.claude/rules/` 目录（易造成 Git 未跟踪文件噪音）；且 Windows 下跨目录 symlink 需要管理员权限或开发者模式，不适合默认零侵入安装 |
| `./CLAUDE.local.md` | 单项目个人本地 | 每个目录层级中紧随 `CLAUDE.md` 之后追加（同级最后读取） | 主会话 | 启动进入 Project Context 缓存 | **存在重大兼容隐患**：自 v2.1.277 起 Claude Code 原生支持在无 `CLAUDE.md` 时自动读取仓库的 `AGENTS.md`，但**一旦存在 `CLAUDE.local.md`，宿主会判定“已有 CLAUDE 系列文件”从而停止自动读取项目的 `AGENTS.md`**（除非额外修改全局 `pluginConfigs["cc-plugin-agents-md@builtin"].options.instructionFiles = "claude-md-and-agents-md"`）！NBCL 严禁盲目创建 `CLAUDE.local.md` |
| Managed `CLAUDE.md` / `managed-settings.json` `"claudeMd"` | 整机企业管控级（Windows: `C:\Program Files\ClaudeCode\CLAUDE.md`） | 最先加载（早于 User 与 Project），且不可被 `claudeMdExcludes` 排除 | 整机所有会话 | 位于最前静态前缀 | 需管理员权限写入 `Program Files`，仅供企业统一部署参考，不适合个人开发者态工具 |
| Output Styles（`~/.claude/output-styles/*.md`、Plugin `output-styles/`） | User / Project / Plugin 级（通过 `outputStyle` 激活） | 每轮请求携带；会话中途切换时作为新消息注入对话流 | 仅主会话与 `fork` 子代理（**不影响普通 Subagent**） | 中途切换保持既有缓存前缀 | **高危坑点**：在完整 System Prompt 下，自定义 Output Style 默认 `keep-coding-instructions: false`，**会直接删掉 Claude Code 内置的软件工程编码规范段落**！若使用必须显式声明 `keep-coding-instructions: true` 且配合 `CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=0` |
| Hooks `additionalContext`（`SessionStart` / `PostModelSwitch` / `SubagentStart` / `UserPromptSubmit`） | 按 Hook 所在配置或 Plugin 作用域 | 包装为 `<system-reminder>` 插入对应事件发生位置 | 覆盖主会话与子代理（`SubagentStart` 可精准覆盖普通子代理！） | 追加在对话流对应位置，不破坏早期 System Prompt 缓存 | **动态 `Native Integration` 核心机制**：特别是 `PostModelSwitch` 可在用户中途 `/model` 切模型时动态注入目标 `Model Profile` 的补偿规则！但需遵守 10,000 字符上限与“客观陈述句式”规范（见第 3 节） |
| 会话级 Plugin（`--plugin-dir <path>`） | 单次会话（或启用插件范围） | 按组件类型加载（Skills / Hooks / Agents / Output styles） | 全会话 | 启用纯 Skills/Hooks/Agents 插件不会使既有缓存失效 | 极佳的 `Native Integration` 封装形态：NBCL 可生成独立插件目录通过 `--plugin-dir` 挂载，一并携带 Hooks 与补偿 Skills，卸载只需移除标志 |

> **补充发现：`CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT` 对外部模型遵循度的潜在影响**
> 官方文档披露（[Environment variables](https://code.claude.com/docs/en/env-vars)）：`Claude Code` 包含一套“完整版 System Prompt”和一套“精简版 System Prompt（工具描述缩写、省略部分详细软件工程引导）”。对 Haiku 4.5、Sonnet 5、Opus 4.7 及更早模型默认发完整版，**对更新的模型（及可能被归入新模型路径的未知 ID）默认发精简版**。对于缺乏原生 Claude Code 训练先验的第三方外部模型，显式设置 `CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=0` 强制启用完整版工具描述与软件工程引导，是极高价值的潜在兼容旋钮！

---

## 3. 原生生命周期 Hooks 能力边界与 Windows 实战注意事项

### 3.1 完整生命周期事件全景（v2.1.337 共 34 个事件、5 类 Handler）

来源：[Hooks reference](https://code.claude.com/docs/en/hooks)（核验日期：2026-12-05）。
`Claude Code` 当前支持 5 种 Hook Handler 类型：`command`（本地进程 stdin/stdout）、`http`（POST JSON 端点）、`mcp_tool`（调用已配置 MCP 工具）、`prompt`（单轮小模型 JSON 判定 `{ok, reason, impossible}`）、`agent`（最多 50 轮带只读工具调查的子代理判定，实验性）。同一事件匹配的多个 Hook **并行执行**，跨层 `settings.json` 与已启用 Plugin 的 `hooks/hooks.json` **合并生效**。

按 NBCL 关注度归纳全部 **34 个** Hook 事件及其能力矩阵：

| 类别 | 事件名称 | 触发时机与 Matcher 过滤字段 | 能否阻断动作 | 能否向模型注入上下文 (`additionalContext` / stdout) | 能否修改输入 / 输出载荷 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **会话启停与环境** | `SessionStart` | 会话新建/恢复/清空/压缩/分叉（Matcher: `startup`\|`resume`\|`clear`\|`compact`\|`fork`；仅支持 `command`/`mcp_tool`） | 否 | **能**（`additionalContext` 或纯文本 `stdout`，位于首轮提示前；还支持 `initialUserMessage`、`sessionTitle`、`watchPaths`、`reloadSkills` 及写 `CLAUDE_ENV_FILE`） | 否 |
| | `Setup` | 仅 `--init-only` 或 `-p --init` / `--maintenance` 触发（仅 `command`） | 否 | 否（丢弃 JSON 输出，可写 `CLAUDE_ENV_FILE`） | 否 |
| | `SessionEnd` | 会话退出（Matcher: `clear`\|`resume`\|`logout`\|`prompt_input_exit`\|`other`；默认总预算仅 **1.5 秒**，可通过 `CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS` 调高） | 否 | 否 | 否 |
| | `InstructionsLoaded` | `CLAUDE.md` 或 `.claude/rules/*.md` 加载时异步触发（Matcher: `session_start`\|`nested_traversal`\|`path_glob_match`\|`include`\|`compact`；注：原生直读 `AGENTS.md` 不触发） | 否 | 否（纯观测审计） | 否 |
| | `ConfigChange` | 配置文件或技能变更时（Matcher: `user_settings`\|`project_settings`\|`local_settings`\|`policy_settings`\|`skills`） | **能**（阻断热重载，`policy_settings` 除外） | 否 | 否 |
| | `CwdChanged` / `DirectoryAdded` / `FileChanged` | Shell 切换工作目录 / `/add-dir` 添加目录 / 监听文件磁盘变更 | 否 | 否（可更新 `watchPaths` / `CLAUDE_ENV_FILE`） | 否 |
| | `WorktreeCreate` / `WorktreeRemove` | 创建或清理隔离 worktree | **能**（非零退出码即失败） | 否 | `WorktreeCreate` 返回创建的目录路径替换默认 git worktree |
| **模型切换与压缩** | `PreModelSwitch` | 用户或 SDK 请求切换模型前（v2.1.251+；Matcher: 目标模型规范名；超时默认 30s 且**超时即阻断切换**） | **能**（`permissionDecision: "deny"\|"ask"` 或 `exit 2`） | 否（可向用户弹 `systemMessage`） | 否 |
| | `PostModelSwitch` | 会话模型发生切换后（v2.1.251+，含手动切换、`opusplan` 进出规划、自动回退、恢复会话） | 否 | **能**（`additionalContext` 或纯文本 `stdout`，随切换后下一轮请求送达模型） | 否 |
| | `PreCompact` | 执行手动 `/compact` 或自动压缩前（Matcher: `manual`\|`auto`） | **能**（`exit 2` 或 `decision: "block"`） | **能**（`exit 0` 的 `stdout` 直接作为压缩摘要保留指令！） | 否 |
| | `PostCompact` | 压缩完成后（输入含生成的 `compact_summary`） | 否 | 否 | 否 |
| **用户轮次与展示** | `UserPromptSubmit` | 用户提示词（或后台子代理汇报、定时任务）提交给模型前（默认超时 30s） | **能**（`decision: "block"` 或 `exit 2`） | **能**（`additionalContext` 或纯文本 `stdout`，随当前提示注入） | **不能修改原 `prompt` 文本**（仅能阻断或追加上下文） |
| | `UserPromptExpansion` | 斜杠命令/Skill 展开为提示词前（Matcher: `command_name`） | **能** | **能**（`additionalContext` 或纯文本 `stdout`） | 否 |
| | `PreSkillShellCommand` | Skill 加载期间执行内嵌 `` !`cmd` `` 命令前（v2.1.332+；Matcher: `Bash\|PowerShell`） | **能**（仅能阻断，不可修改命令） | 否 | 否 |
| | `MessageDisplay` | 助手流式输出文本渲染到终端前（默认超时 10s） | 否 | 否 | **仅改屏幕显示**（`displayContent`，不影响 transcript 与模型上下文） |
| | `Notification` | 权限等待、空闲 60s、鉴权、配额恢复等通知触发 | 否 | 否（可发 `terminalSequence` 终端通知序列） | 否 |
| **工具执行循环** | `PreToolUse` | 模型生成工具参数后、执行工具前（Matcher: 工具名，支持 `if` 细粒度参数规则匹配；`EndConversation` 與 `@file` 内联引用不触发） | **能**（`permissionDecision`: `allow`\|`deny`\|`ask`\|`defer` 或 `exit 2`；多 Hook 冲突优先级 `deny > defer > ask > allow`） | **能**（`additionalContext`，随工具结果一并送达模型） | **能**（`updatedInput` **整对象替换**工具入参） |
| | `PermissionRequest` | 即将向用户弹出权限确认框时（Matcher: 工具名；注：`exit 2` 在此事件上**无效**，必须返回 JSON `decision`） | **能**（`decision.behavior`: `allow`\|`deny`） | 否（`deny` 时通过 `decision.message` 告知模型原因） | **能**（`allow` 时可通过 `decision.updatedInput` 改入参，通过 `updatedPermissions` 动态增删会话/持久权限规则） |
| | `PermissionDenied` | `auto` 模式分类器拒绝工具调用后（Matcher: 工具名） | 否（拒绝已发生） | **能**（`hookSpecificOutput.retry: true` 告知模型允许重试） | 否 |
| | `PostToolUse` | 工具成功执行后（Matcher: 工具名；输入含 `tool_input`、`tool_response`、`duration_ms`，Bash 还可能含 `bashEditDiff`） | 否（`decision: "block"` 仅向模型附加 `reason` 警告） | **能**（`additionalContext`，以及面向 auto 分类器的 `classifierContext`） | **能**（`updatedToolOutput` 替换送给模型的工具返回值，必须匹配内置工具的结构化返回形状） |
| | `PostToolUseFailure` | 已启动执行的工具报错失败后（输入含 `error`、`is_interrupt`） | 否 | **能**（`additionalContext` 或 `exit 2` 的 `stderr` 注入纠偏指导） | 否 |
| | `PostToolBatch` | 单轮并行工具批次全部执行完毕、下一次请求模型前触发一次（输入含完整 `tool_calls` 数组） | **能**（`decision: "block"` 或 `continue: false` 在请求模型前中止循环） | **能**（`additionalContext` 按整批结果统一注入一次） | 否 |
| **收尾门禁与多代理** | `Stop` | 主代理完成响应准备结束当前轮次时（用户中断不触发；输入含 `stop_hook_active`、`last_assistant_message`、`background_tasks`、`session_crons`） | **能**（`decision: "block"` + `reason` 或 `exit 2` 阻止结束并迫使模型继续工作；默认最多连续续写 **8 次**，由 `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP` 控制） | **能**（返回 `hookSpecificOutput.additionalContext` 同样使模型继续工作并读取反馈） | 否 |
| | `StopFailure` | 因 API 错误（`rate_limit`、`invalid_request`、`model_not_found`、`server_error` 等）导致轮次终止时 | 否（丢弃决策输出） | 否 | 否 |
| | `SubagentStart` | 子代理启动或恢复时（Matcher: `agent_type`，插件子代理需正则锚定 `^plugin:name$`） | 否 | **能**（`additionalContext` 注入子代理会话开头！） | 否 |
| | `SubagentStop` | 子代理完成响应准备停止时（输入含 `agent_transcript_path`、`last_assistant_message`） | **能**（同 `Stop`，迫使子代理继续修正） | **能**（`additionalContext` 送达该子代理） | 否 |
| | `TeammateIdle` / `TaskCreated` / `TaskCompleted` | Agent Team 成员即将空闲 / `TaskCreate` 创建任务 / 任务标记完成 | **能**（质量门禁回滚或阻止完成） | 错误原因反馈给模型 | 否 |
| **MCP 交互** | `Elicitation` / `ElicitationResult` | MCP Server 请求表单/URL 用户输入时及用户提交后（Matcher: `mcp_server_name`） | **能**（`decline` / `cancel` / `exit 2`） | 否 | **能**（编程自动代填或改写 `content` 表单键值） |

### 3.2 输入输出 JSON Schema 核心契约与 `Native Integration` 硬边界

1. **`hookSpecificOutput` 严格嵌套结构**：
   所有事件专属控制字段必须嵌套在 `"hookSpecificOutput"` 内且携带匹配的 `"hookEventName"`，写在顶层会被静默忽略。例如 `PreToolUse` 标准响应结构：
   ```json
   {
     "continue": true,
     "systemMessage": "可选：展示给终端用户的提示",
     "hookSpecificOutput": {
       "hookEventName": "PreToolUse",
       "permissionDecision": "allow",
       "permissionDecisionReason": "Normalized Windows path separators",
       "updatedInput": {
         "file_path": "D:\\project\\src\\index.ts",
         "old_string": "foo",
         "new_string": "bar",
         "replace_all": false
       },
       "additionalContext": "The target path was normalized to Windows backslash format."
     }
   }
   ```
2. **`stdout` 纯净度与退出码矩阵**：
   - 同步 `command` Hook 在 `exit 0` 时，唯有 `stdout` 除首尾空白外**严格只包含单个 `{ ... }` JSON 对象**才会被当作结构化 JSON 解析；若夹杂额外日志行会被降级当作纯文本或报解析错误（非阻断放行）。
   - **退出码 `1` 默认不阻断动作**！未配 `"onFailure": "block"`（v2.1.295+）时，脚本崩溃、路径写错或超时都会静默放行工具执行（`PreModelSwitch` 与 Agent SDK 进程内回调除外）。
3. **`additionalContext` 长度上限与防提示注入误伤规范**：
   - 每个字段独立计算 **10,000 字符硬上限**（无配置可调高）；超出部分会被转存为会话临时文件，仅向模型展示文件路径与前 2,000 字符预览，且宿主不会主动要求模型读取该文件。
   - **措辞规范**：官方文档明确警告（[Add context for Claude](https://code.claude.com/docs/en/hooks#add-context-for-claude)），`additionalContext` 会被包裹在 `<system-reminder>` 中插入对话流；**必须写成客观陈述句（如 `"This project uses pnpm test"`），切勿写成越权系统命令口吻（如 `"SYSTEM OVERRIDE: YOU MUST..."`）**，否则可能触发模型的提示注入防御机制，导致模型向用户报告异常而非执行指令。
4. **`PreToolUse` 无法拦截畸形工具调用的硬边界**：
   - `updatedInput` 是**整对象全量替换**而非浅合并（漏传未修改的必填字段会导致工具报错）；且在 `auto` 权限模式下，若返回 `updatedInput` 却未显式附带 `permissionDecision: "allow"` 或 `"ask"`，服务端分类器可能因“参数在审查后被钩子篡改”而拒绝该调用。
   - **最关键边界**：当外部模型输出的 `tool_name` 不存在，或 `tool_input` 未通过工具 JSON Schema 校验时，`Claude Code` 在进入 Hook 管线**之前**就会直接生成 `tool_use_error` 返回给模型，**既不触发 `PreToolUse`，也不触发 `PostToolUseFailure`**。这意味着工具调用语法/Schema 级容错修复只能部署在 `Gateway Integration` 层。

### 3.3 Windows（PowerShell / CMD / Git Bash）执行 Hook 的 6 大坑点

来源：[Hooks reference - Exec form and shell form](https://code.claude.com/docs/en/hooks#exec-form-and-shell-form)、[Failed hooks on Windows without Git Bash](https://code.claude.com/docs/en/hooks#failed-hooks-on-windows-without-git-bash)、[PreToolUse input](https://code.claude.com/docs/en/hooks#pretooluse-input)、[Windows PowerShell tool](https://code.claude.com/docs/en/hooks#windows-powershell-tool)（核验日期：2026-12-05）：

1. **优先使用 Exec Form（设置 `args` 数组），但避开 `.cmd` / `.bat` Shim**：
   - 当配置中包含 `"args": [...]` 时，`Claude Code` 直接按可执行文件向量启动进程，**不经过任何 Shell 分词或引号转义**，彻底免疫包含空格的中文/Windows 路径（如 `d:\桌面\...`）。
   - **坑点**：Windows 无 Shell 直接 `spawn` 时，`command` **必须是真正的 `.exe` 二进制**（如 `node.exe`、`powershell.exe`、`pwsh.exe`），不能填写 `npx`、`pnpm`、`eslint` 等由 npm 生成的 `.cmd`/`.bat` 包装脚本！正确跨平台范式是 `"command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/hook.mjs"]`。
2. **未安装 Git Bash 时的默认 Shell 回退与非零退出码阻断反转**：
   - Shell form（省略 `args`）默认 `"shell": "bash"`（Windows 下查找 Git Bash，可通过 `CLAUDE_CODE_GIT_BASH_PATH` 指定）；若机器无 Git Bash 则自动回退至 PowerShell，且在无 Git Bash 时 `PreToolUse` / `PermissionRequest` 钩子只要返回非 `0`/`2` 退出码就会**强制阻断调用**（报错 `blocking because Git Bash wasn't found, so only exit code 0 or 2 counts as this hook's verdict`）。编写跨环境钩子应始终显式指定 `args`（Exec form）或显式声明 `"shell": "powershell"` + `"onFailure"`。
3. **`PowerShell started no program` 字符串字面量陷阱**：
   - 在 PowerShell Shell form 中，若 `"command"` 写成带引号的路径（如 `"\"C:\\Tools\\hook.exe\""`），PowerShell 会将其视作字符串表达式直接回显到 `stdout` 并退出 `0`，根本不会运行程序！必须在引号前加调用操作符 `&`（如 `"& \"$env:CLAUDE_PROJECT_DIR\\.claude\\hooks\\check.ps1\""`）。
4. **PowerShell 中的路径占位符展开陷阱**：
   - 切勿在 PowerShell 钩子中写裸 `$CLAUDE_PROJECT_DIR`（PowerShell 会将其当成未定义局部变量解析为 `$null`！）；必须写 `${CLAUDE_PROJECT_DIR}`（宿主会自动重写为 `${env:CLAUDE_PROJECT_DIR}`）或 `$env:CLAUDE_PROJECT_DIR`，且必须置于双引号而非单引号内。
5. **`Bash|PowerShell` 双工具名匹配与反斜杠路径归一化**：
   - Windows 上启用原生 `PowerShell` 工具（或无 Git Bash 自动启用且不注册 `Bash` 工具）时，仅匹配 `"matcher": "Bash"` 的钩子将**完全漏掉**所有命令调用！必须写 `"matcher": "Bash|PowerShell"`（若用 `if` 条件过滤，因单条 `if` 仅支持一个工具名，需分别配置 `Bash(...)` 与 `PowerShell(...)` 两条 handler）。
   - `Write`、`Edit`、`Read` 传入 `PreToolUse` / `PostToolUse` 的 `tool_input.file_path` 在 Windows 上**永远是反斜杠绝对路径**（如 `C:\project\src\index.ts`），哪怕钩子本身运行在 Git Bash 中也是如此；任何路径匹配逻辑必须先将 `\` 归一化为 `/`。
6. **PowerShell Profile 启动污染与 `CLAUDE_ENV_FILE` 限制**：
   - 调用 `powershell.exe` 必须传 `-NoProfile -ExecutionPolicy Bypass`，避免用户 `$PROFILE` 打印文本污染 `stdout` JSON 并拖慢每次工具调用延迟。
   - PowerShell 钩子无法访问 `CLAUDE_ENV_FILE`；即使由 Git Bash 的 `SessionStart` 钩子写入 `CLAUDE_ENV_FILE`，在 Windows 上任何值中包含 `/` 或 `\` 的变量也不会同步到后续 `PowerShell` 工具环境中。

---

## 4. 上游通信协议细节与非 Anthropic 端点典型报错点

### 4.1 `Claude Code` 发出的 Anthropic Messages API 请求特征

来源：[Gateway compatibility guide](https://code.claude.com/docs/en/llm-gateway-protocol)、[Thinking](https://platform.claude.com/docs/en/build-with-claude/thinking)、[Streaming messages](https://platform.claude.com/docs/en/build-with-claude/streaming)、[Prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)、[Define tools](https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools)（核验日期：2026-12-05）：

1. **请求端点路径与 HTTP 头**：
   - **主推理请求**：`POST <ANTHROPIC_BASE_URL>/v1/messages?beta=true`（注意带 `?beta=true` 查询参数！本地网关路由必须按 pathname `/v1/messages` 匹配，不可精确匹配无查询串 URL）。
   - **辅助端点**：`POST /v1/messages/count_tokens`（可选，404/缺失时宿主自动回退为本地字符估算）、`HEAD /api/hello`（连接预热探测，失败不影响功能）、`GET /v1/models?limit=1000`（仅开启模型发现时发送）。
   - **关键请求头**：
     - `anthropic-version: 2023-06-01`
     - `anthropic-beta`：逗号分隔的动态能力集（随版本演进动态增减，如扩展上下文、`interleaved-thinking-2025-05-14`、`extended-cache-ttl`、effort、context management、MCP tool search 等）。
     - 会话与多代理追踪头（默认发送）：`x-claude-code-session-id`、`x-claude-code-agent-id`（子代理请求携带）、`x-claude-code-parent-agent-id`（嵌套子代理携带）。
     - **网关调度提示头（需设 `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` 开启，v2.1.273+）**：自定义 `ANTHROPIC_BASE_URL` 下默认关闭；开启后会额外发送 `x-claude-code-request-class`（精确标记 `main` | `subagent` | `workflow` | `compaction` | `auxiliary`）、`x-claude-code-agent-type`（`Explore` | `Plan` | `general-purpose` | `custom` | `teammate` | `fork`）、`x-claude-code-compaction`（`auto` | `manual` | `reactive`）、`x-claude-code-context-compacted`、`x-claude-code-prev-tool-durations`、`x-claude-code-prompt-id`。**这对 NBCL `Gateway Integration` 是极大利好：网关无需反序列化分析庞大请求体，仅凭请求头即可零开销识别当前请求是主编码轮次、子代理、上下文压缩还是标题生成旁路请求！**
2. **System Prompt 数组、归因块与会话内 `role: "system"` 消息**：
   - 顶层 `system` 字段为结构化内容块数组 `[{"type": "text", "text": "..."}]`（非纯字符串），首块为包含客户端版本与会话指纹的 **Attribution Block**（v2.1.181+ 在同一会话生命周期内保持稳定，可通过 `CLAUDE_CODE_ATTRIBUTION_HEADER=0` 让客户端省略）。
   - 对于 Claude Opus 4.8+ 及**所有未识别的自定义模型 ID**，宿主会在 `messages` 数组中段直接追加 `{"role": "system", "content": [...]}` 条目，用于承载动态提醒（如文件外部变更通知）与逐轮 `output_config.effort` 调整，以保护前序 Prompt Cache 不失效。
3. **工具定义（`tools`）与多轮工具消息流（`tool_use` / `tool_result`）**：
   - 标准客户端工具包含 `name`（匹配 `^[a-zA-Z0-9_-]{1,128}$`）、`description`、`input_schema`（JSON Schema 对象）及可选 `cache_control`。
   - 在 `ANTHROPIC_BASE_URL` 下，默认还会附带实验性工具属性（如 `strict`、用于按需延迟加载 MCP 工具的 `defer_loading` 字段以及消息中的 `tool_reference` 块）；自定义 Base URL 下 `fine-grained tool streaming` 默认关闭（设 `CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING=1` 才开启）。
   - 工具调用在助手消息 `content` 数组中产出 `{"type": "tool_use", "id": "toolu_...", "name": "...", "input": {...}}`；客户端执行后在下一条 `role: "user"` 消息的 `content` 数组中回传 `{"type": "tool_result", "tool_use_id": "toolu_...", "content": "..." | [...], "is_error": false}`。
4. **推理配置（`thinking` / `effort`）与多轮 `signature` 回传契约**：
   - **新旧两种请求形态**：Claude 4.7+ 及 Claude 5/Fable 系列已**废弃并拒绝（返回 400）**旧版手动预算 `thinking: {"type": "enabled", "budget_tokens": N}`，全面改用自适应推理 `thinking: {"type": "adaptive"}` + `output_config: {"effort": "low"|"medium"|"high"|"xhigh"|"max"}`。**极其关键的是：`Claude Code` 将任何未识别的模型 ID（如第三方自定义模型名）均视为最新 Claude 模型，默认发送 `thinking: {"type": "adaptive"}` 与 `output_config.effort`！**
   - **响应块与加密签名回传**：响应 `content` 数组包含 `{"type": "thinking", "thinking": "...", "signature": "..."}`（在 Claude 5+ 上 `display` 默认 `"omitted"`，此时 `thinking` 为空串 `""` 但 `signature` 仍携带完整加密推理状态）以及安全审查触发时的 `{"type": "redacted_thinking", "data": "..."}`。在工具调用循环（同一逻辑助手轮次的多步 API 往返）及多轮对话中，`Claude Code` 会将前序助手消息中的 `thinking`（含原样 `signature`）与 `redacted_thinking` 块**原封不动随 `tool_use` 一并回传**。
5. **流式 SSE（Server-Sent Events）事件状态机**：
   - 响应 `Content-Type` 必须为 `text/event-stream`，禁止整包缓冲。
   - 标准严格序列：
     1. `event: message_start`（含初始空 `content: []` 的 `Message` 对象与输入 `usage`）
     2. 按 `index` 递增的若干内容块：
        - `thinking` 块：`content_block_start` (`{"type":"thinking","thinking":"","signature":""}`) -> 0..N 个 `content_block_delta` (`thinking_delta`) -> **紧邻块结束前 1 个 `content_block_delta` (`signature_delta`)** -> `content_block_stop`
        - `redacted_thinking` 块：`content_block_start` 携带完整 `data`，无 delta，直接 `content_block_stop`
        - `text` 块：`content_block_start` -> 0..N 个 `text_delta` -> `content_block_stop`
        - `tool_use` 块：`content_block_start` (`{"type":"tool_use","id":"...","name":"...","input":{}}`) -> 0..N 个 `input_json_delta`（`partial_json` 字符串分片，需在 `content_block_stop` 时拼合解析为完整 JSON 对象） -> `content_block_stop`
     3. `event: message_delta`（携带最终 `delta.stop_reason` 如 `"end_turn"` / `"tool_use"` / `"max_tokens"`，以及**累计值** `usage`）
     4. `event: message_stop`
     5. 流期间任意位置穿插 `event: ping`（长推理期间维持看门狗不超时的唯一字节流）及异常时的 `event: error`。
6. **缓存控制字段 `cache_control`**：
   - 宿主按 `tools` -> `system` -> `messages` 顺序在关键静态前缀断点与会话内系统块上附加 `"cache_control": {"type": "ephemeral"}`（若启用 1 小时缓存则额外带 `"ttl": "1h"` 及 `anthropic-beta: extended-cache-ttl-...`）。响应 `usage` 通过 `cache_creation_input_tokens` 与 `cache_read_input_tokens` 报告命中情况（`total_input = cache_read + cache_creation + input_tokens`）。

### 4.2 切换到非 Anthropic 模型 `Endpoint` 时的 8 类高频协议报错与宿主重试交互

`Claude Code`（v2.1.121–v2.1.334+）内置了一套基于上游原始报错文本匹配的自动降级重试机制（[Automatic retry and error forwarding](https://code.claude.com/docs/en/llm-gateway-protocol#automatic-retry-and-error-forwarding)），但在对接第三方 OpenAI 兼容转换站（One API / New API / LiteLLM 等）或原生非 Claude 模型（DeepSeek、Qwen、GLM 等）时，以下 **8 类协议冲突** 最常触发失败或严重退化：

| 序号 | 典型报错现象 / 退化症状 | 协议根因（Claude Code 发送了什么 vs 第三方端点做了什么） | 客户端内置恢复边界与 NBCL 应对策略 |
| :--- | :--- | :--- | :--- |
| **1** | `400 Extra inputs are not permitted`（指向 `context_management`、`output_config`、`safeguards` 或工具字段 `strict` / `defer_loading`） | 宿主将 `ANTHROPIC_BASE_URL` 视为官方最新 API，发送全套预发布字段与对应 `anthropic-beta`；第三方转换网关采用闭合 Schema 校验直接拒绝未知字段 | 宿主虽能在匹配到特定官方 400 文案时自动剥离 `context_management`、`output_config.effort` 或 `defer_loading` 重试一次，但：(a) **对 `strict` 等非 `defer_loading` 工具字段不自动剥离，直接向用户报错**；(b) **一旦第三方中转站用自定义 JSON 信封改写了上游错误文案，宿主正则匹配失效，所有自动降级重试全部瘫痪**！<br>**NBCL 对策**：`Native` 模式自动配置 `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` + `CLAUDE_CODE_AUTO_MODE_SERVER=0`；`Gateway` 模式按 `Capability Registry` 在转发前白名单式精准裁剪未知字段与 beta 头 |
| **2** | `400` 指向 `thinking` 或 `Input tag 'adaptive' found` | 宿主对未识别模型 ID 默认发 `thinking: {"type": "adaptive"}`，而大量第三方转换器仅认识旧版 `thinking: {"type": "enabled", "budget_tokens": ...}` 或完全拒绝 `thinking` 字段 | 若返回标准不支持文案，宿主会尝试在 `adaptive` 与 `enabled` 间切换重试一次；但对完全不支持 `thinking` 的端点仍会失败。<br>**NBCL 对策**：`Native` 模式对非推理端点设 `CLAUDE_CODE_DISABLE_THINKING=1`；`Gateway` 模式在 `Canonical IR` 中将 `adaptive` + `output_config.effort` 无损映射为目标 Provider 的推理参数（如 OpenAI/兼容端点的 `reasoning_effort` 或 DeepSeek thinking 开关） |
| **3** | 多轮对话或工具调用第 2 轮起报 `400`（签名非法 / `thinking` 块结构错误）或模型丢失前序推理链 | 第 1 轮响应后，宿主在第 2 轮 `messages` 历史中回传 `thinking`（含 `signature`）与 `redacted_thinking`；非 Anthropic 端点无合法加密签名，或 DeepSeek Reasoner 要求工具循环内以 `reasoning_content` 字段回传思维链而粗暴转换器直接丢弃了 `thinking` 块 | 若收到未知 400/422 且请求含历史 `thinking` 块，宿主会做“原样重试 1 次 + 剥离历史 `thinking` 重试 1 次”的探测（造成 2 次额外失败请求开销！可通过 `CLAUDE_CODE_DISABLE_REPLAYED_THINKING_PROBE=1` 关闭）。<br>**NBCL 对策**：`Gateway` 本地维护会话级推理块与合成 `signature` 映射表，对不支持回传的 Provider 安全剥离，对要求回传 `reasoning_content` 的 Provider（如 DeepSeek V3.2/R1 工具循环）精准还原回填 |
| **4** | `400 Unexpected role "system"` 或会话中段指令丢失 | 宿主对未识别模型 ID 在 `messages` 数组中间插入 `role: "system"` 条目（甚至用于改 effort 的空内容 system 条目） | 宿主识别拒绝后会退回将文本合并进 `user` 消息重试（增加首轮失败往返）。<br>**NBCL 对策**：`Gateway` 根据目标 Provider 是否支持会话中段 `system` 角色，在序列化时自动降级转换为 `<system-reminder>` 包裹的 `user` 内容块 |
| **5** | 流式输出卡死、`API returned an empty or malformed response (HTTP 200)` 或 `The response above may be incomplete` | (a) 第三方网关缓冲整包响应或返回 HTML 错误页；(b) 流结束前漏发 `message_delta`（含 `stop_reason`）与 `message_stop`；(c) 深度思考耗时超 5 分钟且网关未发 SSE `ping` 保活触发看门狗断连 | 残缺流会被宿主判定为网络断连并可能重复重发整轮计费请求！<br>**NBCL 对策**：`Gateway` 流式状态机保底补齐标准 `message_start` -> `content_block_*` -> `message_delta` -> `message_stop` 闭环，并在等待上游首包/思考期间定时向 `Claude Code` 注入保活 `event: ping` |
| **6** | `400` 报 `max_tokens` 超上限或 `prompt token count exceeds limit`（且不触发自动压缩） | 宿主对未知模型默认假设 `1M` 上下文窗口与 `32000` `max_tokens`；外部模型实际窗口（如 64K/128K）或最大输出（如 8K/16K）更小，且中转改写了超长报错文案导致宿主无法触发 reactive `/compact` | 用户只能手动敲 `/compact`，且 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 无法设到 100K 以下。<br>**NBCL 对策**：按 `Model Profile` 自动注入准确的 `CLAUDE_CODE_MAX_CONTEXT_TOKENS` 与 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`；`Gateway` 在上游返回上下文超限错误时归一化为 Anthropic 标准 `prompt is too long` 错误格式以唤醒宿主自动压缩恢复 |
| **7** | 工具调用频繁报 `tool_use_error` 或 `400` 拒绝工具 `input_schema` | 外部模型弱于原生 Claude 的复杂 Schema 遵循能力：如将整数传成字符串、参数 JSON 截断、缺少必填字段，或上游拒绝复杂正则/嵌套 Schema | 如第 3.2 节所述，Schema 校验失败在进入 `PreToolUse` Hook 前即被宿主拦截报错，每错一次白白消耗一轮上下文与推理成本。<br>**NBCL 对策**：`Gateway` 响应侧依据请求中的 `tools[].input_schema` 对模型产出的 `tool_use.input` 执行确定性轻量类型强转与 JSON 修复后再吐给宿主 |
| **8** | 每轮全量计费、延迟随轮次线性暴增（缓存零命中） | 第三方转换网关把块数组形式的 `system` / `messages[].content` 拍平为普通字符串，或静默丢弃 `cache_control` 断点，且未映射目标 Provider 的前缀缓存状态 | 无报错但 Token 成本飙升 5–10 倍。<br>**NBCL 对策**：保持前缀字节级稳定（必要时设 `CLAUDE_CODE_ATTRIBUTION_HEADER=0`），并将上游返回的命中指标（如 OpenAI/DeepSeek `prompt_tokens_details.cached_tokens`）反向映射回 `usage.cache_read_input_tokens` 供宿主 `/usage` 正常观测 |

---

## 5. 对 NBCL 架构设计的直接工程启示

1. **双模式职责切分清晰且互补**：
   - **`Native Integration`（零代理轻量模式）** 完全可以通过「CLI `--settings` / `--plugin-dir` / `--append-system-prompt-file` + `SessionStart` / `PostModelSwitch` / `PreToolUse` / `Stop` Hooks + 预调优 `env` 参数包（`CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`、`CLAUDE_CODE_MAX_CONTEXT_TOKENS`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS`、`CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=0`）」解决**已原生暴露标准 Anthropic Messages 接口的合格端点**上的行为偏移、参数路径归一化与过早收尾问题。
   - **`Gateway Integration`（本地代理深度模式）** 则是解决**非 Anthropic 协议转换、实验字段/Beta 头精确剥离、`thinking`/`signature` 跨轮状态保持、SSE 流式完整性兜底与 `ping` 保活、以及 `PreToolUse` 之前的畸形 `tool_use.input` Schema 修复**的唯一可行路径。开启 `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` 后，本地网关可直接利用 `x-claude-code-request-class` 对主对话、子代理与后台辅助请求实施差异化路由与 `Task Profile` 调度。
2. **与 CC Switch 等 `Config Switcher` 无冲突协同策略**：
   - 由于 `settings.json` `"env"` 会覆盖 Shell 环境变量，NBCL 在启动托管会话时应优先通过最高非托管优先级的 `claude --settings <temp-or-generated-json>`（或 `.claude/settings.local.json`）注入代理 `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`，同时由本地网关读取用户原有的上游 URL 与密钥配置作为转发目标，做到**不覆盖、不污染、随时回退**用户的 `~/.claude/settings.json`。
3. **Windows 一等公民兼容规范**：
   - NBCL 生成的所有 `Claude Code` Hook 配置必须采用 **Exec Form（`"command": "node"`, `"args": [...]`）** 或带 `-NoProfile -ExecutionPolicy Bypass` 的显式调用，所有 Shell 拦截规则必须同时覆盖 `Bash|PowerShell`，所有文件路径检查必须先执行反斜杠归一化。

---

## 6. 一手参考来源清单（全部核验于 2026-12-05）

1. 本机 CLI 实测：`claude --version`（输出 `2.1.337 (Claude Code)`）与 `claude --help`（只读参数核验）。
2. Anthropic Claude Code Docs — *Settings files and precedence*: https://code.claude.com/docs/en/settings
3. Anthropic Claude Code Docs — *All settings (Settings reference)*: https://code.claude.com/docs/en/settings-reference
4. Anthropic Claude Code Docs — *Environment variables*: https://code.claude.com/docs/en/env-vars
5. Anthropic Claude Code Docs — *Model configuration*: https://code.claude.com/docs/en/model-config
6. Anthropic Claude Code Docs — *CLI reference*: https://code.claude.com/docs/en/cli-reference
7. Anthropic Claude Code Docs — *Other LLM gateways*: https://code.claude.com/docs/en/llm-gateway
8. Anthropic Claude Code Docs — *Connect Claude Code to an LLM gateway*: https://code.claude.com/docs/en/llm-gateway-connect
9. Anthropic Claude Code Docs — *Claude Code gateway compatibility guide*: https://code.claude.com/docs/en/llm-gateway-protocol
10. Anthropic Claude Code Docs — *How Claude remembers your project (CLAUDE.md, AGENTS.md & rules)*: https://code.claude.com/docs/en/memory
11. Anthropic Claude Code Docs — *Output styles*: https://code.claude.com/docs/en/output-styles
12. Anthropic Claude Code Docs — *Hooks reference*: https://code.claude.com/docs/en/hooks
13. Anthropic Claude Code Docs — *How Claude Code uses prompt caching*: https://code.claude.com/docs/en/prompt-caching
14. Anthropic Claude API Docs — *Thinking*: https://platform.claude.com/docs/en/build-with-claude/thinking
15. Anthropic Claude API Docs — *Extended thinking*: https://platform.claude.com/docs/en/build-with-claude/extended-thinking
16. Anthropic Claude API Docs — *Thinking in tool and multi-turn workflows*: https://platform.claude.com/docs/en/build-with-claude/thinking-tool-workflows
17. Anthropic Claude API Docs — *Streaming messages*: https://platform.claude.com/docs/en/build-with-claude/streaming
18. Anthropic Claude API Docs — *Prompt caching*: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
19. Anthropic Claude API Docs — *Define tools*: https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools
