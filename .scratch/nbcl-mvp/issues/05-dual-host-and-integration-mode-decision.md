# 确定双宿主同步推进策略、接入模式（Native vs Gateway）与 CC Switch 协同架构

Label: wayfinder:grilling
Type: grilling
Status: resolved
Blocked by: 01, 02, 03, 04

## Question

基于前置调研结论——[核验 Claude Code 外部模型接入、指令分层与 Hooks 真实机制](./01-claude-code-host-surface.md)、[核验 Codex CLI 自定义 Provider、指令分层与 Hooks 扩展边界](./02-codex-cli-host-surface.md)、[调研 CC Switch 配置接管机制及与 NBCL 的无冲突协同边界](./03-cc-switch-coexistence-surface.md) 与 [核验官方 API、中转站与 OpenCode Go 的多端点协议差异与推理字段行为](./04-external-endpoints-protocol-surface.md)——我们需要拍板 NBCL MVP 的核心拓扑结构：

1. **双宿主同步推进的分层边界**：Claude Code 与 Codex CLI 在 MVP 中哪些模块完全共享（如 Profile Resolver、Prompt Composer、Capability Registry、Gateway 核心），哪些模块因宿主机制不对称（如 Hooks 粒度、指令文件机制、`Responses` vs `Messages` 协议）需要差异化实现或分先后落地？
2. **MVP 接入模式裁决（纯 Native vs 默认含轻量本地 Gateway）**：结合中转站/OpenCode Go/DeepSeek 推理字段回传的真实痛点以及 Codex `Responses` / Claude `Messages` 协议要求，MVP 是否必须包含一个本地轻量 Gateway 才能保证多端点真正可用？还是采用“Native 管指令与 Hooks + 可选轻量 Gateway 管协议与推理状态修补”的组合？
3. **与 CC Switch 的标准协作拓扑**：用户在日常使用中如何同时操作 CC Switch 与 NBCL（谁在链路前、谁在链路后，切换模型时 NBCL 如何感知当前生效的真实模型与端点而不被覆盖）？

## Answer

已通过两轮确认正式拍板（架构决策沉淀至 [`docs/adr/0002-orthogonal-native-plus-thin-gateway.md`](../../docs/adr/0002-orthogonal-native-plus-thin-gateway.md)）：

1. **核心分工与接入模式（路线 A：正交增强优先 + 按需薄 Gateway）**：
   - 不重造 CC Switch v4.0+ 已成熟实现的密钥托管、供应商切换与基础多协议大转换器。
   - **默认层（`Native Integration`）**专注 NBCL 核心护城河：模型感知的分层 `Prompt Addendum` + 双宿主正交 Hooks 护栏 + 零密钥实时模型感知（解码 `ccs-*` + 读取 `:15721/status` / `live-state.json`）。
   - **深度层（薄 `Gateway Integration`）**作为按需串联的前置透明中间件，专补直连中转站 / OpenCode Go / DeepSeek 时的协议硬伤：`zstd` 解压、`x-opencode-session` 注入、多轮工具 `reasoning_content`/`thinking` 状态回填、流式 `input_json_delta` 净化与工具 Schema 容错修复、HTTP 200 流内错误拦截、慢思考 SSE `ping` 保活。
2. **双宿主同步推进策略**：共享约 80% 核心底座（Core、Profile/Rules 引擎、Capability Registry、统一 Node Exec Form Hook Runner、薄 Gateway 核心），MVP 同步落地 Claude Code 与 Codex CLI 两个薄 `Host Config Adapter`。
3. **双轨日常使用体验**：
   - **日常无感模式**：一次 `nbcl install` 将 Hooks 与规则装入 CC Switch 绝不覆写的安全区，用户照常直接敲 `claude` / `codex` 即可持续生效，在 CC Switch 中切换模型不会破坏配置。
   - **深度修补 / 评测模式**：需要本地薄网关或运行 B/C 评测时，执行 `nbcl run claude` / `nbcl run codex`，通过进程级临时参数（`--settings` / `--profile nbcl -c ...`）串联到 CC Switch `:15721` 或原上游端点，退出即撤，零持久配置污染。
4. **Codex `model_catalog_json` 零冲突方案**：绝不修改 CC Switch 管理的 `~/.codex/config.toml` 主文件；日常直接运行 `codex` 时由正交 `~/.codex/hooks.json` 生效，完整 Profile 与外置 `model_catalog_json` 写入独立文件 `$CODEX_HOME/nbcl.config.toml`，由 `nbcl run codex` 自动挂载。
