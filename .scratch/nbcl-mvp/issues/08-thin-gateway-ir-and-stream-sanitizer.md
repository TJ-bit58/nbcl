# 设计薄 Gateway 的无损透传 IR、推理状态回填与 SSE 流式净化策略

Label: wayfinder:grilling
Type: grilling
Status: resolved
Blocked by: 06

## Question

基于 [确定双宿主同步推进策略、接入模式（Native vs Gateway）与 CC Switch 协同架构](./05-dual-host-and-integration-mode-decision.md) 确立的“按需薄 Gateway”定位，并在 [定义分层 Profile Schema、多端点能力探测机制与 Prompt 组合规则](./06-profile-schema-and-capability-probing.md) 明确端点能力模型后，需敲定薄 Gateway 的精确工程边界：

1. **协议入口与透传边界**：薄 Gateway 同时承接 Claude Code（Anthropic Messages `/v1/messages`）与 Codex CLI（OpenAI Responses `/responses`，含默认 `Content-Encoding: zstd` 解压）时，如何做到“同协议透明透传优先、只精准改写必要字段”，并与后端 CC Switch `:15721` 串联时避开 `_` 前缀私有字段剥离规则（使用出口剥离的 `x-nbcl-*` Header）？
2. **Reasoning State Store（多轮工具推理回填）**：针对 DeepSeek 思考模式漏传 `reasoning_content` / `thinking` 必报 400 以及 Codex `encrypted_content` 桥接需求，本地会话级推理状态存储如何按 `session_id` / `tool_call_id` 索引、过期清理与防隐私落盘？
3. **流式 SSE 净化与工具 Schema 容错底线**：针对 One API / New API 中转站高频出现的稀疏块索引跳跃、`input_json_delta` 截断、HTTP 200 流内错误帧、慢思考超时断连（注入 `event: ping`）以及 `PreToolUse` 之前发生的畸形 `tool_use.input` 类型错误，薄 Gateway 应执行哪些确定性修复，哪些异常必须原样透传失败（绝不静默伪造副作用工具参数）？

## Answer

已通过三轮 Grilling 正式拍板（架构决策沉淀至 [`docs/adr/0005-thin-gateway-passthrough-and-sse-sanitization.md`](../../docs/adr/0005-thin-gateway-passthrough-and-sse-sanitization.md)，同步更新 [`GLOSSARY.md`](../../GLOSSARY.md) 新增 `Reasoning State Store`、`Request Normalizer`、`SSE Sanitizer`）：

1. **协议转换边界与生命周期拓扑**：
   - **同协议无损透传 + 精准字段修补优先**：MVP 仅承接同协议链路（Anthropic `Messages → Messages`、OpenAI `Responses → Responses`，自动解压 Codex `Content-Encoding: zstd` 请求体），不在 MVP 重造完整的 `Responses ⇄ Chat Completions` 跨协议大翻译器；老旧仅支持 Chat Completions 的中转站交由 CC Switch `:15721` 转译，NBCL 串联在其前专注推理/SSE/工具修补，同时通过 `Canonical IR` 为未来跨协议扩展预留接口。
   - **默认按进程临时拉起（Ephemeral Per-Run）**：`nbcl run` 绑定 `127.0.0.1:0` 随机空闲端口，随宿主退出自动销毁（零端口冲突、零后台僵尸进程、支持多终端并发）；另保留可选 `nbcl gateway start --port <port>` 供 IDE 插件或 CC Switch 无状态透传卡片复用。
2. **与 CC Switch `:15721` 串联的职责正交边界**：
   - **只做预防式前置修补与流式净化，绝不做请求级报错重发**：`400/429/500` 自动重试、熔断故障转移、签名报错反应式整流与纯文本图片降级均交由 CC Switch `:15721` 或宿主原生重试机制负责，杜绝重试放大与修补互相覆盖。
   - 跨跳诊断追踪头统一使用 `x-nbcl-*` 并在发往外部真实 Provider 前于出口剥离，彻底避开 CC Switch `body_filter.rs` 对 `_` 前缀 JSON 字段的清理规则。
3. **出向请求改写（`Request Normalizer`）**：
   - 默认执行：① Codex `zstd` 自动解压；② 出口剥离 `x-nbcl-*` 头；③ OpenCode Go 端点自动透传/兜底补齐稳定 `x-opencode-session` 与合规 `User-Agent`；④ 从 `Reasoning State Store` 自动回填多轮工具循环缺失的 `thinking` / `reasoning_content` / `reasoning` 块。
   - **保守触发违禁参数降级**：对思考模式 `tool_choice`（如 `required`/`any` → `auto`）与非法 `tools[].type: "custom"` 等参数改写，**仅在 `Capability Registry` 明确标记为 `unsupported`（或命中已知端点规则）时触发**，对 `unknown` 端点保持原样透传避免误伤。
4. **纯内存 `Reasoning State Store`**：
   - 严格纯内存 LRU 存储，**严禁落盘**，随进程退出即清零（满足开源零隐私泄露标准）。
   - 采用双索引键：以 `tool_call_id` / `tool_use_id` 为主索引精准关联上游原始 `thinking`（含 `signature`）/ `reasoning_content` / `reasoning` item，以会话指纹（`x-opencode-session` 或首条消息哈希）兜底，配合 TTL 与单会话容量上限防内存泄漏。
5. **入向流式净化（`SSE Sanitizer`）与工具参数修复底线**：
   - **四项 SSE 净化全部纳入 MVP**：① 稀疏/跳跃 `content_block` 索引实时重排为连续 `0, 1, 2...`；② HTTP 200 流内裸 `error` 帧或缺失终止事件（`message_stop` / `response.completed`）异常断流转化为标准错误事件（首字节前转 HTTP 错误码，开流后发标准 SSE `error`），触发宿主安全重试而非污染历史；③ 慢思考静默超过 15s 自动注入保活心跳（Anthropic `event: ping` / Responses `: keep-alive`）；④ 中转站 `thinking_to_content`（`<think>...</think>` 正文污染）拆回结构化 `thinking` 块并写入 `Reasoning State Store`（**仅在探测或配置命中该污染特征时启用**，避免误伤正常代码中的 `<think>` 字符串）。
   - **零首字延迟 + 工具块短时缓冲修复**：思考与正文片段**零缓冲直出**，仅对单个 `tool_use` / `function_call` 参数块在内存中短时缓冲至该块结束，一次性校验并放行。
   - **工具参数容错红线**：仅修复无害 JSON 语法瑕疵（尾随逗号、合法转义）及对照请求工具 Schema 执行显式类型归一化（`"10"` → `10`、`"true"` → `true`）；遇到**截断 JSON** 或**缺失必填字段**绝不猜补或伪造副作用参数，直接转为标准流式错误事件交由宿主安全重试。
