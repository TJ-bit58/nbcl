# 06: 薄 Gateway 请求管线：同协议透传、`Request Normalizer` 与纯内存 `Reasoning State Store`

**What to build:** 交付本地薄 `Gateway Integration` 的核心服务与出向请求修补管线（含 `nbcl gateway start` 可选常驻入口及 `127.0.0.1:0` 临时进程实例能力），在严守与 CC Switch `:15721` 职责正交的前提下，实现 Anthropic Messages 与 OpenAI Responses 同协议无损透传、Windows Node 20/22 兼容的 `zstd` 解压、`x-opencode-session` 保活、保守参数降级以及纯内存多轮推理状态捕获与回填，彻底解决 DeepSeek 思考模式与多端点多轮工具循环 HTTP `400` 断链问题。

**Blocked by:** 01: 工程骨架与规则引擎纵向贯通（`nbcl explain` 基础闭环）

**Status:** resolved

- [x] 支持按进程绑定 `127.0.0.1:0` 随机空闲端口临时启停，并暴露进阶命令 `nbcl gateway start [--port <port>] [--host claude|codex]`；本机回环串联与上游转发统一经 `node:http`/`node:https` 直连以绕过 Windows WinINET/系统代理
- [x] 同协议无损透传优先：原生承接 Anthropic `Messages → Messages`（`/v1/messages`）与 OpenAI `Responses → Responses`（`/responses` / `/v1/responses`），经 `Canonical IR` 抽象保留原始字段与顺序并为未来跨协议扩展预留缝隙；绝不执行请求级 `400/429/500` 报错重发或故障转移（与 CC Switch `:15721` 及宿主重试正交）
- [x] `Request Normalizer` 出向改写完整生效：
  - 对 Codex CLI 默认 `Content-Encoding: zstd` 请求体执行运行时能力探测解压（Node ≥ 22.15 走原生 `node:zlib`，Node < 22.15 自动回退纯 JS 解码库 `fzstd`，零 `node-gyp` C++ 编译依赖），并正确更新转发头
  - 在出向发往上游前干净剥离所有 `x-nbcl-*` 内部追踪头（严禁在请求体注入 `_` 前缀私有字段，避开 CC Switch 清理规则）
  - 针对 OpenCode Go 端点自动透传或兜底补齐稳定的 `x-opencode-session` 请求头与合规 Coding Agent `User-Agent`
  - **保守降级原则**：仅当 `Capability Registry` / 生效 `Endpoint Capability Overlay` 明确标记某参数为 `unsupported` 时，才对思考模式 `tool_choice`（如 `required`/`any` → `auto`）或非法 `tools[].type: "custom"` 执行降级；对 `unknown` 端点保持原样透传
- [x] 纯内存 LRU `Reasoning State Store` 完整生效：严格纯内存存储（零落盘、随进程退出即销毁），以 `tool_call_id` / `tool_use_id` 为主索引、会话指纹（`x-opencode-session` 或首条消息哈希）为兜底索引，配备 TTL 与单会话容量上限防内存泄漏；在响应侧捕获上游返回的 `thinking`（含 `signature`）/ `reasoning_content` / `reasoning` item，并在后续多轮工具循环请求缺失对应推理块时精准回填
- [x] 配套构建 Layer 1 零费用本地 Mock Fault Server（支持模拟 `zstd` 请求校验、强制多轮推理块缺失报 `400`、`tool_choice` 限制与头部校验），经由 Seam 3（真实 `node:http` 客户端 → `127.0.0.1:0` 薄 Gateway → Mock Fault Server）完成全覆盖 Vitest 端到端验证

## Comments

Implemented in commit `b27b987` (including two-axis Standards + Spec code-review fixes: using `hostRes.on('close')` instead of Node 20/22 `req.on('close')`, decompressing compressed upstream responses for passive reasoning capture while forwarding wire bytes untouched, keying anonymous Responses SSE reasoning items by `output_index` to prevent duplicates, restricting session-key fallback to the final assistant tool turn to prevent cross-turn contamination, preserving non-secret operational upstream query parameters, downgrading `tool_choice_none: unsupported`, explicitly testing both `fzstd` fallback and native `zlib` codec paths, deduplicating SSE framing/protocol helpers, and keeping `nbcl gateway start` CLI surface strictly aligned with `[--port <port>] [--host claude|codex]`). Verified with `pnpm build`, `pnpm typecheck`, and `pnpm test` (8 test files, 100/100 passed).
