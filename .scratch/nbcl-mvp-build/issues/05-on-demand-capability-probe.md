# 05: 按需四项微探针能力探测（`nbcl probe`）

**What to build:** 交付按需轻量能力探测命令 `nbcl probe`，让开发者针对未知第三方中转站或新接入的外部端点主动发送 4 项总消耗低于 `500 tokens` 的极小微探针，自动识别真实模型别名重定向、工具调用 JSON 闭合、思考模式多轮推理回传限制与 `tool_choice` 约束，并将带时间戳的实测证据原子落盘至 `~/.nbcl/capabilities.local.yaml`，立即可被规则引擎、`nbcl explain` 与后续薄 Gateway 消费，全程零密钥落盘且绝不在后台静默发包。

**Blocked by:** 01: 工程骨架与规则引擎纵向贯通（`nbcl explain` 基础闭环）, 03: 零密钥四级模型感知与轻量单文件 ESM `Hook Runner`

**Status:** resolved

- [x] `nbcl probe [--host claude|codex] [--endpoint <url>] [--model <id>] [--dry-run]` 默认复用运行态感知获取当前激活宿主/端点/模型，支持通过 CLI 参数显式覆盖目标端点与模型
- [x] 鉴权采用“实时借用当前环境/CC Switch 运行态、用完即弃”原则：通过 `node:http`/`node:https`（本机回环直连绕过系统代理）发送探针请求，绝不在 `~/.nbcl/capabilities.local.yaml`、终端输出或日志中写入或打印任何 API Key / Token / 敏感 Header
- [x] 严格执行 4 项极小微探针且单次全量消耗预算控制在 `< 500 tokens`：
  1. 连通性与响应真实 `model` 字段探测（识别中转站模型别名重定向）
  2. 最小工具调用 JSON 参数闭合探测
  3. 思考模式多轮工具调用回传探测（检测缺失 `reasoning_content`/`thinking` 时是否触发 HTTP `400` 强制校验）
  4. `tool_choice` 约束探测（检测 `required` / 具名工具是否被拒）
- [x] 将探测结果按 `(Provider, Endpoint, Model ID)` 三元组连同时间戳、各项能力状态（`supported`/`partial`/`unsupported`/`unknown`）与脱敏证据摘要原子写入 `~/.nbcl/capabilities.local.yaml`（支持增量合并已有其他端点记录，同目录 `.tmp` → `rename`）
- [x] `--dry-run` 仅预览将执行的探测目标、协议路径与 4 项探针摘要，不发送任何网络请求也不修改本地文件；未执行 `nbcl probe` 的未知端点始终保持保守安全能力集，绝不后台静默触发探测
- [x] 探针落盘后，立即运行 `nbcl explain` 可观察到实测 `Endpoint Capability Overlay` 生效（含识别出的别名映射与能力状态覆盖）
- [x] 通过 Seam 1（CLI 子进程 + 隔离临时目录 + 本地 Mock 上游 HTTP 服务）验证 4 项探针成功/降级/报 `400`/别名重定向分支、`--dry-run` 零发包、结果落盘与 `nbcl explain` 联动以及全链路零密钥脱敏

## Comments

Implemented in commit `41b326d` (including two-axis Standards + Spec code-review fixes: strict `base_url` isolation so unprobed relays never inherit another relay's capabilities, CC Switch `:15721` proxy-mode loopback routing for live runtime auth borrowing, quote-aware TOML parsing preserving `#` in Codex `experimental_bearer_token`, full zero-secret scrubbing across `observed_model`/errors/stdout/YAML, pre-flight `< 500 tokens` budget check `cumulativeActualTokens + est >= 500`, clearing `detection.suggest_probe` in `explain --json` once probed, and deduplicating `resolveDetectedModelInput` / `hasLocalProbeCapabilities`). Verified with `pnpm build`, `pnpm typecheck`, and `pnpm test` (7 test files, 84/84 passed).
