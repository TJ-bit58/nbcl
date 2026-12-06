# 07: 薄 Gateway 流式净化（`SSE Sanitizer` 与工具参数容错红线）

**What to build:** 为本地薄 Gateway 补齐入向实时 `SSE Sanitizer`，在不增加思考与正文首字延迟的前提下，拦截并净化第三方中转站与外部端点最常见的流式协议退化（稀疏块索引跳跃、HTTP `200` 流内假成功与异常断流、慢思考静默超时断连、`<think>` 正文污染以及早于宿主 `PreToolUse` 触发的轻微畸形工具参数），同时严格守住“遇截断 JSON 或缺失必填项绝不猜补副作用参数”的安全底线。

**Blocked by:** 06: 薄 Gateway 请求管线：同协议透传、`Request Normalizer` 与纯内存 `Reasoning State Store`

**Status:** resolved

- [x] **零首字延迟与单工具块短时缓冲**：上游思考增量与普通正文增量必须零缓冲实时直出给宿主；仅对单个 `tool_use` / `function_call` 参数块在内存中短时缓冲至该块结束，一次性校验并放行
- [x] **稀疏块索引连续重排**：当上游中转站返回跳跃或稀疏的 `content_block` 索引（如 `0, 5`）时，实时重写为连续递增的 `0, 1, 2...` 并保持对应的 `content_block_start` / `content_block_delta` / `content_block_stop` 索引一致
- [x] **HTTP `200` 流内错误与异常断流转换**：检测到上游返回 HTTP `200` 但流内包含裸 `error` 帧，或连接提前关闭且缺失协议终止事件（Anthropic `message_stop` / OpenAI Responses `response.completed`）时，若首字节尚未发给宿主则转为标准 HTTP 错误状态码，若已开流则向宿主发送标准 SSE `error` 事件以触发宿主安全重试而非污染对话历史
- [x] **慢思考 15s 保活心跳**：在等待上游首字节或流式静默超过 `15s`（测试中可配置短阈值）时，自动向宿主注入合规保活心跳（Anthropic `event: ping` / OpenAI Responses `: keep-alive`），防止宿主读超时断连
- [x] **按特征开关拆回 `<think>` 正文污染**：仅当当前端点 `Endpoint Capability Overlay` 或探测证据明确开启 `thinking_to_content` 污染开关时，实时将正文中的 `<think>...</think>` 拆回结构化 `thinking` 块并同步写入纯内存 `Reasoning State Store`；未开启该开关时严禁改动正文中的 `<think>` 文本（防误伤代码内容）
- [x] **工具参数无损修复与安全红线**：
  - 允许执行无害 JSON 语法修复（如尾随逗号、合法转义修正）以及对照当前请求所声明工具 JSON Schema 的显式类型归一化（如 `"10"` → `10`、`"true"` → `true`）
  - 遇到**截断不完整 JSON** 或**缺失必填字段（`required`）**时，严禁猜补括号或伪造默认参数，必须转为标准流式错误事件交由宿主安全重试
- [x] 扩展 Layer 1 本地 Mock Fault Server 故障剧本，通过 Seam 3（真实 `node:http` 流式请求 → 薄 Gateway → Mock Fault Server）端到端测试，并针对流式 SSE 分帧状态机、工具 JSON 修复/Schema 类型归一化与 `<think>` 流式切分器补充高密度纯函数边界单测

## Comments

Implemented in commit `e455142` (including two-axis Standards + Spec code-review fixes: intercepting plain-text/dataless `event: error` frames before JSON parsing, resetting keepalive silence timers strictly on downstream Host writes rather than upstream chunks so buffered tool blocks and slow post-header TTFB still emit heartbeats, closing synthetic Responses `<think>` reasoning items on `</think>` and including them in `response.completed.response.output`, handling `response.failed`/`response.incomplete` without bogus `premature_eof`, guarding backpressure `drain` listeners and destroying SSE decompressor streams on abort/close, and deduplicating `SseFramer`/`isPlainObject`/`parseJsonObject`/`BufferedResponsesCallRegistry`). Verified with `pnpm build`, `pnpm typecheck`, and `pnpm test` (10 test files, 134/134 passed).
