# 核验官方 API、中转站与 OpenCode Go 的多端点协议差异与推理字段行为

Label: wayfinder:research
Type: research
Status: resolved

## Question

用户希望接入多样化的外部 API 端点，涵盖 **DeepSeek 官方 API**、**第三方中转站 API**（常见基于 New API / One API 等聚合网关）以及 **OpenCode Go API**。请基于各平台官方一手文档与技术规范，核验以下事实并附来源引用：

1. **DeepSeek 官方 API 双协议细节**：`api.deepseek.com` 当前对 OpenAI 兼容端点与 Anthropic Messages 兼容端点（`/anthropic`）各自的支持范围是什么？特别是推理模型（`deepseek-reasoner` / V3 思考模式）在多轮工具调用（Tool Call Loop）中对 `reasoning_content` 或 Anthropic `thinking` 内容块的强制回传要求、不支持的参数字段（如采样参数、`cache_control`、严格 Schema 等）及报错表现是什么？
2. **OpenCode Go API 规范与边界**：OpenCode Go（OpenCode Zen / Go 订阅或网关服务）具体提供哪些外部模型、暴露哪几种协议端点（Anthropic Messages / OpenAI Chat Completions / OpenAI Responses）、鉴权方式是什么？将其配置给外部宿主（Claude Code / Codex CLI）使用时有哪些协议特征、速率/上下文限制或使用约束？
3. **第三方中转站（Relay）典型退化模式**：当同一个底层模型（如 DeepSeek、GLM、Qwen）通过中转站暴露时，相比官方端点常见哪些协议转换损耗（例如：模型别名掩盖真实版本号、多轮工具调用丢失 `reasoning_content` / `thought_signature`、Anthropic Messages 转 Chat Completions 时丢失流式 tool_use 增量事件或 `cache_control`、HTTP 200 包裹错误文本等）？哪些差异只能通过请求级 Gateway 修复，哪些可以通过静态配置规避？

## Answer

完整一手调研报告见：[`docs/research/04-external-endpoints-protocol-surface.md`](../../docs/research/04-external-endpoints-protocol-surface.md)。核心核验结论如下：

1. **DeepSeek 官方 API（主力模型已升级为默认思考的 `deepseek-flash` 与 `deepseek-v4-pro`，旧名 `deepseek-chat`/`deepseek-reasoner` 已退役）**：
   - **三协议原生覆盖**：官方同时原生提供 `/chat/completions`、`/anthropic/v1/messages` 与 Codex 默认的 **`/v1/responses`**。但 `/v1/responses` 为**纯无状态实现**（不支持 `previous_response_id` / `store` / `truncation`），`custom` 工具仅允许 `apply_patch`（其余报 `400`），且回传 `reasoning` 不支持 `encrypted_content`；Codex CLI 裸连需搭配写入 `~/.codex/models.json` 与特定 `config.toml` 方可稳定运行。
   - **思考模式硬约束与多轮工具校验**：携带 `tools` 时，Chat Completions 强制要求历史所有轮次完整回传 `reasoning_content`，漏传直接报 **HTTP `400`**；Anthropic 端点要求完整回传含 `thinking` 与 `tool_use` 块的 `content` 数组（虽尝试按工具 ID 兜底恢复，但失败即报 `400`，官方警告不可依赖）；思考模式下固定 `temperature=1.0`，强行指定 `tool_choice: "required"/"tool"`（及纯客户端工具下的 `"any"`）直接报 `400`，Anthropic 端点传客户端工具 `type: "custom"` 报 `422`，各级 `cache_control` 均被静默忽略并改走自动磁盘前缀缓存，`strict: true` 仍需 `/beta` 路径。
2. **OpenCode Go API（`https://opencode.ai/inference/go`）**：
   - **定位与协议**：面向编程模型的月度订阅网关（Go `$10` / Go Plus `$40` / Go Teams `$20/人`），覆盖 GLM-5.3/5.4、Kimi K3/K3.1 Pro、MiniMax M3/M3.1/M4、Qwen3.7/3.8/4、DeepSeek V4/V4.1 等 20+ 模型；统一暴露 `/openai/v1/responses`、`/openai/v1/chat/completions`、`/anthropic/v1/messages` 与 `/google/v1beta/...` 并在服务端自动跨协议翻译，使用 `oc_sk_...` 密钥鉴权（无订阅返 `403 EntitlementError`）。
   - **外部宿主约束**：**强制要求稳定会话头 `x-opencode-session`**（原生识别 Claude Code / Codex 会话头，但官方警告部分 Codex 版本与代理转发易丢失该头）及明确的 Coding Agent `User-Agent`；免费模型（`-free`）对外部宿主返 `403`；受 5 小时（20%）/ 周（50%）/ 月三层共享额度池节流；底层模型自身参数限制（如 GLM/MiniMax `tool_choice` 仅支持 `"auto"`，Kimi/MiniMax M4 禁用采样参数与中途 `system` 更新）穿透网关依然生效。
3. **第三方中转站（One API / New API）退化与修复边界**：
   - 跨协议转发常见六类损耗：多轮工具循环剥离 `reasoning_content`/`thought_signature` 或开启 `thinking_to_content` 污染正文引发第 2 轮 `400`、流式 `input_json_delta` 截断与 `content_block` 索引跳跃、`cache_control` 静默丢弃或新实验字段 `400`、`/v1/responses` 缺失（`404`）或转 Chat 丢失 `apply_patch`/终止事件、SSE 早刷 `HTTP 200 OK` 包裹流内错误帧使宿主重试器失效、模型别名掩盖真实权重能力。
   - **架构分界**：`Native Integration`（静态配置）仅能解决端点/协议选择、模型窗口目录（如 `models.json`）与 Prompt 行为补偿；**跨协议无损转译、基于会话/`tool_call_id` 的推理块缓存回填、违禁参数（如 `tool_choice`）动态降级、`x-opencode-session` 保活注入及流式 SSE 净化/错误解包必须由请求级本地 `Gateway Integration` 承担**，且 `Capability Registry` 必须以 `(Provider, Endpoint, Model ID)` 三元组寻址。
