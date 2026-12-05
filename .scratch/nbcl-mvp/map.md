# NBCL MVP 双宿主与多端点兼容层决策地图

Label: wayfinder:map

## Destination

产出一份经过真实宿主接口与多端点协议核验、可直接交由 `/to-spec` 与 `/to-tickets` 拆解实施的《NBCL MVP 端到端技术规格书》：明确如何在不破坏用户现有 CC Switch 工作流的前提下，同步（或共享底座分步）支持 **Claude Code + Codex CLI** 接入**官方 API、第三方中转站及 OpenCode Go API**，并通过可复现的 **B/C 对照评测基准**证明真实任务质量增益。

## Notes

- **领域与架构基准**：所有会话须先阅读根目录 `GLOSSARY.md` 及 `docs/adr/0001-typescript-modular-monolith.md`；工程实现统一采用 TypeScript + Node.js（`pnpm` workspace 模块化单体）。
- **必调技能**：处理任何对话类决策单时，必须同时加载 `grilling` 与 `domain-modeling` 技能，持续更新 `GLOSSARY.md` 并在满足不可逆权衡条件时沉淀 ADR。
- **交互偏好（重要）**：向用户提问或进行 Grilling 决策确认时，优先使用弹窗问答工具（`ask_question`）交互，每个问题给出推荐选项。
- **本机已验证环境事实**：Windows 环境；已安装 `Claude Code 2.1.337`、`codex-cli 0.172.0`、`Node v20.19.5`、`pnpm 12.14.0`；用户日常通过 **CC Switch** 管理与切换不同模型端点；无法假设随时具备原生闭源模型（Claude/GPT）作为实时跑分基线。
- **面向对象**：既满足发起人本机日常高频使用，也按开源/多人协同标准设计配置隔离、备份、回滚与零密钥泄露。

## Decisions so far

<!-- the index: one line per closed ticket, enough to judge relevance, then zoom the link for the detail the ticket holds -->

- [核验 Claude Code 外部模型接入、指令分层与 Hooks 真实机制](./issues/01-claude-code-host-surface.md): 查明 `settings.json` `env` 覆盖 Shell 变量、`--append-system-prompt-file`/`PostModelSwitch` 无侵入指令通道、Schema 校验早于 `PreToolUse` 的硬边界，以及未知模型默认发送实验性 `adaptive thinking`/1M 窗口等需 Gateway 或显式环境变量收敛的协议特征（详见 [`docs/research/01-claude-code-host-surface.md`](../../docs/research/01-claude-code-host-surface.md)）。
- [核验 Codex CLI 自定义 Provider、指令分层与 Hooks 扩展边界](./issues/02-codex-cli-host-surface.md): `Codex CLI 0.172.0` 已硬移除 `wire_api = "chat"` 仅支持 `responses`（默认带 `zstd` 压缩请求体），引入独立文件 Profile V2（`$CODEX_HOME/<name>.config.toml`）与 14 事件哈希受审原生 Hooks；无侵入增量指令应走 `developer_instructions` 与 Hooks `additionalContext`（严禁滥用整段替换底座的 `model_instructions_file`），且未知外部模型必须配套 `model_catalog_json` 收敛工具方言并靠 Gateway 桥接 `reasoning_content`（详见 [`docs/research/02-codex-cli-host-surface.md`](../../docs/research/02-codex-cli-host-surface.md)）。
- [调研 CC Switch 配置接管机制及与 NBCL 的无冲突协同边界](./issues/03-cc-switch-coexistence-surface.md): CC Switch v4.0+ 局部改写连接/模型槽位但原样保留 `hooks`、`~/.claude/rules/` 与 `~/.codex/hooks.json`，且已内置本地路由（`:15721`）与多协议转换/报错整流器；NBCL 应避开其受管槽位（全局 `CLAUDE.md`/`AGENTS.md`、持久 Base URL、`model_catalog_json`），优先通过正交 Hooks/rules 与无密钥状态识别（`ccs-*` 解码 + `:15721/status` + `live-state.json`）协同，深度 Gateway 则经进程级 `--settings`/`-c` 或透传卡片串联（详见 [`docs/research/03-cc-switch-coexistence-surface.md`](../../docs/research/03-cc-switch-coexistence-surface.md)）。
- [核验官方 API、中转站与 OpenCode Go 的多端点协议差异与推理字段行为](./issues/04-external-endpoints-protocol-surface.md): DeepSeek 官方（主力 `deepseek-flash`/`deepseek-v4-pro`）与 OpenCode Go（`opencode.ai/inference/go`）虽暴露三协议，但存在无状态 `/v1/responses` 限制、多轮工具强制回传推理块（漏传报 400）、思考模式禁特定 `tool_choice`、OpenCode Go 强依赖 `x-opencode-session` 头以及中转站流式截断/HTTP 200 假成功等问题，需以 `(Provider, Endpoint, Model ID)` 建注册表并由本地 Gateway 承担推理状态回填与 SSE 净化（详见 [`docs/research/04-external-endpoints-protocol-surface.md`](../../docs/research/04-external-endpoints-protocol-surface.md)）。
- [确定双宿主同步推进策略、接入模式（Native vs Gateway）与 CC Switch 协同架构](./issues/05-dual-host-and-integration-mode-decision.md): 确立与 CC Switch 互补的双轨架构（ADR-0002）——一次 `nbcl install` 安装正交安全区 Hooks/规则（平时直接敲 `claude`/`codex` 无感生效，不碰 `~/.codex/config.toml`），深度协议修补与评测按需经 `nbcl run` 挂接进程级薄 Gateway；MVP 共享 80% 底座同步落地双宿主薄 Adapter。
- [定义分层 Profile Schema、多端点能力探测机制与 Prompt 组合规则](./issues/06-profile-schema-and-capability-probing.md): 解耦 `Model Profile`（模型权重行为层）与 `Endpoint Capability Overlay`（`(Provider, Endpoint, Model ID)` 协议覆盖与别名映射，ADR-0003）；采用 `.yaml` + Markdown Frontmatter（`.md`）经 Zod 校验的三层配置覆盖、4 项 <500 tokens 按需 `nbcl probe`、`conflict_group` 互斥与默认 1500 tokens 软告警不静默截断，并将 `Task Profile` 收敛为可选隐形槽位。
- [设计无原生模型依赖的 B/C 对照评测基准与 MVP 验收门槛](./issues/07-bc-evaluation-benchmark-design.md): 确立三档对照（`B` 裸连 vs `C-native` vs `C-gateway`）与双保险零污染隔离（`NBCL_DISABLED=1` 熔断 + Claude Code 临时 `CLAUDE_CONFIG_DIR` 拷贝，ADR-0004）；以 8~12 道 TS/Node 确定性微任务 + 双层 `Synthetic Fault Fixture` 构成 `Benchmark Suite`，通过双宿主 JSONL 归一化为 `Normalized Eval Trace` 采集 4 项核心指标，开发期 `k=1` / 验收期 `k=3`，以主指标提升 `>= 15pp`、回归 `<= 10%`、额外 Token `<= 25%` 作为 MVP 验收门禁。
- [设计薄 Gateway 的无损透传 IR、推理状态回填与 SSE 流式净化策略](./issues/08-thin-gateway-ir-and-stream-sanitizer.md): 确立同协议无损透传优先、按进程 `127.0.0.1:0` 临时拉起（加可选 `nbcl gateway start`）与不做请求级重试的正交薄网关边界（ADR-0005）；`Request Normalizer` 仅对明确 `unsupported` 的违禁参数降级；`Reasoning State Store` 纯内存 LRU 防落盘；`SSE Sanitizer` 正文/思考零缓冲直出、单工具块短时缓冲执行无损语法/类型修复（绝不猜补截断 JSON），并纳入块索引重排、HTTP 200 流内错误转换、15s `ping` 保活与按特征开关拆回 `<think>` 污染。
- [设计双宿主统一 Hook Runner、零密钥模型感知与 Windows 安全安装机制](./issues/09-dual-host-hooks-and-model-detection.md): 确立全动态 Hook `additionalContext` 注入（弃用静态 `rules/nbcl-*.md`）、完整三段式闭环 + 全链路 Fail-Open、零密钥四级模型感知（含原生模型 Auto-Bypass、未知外部模型分级降级与轻量会话状态去重/Codex 中途换模补发），以及基于固定薄入口 Shim（`~/.nbcl/bin/nbcl-hook.mjs`）的零非标字段原子化安装与备份回滚机制（ADR-0006）。
- [收敛 MVP 首批核心 Behavior Rules 清单与 CLI 命令面规范](./issues/10-mvp-behavior-rules-and-cli-surface.md): 确立分级内置知识包（Tier 1 DeepSeek/GLM/Kimi + `generic-external` + 3 套端点 Overlay，Tier 2 Qwen/MiniMax 骨架）、10 条高信噪比原子 `Behavior Rule`（~600–900 tokens，含三级 `evidence` 枚举与 `reasoning-verbosity` 互斥组）、分组收口的 8 个 CLI 一级子命令（含 `nbcl explain` 离线模拟与全量 `--dry-run`），以及统一 0/1/2/3 退出码与全局零密钥脱敏红线。
- [关键链路最小抛弃式原型冒烟验证（Hook Runner 与薄 Gateway 串联）](./issues/11-key-path-prototype-smoke-test.md): 在 Windows `Node v20.19.5` 完成零接触冒烟（10/10 PASS，涵盖 CC Switch 直连空串墓碑、Codex 聚合 `ccs-*` 解码、纯内存推理回填与 SSE 净化），并锁死 3 条真机规格约束：Node < 22.15 用纯 JS `fzstd` 兜底解压 Codex `zstd`、回环请求走 `node:http` 直连且 `nbcl run` 强制注入 `NO_PROXY=127.0.0.1,localhost` 防系统代理劫持、Hook Shim 打包为轻量单文件 ESM 守住 ~135–240ms Windows 冷启动基线。

## Not yet specified

<!-- see "Fog of war": in-scope fog you can't ticket yet; graduates as the frontier advances -->

（当前迷雾已全部清晰并毕业为明确决策单。）

## Out of scope

<!-- see "Out of scope": work ruled beyond the destination; closed, never graduates -->

- **独立桌面端 GUI 管理界面**：MVP 仅交付 CLI、配置与（按需）本地轻量网关服务，日常可视化切换继续依托现有 CC Switch，不重复造桌面壳。
- **DSH（DeepSeek Harness）及其他宿主适配**：本轮聚焦 Claude Code 与 Codex CLI，仅通过清晰的 `Host Profile` 与 Adapter 抽象为未来接入 DSH 预留扩展缝隙。
- **云端配置同步、多租户账号与远程托管服务**：定位为纯本机运行（`127.0.0.1`）的开源开发者工具，不涉及服务端账户体系。
- **强制依赖原生闭源模型（A 组）的在线跑分门禁**：因原生模型渠道受限，MVP 验收聚焦于同一外部模型启用 NBCL 前后的 B/C 对照实验。
