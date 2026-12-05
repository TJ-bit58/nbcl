# Codex CLI 宿主接入表面核验报告：自定义 Provider、指令分层、原生 Hooks 与外部模型适配边界

- **对应决策单**：[`.scratch/nbcl-mvp/issues/02-codex-cli-host-surface.md`](../../.scratch/nbcl-mvp/issues/02-codex-cli-host-surface.md)
- **核验基准环境**：Windows 本机 `codex-cli 0.172.0`（通过无副作用只读命令 `codex --version`、`codex --help`、子命令 `--help` 以及指向空白临时目录 `$TEMP\nbcl-*` 的离线 `codex features list`、`codex debug models`、`codex debug prompt-input` 实测核验；同期上游公开仓库最新 Release 为 `rust-v0.174.0`；全程未读取 `~/.codex/auth.json`、`~/.codex/config.toml` 或任何用户凭据文件）
- **核验日期**：2026-12-05
- **术语约定**：严格遵循仓库根目录 [`GLOSSARY.md`](../../GLOSSARY.md)（统一使用 `Host`、`Provider`、`Endpoint`、`Config Switcher`、`Native Integration`、`Gateway Integration`、`Host Config Adapter`、`Host Protocol Adapter`、`Provider Adapter`、`Canonical IR`、`Host Profile`、`Model Profile`、`Task Profile`、`Behavior Rule`、`Capability Registry`、`Prompt Addendum` 等领域术语）。

---

## 执行摘要（Executive Summary）

针对 `Codex CLI`（本机 `0.172.0`）作为 NBCL 核心目标 `Host` 的一手官方文档、`openai/codex` 仓库规范及本机离线实测核验表明：2026 年的 `Codex CLI` 已完成向 **纯 Responses API 协议栈**、**独立文件化 Profile（V2）** 与 **14 事件原生生命周期 Hooks** 的演进。对 NBCL 架构具有决定性影响的四项核心事实如下：

1. **`wire_api = "chat"` 已彻底移除，`Gateway Integration` 是对接非 Responses 端点的刚需**：自 2026 年 2 月起（参见 `openai/codex` Discussion `#7782`），`Codex CLI` 硬性移除了 Chat Completions 协议支持；在本机 `0.172.0` 中设置 `wire_api = "chat"` 会立即报错退出（``Error: `wire_api = "chat"` is no longer supported``）。`wire_api = "responses"` 是唯一合法值（`POST <base_url>/responses`）。因此，任何仅暴露 `/v1/chat/completions` 或 Anthropic `/v1/messages` 的外部 `Endpoint`（如 DeepSeek 官方原生 Chat 端点、部分 OpenCode Go 路由或老旧中转站）**无法通过 `Native Integration` 直连 `Codex CLI`**，必须经由 NBCL `Gateway Integration` 完成 `OpenAI Responses <-> Canonical IR <-> Provider API` 的有状态桥接。
2. **Profile V2 独立文件机制与项目级安全屏蔽列表（与 `Config Switcher` 无冲突协同的关键）**：
   - 自 Codex `0.134.0+` 起，`config.toml` 内的旧式 `[profiles.<name>]` 表与顶层 `profile = "<name>"` 选择器**已废弃失效**；`0.172.0` 采用 **Profile V2 独立覆盖文件** `$CODEX_HOME/<profile-name>.config.toml`（通过 `--profile <name>` 叠加在 `~/.codex/config.toml` 之上）。这使 NBCL 的 `Host Config Adapter` 可以生成独立的 `~/.codex/nbcl-<preset>.config.toml` 及配套 `model_catalog_json`，**零侵入避开 CC Switch 等 `Config Switcher` 对主文件 `~/.codex/config.toml` 的读写控制权**。
   - 安全边界上，项目级 `.codex/config.toml` 中的 `model_provider`、`model_providers`、`openai_base_url`、`notify`、`profile`、`profiles`、`otel` 等路由与凭据敏感键会被宿主**强制忽略并打印启动警告**；NBCL 绝不能试图通过写入仓库 `.codex/config.toml` 来切换 `Provider` 或注入本地网关地址。
3. **增量行为指令（`Prompt Addendum`）的“追加 vs 替换”精确边界**：
   - 本机 `codex debug prompt-input` 离线实测证实：**`model_instructions_file` 会整段替换宿主内置的 `You are Codex...` 基础系统/开发者指令**（不可用于增量注入，除非特意为外部模型提供全量替代底座）；`AGENTS.override.md` 会在同目录级别**屏蔽原有的 `AGENTS.md`**；`project_doc_fallback_filenames` 仅在目录缺失 `AGENTS.md` 时才回退生效。
   - 不破坏用户 `~/.codex/AGENTS.md` 与仓库 `AGENTS.md` 的**真正零侵入增量通道**为：① 配置层 `developer_instructions`（通过 Profile V2 文件或 `-c developer_instructions=...` 注入为独立的 `role=developer` 消息块，位于内置底座指令之后、`<skills_instructions>` 之前）；② 运行态 `SessionStart` / `SubagentStart` / `UserPromptSubmit` Hooks 返回的 `additionalContext`（动态追加开发者上下文，默认单 Handler 阈值约 `2,500` tokens，可通过 `additionalContextLimit` 调高）。
4. **原生 Hooks 已稳定上线（14 个事件），但模型目录（Model Catalog）与工具方言差异构成外部模型核心摩擦点**：
   - `codex-cli 0.172.0` 中 `features.hooks = true` 已默认稳定开启，支持 `SessionStart`、`PreToolUse`（含 `updatedInput` 改写）、`PostToolUse`、`PreCompact`、`Stop` 等 14 个事件，但要求非托管 Hook 通过**内容哈希信任审批（`/hooks`）**后方可执行，且相比 `Claude Code`（34 事件）缺少 `PostModelSwitch`、`prompt`/`agent` 型 Handler 与 `PostToolUse` 工具输出原位替换（`updatedMCPToolOutput`）。
   - 更深层的摩擦在于 **Model Catalog 与工具方言绑定**：内置 GPT-6.2 模型默认开启 `tool_mode = "code_mode_only"`（V8 JS 沙箱 `type: "custom"` `exec` 工具 + `namespace` 增量工具集）及 `apply_patch_tool_type = "freeform"`（Lark 上下文无关文法补丁工具），且默认开启 `zstd` 请求体压缩（`features.enable_request_compression = true`）；而未知外部模型 ID（如 `deepseek-reasoner`）若不提供自定义 `model_catalog_json`，则会丢失内置 `You are Codex...` 编码底座指令并退化为通用能力假设。同时，DeepSeek 思维链多轮工具调用强制要求回传 `reasoning_content`（与 Responses API 的不透明 `encrypted_content` 冲突），Windows 本机则固定运行于 PowerShell + `unified_exec`（ConPTY 可恢复会话）与三态原生沙箱（`mxc` / `elevated` / `unelevated`）之下。

---

## 1. 自定义 Provider、Profile V2 与协议配置规范

### 1.1 配置分层优先级与项目级安全屏蔽列表

`Codex CLI` 与 IDE 扩展共享基于 `CODEX_HOME`（默认 `~/.codex`，Windows 下即 `%USERPROFILE%\.codex`）的 TOML 配置栈。配置值按以下 **7 层优先级（由高到低）** 解析（来源：[Config basics - Configuration precedence](https://learn.chatgpt.com/docs/config-file/config-basic#configuration-precedence)、[Configuration Reference](https://learn.chatgpt.com/docs/config-file/config-reference)，核验日期：2026-12-05）：

1. **CLI 启动标志与 `-c` / `--config <key=value>` 单次覆盖**（支持点号嵌套路径，如 `-c model_providers.nbcl.base_url="http://127.0.0.1:8787/v1"`；值按 TOML 解析，解析失败时回退为字面量字符串；本机 `codex --help` 实测确认）。
2. **受信任项目的级联配置 `.codex/config.toml`**：从项目根（默认按 `project_root_markers = [".git"]` 向上查找）向下遍历至当前工作目录 `cwd`，越靠近 `cwd` 优先级越高。**仅当项目处于 `trusted` 状态时加载**；未信任项目完全跳过项目级 `.codex/`（含配置、Hooks 与 `.rules`）。
3. **Profile V2 独立配置文件**：通过 `-p` / `--profile <name>` 选中的 `$CODEX_HOME/<name>.config.toml`。
4. **用户级主配置**：`$CODEX_HOME/config.toml`（即 `~/.codex/config.toml`）。
5. **云端工作区下发默认配置**（登录 ChatGPT 企业工作区且启用云端策略时）。
6. **系统级默认配置**：Windows 下为 `%ProgramData%\OpenAI\Codex\config.toml`，Unix 下为 `/etc/codex/config.toml`。
7. **宿主内置默认值**。

> **管理员强制约束层（`requirements.toml`）**：独立于上述默认值合并栈之外，企业管理员可通过 MDM、云端策略或系统级 `requirements.toml` 施加不可由用户覆盖的上限约束（例如锁定 `allowed_approval_policies`、`allow_managed_hooks_only = true`、强制固定 `[model_providers.<id>]` 定义或禁用不安全沙箱）。

#### 项目级 `.codex/config.toml` 的硬性安全屏蔽红线
为防止恶意或共享仓库劫持本机凭据路由与遥测命令，`Codex CLI` 在项目级 `.codex/config.toml` 中**硬编码忽略以下键并输出启动警告**（来源：[Advanced Configuration - Project config files](https://learn.chatgpt.com/docs/config-file/config-advanced#project-config-files-codexconfigtoml)、[Configuration Reference](https://learn.chatgpt.com/docs/config-file/config-reference#configtoml)，核验日期：2026-12-05）：
- 路由与鉴权类：`model_provider`、`model_providers`、`openai_base_url`、`chatgpt_base_url`、`experimental_realtime_ws_base_url`、`apps_mcp_product_sku`
- Profile 选择类：`profile`、`profiles`
- 本机命令执行与遥测类：`notify`、`otel`

**对 NBCL 的架构约束**：`Host Config Adapter` 绝不能将 `model_providers` 或本地网关地址写入项目目录 `.codex/config.toml`，所有 `Provider` / `Endpoint` 定义必须落在用户级 `$CODEX_HOME/config.toml`、独立 `$CODEX_HOME/<profile>.config.toml` 或启动命令行 `-c` 参数中。

---

### 1.2 Profile V2 独立文件机制（`0.134.0+` 重大变更）与 `Config Switcher` 协同

许多早期社区教程仍示范在 `~/.codex/config.toml` 内编写 `[profiles.my_provider]` 与顶层 `profile = "my_provider"`，但官方文档与本机 `0.172.0` CLI 已明确废弃该机制（来源：[Advanced Configuration - Profiles](https://learn.chatgpt.com/docs/config-file/config-advanced#profiles)，本机 `codex --help` 第 88 行 `-p, --profile <CONFIG_PROFILE_V2>` 实测确认，核验日期：2026-12-05）：

- **废弃项**：自 **Codex `0.134.0`** 起，`--profile` **不再读取** `config.toml` 中的 `[profiles.<profile-name>]` 表，顶层 `profile = "<profile-name>"` 选择器也**不再支持**。
- **现行规范（Profile V2）**：每个 Profile 是位于 `$CODEX_HOME` 下与 `config.toml` 同级的独立 TOML 文件 `$CODEX_HOME/<profile-name>.config.toml`（名称仅限字母、数字、连字符 `-`、下划线 `_`）。文件内**直接书写顶层配置键**（包括 `model`、`model_provider`、`[model_providers.<id>]`、`model_catalog_json`、`developer_instructions` 等），不得再包裹 `[profiles.<name>]` 表头：
  ```toml
  # %USERPROFILE%\.codex\nbcl-deepseek.config.toml
  model = "deepseek-reasoner"
  model_provider = "nbcl_gateway"
  model_catalog_json = 'C:\Users\me\.codex\nbcl-catalogs\deepseek.models.json'
  web_search = "disabled"

  [model_providers.nbcl_gateway]
  name = "NBCL Local Gateway"
  base_url = "http://127.0.0.1:43180/v1"
  env_key = "NBCL_GATEWAY_TOKEN"
  wire_api = "responses"
  ```
- **对 `Config Switcher`（如 CC Switch）无冲突共存的价值**：当用户使用 CC Switch 直接改写主文件 `~/.codex/config.toml` 的顶层 `model` / `model_provider` 时，NBCL 完全无需篡改主文件，只需维护专属的 `~/.codex/nbcl-*.config.toml` 供 `codex --profile nbcl-deepseek`（或包装命令/快捷方式）按层叠加；在 `codex exec` 自动化场景下还可使用 `--ignore-user-config` 彻底隔离用户主配置。

> **TOML 语法易错警示**：官方文档多次强调（[Connect to a gateway](https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway#configure-the-provider)），在手工或程序化合并 `config.toml` 时，`model`、`model_provider`、`model_catalog_json`、`web_search`、`developer_instructions` 等顶层标量键**必须出现在第一个 `[table]` 表头之前**；否则 TOML 解析器会将其归入前一个子表（如 `[model_providers.xxx]`）下，导致顶层配置静默失效（若开启 `--strict-config` 则直接报未知字段错误）。

---

### 1.3 `[model_providers.<id>]` 完整字段规范与鉴权矩阵

来源：[Configuration Reference - `model_providers`](https://learn.chatgpt.com/docs/config-file/config-reference#configtoml)、[Advanced Configuration - Custom model providers](https://learn.chatgpt.com/docs/config-file/config-advanced#custom-model-providers)、[Authentication - Alternative model providers](https://learn.chatgpt.com/docs/auth#alternative-model-providers)、[Connect to a gateway](https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway)（核验日期：2026-12-05）：

- **保留 Provider ID（禁止覆盖）**：`openai`、`ollama`、`lmstudio`、`amazon-bedrock`、`amazon-bedrock-runtime`、`gcp` 为宿主内置保留 ID，不可在 `[model_providers.<id>]` 中重定义内置 `openai`（若仅需将内置 OpenAI Provider 指向代理 URL，应使用顶层键 `openai_base_url = "https://..."`）。

| 字段路径 | 类型 / 取值 | 默认值 | 精确行为与约束说明 |
| :--- | :--- | :--- | :--- |
| `name` | `string` | — | Provider 在 `/status`、`/config` 及桌面端选择器中的展示名称 |
| `base_url` | `string` | — | API 根地址（通常以 `/v1` 结尾，如 `"https://gateway.example.com/v1"`，宿主向 `<base_url>/responses` 发起请求） |
| `wire_api` | `"responses"` | `"responses"` | **唯一合法值**（省略时默认为 `"responses"`）。设置 `"chat"` 在 `0.172.0` 中直接触发硬错误退出 |
| `env_key` | `string` | — | 存放 API Key 的**环境变量名称**（如 `"DEEPSEEK_API_KEY"`），宿主读取该环境变量并以 `Authorization: Bearer <val>` 发送。切勿在此填真实密钥字符串 |
| `env_key_instructions` | `string` | — | 当 `env_key` 指定的环境变量缺失时向用户展示的配置提示文案 |
| `http_headers` | `map<string,string>` | — | 随每次模型请求附加的静态 HTTP 头（如路由标识头 `x-portkey-config`） |
| `env_http_headers` | `map<string,string>` | — | 值取自本地环境变量名的动态 HTTP 头（如 `{ "X-API-Key" = "MY_GATEWAY_KEY" }`）；当环境变量存在且非空时注入，推荐用于非 Bearer 自定义鉴权头 |
| `query_params` | `map<string,string>` | — | 附加到请求 URL 的查询参数（如 Azure OpenAI 的 `{ api-version = "2025-04-01-preview" }`） |
| `requires_openai_auth` | `boolean` | `false` | 设为 `true` 时复用本机已登录的 ChatGPT 订阅令牌或 OpenAI API Key 作为 `Authorization` 头（此时**忽略 `env_key`**），适合支持双凭据转发的企业网关 |
| `experimental_bearer_token` | `string` | — | 直接在 TOML 中硬编码 Bearer Token（官方明确标记不推荐，仅限纯本地无密调试，优先用 `env_key`） |
| `auth` | `table` | — | 命令式动态凭据助手：`command`（必填，Windows 下须写绝对路径，无 `stdin`，向 `stdout` 打印单枚 Token）、`args`（数组）、`cwd`、`timeout_ms`（默认 `5000`）、`refresh_interval_ms`（默认 `300000`，设 `0` 则仅在 401 重试时刷新）。**禁止与 `env_key`、`experimental_bearer_token`、`requires_openai_auth` 混用** |
| `gateway_oauth` | `table` | — | 原生网关 OAuth（PKCE 浏览器登录或 `device_authorization_url` 设备码登录），支持 `delivery = { kind = "cookie" \| "header", ... }` 及 `credential_export` 子表；`0.166.0+` 仅网关鉴权时默认走 `Authorization: Bearer` |
| `model_catalog_url` | `string` | — | 指向返回 Codex `ModelsResponse` 格式的远程模型目录完整 URL（不自动拼接 `/models`，且拒绝 HTTP 重定向；若同时配置了顶层 `model_catalog_json`，本地文件优先并阻断远程拉取） |
| `request_max_retries` | `number` | `4` | HTTP 请求失败最大重试次数 |
| `stream_max_retries` | `number` | `5` | SSE 流中断最大重连次数 |
| `stream_idle_timeout_ms` | `number` | `300000` | SSE 流空闲超时（毫秒，默认 5 分钟；对接长思维链慢速外部模型时可按需调大） |
| `supports_websockets` | `boolean` | — | 声明该 Provider 是否支持 Responses API WebSocket 传输（注：本机 `0.172.0` `features list` 显示 `responses_websockets` / `responses_websockets_v2` 均处于 `removed` 状态，HTTP SSE 为当前主传输路径） |
| `supports_standalone_web_search` | `boolean` | `false` | 声明自定义 Provider 是否支持独立 Web Search 端点（对应功能仍在开发中，默认关闭） |
| `capabilities.external_web_access` | `boolean` | — | 声明 Provider 托管的 Web Search 是否可访问实时公网 |
| `capabilities.remote_compaction` | `"unsupported" \| "v2"` | — | 上下文压缩协议：`"unsupported"` 强制走客户端本地历史压缩；`"v2"` 通过 Responses 协议发送远程压缩请求 |

> **环境变量补充说明**（来源：[Environment variables](https://learn.chatgpt.com/docs/config-file/environment-variables)）：`Codex CLI` 本身仅直接读取少量固定公共环境变量——`CODEX_HOME`（目录须预先存在）、`CODEX_SQLITE_HOME`、`CODEX_API_KEY`（专供 `codex exec` / `review` / SDK 非交互进程注入 OpenAI API Key）、`CODEX_ACCESS_TOKEN`、`CODEX_CA_CERTIFICATE` / `SSL_CERT_FILE`（企业自签名 TLS 根证书，可用于信任本地 HTTPS 网关）及 `RUST_LOG`。第三方 Provider 的密钥环境变量名完全由 `[model_providers.<id>].env_key` 自定义声明。

---

### 1.4 `wire_api` 协议演进结论与 Responses 独尊约束

- **历史背景与移除时间线**：`Codex CLI` 早期曾支持 `wire_api = "chat"`（对接 `/v1/chat/completions`），自 2025 年底起标记为 Deprecated，并于 **2026 年 2 月正式硬移除**（来源：GitHub Discussion [`openai/codex#7782`](https://github.com/openai/codex/discussions/7782)、[Configuration Reference - `model_providers..wire_api`](https://learn.chatgpt.com/docs/config-file/config-reference#configtoml)）。
- **本机 `codex-cli 0.172.0` 离线实测验证**：
  执行 `codex debug prompt-input -c 'model_provider="testp"' ... -c 'model_providers.testp.wire_api="chat"'` 立即退出并返回：
  ```text
  Error: `wire_api = "chat"` is no longer supported.
  How to fix: set `wire_api = "responses"` in your provider config.
  More info: https://github.com/openai/codex/discussions/7782
  in `model_providers.testp.wire_api`
  ```
- **协议级影响**：
  1. 连本地开源推理参数 `--oss`（支持 `--local-provider ollama` 或 `lmstudio`）在现行版本中也依赖 Ollama / LM Studio 新版提供的 `/v1/responses` 兼容层，而非旧版 `/v1/chat/completions`。
  2. 官方文档明确指出（[Advanced Configuration](https://learn.chatgpt.com/docs/config-file/config-advanced#model-reasoning-verbosity-and-limits)、[Gateway compatibility requirements](https://learn.chatgpt.com/docs/enterprise/gateway-compatibility#requests-and-endpoints)）：一个可用的 `/v1/chat/completions` 或 `/v1/messages` 端点**不构成** Responses 兼容性；网关必须受理 `POST <base_url>/responses`，支持增量 SSE 流及终止事件 `response.completed`，并完整保留多轮回放消息、`function_call` 与 `function_call_output` 调用链。

---

## 2. 增量行为指令（`Prompt Addendum`）分层与“追加 vs 替换”机制

### 2.1 本机 `codex debug prompt-input` 实测揭示的完整提示词组装序列

为精确区分各配置项到底是**“增量追加（Additive）”**还是**“覆盖替换（Replacement）”**，我们在隔离的空白临时目录（`$CODEX_HOME` 与模拟 Git 仓库均位于 `%TEMP%`）中运行 `codex-cli 0.172.0` 的 `codex debug prompt-input` 进行了交叉对照实验。实测揭示宿主向模型发送的 `input` 序列（按先后顺序）如下：

1. **`[Item 0]` `role=developer, type=additional_tools`**（仅当模型启用 `code_mode` / 命名空间增量工具时出现，如默认 `gpt-6.2-sol`）：注入 `functions`（含 V8 JS `exec` 工具）、`clock`、`collaboration` 工具命名空间定义。
2. **`[Item 1]` `role=developer, type=message`（内置底座模型指令层）**：
   - **默认状态（已知内置模型）**：注入模型专属底座指令（如 `You are Codex, an agent based on GPT-6... # Personality ...`，约 25.9 KB）。
   - **配置了 `model_instructions_file` 时**：**整条消息被替换为该文件的文本内容！宿主内置的 25.9 KB 角色设定、工作流规范与工具使用准则全部丢失！**
   - **选择了未知外部模型 ID（如 `deepseek-reasoner`）且未配置 `model_catalog_json` / `model_instructions_file` 时**：实测该条目直接缺省（或仅退化为最小通用指令），导致外部模型失去完整的 Codex 软件工程行为引导！
3. **`[Item 2]` `role=developer, type=message`（开发者扩展指令与运行环境契约层）**：按顺序拼接以下 `input_text` 分片：
   - `part[0]`：**`developer_instructions` 配置项文本**（当设置时作为首个分片注入，**完全不覆盖 `[Item 1]` 内置底座，也不影响后续分片**）；
   - `part[1]`：`<skills_instructions>...</skills_instructions>`（已启用 Skills 的名称、描述与 `SKILL.md` 路径索引）；
   - `part[2]`：`<permissions instructions>...</permissions instructions>`（当前 `sandbox_mode`、网络访问与审批升级策略说明）；
   - `part[3]`：`<collaboration_mode>...</collaboration_mode>`（Default / Plan 模式说明）。
4. **`[Item 3 & 4]` `role=developer, type=message`（多代理角色与委派约束层）**：注入 `<multi_agent_role>` 与 `<multi_agent_mode>`（声明除非用户或 `AGENTS.md`/Skill 显式要求，否则禁止主动派生子代理）。
5. **`[Item 5]` `role=user, type=message`（`AGENTS.md` 指令链与工作区环境上下文层）**：
   - `part[0]`：包裹在 `# AGENTS.md instructions for <cwd>\n\n<INSTRUCTIONS>\n...\n</INSTRUCTIONS>` 中的合并文档（全局 `~/.codex/AGENTS.md` 与项目各级 `AGENTS.md` 之间以 `--- project-doc ---` 分隔拼接）；
   - `part[1]`：`<environment_context>`（包含 `<cwd>`、`<shell>powershell</shell>`、`<current_date>`、`<timezone>` 等）。
6. **`[Item 6+]`**：`SessionStart` / `UserPromptSubmit` Hooks 动态注入的开发者上下文及真实用户输入消息。

---

### 2.2 各指令注入通道的“追加 vs 替换”与侵入性精确对比

来源：[Custom instructions with AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md)、[Configuration Reference](https://learn.chatgpt.com/docs/config-file/config-reference) 及本机 `0.172.0` 实测（核验日期：2026-12-05）：

| 机制 / 配置键 | 所在角色与位置 | 对内置底座指令的影响 | 对全局/项目 `AGENTS.md` 的影响 | 对 NBCL 注入 `Prompt Addendum` 的适用性评估 |
| :--- | :--- | :--- | :--- | :--- |
| **`developer_instructions`**（TOML 字符串或 CLI `-c`） | `role=developer`（`[Item 2]` 首分片） | **纯追加（保留内置底座）** | **零影响（完全保留）** | **首选静态注入通道**。放入 `$CODEX_HOME/nbcl-*.config.toml` 或 `-c developer_instructions=...` 即可无损注入 `Prompt Addendum`。注意：不同配置层的同名标量键会按优先级覆盖，若用户主配置已设 `developer_instructions`，`Host Config Adapter` 需先读取合并再写入 Profile 层 |
| **`SessionStart` / `SubagentStart` / `UserPromptSubmit` Hooks**（`stdout` 或 `additionalContext`） | 运行态动态追加为额外 `developer` 上下文 | **纯追加（保留内置底座）** | **零影响（完全保留）** | **首选动态注入通道**。可读取输入 JSON 中的 `"model"` 字段（Codex 专属扩展字段！）按当前模型动态匹配 `Model Profile` 组装 `Behavior Rule`，且支持 `compact` 压缩后立即重注入。需首次 `/hooks` 信任审批（或托管层下发） |
| **`model_catalog_json`** 中的 `base_instructions` / `model_messages` | `role=developer`（`[Item 1]` 模型底座层） | **按模型 ID 精确定义底座** | **零影响（完全保留）** | **外部自定义模型必备补偿通道**。当 `model = "deepseek-reasoner"` 等非内置名称时，通过本地 Catalog 为其补齐适配后的软件工程底座指令、真实 `context_window` 与 `function` 工具模式 |
| **`~/.codex/AGENTS.md`**（全局指令文件） | `role=user`（`<INSTRUCTIONS>` 首段） | 保留内置底座 | 与仓库 `AGENTS.md` 拼接，但**会直接改动用户个人全局文件** | **次选（需标记块管理）**。若采用，必须仅维护 `<!-- NBCL:BEGIN --> ... <!-- NBCL:END -->` 受管段落且受 `project_doc_max_bytes`（默认 `32 KiB`）总预算限制 |
| **`AGENTS.override.md`**（全局 `~/.codex/` 或仓库目录内） | `role=user`（同级最高优先） | 保留内置底座 | **破坏性屏蔽同目录 `AGENTS.md`！**（每级目录最多只选一个非空文件，命中 `override` 即跳过 `AGENTS.md`） | **严禁 NBCL 自动创建**。在仓库根目录创建 `AGENTS.override.md` 会直接导致仓库自身的 `AGENTS.md` 被宿主完全忽略！ |
| **`project_doc_fallback_filenames`**（如 `[".nbcl-rules.md"]`） | `role=user`（目录回退列表） | 保留内置底座 | **仅当该目录不存在 `AGENTS.override.md` 和 `AGENTS.md` 时才读取！** | **不适用**。只要目标仓库已存在 `AGENTS.md`（如本仓库及绝大多数现代 Agent 仓库），回退文件名就会被完全跳过 |
| **`model_instructions_file`**（TOML 路径） | `role=developer`（直接接管 `[Item 1]`） | **破坏性整段替换内置底座指令！**（注：尽管文档简述写“instead of `AGENTS.md`”，实测 `0.172.0` 仍加载 `AGENTS.md`，但彻底抹除了内置 Codex 角色与工具指令） | 实测保留 `AGENTS.md`，但丢失宿主内置系统提示词 | **禁止用于常规增量规则注入**。仅在极端场景下需彻底重写模型底层系统提示词时才可审慎使用 |
| **`personality = "none"`** | 修改 `[Item 1]` 内置模板 | 仅剔除内置底座中的 `# Personality` 段落（其余编码/工具指令保留） | 零影响 | 可选辅助开关（对不适应拟人化语气或需节省前置 Token 的外部模型可设为 `"none"`） |
| **`instructions`**（TOML 顶层键） | — | 官方标记 `Reserved for future use`（不生效） | — | **切勿使用** |

> **`AGENTS.md` 字节上限细节**：全局与项目路径上所有选中的 `AGENTS.md` 文件按从根到 `cwd` 顺序合并，默认总上限 `project_doc_max_bytes = 32768`（32 KiB），超限即停止追加后续目录文件。使用 `developer_instructions` 或 Hooks `additionalContext` 注入 NBCL `Prompt Addendum` 的另一大优势是**完全不挤占仓库自身 `AGENTS.md` 的 32 KiB 发现配额**！

---

## 3. 生命周期扩展点现状（原生 `Hooks` 体系 vs `notify` vs `Claude Code`）

### 3.1 `codex-cli 0.172.0` 原生生命周期 Hooks 全景与 `notify` 定位

早期版本中 `Codex CLI` 仅提供单一的回合结束回调 `notify`；**截至 `codex-cli 0.172.0`，完整的原生生命周期 `Hooks` 框架不仅已落地，且特性开关 `features.hooks` 处于 `stable = true`（默认开启）状态**（来源：[Hooks](https://learn.chatgpt.com/docs/hooks)、[Configuration Reference - `hooks`](https://learn.chatgpt.com/docs/config-file/config-reference#configtoml)，本机 `codex features list` 第 97 行 `hooks stable true` 实测确认，核验日期：2026-12-05）。

#### （1）旧版 `notify` 与新版 `Hooks` 的并存关系
- **`notify`（顶层数组，如 `notify = ["python3", "/path/to/notify.py"]`）**：仅在用户级 `~/.codex/config.toml` 生效（项目级忽略）；通过**命令行最后一个参数 `argv[1]`**（而非 `stdin`）传入单段 JSON，目前仅触发 `"type": "agent-turn-complete"`（含 `thread-id`、`turn-id`、`cwd`、`input-messages`、`last-assistant-message`），纯单向通知、无法阻断或注入上下文，适合桌面提醒或简单 Webhook。
- **原生 `Hooks`（`hooks.json` 或 `config.toml` 内联 `[[hooks.<Event>]]`）**：覆盖完整 Agent 循环的 **14 个生命周期事件**，通过 **`stdin` JSON 输入 + `stdout` JSON / 退出码输出** 进行双向控制与上下文注入。
  - **查找作用域**：系统级（Windows `%ProgramData%\OpenAI\Codex\hooks.json`，Unix `/etc/codex/hooks.json`）、用户级（`$CODEX_HOME/hooks.json` 或 `config.toml`）、受信任项目级（`.codex/hooks.json` 或 `.codex/config.toml`）、已启用插件（`.codex-plugin/plugin.json` 或 `hooks/hooks.json`，自动注入 `PLUGIN_ROOT`、`PLUGIN_DATA` 并兼容注入 `CLAUDE_PLUGIN_ROOT`、`CLAUDE_PLUGIN_DATA`）以及企业 `requirements.toml` 托管层。所有匹配层的 Hook 会**并发启动、合并执行**（同一层切勿同时写 `hooks.json` 与内联 `[hooks]`，否则会重复加载两次并报警）。

#### （2）14 个原生 Hook 事件能力矩阵
来源：[Hooks - Matcher patterns & Event reference](https://learn.chatgpt.com/docs/hooks#matcher-patterns)（核验日期：2026-12-05）：

| 阶段 | 事件名称 | 触发时机与 `matcher` 过滤对象 | 能否阻断 / 控制流向 | 能否向模型注入上下文 | 能否改写工具参数 / 输出 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **会话与子代理启停** | `SessionStart` | 会话启动、恢复、清空、压缩后或分叉时（`matcher` 匹配 `source`: `startup\|resume\|clear\|compact\|fork`） | `source: "compact"` 时返回 `continue: false` 可中止压缩后的自动续写轮次 | **能**（纯文本 `stdout` 或 `hookSpecificOutput.additionalContext` 均作为额外 `developer` 上下文注入；自动压缩在轮次中途发生时也会立即送达续写请求！） | 否 |
| | `SessionEnd` | 主会话关闭、归档/删除或空闲无客户端连接满 30 分钟时（子代理不触发；强制同步执行，默认超时 1s、上限 3s，不支持 `mcp_tool`） | 否（纯通知清理） | 否 | 否 |
| | `SubagentStart` | 子代理启动时（`matcher` 匹配 `agent_type`） | 否（`continue: false` 不会阻止子代理启动） | **能**（纯文本 `stdout` 或 `additionalContext` 注入该子代理的 `developer` 上下文） | 否 |
| | `SubagentStop` | 子代理准备结束时（`matcher` 匹配 `agent_type`；`stdout` 必须为合法 JSON，纯文本报错） | **能**（`decision: "block"` + `reason` 或 `exit 2` 迫使子代理继续迭代；`continue: false` 优先停止） | 续写 `reason` 作为新提示词送入子代理 | 否 |
| **用户输入与模型请求** | `UserPromptSubmit` | 用户提示词即将发送前（忽略 `matcher`） | **能**（`decision: "block"` + `reason` 或 `exit 2` 拦截提示词） | **能**（纯文本 `stdout` 或 `additionalContext` 注入额外 `developer` 上下文） | 否（不可直接改写原 `prompt` 文本） |
| | `PreModelRequest` | 每次向模型发起请求尝试前（含同轮重试；忽略 `matcher`） | **否**（纯诊断记录，不可阻断请求） | **否**（输出不会改变模型上下文） | 否 |
| | `PostModelRequest` | 每次模型请求尝试结束时（含 `status`: `completed\|failed\|cancelled`、`error`、`token_usage`） | **否**（纯诊断记录） | **否** | 否 |
| **工具执行与权限审批** | `PreToolUse` | 本地函数工具执行前（覆盖 `Bash` [含 `exec_command`]、`apply_patch` [可用 `Edit\|Write` 匹配]、MCP 工具及其他本地函数工具；**不覆盖托管 `WebSearch` 及后续 `write_stdin` 轮询**） | **能**（`permissionDecision: "deny"`、旧式 `decision: "block"` 或 `exit 2` 拦截调用并将原因反馈模型） | **能**（`hookSpecificOutput.additionalContext` 注入不阻断的模型可见上下文） | **能**（`permissionDecision: "allow"` + `updatedInput` 改写参数：`Bash` 与 `apply_patch` 须传 `{"command": "..."}`，MCP 与普通函数工具传完整替换参数对象） |
| | `PermissionRequest` | 即将弹出用户权限审批提示时（不需要审批的命令不触发；`matcher` 同 `PreToolUse`） | **能**（`decision.behavior: "allow"\|"deny"`，多 Hook 并存时任一 `deny` 胜出） | `deny` 时通过 `decision.message` 返回原因 | **否**（当前版本返回 `updatedInput` 或 `updatedPermissions` 会直接按失败阻断！） |
| | `PostToolUse` | 工具产出结果后（含非零退出码的 `Bash` 命令！`matcher` 同 `PreToolUse`） | **能**（`decision: "block"`、`exit 2` 或 `continue: false` 阻止原始工具输出按常规处理） | **能**（`additionalContext` 追加开发者上下文） | **部分**（无法撤销已执行的副作用，不支持 `updatedMCPToolOutput` 结构化改写；但 `decision: "block"` / `continue: false` 会用 Hook 反馈文本**替换**送给模型的原始工具结果） |
| **上下文压缩与回合控制** | `PreCompact` | 历史上下文压缩前（`matcher` 匹配 `trigger`: `manual\|auto`） | **能**（`continue: false` 在压缩前中止） | 否（纯文本 `stdout` 忽略） | 否 |
| | `PostCompact` | 历史上下文压缩后（`matcher` 匹配 `trigger`: `manual\|auto`） | **能**（`continue: false` 在压缩后中止） | 否（压缩后重注入上下文应使用 `SessionStart` + `matcher = "^compact$"`！） | 否 |
| | `Stop` | 主代理回合准备停止时（忽略 `matcher`；`stdout` 必须为合法 JSON） | **能**（`decision: "block"` + `reason` 或 `exit 2` 自动以 `reason` 作为新用户提示词驱动模型继续工作；`continue: false` 优先终止） | 续写 `reason` 作为下一轮输入 | 否 |
| | `Interrupt` | 用户在主线程手动中断活动回合时（子代理不触发；超时上限 1–3s，`stdout` 必须为空或 JSON） | 否（无法阻止中断） | 否（仅支持 `systemMessage` UI 警告） | 否 |

---

### 3.2 `Codex CLI` Hooks 与 `Claude Code` Hooks（v2.1.337）精确能力差异对照

结合 [`docs/research/01-claude-code-host-surface.md`](./01-claude-code-host-surface.md) 的核验结果，两大 `Host` 的原生扩展面呈现高度相似的协议渊源（甚至共享 `hookSpecificOutput` 与 `CLAUDE_PLUGIN_ROOT` 兼容变量），但在细节能力上存在 **8 处关键工程差异**，NBCL 编写跨宿主脚本时绝不可盲目复用同一套返回载荷：

| 对比维度 | `Codex CLI`（`0.172.0`） | `Claude Code`（`2.1.337`） | 对 NBCL `Native Integration` 的架构影响 |
| :--- | :--- | :--- | :--- |
| **事件总数与模型切换感知** | **14 个事件**。每次 Hook `stdin` 均自带扩展字段 `"model"` 与 `"turn_id"`，但**无专门的 `PreModelSwitch` / `PostModelSwitch` 事件** | **34 个事件**。拥有专属 `PreModelSwitch` / `PostModelSwitch`（中途 `/model` 切模型立即触发）、`CwdChanged`、`FileChanged`、`PostToolBatch` 等 | 在 `Codex CLI` 中若用户在 TUI 会话中途切换模型，NBCL 需通过 `UserPromptSubmit` 检查输入 JSON 的 `"model"` 字段是否变化，按需补发新模型的增量 `Behavior Rule` |
| **信任审批机制（Trust Gate）** | **强制哈希级信任审批**：所有非托管 Hook（含用户级 `~/.codex/hooks.json`！）首次添加或脚本内容变更后，默认处于待审跳过状态，需用户在交互式 `/hooks` 中确认信任，或启动时传 `--dangerously-bypass-hook-trust` | 用户级 `~/.claude/settings.json` 直接生效；仅项目级 `.claude/settings.json` 依赖工作区信任（Workspace Trust） | **重大 UX 差异**：NBCL 安装器向 `~/.codex/hooks.json` 写入钩子后，必须引导用户执行一次 `/hooks` 信任确认（或在受控 CLI 包装器中显式告知信任状态），否则钩子会被静默跳过！ |
| **支持的 Handler 类型** | 支持 `command` 与 **`mcp_tool`**（直接同步调用已连接 MCP Server 的工具并支持 `${tool_input.xxx}` 模板展开）；**`prompt` 与 `agent` 类型会被解析但直接跳过不执行** | 支持 `command`、`http`、`prompt`（小模型评估）、`agent`（子代理验证）四种，无原生 `mcp_tool` 类型 | NBCL 的跨宿主共享 Hook 实现应统一采用本地 `command` 脚本（Node.js / 可执行文件），切勿依赖 `prompt` 或 `agent` 型 Hook |
| **`PreToolUse` 不兼容字段陷阱** | 仅支持 `allow` / `deny` 与 `updatedInput`。**若返回 `permissionDecision: "ask"`、旧式 `decision: "approve"`、`continue: false`、`stopReason` 或 `suppressOutput`，Codex 会将该 Hook 标记为执行失败报错并直接放行工具调用！** | 完整支持 `allow` \| `deny` \| `ask` \| `defer` 及顶层 `continue` / `suppressOutput` | NBCL 生成 `Codex CLI` 的 `PreToolUse` JSON 响应时**严禁附带顶层 `"continue": true` 或 `"suppressOutput": false`**，否则反而导致钩子报错失效！ |
| **文件编辑工具输入形态** | 文件增删改统一走 `apply_patch`（`matcher` 虽兼容写 `Edit\|Write`，但 `stdin` 中 `tool_name` 恒为 `"apply_patch"`，补丁全文位于 `tool_input.command` 字符串中） | 拆分为结构化的 `Write`、`Edit`、`MultiEdit`（`tool_input` 含独立的 `file_path`、`old_string`、`new_string` 字段） | 在 `Codex CLI` 中对文件修改做路径级守卫或归一化，需解析 `apply_patch` 的 `*** Update File:` / `*** Add File:` 补丁头文本，而非读取 `tool_input.file_path` |
| **命令执行覆盖盲区** | `exec_command` 首次启动触发 `PreToolUse`（匹配名 `Bash`），但对已启动交互式会话后续发送输入或轮询的 **`write_stdin` 不会再次触发 `PreToolUse`**；托管 `WebSearch` 不走本地 Hook | `Bash` 与 Windows 原生 `PowerShell` 分属不同工具名（需匹配 `Bash\|PowerShell`），每次工具调用独立触发 | `Codex CLI` 将所有本地 Shell 调用统一映射为规范名 `Bash`，但需注意长连接交互式进程通过 `write_stdin` 二次输入的盲区 |
| **`additionalContext` 溢出截断策略** | 默认按 **约 `2,500` tokens** 触发落盘溢出（Spilling，写盘并向模型展示首尾预览与文件路径）；**支持在每个 Handler 上单独配置 `additionalContextLimit`（如 `5000` 或 `0` 不限）** | 硬编码 **10,000 字符**上限，不可配置调高 | 在 `Codex CLI` 中注入较长 `Prompt Addendum` 时，可在 Hook Handler 上显式设置 `"additionalContextLimit": 6000` 防止被截断落盘（且避免在输出中携带敏感信息以防落盘泄露） |
| **Windows 命令跨平台声明** | 原生提供 **`commandWindows`（TOML 别名 `command_windows`）** 字段，允许同一条 Hook 规则同时声明 Unix `command` 与 Windows 专用命令（如 `node.exe "C:\...\hook.mjs"`），工作目录固定为会话 `cwd` | 无 `commandWindows` 字段，依赖 `"args"` 数组 Exec Form 规避 Shell 差异 | `Codex CLI` 在 Windows 下极易编写无分叉双平台配置：同时填写 `command` 与 `commandWindows`（使用 `node.exe` + 绝对路径脚本，避开 Git Bash / `$(git rev-parse ...)` 在 Windows PowerShell/CMD 下的语法失效问题） |

> **与 `Claude Code` 相同的底层硬边界**：`Codex CLI` 的 `PreToolUse` 同样建立在宿主已完成模型响应反序列化与工具调用解析之后——当外部模型因协议不兼容（如不支持 `freeform` `apply_patch` 自定义语法、或输出损坏的 JSON 参数）导致工具调用解析失败时，`PreToolUse` 根本无法介入修复。语法与协议层容错仍必须下沉至 `Gateway Integration`。

---

## 4. 外部模型适配痛点与 Windows 本机沙箱/工具执行特征

将 `Codex CLI` 指向 DeepSeek 官方、第三方聚合中转站（One API / New API）或 OpenCode Go 等外部 `Provider` / `Endpoint` 时，实测与官方规范暴露出 **5 大核心技术摩擦点**：

### 4.1 协议鸿沟：纯 Responses API 强依赖与 `zstd` 请求体压缩陷阱

1. **`POST /v1/responses` 端点与流式契约缺失**：
   - DeepSeek 官方公开 API 文档（[DeepSeek API Docs](https://api-docs.deepseek.com/)、[Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode)，核验日期：2026-12-05）的核心推理接口基于 OpenAI Chat Completions 规范（`https://api.deepseek.com` 及 `/beta`）与 Anthropic Messages 兼容层，不直接提供面向 Codex 全特性的有状态 OpenAI Responses 原生服务；OpenCode Go（[OpenCode Go Docs](https://opencode.ai/docs/go/)）及部分第三方中转站对不同模型家族分别暴露不同协议格式。
   - 即便使用支持 `/v1/responses` 转换的聚合网关（如新版 New API 或 LiteLLM），官方《Gateway compatibility requirements》（[Gateway compatibility](https://learn.chatgpt.com/docs/enterprise/gateway-compatibility)）明确警告：反向代理若对 SSE 做整包缓冲、丢弃终止事件 `response.completed`、将 401/429/路由错误统一折叠为 `500`，或丢失多轮回放中的 `function_call` / `function_call_output` `call_id` 关联，都会导致 `Codex CLI` 卡死或续写崩溃。
2. **极易被忽视的 `zstd` 请求体压缩默认开启陷阱**：
   - 本机 `codex features list`（第 67 行）与官方配置参考（[Configuration Reference - `features.enable_request_compression`](https://learn.chatgpt.com/docs/config-file/config-reference#configtoml)）证实：**`features.enable_request_compression` 在 `0.172.0` 中为 `stable = true`（默认开启）**，客户端在流式请求下会使用 `zstd` 压缩请求体！
   - 绝大多数自建本地网关（Node.js / Python / Go 标准 HTTP Server）以及部分第三方中转站在未显式挂载 `Content-Encoding: zstd` 解压中间件时，收到 `zstd` 二进制请求体会直接报 `400 Invalid JSON` 或 `415 Unsupported Media Type`。
   - **NBCL 应对策略**：① NBCL `Gateway Integration` 的 `Host Protocol Adapter` 必须原生支持 `Content-Encoding: zstd`（及 `gzip`/`br`）请求体自动解压；② 在面向直连第三方网关的 Profile 中，可通过 `features.enable_request_compression = false` 主动关闭客户端请求压缩以提高兼容性。

---

### 4.2 模型目录（Model Catalog）失配与专有工具方言（`code_mode` / `freeform apply_patch`）

本机 `codex debug models` 与 `codex debug prompt-input` 实测揭示了一个**双向两难困境**：

- **困境 A（直接填写外部模型原名，如 `model = "deepseek-reasoner"`，且无自定义 Catalog）**：
  - 宿主在内置 `models.json`（仅含 `gpt-6.2-*`、`gpt-6.1-*`、`gpt-6-*`、`gpt-5.6-*`、`gpt-5.5` 等 14 个 OpenAI 模型）中查不到该 `slug`，回退为无定制元数据的通用模型对象：
    1. **丢失内置软件工程底座指令**（实测 `[Item 1]` 约 25.9 KB 的 `You are Codex...` 指令消失）；
    2. **上下文窗口与压缩阈值失准**（必须显式配置 `model_context_window = 128000` 与 `model_auto_compact_token_limit`，否则无法匹配 DeepSeek 128K/64K 等真实窗口）；
    3. API Key 模式下即使设置 `base_url`，宿主**不会**自动向默认 `/v1/models` 拉取 Codex 元数据（需显式配置 `model_catalog_url` 且服务端返回 Codex 专有 `ModelsResponse` 结构，普通的 OpenAI `/v1/models` 仅返回 ID 列表，完全不含指令与工具能力字段；来源：[Roll out a gateway - Implement the catalog endpoint](https://learn.chatgpt.com/docs/enterprise/roll-out-a-gateway#implement-the-catalog-endpoint)）。
- **困境 B（在网关侧将内置模型名如 `gpt-6.2-sol` / `gpt-5.5` 映射给外部模型，且未覆盖 Catalog）**：
  - 宿主会按内置旗舰模型元数据发出全套 **OpenAI Responses 专有扩展字段与非标工具定义**：
    1. **`tool_mode = "code_mode_only"` + `type: "namespace"` 增量工具**（`gpt-6.2-sol` 默认启用）：发送 `role=developer, type=additional_tools` 以及 `type: "custom", name: "exec"`（要求模型直接输出裸 JavaScript 源码在宿主 V8 隔离沙箱中编排 `await tools.exec_command(...)`，而非标准 JSON `function` 调用！外部模型与中转站完全无法解析 `namespace` 与 `custom` 工具类型）；
    2. **`apply_patch_tool_type = "freeform"`**（所有内置 GPT-5.5/6.x 模型默认启用）：以 Responses API `type: "custom"` + Lark 上下文无关文法（CFG）约束形式下发 `apply_patch`，而非标准 `type: "function"` JSON Schema。任何将 Responses 转换为 Chat Completions `tools` 的中转站遇到 `type: "custom"` 工具都会直接报 `400 Unsupported tool type: custom` 或丢弃编辑工具！
    3. **专有采样与分级参数**：发送 `text: { verbosity: "low" }`、`service_tier: "priority"`、`use_responses_lite: true`、`web_search` 托管工具声明等，极易触发上游模型 `400 Unknown parameter` 拒绝。

> **NBCL 破局方案**：NBCL 的 `Host Config Adapter` 应为每个受支持的 `Model Profile` 自动生成匹配的本地 **`model_catalog_json`** 文件（设置精确 `slug`、适配外部模型的 `base_instructions`、`shell_type = "shell_command"` 或兼容模式、关闭 `code_mode_only` 与 `freeform` 补丁语法以回退至标准 JSON `function` 工具、声明真实 `context_window`、`support_verbosity = false`、`upgrade = null`），并配合 `web_search = "disabled"`，从源头消除 90% 的非标字段报错！

---

### 4.3 工具 Schema `strict` 约束与 MCP Schema 字节裁剪

1. **工具 JSON Schema `strict` 模式差异**：
   - `Codex CLI` 发出的工具定义混合了 `strict: true` 与 `strict: false`（例如本机实测内置协作工具 `spawn_agent`、`wait_agent` 为 `"strict": false`，而部分标准函数工具启用严格 Schema）。
   - DeepSeek 官方 Function Calling 文档指出（[Function Calling - Strict Mode (Beta)](https://api-docs.deepseek.com/guides/function_calling)，核验日期：2026-12-05）：DeepSeek 的 `strict: true` 严格模式要求请求发送至 `https://api.deepseek.com/beta` 端点，且每个 `object` 层级必须显式声明 `"additionalProperties": false` 并将所有属性列入 `required`（可选参数须通过联合类型 `["string", "null"]` 表达）；若普通端点或第三方中转站直接透传未经归一化的 `strict` 字段或缺失 `additionalProperties: false` 的 MCP 工具 Schema，会直接触发 400 校验错误。
2. **MCP 工具 Schema 自动压缩裁剪**：
   - `Codex CLI` 默认对单枚普通 MCP 工具的输入 Schema 设置 `mcp_servers.<id>.tool_input_schema_max_bytes = 5000`（5,000 UTF-8 字节上限），超限会自动裁剪压缩 Schema 描述（[Configuration Reference](https://learn.chatgpt.com/docs/config-file/config-reference#configtoml)）。外部模型在面对被裁剪掉详细描述的复杂 MCP 工具时更容易产生参数幻觉，必要时可在配置中调高该阈值并在 `Gateway Integration` 层对工具返回参数做容错校验。

---

### 4.4 推理状态回传冲突：`encrypted_content` vs DeepSeek `reasoning_content`

这是连接 `Codex CLI` 与外部推理模型（如 `deepseek-reasoner` / DeepSeek-V3.2 Thinking / GLM / Kimi 思考模式）时**最致命的多轮工具调用断点**：

- **`Codex CLI`（OpenAI Responses 协议）侧的状态模型**：
  OpenAI 推理模型在 Responses API 中不返回明文思维链，而是输出 `type: "reasoning"` 条目，包含可选的摘要 `summary`（受 `model_reasoning_summary` 控制）以及加密状态块 **`encrypted_content`**。在无状态 HTTP 多轮续写时，`Codex CLI` 会将上一轮的 `reasoning` 条目（含 `encrypted_content`）连同 `function_call` 与 `function_call_output` 原样回放给服务端；客户端既不理解也不会存储 Chat Completions 的 `reasoning_content` 字段。
- **DeepSeek（Thinking Mode + Tool Calls）侧的强制契约**：
  根据本机抓取核验的 DeepSeek 官方文档（[Thinking Mode - Tool Calls](https://api-docs.deepseek.com/guides/thinking_mode)，核验日期：2026-12-05）：当请求携带 `tools` 参数处于多轮工具调用链中时，**客户端必须将同一问题下前序所有助手轮次输出的明文 `reasoning_content` 原样回传至 `messages` 历史中**；一旦缺失，DeepSeek API 立即返回 `HTTP 400 Bad Request`（`Missing 'reasoning_content' field in the assistant message`）。
- **第三方中转站（One API / New API）的典型故障**：
  许多中转站的 `/v1/responses` 转 `/v1/chat/completions` 适配层是**无状态单次转换器**——它在第一轮将 DeepSeek 的 `reasoning_content` 丢弃或仅转为不可回逆的 `summary` 文本，未将其编码进合成的 `reasoning.encrypted_content` 中；导致 `Codex CLI` 执行完第一个本地 Shell 工具、发起第二轮回传 `function_call_output` 请求时，转换后的 assistant 消息丢失 `reasoning_content`，100% 在第 2 轮触发 400 崩溃！
- **NBCL `Gateway Integration` 核心职责**：
  NBCL 的 `Canonical IR` 与 `Provider Adapter` 必须实现**无损推理状态双向封装**：在将 DeepSeek 响应序列化回 OpenAI Responses SSE 流时，将明文 `reasoning_content` 自签名编码（或按 `response_id`/`item_id` 本地缓存映射）填入 Responses `reasoning` 输出项的 `encrypted_content` 字段；当下一轮 `Codex CLI` 回放该 `reasoning` 项时，网关解码还原为精确的 `reasoning_content` 注入上游 `assistant` 消息，从而彻底打通多步工具调用闭环！

---

### 4.5 Windows 本机 PowerShell 执行环境与三态原生沙箱特征

来源：[Windows sandbox](https://learn.chatgpt.com/docs/windows/windows-sandbox)、[WSL](https://learn.chatgpt.com/docs/windows/wsl)、[Config basics - Windows sandbox mode](https://learn.chatgpt.com/docs/config-file/config-basic#windows-sandbox-mode) 及本机 `codex-cli 0.172.0` 实测（核验日期：2026-12-05）：

1. **默认 PowerShell Shell 环境与 `unified_exec` 强制启用**：
   - 本机 `codex debug prompt-input` 实测确认，Windows 原生 `Codex CLI` 在 `<environment_context>` 中明确向模型声明 **`<shell>powershell</shell>`**（Windows PowerShell 5.1 / ConPTY 环境）。
   - `features.unified_exec` 在 `0.172.0` 全平台稳定开启且**忽略用户的关闭配置**（`User opt-outs are ignored`，仅管理员 `requirements.toml` 可禁用），所有命令运行于基于 ConPTY 的可恢复会话工具（`exec_command` + `write_stdin`，要求 Windows 10 1809+，推荐 Windows 11）。
   - **外部模型高频 Shell 失误**：大量外部开源/国产编码模型在训练分布中过度偏向 Linux Bash，常在 `Codex CLI` Windows 会话中输出 `cmd1 && cmd2`（Windows PowerShell 5.1 报语法错误！）、`rm -rf`、`head -n`、`export VAR=1`、`cat << 'EOF'` heredoc，或在 `apply_patch` 中混用 POSIX 路径与反斜杠转义、在中文路径（如 `d:\桌面\...`）下遭遇 PowerShell 5.1 默认代码页乱码。**这正是 NBCL 针对 `Host=Codex CLI (Windows)` + `Task=Coding` 注入显式 PowerShell 5.1 `Behavior Rule`（使用 `;` 替代 `&&`、使用 `$env:VAR`、显式 `-Encoding utf8`、优先用 `apply_patch` 而非 Shell 重定向改文件）的高价值场景！**
2. **Windows 三态原生沙箱（`mxc` / `elevated` / `unelevated`）与受保护目录限制**：
   - `Codex CLI` 在原生 Windows 下（无需 WSL；注：自 `0.115` 起 Linux 侧改用 `bubblewrap`，已彻底移除 WSL1 支持，仅支持原生 Windows 或 WSL2）提供三种沙箱后端：
     - **`mxc`（Microsoft Execution Containers）**：推荐的新一代原生容器隔离（需 Windows 11 24H2 build `26100.9278`+ 或 25H2 build `26200.9278`+），无需管理员提权建号或改防火墙；但注意本机 `0.172.0` 独立 CLI 中 `features.prefer_mxc` 默认仍为 **`false`**（需显式设 `features.prefer_mxc = true` 开启），且前台命令退出时会强制终止所有残留子进程（影响后台常驻 dev server），启用受管网络代理时还要求 `allow_local_binding = true`。
     - **`elevated`（传统提权配置沙箱）**：首次初始化需管理员 UAC 批准创建专用低权限沙箱本地用户与防火墙规则；在企业域控机器上常因组策略拒绝沙箱账户登录类型而报 **Windows Error `1385`**。
     - **`unelevated`（受限令牌回退沙箱）**：基于当前用户的 Windows Restricted Token（本机 `codex sandbox --help` 实测确认）+ ACL 边界，无需管理员提权，但网络隔离较弱且**不支持 `deny` 拒绝读取路径规则**；此外文件夹若存在 `Everyone` 写权限会触发安全警告。
   - **`workspace-write` 下的只读受保护子目录**：即使设置 `sandbox_mode = "workspace-write"`，工作区内的 **`.git/`、`.agents/`、`.codex/`、`.aws/` 默认仍保持只读保护**（[Advanced Configuration - Named permission profiles](https://learn.chatgpt.com/docs/config-file/config-advanced#named-permission-profiles)）。因此外部模型在沙箱内直接执行 `git commit` 或写入 `.agents/` 会因权限拒绝报错，必须按 `<permissions instructions>` 请求审批提权或由用户侧执行。
   - **子进程环境变量透传注意**：`shell_environment_policy.ignore_default_excludes` 默认为 `true`（即默认**不会**自动剔除含 `KEY`/`SECRET`/`TOKEN` 的变量），若 NBCL 在外层进程注入了上游真实密钥，建议仅在 `Gateway Integration` 进程持有上游密钥，向 `Codex CLI` 仅暴露本地短效网关令牌，防止模型沙箱命令意外读取上游凭据。

---

## 5. 对 NBCL 架构设计的收敛建议

1. **`Host Config Adapter`（面向 Codex CLI）采用“Profile V2 + 专属 Model Catalog”双文件无损挂载**：
   - 绝不覆写用户的 `~/.codex/config.toml` 主文件，绝不向项目 `.codex/config.toml` 写入路由键，绝不创建 `AGENTS.override.md` 或设置 `model_instructions_file`。
   - 每次生成兼容配置时，输出独立的 `$CODEX_HOME/nbcl-<preset>.config.toml` 与 `$CODEX_HOME/nbcl-catalogs/<preset>.models.json`：在 Profile 文件中声明 `[model_providers.nbcl]`（`wire_api = "responses"`）、`model_catalog_json`、`developer_instructions`（承载静态 `Prompt Addendum`）及 `features.enable_request_compression = false`（视网关能力而定），与 CC Switch 实现 100% 零冲突共存。
2. **明确划分 `Native Integration` 与 `Gateway Integration` 在 Codex CLI 上的职责边界**：
   - **`Native Integration` 适用范围**：仅限上游 `Endpoint` **已原生且完整兼容 OpenAI Responses API**（如官方 OpenAI、合规企业 Responses 网关或新版 Ollama/LM Studio `/v1/responses`）的场景。此时通过 Profile V2 的 `developer_instructions` + 本地 `model_catalog_json` + 已信任的 `SessionStart`/`PreToolUse` Hooks（含 `commandWindows` 双平台声明）注入 Windows PowerShell 5.1 与代码编辑 `Behavior Rule`。
   - **`Gateway Integration` 刚需范围**：凡对接 DeepSeek 官方、Chat Completions / Anthropic Messages 端点、OpenCode Go 或无状态第三方中转站，**必须启用本地网关**。`Host Protocol Adapter` 暴露本地 `POST /v1/responses`（支持 `zstd` 请求解压、增量 SSE 与 `response.completed` 合成），经由无损 `Canonical IR` 完成：① `apply_patch` / `exec_command` 标准 JSON `function` 工具与上游工具调用的双向映射及畸形 JSON 修复；② Responses `reasoning.encrypted_content` 与 DeepSeek `reasoning_content` 的跨轮次无损封装回传；③ 不兼容字段（`verbosity`、`service_tier`、`code_mode`、`strict` Schema 差异）的按 `Capability Registry` 精准裁剪。

---

## 参考一手来源索引（核验日期：2026-12-05）

1. OpenAI Official Codex Docs — *Config basics*: https://learn.chatgpt.com/docs/config-file/config-basic （同源开发者站点镜像：`https://developers.openai.com/codex/config-basic`）
2. OpenAI Official Codex Docs — *Advanced Configuration*: https://learn.chatgpt.com/docs/config-file/config-advanced （同源镜像：`https://developers.openai.com/codex/config-advanced`）
3. OpenAI Official Codex Docs — *Configuration Reference*: https://learn.chatgpt.com/docs/config-file/config-reference （同源镜像：`https://developers.openai.com/codex/config-file/config-reference.md`）
4. OpenAI Official Codex Docs — *Environment variables*: https://learn.chatgpt.com/docs/config-file/environment-variables
5. OpenAI Official Codex Docs — *Authentication*: https://learn.chatgpt.com/docs/auth
6. OpenAI Official Codex Docs — *Custom instructions with AGENTS.md*: https://learn.chatgpt.com/docs/agent-configuration/agents-md （同源镜像：`https://developers.openai.com/codex/guides/agents-md`）
7. OpenAI Official Codex Docs — *Hooks*: https://learn.chatgpt.com/docs/hooks
8. OpenAI Official Codex Docs — *Connect to a gateway*: https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway
9. OpenAI Official Codex Docs — *Gateway compatibility requirements*: https://learn.chatgpt.com/docs/enterprise/gateway-compatibility
10. OpenAI Official Codex Docs — *Roll out a gateway & Model catalog reference*: https://learn.chatgpt.com/docs/enterprise/roll-out-a-gateway
11. OpenAI Official Codex Docs — *Windows sandbox*: https://learn.chatgpt.com/docs/windows/windows-sandbox
12. OpenAI Official Codex Docs — *WSL*: https://learn.chatgpt.com/docs/windows/wsl
13. OpenAI `openai/codex` GitHub Repository — *Docs, Releases (`rust-v0.172.0` / `rust-v0.174.0`), Bundled Model Catalog & Hook Schemas*:
    - https://github.com/openai/codex/blob/main/docs/config.md
    - https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json
    - https://github.com/openai/codex/tree/main/codex-rs/hooks/schema/generated
    - https://github.com/openai/codex/discussions/7782 （`wire_api = "chat"` 移除公告与迁移说明）
14. DeepSeek Official API Docs — *Thinking Mode & Function Calling (Strict Mode Beta)*:
    - https://api-docs.deepseek.com/guides/thinking_mode
    - https://api-docs.deepseek.com/guides/function_calling
15. OpenCode Official Docs — *OpenCode Go*: https://opencode.ai/docs/go/
