# 04 — 官方 API、OpenCode Go 与第三方中转站的多端点协议表面与推理字段行为核验

> **核验日期**：2026-12-05  
> **关联决策单**：[`.scratch/nbcl-mvp/issues/04-external-endpoints-protocol-surface.md`](../../.scratch/nbcl-mvp/issues/04-external-endpoints-protocol-surface.md)  
> **术语约定**：遵循仓库根目录 [`GLOSSARY.md`](../../GLOSSARY.md)（统一使用 `Host`、`Provider`、`Endpoint`、`Config Switcher`、`Native Integration`、`Gateway Integration`、`Host Config Adapter`、`Host Protocol Adapter`、`Provider Adapter`、`Canonical IR`、`Model Profile`、`Capability Registry` 等规范术语）。

---

## 执行摘要（Executive Summary）

本次调研针对 NBCL 目标接入的三类典型上游 `Endpoint`——**DeepSeek 官方 API**（`api.deepseek.com`）、**OpenCode Go / Console 订阅与聚合网关**（`opencode.ai/inference/go`）以及 **基于 New API / One API 的第三方中转站（Relay）**——基于一手官方文档、实时模型目录接口与网关开源仓库进行了逐项核验。核心结论如下：

1. **DeepSeek 官方已原生支持三大协议表面（含 Codex 默认的 `Responses API`），但均为无状态实现且存在严格的思考模式约束**：
   - 截至 2026-12-05，DeepSeek 官方主力模型已演进为默认开启思考模式的 **`deepseek-flash`**（`DeepSeek-V4.1-Flash-1017`，原生多模态，1M 上下文 / 384K 输出）与 **`deepseek-v4-pro`**（`DeepSeek-V4-Pro-0813`，纯文本旗舰，1M 上下文 / 384K 输出）；旧模型名 `deepseek-chat` 与 `deepseek-reasoner` 已于 2026-07-24 退役下线。
   - 官方同时暴露 **OpenAI Chat Completions**（`/chat/completions`）、**Anthropic Messages**（`/anthropic/v1/messages`）与 **OpenAI Responses API**（`/v1/responses`）。但 `/v1/responses` **不支持有状态会话续传（`previous_response_id` / `store`）**，仅允许 `apply_patch` 一种 `custom` 工具，且回传 `reasoning` 项不支持 `encrypted_content`；因此 Codex CLI 裸连必须配合写入自定义 `~/.codex/models.json` 与 `config.toml` 方可稳定工作。
   - 在携带 `tools` 的多轮工具调用循环中，Chat Completions 端点**强制要求完整回传历史所有轮次的 `reasoning_content`，漏传直接触发 HTTP `400`**；Anthropic 端点要求完整回传含 `thinking` 块与 `tool_use` 块的 `content` 数组（服务端虽尝试按工具 ID 恢复，但失败即报 `400`，官方明确警告不可依赖自动恢复）。
2. **OpenCode Go 是面向 Coding Agent 的多协议翻译订阅网关，支持外部 `Host` 接入但有严格的会话头与风控边界**：
   - OpenCode Go（`https://opencode.ai/inference/go`）与按量付费的 OpenCode Console（`https://opencode.ai/inference`）在统一路径下同时提供 `/openai/v1/responses`、`/openai/v1/chat/completions`、`/anthropic/v1/messages` 与 `/google/v1beta/...` 四种协议入口，并由网关自动完成跨协议翻译，覆盖 GLM-5.3/5.4、Kimi K3/K3.1 Pro、MiniMax M3/M3.1/M4、Qwen3.7/3.8/4、DeepSeek V4/V4.1、MiMo、Hy4、Step 5 等 20+ 款模型。
   - 外部 `Host`（Claude Code、Codex CLI）持 `oc_sk_...` 密钥可合法调用 Go 订阅模型，但**必须保持稳定的会话标识头（`x-opencode-session` 或受识别的宿主原生会话头）与合规 Coding Agent `User-Agent`**；免费模型（`-free`）对外部宿主一律返回 HTTP `403`；且底层模型的原生参数限制（如 GLM/MiniMax 仅支持 `tool_choice: "auto"`、Kimi/MiniMax M4 禁用采样参数与中途 `system` 更新）不会因网关协议翻译而消失。
3. **第三方中转站（One API / New API）是协议损耗的重灾区，决定了 NBCL 必须提供 `Gateway Integration` 深度模式**：
   - 同一个模型权重经中转站跨协议转发（如 `Messages ⇄ Chat Completions` 或 `Responses → Chat Completions`）时，普遍存在 **多轮工具循环丢失 `reasoning_content`/`thought_signature` 报 400、`thinking_to_content` 污染正文、流式 `input_json_delta` 截断或块索引错乱、`cache_control` 静默丢失、HTTP `200 OK` 包裹流内错误帧导致宿主重试失效、模型别名掩盖真实能力** 等六类退化。其中静态配置仅能解决路由与基础参数对齐，**跨轮推理状态缓存回填、流式 SSE 校验重整、流内错误拦截与违禁字段动态降级必须依赖本地请求级 `Gateway Integration` 完成**。

---

## 1. DeepSeek 官方 API（`api.deepseek.com`）多协议细节与推理状态规则

### 1.1 当前模型矩阵与历史别名演进（2026-12 现状）

根据 DeepSeek 官方定价页与更新日志核验（核验日期：2026-12-05）：

| 维度 | `deepseek-flash` | `deepseek-v4-pro` | 来源 |
| :--- | :--- | :--- | :--- |
| **底层模型版本** | `DeepSeek-V4.1-Flash-1017` | `DeepSeek-V4-Pro-0813` | [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/) |
| **思考模式（Thinking Mode）** | 支持思考（**默认开启**，默认 `effort: "high"`）与非思考模式切换 | 支持思考（**默认开启**，默认 `effort: "high"`）与非思考模式切换 | [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/), [Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/) |
| **上下文 / 最大输出** | 1M（`1,048,576`） / 最大 384K（`393,216`） | 1M（`1,048,576`） / 最大 384K（`393,216`） | [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/), [Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/) |
| **默认 `max_tokens`（未显式指定时）** | 非思考 8K；思考模式 64K（`effort="max"` 时 128K） | 非思考 8K；思考模式 64K（`effort="max"` 时 128K） | [Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/) |
| **视觉输入（Vision）** | 原生支持（JPEG/PNG/GIF/WebP，含工具返回图片） | **不支持**（Anthropic 接口下会将图片块替换为文本 `[Unsupported Image]`；Assistant 消息含图报 `400`） | [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/), [Anthropic API](https://api-docs.deepseek.com/guides/anthropic_api/) |
| **延迟工具加载（Deferred Tool Loading）** | 支持（Anthropic `defer_loading` / Responses `tool_search`） | **不支持**（忽略延迟标记，开局全量加载所有声明工具） | [Tool Calls](https://api-docs.deepseek.com/guides/tool_calls/) |
| **账号默认并发上限** | 2,500 并发连接（超限返回 HTTP `429`） | 500 并发连接（超限返回 HTTP `429`） | [Rate Limit & Isolation](https://api-docs.deepseek.com/quick_start/rate_limit/) |

- **旧模型名退役事实**：在 V3 / V3.1 / V3.2 时代广泛使用的 `deepseek-chat`（非思考）与 `deepseek-reasoner`（思考模式）已于 **2026-04-24 公告弃用，并于 2026-07-24 正式下线**（过渡期内曾临时指向 `deepseek-v4-flash`）[[Change Log 2026-04-24](https://api-docs.deepseek.com/updates/)]。当前 `deepseek-v4-flash` 与 `deepseek-v4-flash-vision-exp` 仍作为兼容别名接受并自动路由至 `deepseek-flash`[[Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing/)]。
- **Anthropic 端点专属模型名映射**：在 `https://api.deepseek.com/anthropic` 下，`claude-opus*` 前缀自动映射至 `deepseek-v4-pro`（按 V4 Pro 计费），`claude-sonnet*`、`claude-haiku*` 及其他 `claude*` 名称自动映射至 `deepseek-flash`；非 `claude` 开头且不受支持的模型名直接返回 HTTP `400`[[Anthropic API](https://api-docs.deepseek.com/guides/anthropic_api/)]。此外，官方 Claude Code 接入指南支持 `deepseek-flash[1m]` 形式的窗口声明后缀[[Integrate with Claude Code](https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code/)]。

---

### 1.2 三大原生协议端点参数支持度与报错表现对比

DeepSeek 官方目前已同时原生实现 **Chat Completions**、**Anthropic Messages** 与 **OpenAI Responses** 三套协议（核验日期：2026-12-05）：

| 协议能力维度 | OpenAI Chat Completions<br>`https://api.deepseek.com/chat/completions`（或 `/v1/...`） | Anthropic Messages<br>`https://api.deepseek.com/anthropic/v1/messages` | OpenAI Responses API<br>`https://api.deepseek.com/v1/responses` |
| :--- | :--- | :--- | :--- |
| **鉴权头** | `Authorization: Bearer <KEY>` | `x-api-key: <KEY>` 或 `Authorization: Bearer <KEY>`（`anthropic-version` 忽略；`anthropic-beta` 仅文件图片需 `files-api-2025-04-14`） | `Authorization: Bearer <KEY>` |
| **思考开关与力度控制** | `thinking: {"type": "enabled"\|"disabled"}`（优先）或 `reasoning_effort: "none"\|"low"\|"high"\|"max"`（`minimal`→`low`, `medium`/`xhigh`→`high`, `ultra`→`max`） | `thinking: {"type": "enabled"\|"disabled"}`（`adaptive` 视为 `enabled`；**`budget_tokens` 被忽略**）+ `output_config: {"effort": "low"\|"high"\|"max"}` | `reasoning: {"effort": "none"\|"low"\|"high"\|"max"}`（`summary` 参数接受但不生成摘要） |
| **采样参数限制** | 思考模式下 **`temperature` 固定 `1.0`（传入无效但不报错）**；`frequency_penalty` / `presence_penalty` 已废弃忽略；`top_p` 视模型与模式钳制或忽略 | 同左；**`top_k` 完全忽略** | 同左；`text.verbosity` 接受但无效果 |
| **`tool_choice` 约束（极易 400！）** | 非思考全支持；**思考模式下传 `"required"` 或指定具名函数直接返回 HTTP `400`**（若声明服务端 Web 工具，`"required"` 视为 `"auto"`） | `disable_parallel_tool_use` 忽略；**思考模式下 `tool` 或仅含客户端工具时的 `any` 直接返回 HTTP `400`** | 支持 `none`/`auto`/`required`/具名函数；`parallel_tool_calls` 与 `max_tool_calls` 忽略（并行工具调用始终开启） |
| **工具定义特殊限制** | `strict: true`（Beta）**必须改用 `https://api.deepseek.com/beta`**，且所有 `object` 须全字段 `required` + `additionalProperties: false`（不支持 `minLength`/`maxLength`/`minItems`/`maxItems`，违规报错） | 客户端工具须省略 `type`，**若传 `type: "custom"` 直接返回 HTTP `422`**；`tools[].cache_control` 忽略 | `function` 支持；**`custom` 工具仅支持 `name: "apply_patch"`，其他名称直接返回 HTTP `400`**；`file_search`/`code_interpreter`/`computer_use`/`mcp` 静默忽略 |
| **缓存控制字段** | 自动磁盘前缀缓存（无需字段，响应返回 `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`） | 各级 `cache_control`（system/text/tools/tool_use/tool_result）**全部静默忽略**，底层仍自动走磁盘前缀缓存并在 `usage.cache_read_input_tokens` 报告命中 | `prompt_cache_key` / `prompt_cache_retention` 不支持并静默忽略，命中数在 `usage.input_tokens_details.cached_tokens` 报告 |
| **会话状态与其他不支持项** | 无状态；支持对话中途插入 `system` 消息（不可插在 `tool_calls` 与 `tool` 结果之间） | `container`、`mcp_servers`、`service_tier`、`citations`、`tool_result.is_error` **静默忽略**；`redacted_thinking`、`mcp_tool_use`、`search_result` **不支持**；Claude Code / OpenCode 主 Agent 思考请求会被服务端动态放宽 `max_tokens` | **无状态 API**：`previous_response_id`、`conversation`、`store`（响应恒为 `false`）、`background`、`include`、`truncation`（超窗直接报 `400`）均不支持（顶层未知/不支持参数静默忽略）；`developer` 角色在 `deepseek-flash` 视为 `system`，但在 **`deepseek-v4-pro` 中视为 `user`** |
| **流式结束与保活特征** | SSE 以 `data: [DONE]` 结束；等待推理期间发 `: keep-alive` 注释（非流式发空行），10 分钟未开始推理则断连 | SSE 以 `message_stop` 结束（**不发 `data: [DONE]`**）；若等待生成超时，可能下发无 `event` 名的裸帧 `data: {"error":{"message":"..."}}` 后直接关流 | 语义事件流以 `response.completed` / `response.incomplete` / `response.failed` 结束（**不发 `data: [DONE]`**） |

> 一手来源：[Chat Completions API](https://api-docs.deepseek.com/api/create-chat-completion/)、[Using the Anthropic API](https://api-docs.deepseek.com/guides/anthropic_api/)、[Using the Responses API](https://api-docs.deepseek.com/guides/responses_api/)、[Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/)、[Tool Calls](https://api-docs.deepseek.com/guides/tool_calls/)、[Context Caching](https://api-docs.deepseek.com/guides/kv_cache/)、[Rate Limit & Isolation](https://api-docs.deepseek.com/quick_start/rate_limit/)（核验日期：2026-12-05）。

---

### 1.3 关键焦点解答：Codex CLI 裸连 DeepSeek 官方会发生什么？

针对问题：**“DeepSeek 官方支持 `/v1/responses` 吗？如果 Codex CLI 裸连 DeepSeek 会怎样？”**

1. **协议存在性**：自 2026 年 7–8 月 V4 系列更新起，DeepSeek 官方已在 `https://api.deepseek.com` 下**原生提供 `/v1/responses`（Responses API）**，并发布了专门的 Codex 集成指南[[Integrate with Codex](https://api-docs.deepseek.com/quick_start/agent_integrations/codex/)]。不会出现端点 `404`。
2. **“裸连”（仅改 `base_url` 与 API Key，不配模型目录）的四大兼容性陷阱**：
   - **陷阱 A — 模型元数据与窗口认知缺失**：Codex CLI（要求 `>= 0.164.0`）依赖本地 `model_catalog_json = "~/.codex/models.json"` 获知第三方模型的上下文窗口（1M）、`apply_patch_tool_type = "freeform"`、推理摘要格式（`default_reasoning_summary = "none"`）以及整套 `base_instructions` / `instructions_template`。DeepSeek 官方一键脚本的核心工作正是生成该 `models.json` 并写入 `config.toml`[[Integrate with Codex](https://api-docs.deepseek.com/quick_start/agent_integrations/codex/)]。
   - **陷阱 B — 有状态续传与加密推理块不兼容**：若客户端尝试使用 Responses API 的有状态模式（传 `previous_response_id` 省略历史 `input`）或回传 OpenAI 专有的 `reasoning.encrypted_content` / `summary`，由于 DeepSeek 的 `/v1/responses` 是纯无状态实现（`store: false`）且 `reasoning` 输入项仅接受明文 `content`，会导致历史上下文丢失或推理链断裂[[Using the Responses API](https://api-docs.deepseek.com/guides/responses_api/)]。
   - **陷阱 C — 自定义工具白名单 `400` 拦截**：DeepSeek `/v1/responses` 对 `type: "custom"` 工具做了硬编码校验——**仅放行 `{"type": "custom", "name": "apply_patch"}`**，任何其他自定义 freeform 工具名立即触发 HTTP `400`[[Using the Responses API](https://api-docs.deepseek.com/guides/responses_api/)]。
   - **陷阱 D — Web Search 模型分叉**：Responses API 内置的 `{"type": "web_search"}` 仅在 `deepseek-v4-pro` 上生效，在 `deepseek-flash` 上会被静默忽略；Codex 若要在两款模型上统一使用搜索，必须在 `config.toml` 开启 `[features] standalone_web_search = true` 与 `supports_standalone_web_search = true`（走按次计费的独立 Search/Fetch API）[[Integrate with Codex](https://api-docs.deepseek.com/quick_start/agent_integrations/codex/)]。

---

### 1.4 思考模式多轮工具调用（Tool Call Loop）回传校验硬规则

这是外部 Agent 接入 DeepSeek 思考模式时最易触发运行时崩溃的环节（核验日期：2026-12-05）：

1. **OpenAI Chat Completions 端点（严格校验，漏传必报 `400`）**：
   - **带 `tools` 请求**：当请求体包含 `tools` 参数时，对话历史中**之前所有轮次的 assistant 消息（甚至包括模型未发起工具调用的普通回答轮次）都必须原样、完整回传 `reasoning_content` 字段**（与 `content`、`tool_calls` 同级）。一旦客户端 SDK 或中间代理剥离了 `reasoning_content` 或传 `null` 缺失，DeepSeek API **直接返回 HTTP `400 Bad Request`**[[Thinking Mode - Tool Calls](https://api-docs.deepseek.com/guides/thinking_mode/)]。
   - **不带 `tools` 请求**：若请求未携带 `tools` 参数，则无需回传 `reasoning_content`；即使客户端传了该字段，服务端也会将其忽略且不拼入模型上下文[[Thinking Mode - Multi-turn Conversation](https://api-docs.deepseek.com/guides/thinking_mode/)]。
2. **Anthropic Messages 端点（要求完整回传 `content` 块，带有限兜底但失败即 `400`）**：
   - 思考模式下在工具调用循环中续传时，客户端**必须保留并原样回传 assistant 消息的完整 `content` 数组（同时包含 `{"type": "thinking", ...}` 块与 `{"type": "tool_use", ...}` 块）**；且紧随其后的下一条消息必须为 `role: "user"`，将对应 `tool_use_id` 的所有 `tool_result` 块排列在任何普通 `text` 块之前[[Using the Anthropic API - Returning tool results](https://api-docs.deepseek.com/guides/anthropic_api/)]。
   - **异常表现**：官方文档注明，若客户端遗漏了 `thinking` 块，服务端会尝试利用 `tool_use` ID 恢复历史思考内容；**一旦需要恢复但恢复失败（如跨实例、缓存过期或客户端合成了工具调用 ID），请求立即返回 HTTP `400`**。官方明确要求：**“Do not rely on automatic recovery.”**[[Using the Anthropic API](https://api-docs.deepseek.com/guides/anthropic_api/)]。
3. **OpenAI Responses 端点**：
   - 思考模式开启时，后续请求必须将模型上一轮输出的 `reasoning` item（含明文 `content`）放入 `input` 数组一并回传，或严格复用 API 原生生成的 `call_id` 供服务端关联恢复[[Tool Calls - Responses API](https://api-docs.deepseek.com/guides/tool_calls/)]。

---

## 2. OpenCode Go（及 Console）API 规范、模型目录与外部宿主兼容边界

### 2.1 服务定位与双层计费体系

根据 OpenCode 官方文档核验（核验日期：2026-12-05）：

- **OpenCode Console（原 Zen 演进体系，文档 `/docs/zen/`）**：面向 Coding Agent 场景精选、基准测试并与上游供应商联合调优的**按量付费（Pay-as-you-go）模型网关**，预充值扣费（充值另收 `4.6% + $0.31` 支付通道手续费），提供前沿闭源模型（GPT 5/6 系列、Claude 4.5/5/5.5 系列、Gemini 3.5–4 系列、Grok 4.5–4.7）及主流开源/国产编程模型[[Console models](https://opencode.ai/docs/zen/)]。
- **OpenCode Go（文档 `/docs/go/`）**：专门面向高性价比开放权重/国产旗舰编程模型的**月度订阅制网关服务**，旨在提供稳定的全球低延迟接入[[Go](https://opencode.ai/docs/go/)]。包含三档订阅：
  - **Go**（`$10/月`）：个人订阅，覆盖订阅者本人及工作区 API Key；
  - **Go Plus**（`$40/月`）：更高的各模型月度可用额度（通常为 Go 的 2–4 倍）；
  - **Go Teams**（`$20/成员/月`，2 人起订）：每位成员独享额度池（各模型月度上限比个人 Go 高 `$5`），但**不支持 Service Account Key**[[Go](https://opencode.ai/docs/go/)]。

---

### 2.2 对外暴露的多协议端点矩阵与鉴权规范

OpenCode Console 与 OpenCode Go 按计费计划使用**不同的 Base URL**，但在各自 Base URL 下均暴露相同的四套标准协议路径，且**网关内置跨协议自动翻译层**[[Harnesses](https://opencode.ai/docs/console/harnesses)]：

| 项目 | OpenCode Go（订阅制） | OpenCode Console（按量付费） | 说明与来源 |
| :--- | :--- | :--- | :--- |
| **根 Base URL** | `https://opencode.ai/inference/go` | `https://opencode.ai/inference` | 早期社区资料亦见 `/zen/go` 与 `/zen` 别名；当前官方文档统一规范为 `/inference/go` 与 `/inference` [[Harnesses](https://opencode.ai/docs/console/harnesses)] |
| **OpenAI Responses 路径** | `/openai/v1/responses` | `/openai/v1/responses` | 适配 Codex CLI 等 Responses 协议宿主 [[Harnesses](https://opencode.ai/docs/console/harnesses)] |
| **OpenAI Chat Completions 路径** | `/openai/v1/chat/completions` | `/openai/v1/chat/completions` | 适配通用 OpenAI 兼容客户端 [[Harnesses](https://opencode.ai/docs/console/harnesses)] |
| **Anthropic Messages 路径** | `/anthropic/v1/messages` | `/anthropic/v1/messages` | 适配 Claude Code 等 Messages 协议宿主 [[Harnesses](https://opencode.ai/docs/console/harnesses)] |
| **Google Gemini 路径** | `/google/v1beta/models/<model>:generateContent` | `/google/v1beta/models/<model>:generateContent` | Gemini 原生格式 [[Harnesses](https://opencode.ai/docs/console/harnesses)] |
| **模型发现与用量查询** | `GET /inference/go/v1/models`<br>`GET /inference/go/v1/usage` | `GET /inference/v1/models`<br>`GET /console/api/v1/models` | `/inference/.../v1/models` 无需 Key 即可拉取公开目录（含 `models.dev` v2 完整能力画像） [[Model list API](https://opencode.ai/docs/console/api/models)] |
| **鉴权头与密钥格式** | 个人或服务账号密钥 `oc_sk_...`，通过 `Authorization: Bearer oc_sk_...` 或 `x-api-key: oc_sk_...` 传递 | 同左 | 缺失/无效 Key 返回 HTTP `401`；工作区无有效 Go 订阅调 `/inference/go` 返回 **HTTP `403`**（`EntitlementError: "OpenCode Go subscription required."`） [[Go](https://opencode.ai/docs/go/), [Model list API](https://opencode.ai/docs/console/api/models)] |

> **跨协议路由原理**：每个文本模型在目录中拥有一个原生推荐协议（`recommended_api`）；当外部 `Host` 使用模型原生协议路径请求时，Console 直接转发至该模型的原生端点；当 `Host` 使用其他协议路径请求（例如 Claude Code 通过 `/inference/go/anthropic/v1/messages` 请求原生为 `chat-completions` 的 `glm-5.4` 或 `kimi-k3.1-pro`）时，**由 OpenCode Console 服务端负责协议互转**[[Go - Endpoints](https://opencode.ai/docs/go/), [Harnesses](https://opencode.ai/docs/console/harnesses)]。

---

### 2.3 OpenCode Go 实时支持模型与精细能力差异表

通过直接请求官方公开目录接口 `GET https://opencode.ai/inference/go/v1/models`（核验日期：2026-12-05，共返回 27 个模型条目，含 21 个 `chat` 模型、3 个 `decision` 模型、3 个 `embedding` 模型），核心编程聊天模型及其**原生协议与底层能力约束**如下：

| 模型家族 | Go 模型 ID（外部 API 直传 ID；OpenCode 内加 `opencode-go/` 前缀） | 原生 `recommended_api` | 上下文 / 最大输出 | 推理字段与力度（`effort`） | 关键底层能力限制（即便经网关协议翻译仍生效！） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DeepSeek** | `deepseek-v4.1-flash`<br>`deepseek-v4-pro` | `chat-completions` | 1M / 384K | `reasoning_content`；Flash 支持 `low/high/max`，Pro 仅 `high/max` | `deepseek-v4-pro` 纯文本且 `system_updates: false`；**若工作区开启了隐私区域限制（默认 EU/US），需在 Console `Settings › Privacy` 勾选 `Global` 方可调用** |
| **智谱 GLM** | `glm-5.4`（图文+PDF）<br>`glm-5.3`（纯文本）<br>`glm-5.3-flash`（图文视频） | `chat-completions` | 1M / 128K | `reasoning_content`；`low/high/max` | **`tools.choice` 仅支持 `["auto"]`**（不支持 `none`/`required`/`tool`）；`effort_updates: false` |
| **月之暗面 Kimi** | `kimi-k3.1-pro`<br>`kimi-k3` | `chat-completions` | 1M（`1,048,576`） / 1M | `reasoning_content`；常驻思考（K3 仅 `max`，K3.1 支持 `low/high/max`） | **`temperature`、`top_p`、`top_k` 全为 `false`**；`tools.choice` 支持 `auto/none/required`（不支持具名 `tool`）；K3.1 `system_updates: false` |
| **MiniMax** | `minimax-m4`<br>`minimax-m3.1-flash`<br>`minimax-m3` | M4 & M3.1: `chat-completions`（M4 同时暴露原生 `messages`）<br>M3: **`messages`** | 1M / 128K–512K | M3.1/M4 支持 `low/medium/high/xhigh/max`；M3 支持 `toggle` | **`tools.choice` 全系仅支持 `["auto"]`**；M4 `temperature`/`top_p` 为 `false`，且 `chat-completions` 下 `system_updates: false`（`messages` 下为 `true`） |
| **阿里 Qwen** | `qwen4-max`<br>`qwen3.8-max`<br>`qwen3.8-flash`<br>`qwen3.7-plus` | **`messages`**（Anthropic 格式） | 1M / 64K–256K | 支持 `toggle`、`budget`（最高 256K）及 `low/medium(high)/xhigh` | `tools.choice` 支持 `["auto", "none", "tool"]`（**不支持 `"required"`**）；`qwen4-max` 支持显式 `5m`/`1h` 缓存 TTL |
| **小米 / 腾讯 / 阶跃 / 美团** | `mimo-v2.6-pro` / `flash`<br>`hy4` / `hy4-flash` / `hy4-preview` / `hy3`<br>`step-5`、`longcat-2.5` | `chat-completions` | 256K–1M / 64K–256K | 大多使用 `reasoning_content` | `hy*`、`step-5`、`longcat-2.5` 均 **`system_updates: false`**；`longcat-2.5` 托管于中国境内，需工作区隐私设置开启 `Global` |
| **海外闭源精选** | `claude-haiku-5-5`<br>`gpt-6-luna` / `gpt-5.6-luna`<br>`gemini-4-argon`<br>`grok-4.7`<br>`muse-spark-1.2/1.3-contributor` | Haiku: `messages`<br>GPT/Grok/Muse: `responses`<br>Gemini: `interactions` / `generate-content` | 500K–1.05M / 64K–500K | 原生协议推理控制 | **`grok-4.7` 因强制零数据留存（ZDR）禁用了有状态 `Responses API`、Files 与 Batch API**；`muse-spark-*` 与 `beam-contributor` 默认屏蔽，需管理员开启“允许付费端点使用请求数据训练” |

> 一手来源：[`GET https://opencode.ai/inference/go/v1/models`](https://opencode.ai/inference/go/v1/models)、[OpenCode Go Docs](https://opencode.ai/docs/go/)（核验日期：2026-12-05）。

---

### 2.4 在外部宿主（Claude Code / Codex CLI）中使用 OpenCode Go 的约束与陷阱

1. **会话头（Session Header）硬性要求（对 NBCL 本地网关极其关键！）**：
   - OpenCode Go 明确规定：**客户端必须为每个会话发送稳定的会话 ID 头（`x-opencode-session: ses_...`），否则将破坏一致性路由与 Prompt Cache 复用（“Go requires it.”）**[[Harnesses - Sessions](https://opencode.ai/docs/console/harnesses), [Go - Where can I use it?](https://opencode.ai/docs/go/)]。
   - **宿主白名单与代理剥离风险**：OpenCode 网关已内置识别 **Claude Code** 与 **Codex CLI** 的原生会话请求头，直连时无需额外包装；但**官方文档特别点名警告 Codex 与中间代理场景**：“Some versions and proxy setups still omit it; preserve the session header when forwarding requests.”[[Go - Validated clients](https://opencode.ai/docs/go/)]。这意味着 **NBCL 在 `Gateway Integration` 模式下转发至 OpenCode Go 时，绝不能剥离宿主的原生会话头，且应主动兜底补齐稳定的 `x-opencode-session`！**（注：官方还将尚未在全适配器补齐会话头的 `DeepSeek Harness` 与已关闭请求的 `Kimi Code` 列入 Known problematic clients[[Go](https://opencode.ai/docs/go/)]）。
2. **`User-Agent` 与反滥用流量监控**：
   - Go 仅允许典型 Coding Agent 请求模式，要求客户端发送明确的代理标识 `User-Agent`（如 `my-coding-agent/1.0`），**不得使用通用 SDK 或 HTTP 库默认名称**[[Go - Where can I use it?](https://opencode.ai/docs/go/)]。
3. **免费模型宿主锁定**：
   - Console 目录中的所有免费聊天模型（如 `deepseek-v4.1-flash-free`、`big-pickle` 等）**仅限 OpenCode 自身客户端使用**；从 Claude Code、Codex CLI 等外部 `Host` 携带有效 `oc_sk_` API Key 请求免费模型，会直接收到 **HTTP `403`**[[Harnesses](https://opencode.ai/docs/console/harnesses)]。
4. **三层共享滚动额度池节流**：
   - 订阅内所有付费模型共享同一月度折算额度池（响应体 `opencode.allowance` 实时报告单次请求占比），同时受 **5 小时滚动上限（月额度的 20%）**、**自然周上限（月额度的 50%，每周一 00:00 UTC 重置）** 与 **月度上限** 约束；任一窗口触及 `100%` 且未开启 `Extra Usage`（回退扣减按量余额）时即进入 `rate-limited` 限流状态[[Go - Usage limits](https://opencode.ai/docs/go/)]。
5. **官方 Console CLI 注入方式的冲突风险**：
   - OpenCode 官方提供了 `npx @opencode/console setup claude-code` 与 `npx @opencode/console setup codex` 工具来同步工作区模型、工具调用前策略检查（Policies）与 MCP[[Harnesses](https://opencode.ai/docs/console/harnesses)]。该工具会直接改写宿主配置并保持自同步，这与本机已有的 `Config Switcher`（如 CC Switch）以及 NBCL `Host Config Adapter` 存在潜在写冲突，NBCL 需优先采用显式 API Key + Base URL 协同模式而非调用其接管脚本。

---

## 3. 第三方中转站（基于 New API / One API）典型协议退化与修复边界

### 3.1 主流开源中转网关的协议架构现状

国内及海外第三方 API 中转站绝大多数基于 **One API**（`songquanpeng/one-api`）或其主流演进分支 **New API**（`QuantumNous/new-api`）构建（核验日期：2026-12-05）：

- **One API（传统单总线架构）**：核心设计以 OpenAI `/v1/chat/completions` 为唯一内部标准模型，对客户端直连 Anthropic `/v1/messages`（[one-api#2028](https://github.com/songquanpeng/one-api/issues/2028)）与 OpenAI `/v1/responses`（[one-api#2203](https://github.com/songquanpeng/one-api/issues/2203)）缺乏完整的原生多协议状态机，早期版本对 `reasoning_content`（[one-api#2054](https://github.com/songquanpeng/one-api/issues/2054)）亦普遍在 Go 结构体反序列化阶段静默丢弃。
- **New API（RelayKit 多协议互转架构）**：根据其官方仓库 [`QuantumNous/new-api` README](https://raw.githubusercontent.com/QuantumNous/new-api/main/README.md)，New API 现已暴露 `POST /v1/chat/completions`、`POST /v1/responses`（含 WebSocket 升级）、`POST /v1/messages` 与 Gemini `generateContent` 四套文本接口，并通过内部 `RelayKit` 模块提供跨协议请求、响应与 SSE 流式转换（如 `responsesViaChatCompletions` 降级路由），同时支持同协议渠道的**原样透传（Passthrough）**。但如其官方文档明言：*“Available features depend on the channel, upstream model, and conversion path; protocol-specific tools and fields may not map exactly.”*

---

### 3.2 六类高频协议转换退化模式（Relay Degradation Patterns）

当 Claude Code（发送 Anthropic `Messages` 请求）或 Codex CLI（发送 OpenAI `Responses` 请求）接入第三方中转站，尤其是中转站在后台将请求**跨协议转接**至非原生渠道（如将 `/v1/messages` 或 `/v1/responses` 转为 `/v1/chat/completions` 发往 DeepSeek / GLM / Qwen / Gemini 渠道）时，存在以下典型损耗：

#### 退化 1：多轮工具调用中的思维链字段丢失、签名剥离或 `<think>` 正文污染
- **表现与根因**：
  1. **字段剥离触发上游 `400`**：旧版网关或残缺渠道适配器在 `Messages ⇄ Chat Completions` 转换时丢弃 `thinking` 块或 `reasoning_content`，或在处理 Gemini 渠道时漏传工具调用块绑定的加密 `thought_signature` / Anthropic `thinking.signature`，导致第 1 轮工具调用成功、**第 2 轮携带 `tool_result` 回传时立即被上游 DeepSeek / Gemini / Anthropic 拒绝并返回 HTTP `400`**。
  2. **`thinking_to_content` 污染**：部分中转站为兼容旧聊天前端，在渠道后台开启 `thinking_to_content` 选项，强行把上游 `reasoning_content` 包装为 `<think>...</think>` 拼入普通 `content` 文本返回。这既破坏了 Agent 宿主对结构化思考块与最终文本的解析，又导致下一轮请求回传时缺失独立的 `reasoning_content` 字段而触发 `400`。

#### 退化 2：流式 `tool_use`（`input_json_delta`）参数截断与内容块索引错乱
- **表现与根因**：
  - 在将上游 Chat Completions 流式 `tool_calls` delta 实时翻译为 Anthropic `/v1/messages` 的 `content_block_start` / `content_block_delta`（`input_json_delta`）事件流时，若上游返回稀疏的 `tool_calls[].index`，或上游在最后一个参数片段尚未刷出前提前发送带 `finish_reason` 的 chunk，New API 旧版本转换器会出现**非连续 `content_block` 索引**或**末尾 `partial_json` 截断 / 退化为空对象 `{}`**（参见 `QuantumNous/new-api` Issues `#4203`, `#5483`, `#7301`），直接导致 Claude Code 的 Anthropic SDK 流解析器抛出异常中断任务，或以残缺 JSON 误调本地工具。

#### 退化 3：`cache_control` 静默丢弃与新版宿主实验字段触发 `400`
- **表现与根因**：
  - **缓存失效与账单放大**：跨协议转换或请求解析层（如 `ParseContent()`）常将客户端在 `system`、`tools` 或 `messages` 中标记的 `cache_control: {"type": "ephemeral"}` 静默剥离（参见 `QuantumNous/new-api` Issues `#5335`, `#7224`, `#7924`），导致上游 Anthropic / Bedrock / Qwen 显式缓存完全不命中（`cache_read_input_tokens: 0`）。
  - **严格校验反噬**：反之，当 Claude Code 升级客户端版本引入新的嵌套 `cache_control` 位置、计费追踪 Header 或新型内容块时，未同步更新 Schema 的中转站网关或非官方上游渠道会直接报 `400 Invalid Parameters` 拒绝请求。

#### 退化 4：OpenAI `Responses API` 降级转 `Chat Completions` 导致 Codex CLI 失能
- **表现与根因**：
  - **端点缺失（`404`）**：连接到仍运行原版 One API 或老旧分支的中转站时，Codex CLI 默认请求的 `POST /v1/responses` 直接返回 `404 Not Found`。
  - **有状态字段与专属工具丢失**：即便中转站通过 New API 的 `responsesViaChatCompletions` 将 `/v1/responses` 降级转换为 `/v1/chat/completions`，有状态会话指针 `previous_response_id` 无法在无状态 Chat 接口重现，Codex 专用的 freeform `custom` 工具（`apply_patch`）与标准 JSON Schema `function` 工具之间的双向流式事件（`response.custom_tool_call_input.delta` vs `tool_calls.function.arguments`）极易映射失败或丢失终止事件 `response.completed`，引起 Codex CLI 卡死或报流解析 EOF 错误。

#### 退化 5：HTTP `200 OK` 包裹错误体与 SSE 流中途非标断流
- **表现与根因**：
  - 流式代理在建立 SSE 连接之初即向客户端刷出 `HTTP 200 OK` 与 `Content-Type: text/event-stream` 响应头（参见 `QuantumNous/new-api` Issues `#3142`, `#6594`）；甚至如 DeepSeek 官方 Anthropic 端点在等待生成超时时也会下发无 `event` 名的裸 `data: {"error":{"message":"..."}}` 帧并直接断开连接[[Using the Anthropic API - Streaming](https://api-docs.deepseek.com/guides/anthropic_api/)]。此外，部分劣质二道贩子中转站还会将上游 `429`/`402` 报错直接渲染成一段 `role: "assistant"` 的普通报错文本以 HTTP `200` 返回。
  - **严重后果**：`Host` 看到 HTTP `200` 后不会触发指数退避重试，反而可能将错误文本写入对话历史污染上下文，或因缺少 `message_stop` / `response.completed` 异常退出。

#### 退化 6：模型别名遮蔽真实模型版本与能力表面（Model Alias Masking）
- **表现与根因**：
  - New API / One API 核心功能之一是渠道级 `model_mapping`（模型重定向）与多渠道负载均衡[[New API README](https://raw.githubusercontent.com/QuantumNous/new-api/main/README.md)]。用户请求 `claude-sonnet-4-6` 或 `deepseek-v4-pro` 时，中转站后台可能将其重写映射到量化版开源模型、不同上下文上限的渠道（如 64K vs 1M），甚至在同组内混排“原生直连渠道”与“Chat 转换渠道”。仅凭请求中的 `model` 字符串在客户端侧做静态查表，无法得知当前 `Endpoint` 的真实能力边界。

---

### 3.3 修复路径边界划分：`Native Integration`（静态配置）vs `Gateway Integration`（本地代理）

基于上述三类 `Endpoint` 的核验事实，NBCL 两层接入模式的能力边界可严格界定如下：

| 协议差异 / 故障现象 | 涉及典型 `Endpoint` | 静态配置（`Native Integration`）能否解决？ | 请求级代理（`Gateway Integration`）拦截修补方案 |
| :--- | :--- | :--- | :--- |
| **基础端点地址与宿主通信协议选择**<br>（如切换 `/anthropic` 或 `wire_api = "responses"\|"chat"`） | 全部三类端点 | **能** — 由 `Host Config Adapter` 与 `Config Switcher` 协同配置 Base URL 及协议开关 | 可选（本地统一暴露宿主原生协议端口，屏蔽上游端点形态） |
| **模型元数据、上下文窗口与自动压缩阈值声明**<br>（如 Codex `models.json`、Claude Code `AUTO_COMPACT_WINDOW`） | DeepSeek 官方、OpenCode Go、中转站 | **能** — 由 `Host Config Adapter` 根据 `Model Profile` 生成静态声明与推理力度默认值 | 无需请求级介入 |
| **工具使用习惯、Patch 格式偏好与指令遵循偏差** | 非宿主原生模型全系 | **能（主体）** — 通过 `Prompt Addendum` 注入经评测验证的 `Behavior Rule` | 可选（按请求上下文动态裁剪或按轮次追加规则） |
| **OpenCode Go 会话亲和头被宿主/代理遗漏**<br>（缺失 `x-opencode-session` 或合规 `User-Agent`） | OpenCode Go | **部分能** — 新版 Claude Code 原生携带，但部分 Codex 版本及代理链路会丢失 | **必需兜底** — `Provider Adapter` 自动检测并原样透传宿主会话头，缺失时按会话生成稳定 `x-opencode-session` 与合规 `User-Agent` |
| **目标端点不支持 `Responses API`（如旧 One API 中转站）或降级转换损坏 `apply_patch`** | 第三方中转站 | **不能（除非宿主退回旧模式且放弃专属特性）** | **必需** — 本地 `Host Protocol Adapter` 终结 `/v1/responses`，通过 `Canonical IR` 无损转译 `apply_patch` 与历史 `input` 至上游最稳健的原生协议 |
| **多轮工具循环丢失 `reasoning_content` / `thinking` / `thought_signature` 引发第 2 轮 `400`** | DeepSeek 官方、中转站、OpenCode Go 跨协议场景 | **不能** — 宿主内存状态机与远端中转站逻辑均无法由静态配置文件修改 | **必需** — 本地代理按会话与 `tool_call_id` 驻留缓存上一轮原始推理块与加密签名；当下一轮请求缺失或被 `<think>` 污染时，在发往上游前自动剥离还原并精确回填 |
| **思考模式下发送违禁 `tool_choice`（`required`/`any`/具名工具）或违禁字段（`tools[].type: "custom"`、`developer` 角色降级）触发 `400`/`422`** | DeepSeek 官方、OpenCode Go（GLM/MiniMax/Qwen） | **不能** — 宿主内部子流程（如强制结构化提取）硬编码下发 `tool_choice` | **必需** — `Provider Adapter` 结合 `Capability Registry` 动态重写：例如在思考模式下将 `tool_choice: "required"` 降级为 `"auto"` 并注入强约束指令，剥离非法 `type: "custom"` |
| **流式 `input_json_delta` 截断、块索引跳跃、HTTP `200` 包裹流内 `error` 帧或无 `message_stop` 断流** | 第三方中转站、DeepSeek 超时流 | **不能** — 纯实时网络流状态机故障 | **必需** — 本地流式状态机重排连续 `content_block` 索引、校验工具参数 JSON 闭合性，识别流内裸 `error` 帧或异常断流并转化为宿主可识别的标准错误事件以触发安全重试 |
| **中转站模型别名掩盖真实能力（Model Alias Masking）** | 第三方中转站 | **仅能人工手动指定** — 无法防止中转站后台暗中切换渠道 | **必需（配合诊断探针）** — 按 `(Provider, Model ID, Endpoint)` 组合运行轻量协议探针（验证思考回传、视觉、`tool_choice`、缓存响应），将实测状态持久化至 `Capability Registry` |

---

## 4. 对 NBCL MVP 架构的直接设计启示

1. **`Capability Registry` 必须以 `(Provider, Endpoint, Model ID)` 三元组而非单一 `Model ID` 为主键**：
   - 同一个 `deepseek-v4.1-flash` 在 DeepSeek 官方 `/anthropic`、DeepSeek 官方 `/v1/responses`、OpenCode Go `/inference/go` 以及 New API 中转站下，其 `cache_control` 行为、`defer_loading` 支持度、区域隐私门控乃至 `reasoning_content` 校验宽容度完全不同；甚至在 OpenCode Go 内部，`minimax-m4` 走 `messages` 支持 `system_updates: true`，走 `chat-completions` 则为 `false`。
2. **`Canonical IR` 必须将推理轨迹（Reasoning Trace + Cryptographic Signature）与工具调用状态列为一等公民**：
   - 不能把助手消息压平为纯字符串，必须在 `Canonical IR` 中无损保留 `reasoning_content`、Anthropic `thinking`（含 `signature`）、Gemini `thought_signature` 以及 DeepSeek `server_tool_calls`，并在 `Gateway Integration` 内置基于会话 / `tool_call_id` 的轻量状态缓存器（Reasoning State Store），彻底免疫宿主剥离与中转站 `<think>` 转换污染。
3. **内置流式协议净化器（SSE Sanitizer）与请求预检重写器（Request Normalizer）**：
   - 出向请求根据目标 `Endpoint` 能力表自动执行违禁参数降级（如 DeepSeek / GLM / MiniMax 下的 `tool_choice` 归一化、`tools[].type` 清洗、`x-opencode-session` 保活）；入向 SSE 流执行块索引重排、JSON 完整性校验与 HTTP `200` 流内错误解包。
4. **`Native Integration` 需深入覆盖宿主模型目录文件（如 Codex `~/.codex/models.json`）并与 `Config Switcher` 解耦备份**：
   - DeepSeek 官方接入 Codex 的实践证明，现代 `Host` 除了 Base URL 与 API Key 外，高度依赖本地模型能力目录文件（声明 `apply_patch` 模式、上下文窗口、推理挡位）。NBCL 的 `Host Config Adapter` 应专注管理此类能力声明与兼容指令，而将密钥与激活端点切换权留给用户既有的 CC Switch 等 `Config Switcher`。

---

## 参考来源汇总（全部核验于 2026-12-05）

1. DeepSeek API Docs — *Models & Pricing*: https://api-docs.deepseek.com/quick_start/pricing/
2. DeepSeek API Docs — *Change Log (`updates`)*: https://api-docs.deepseek.com/updates/
3. DeepSeek API Docs — *Using the Anthropic API*: https://api-docs.deepseek.com/guides/anthropic_api/
4. DeepSeek API Docs — *Using the Responses API*: https://api-docs.deepseek.com/guides/responses_api/
5. DeepSeek API Docs — *Thinking Mode*: https://api-docs.deepseek.com/guides/thinking_mode/
6. DeepSeek API Docs — *Tool Calls (incl. Deferred Tool Loading & Strict Mode Beta)*: https://api-docs.deepseek.com/guides/tool_calls/
7. DeepSeek API Docs — *Context Caching*: https://api-docs.deepseek.com/guides/kv_cache/
8. DeepSeek API Docs — *Rate Limit & Isolation*: https://api-docs.deepseek.com/quick_start/rate_limit/
9. DeepSeek API Docs — *Error Codes*: https://api-docs.deepseek.com/quick_start/error_codes/
10. DeepSeek API Docs — *Chat Completions API Reference*: https://api-docs.deepseek.com/api/create-chat-completion/
11. DeepSeek API Docs — *Integrate with Claude Code*: https://api-docs.deepseek.com/quick_start/agent_integrations/claude_code/
12. DeepSeek API Docs — *Integrate with Codex*: https://api-docs.deepseek.com/quick_start/agent_integrations/codex/
13. DeepSeek API Docs — *Integrate with OpenCode*: https://api-docs.deepseek.com/quick_start/agent_integrations/opencode/
14. OpenCode Docs — *OpenCode Go*: https://opencode.ai/docs/go/
15. OpenCode Docs — *Console models (Zen / Pay-as-you-go)*: https://opencode.ai/docs/zen/
16. OpenCode Docs — *Harnesses (Claude Code, Codex, Base URLs & Sessions)*: https://opencode.ai/docs/console/harnesses
17. OpenCode Docs — *Model list API*: https://opencode.ai/docs/console/api/models
18. OpenCode Live API — *Go Models Catalog JSON*: https://opencode.ai/inference/go/v1/models
19. New API (`QuantumNous/new-api`) — *Official Repository & RelayKit Architecture*: https://github.com/QuantumNous/new-api (README: https://raw.githubusercontent.com/QuantumNous/new-api/main/README.md; Issues `#3142`, `#4203`, `#5335`, `#5483`, `#6594`, `#7224`, `#7301`, `#7924`; PR `#5209`)
20. One API (`songquanpeng/one-api`) — *Official Repository & Protocol Issues*: https://github.com/songquanpeng/one-api (Issues `#2028`, `#2054`, `#2203`)
