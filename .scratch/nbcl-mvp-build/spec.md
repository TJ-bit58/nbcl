# NBCL MVP 开发规格书（Native Behavior Compatibility Layer）

Status: ready-for-agent

## Problem Statement

在 Windows 开发环境中，开发者通过 **CC Switch** 等 `Config Switcher` 将 **Claude Code** 与 **Codex CLI** 接入外部大语言模型服务（如 DeepSeek 官方 API、OpenCode Go 或基于 One API / New API 的第三方中转站）时，面临三类系统性退化：

1. **宿主行为与工程习惯失配**：外部模型缺乏宿主原生模型的隐式行为对齐，在真实代码库任务中高频出现“不读文件直接盲改”“修改后不跑测试就宣称完成”“伪造命令输出”“无视禁止修改边界”“遭遇工具报错后盲目死循环”以及 Windows PowerShell/路径转义错误。
2. **多端点协议与推理状态硬伤**：同一模型权重在官方端点、OpenCode Go 与第三方中转站下的协议表面截然不同——例如 Codex CLI 已硬性要求 OpenAI Responses 协议并默认发送 `zstd` 压缩请求体；DeepSeek 思考模式在多轮工具循环中漏传 `reasoning_content` / `thinking` 必报 HTTP `400`；OpenCode Go 强依赖稳定 `x-opencode-session` 会话头；第三方中转站常触发流式块索引跳跃、`input_json_delta` 截断、HTTP `200` 包裹流内错误、`<think>` 正文污染以及早于宿主 `PreToolUse` 钩子触发的畸形工具参数 Schema 报错。
3. **配置冲突与缺少客观增益验证**：直接修改宿主主配置文件（如 `~/.codex/config.toml`、全局 `CLAUDE.md`/`AGENTS.md` 或 Base URL）会被 CC Switch 切换供应商时整段覆盖或破坏现有工作流；同时，由于开发者无法假设随时具备闭源原生模型（Claude/GPT）作为在线对照基线，缺乏可复现、零污染的客观评测手段来证明兼容层确实提升了工程任务质量。

## Solution

交付 **NBCL（Native Behavior Compatibility Layer）MVP**——一个纯 TypeScript + Node.js（`pnpm` workspace 模块化单体）实现的跨宿主兼容层，与 CC Switch 互补共存，通过“默认正交 `Native Integration` + 按需薄 `Gateway Integration` + 确定性 B/C 评测闭环”解决上述问题：

- **日常零感增强（`Native Integration`）**：开发者执行一次 `nbcl install`，NBCL 将固定薄转发入口 Shim 与正交生命周期钩子写入 CC Switch 绝不覆写的安全区。日常照常直接运行 `claude` 或 `codex` 并自由在 CC Switch 中切换模型，NBCL 自动以零密钥方式感知当前模型与端点，动态注入精炼的 `Prompt Addendum` 并启用工具与收尾护栏；切回官方原生模型时自动退让（Auto-Bypass），零静态规则残留。
- **按需深度修补（薄 `Gateway Integration`）**：面对存在协议退化或推理回传限制的端点，开发者执行 `nbcl run claude` 或 `nbcl run codex`（或按需启动 `nbcl gateway start`），NBCL 在 `127.0.0.1:0` 临时拉起进程级薄网关串联至 CC Switch `:15721` 或原上游端点，完成 `zstd` 解压、`x-opencode-session` 保活、纯内存多轮推理块回填、保守违禁参数降级与实时 `SSE Sanitizer` 流式净化，退出即销毁、零持久配置污染。
- **可复现的证据闭环**：通过按需微探针（`nbcl probe`）、离线/运行态诊断（`nbcl explain`、`nbcl doctor`）与不依赖闭源原生模型的三档 B/C 对照评测（`nbcl eval`），用确定性指标量化启用 NBCL 前后的真实工程增益并守住验收门禁。

## User Stories

### 安装、卸载与 CC Switch 共存

1. 作为日常使用 CC Switch 的开发者，我希望执行 `nbcl install` 即可自动为本机已安装的 Claude Code 与 Codex CLI 安装 NBCL 兼容层并自动跳过未安装的宿主，以便零手工配置开启兼容能力。
2. 作为日常使用 CC Switch 的开发者，我希望 `nbcl install` 绝不修改 `~/.codex/config.toml`、全局 `~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md` 或任何 API Key / Base URL 配置，以便在 CC Switch 中随时切换供应商时 NBCL 配置不被覆盖且不破坏 CC Switch。
3. 作为谨慎的开发者，我希望在执行 `nbcl install` 或 `nbcl uninstall` 前支持 `--dry-run` 预览精确变更，并在首次修改宿主共享配置文件前自动留存字节级原样备份，以便随时确认改动并安全回滚。
4. 作为遇到宿主配置文件本身存在 JSON 语法错误的开发者，我希望 `nbcl install` 立即安全中止并明确报错而不是强行覆盖损坏文件，以便保护我的现有宿主配置。
5. 作为 Codex CLI 用户，我希望 NBCL 安装或更新 Hooks 后明确提示我执行一次 `/hooks` 哈希信任审批，并通过固定 Shim 入口路径降低后续升级 NBCL 或切换 Node 版本时的重复审批频率，以便减少日常打扰。
6. 作为卸载 NBCL 的开发者，我希望 `nbcl uninstall` 默认精准摘除 NBCL 注册的 Hook 条目而完整保留我自己的其他 Hooks 与实测能力缓存，并提供 `--restore-backup` 整文件还原与 `--purge` 全量清理选项，以便按需干净退场。
7. 作为 Windows 开发者，我希望 NBCL 安装的 Hook 入口自动使用 Node Exec Form（Claude）与 `commandWindows`（Codex），优先探测 PATH 中的 `node` 并在不可达时回退到当前 `node` 绝对路径（支持 `--node-path` 覆盖），以便规避 Windows `.cmd` 包装器与含空格路径陷阱。

### 日常无感运行与动态模型感知

8. 作为日常直接敲 `claude` 或 `codex` 的开发者，我希望 NBCL 通过全动态 Hook `additionalContext` 按当前生效模型实时注入 `Prompt Addendum`，而不在 `~/.claude/rules/` 留下静态规则文件，以便切换模型或切回原生模型时零规则残留。
9. 作为在 CC Switch 直连、本地路由（`:15721`）与聚合（`ccs-*`）三种模式间切换的开发者，我希望 `Hook Runner` 能通过零密钥四级只读链路自动识别当前 `(Provider, Endpoint, Model ID)`，并正确兼容 Claude 热切换期间的空串墓碑（`""`），以便无需手动同步当前模型。
10. 作为偶尔切回官方原生 Claude/GPT 模型的开发者，我希望 NBCL 识别到官方原生直连时默认自动退让（Auto-Bypass），跳过外部模型补偿规则与纠偏门禁，以便不干扰原生模型的最佳表现。
11. 作为接入未建档中转站模型的开发者，我希望 NBCL 在确认属于外部端点但无法识别底层模型时自动降级为 `generic-external` 保守护栏，并在首轮轻量提示运行 `nbcl probe`，而在完全无法判定信号来源时静默放行并记日志，以便兼顾安全与不误伤。
12. 作为在同一会话中多次对话或在 Codex 中途切换模型的开发者，我希望 `Hook Runner` 借助轻量无密钥会话状态实现去重，无变化时零开销跳过，换模或压缩上下文后立即补发新模型的 `Prompt Addendum`，以便兼顾速度与准确性。
13. 作为依赖日常开发流畅度的 Windows 开发者，我希望 `Hook Runner` 内部任何未预期异常都严格 Fail-Open（记录日志并 `exit 0` 放行），且支持 `NBCL_DISABLED=1` 一键熔断，同时保持单次冷启动在轻量单文件 ESM 预算内，以便 NBCL 永远不会阻塞我的正常工作。
14. 作为使用 Claude Code 与 Codex CLI 执行代码修改的开发者，我希望 NBCL 提供三段式生命周期护栏（上下文注入、工具前后置路径/Shell/Patch 护栏、以及 `Stop` 完成前验证门禁），以便显著减少盲改、路径转义错误与跳过测试的现象。

### 分层配置、能力探测与规则引擎

15. 作为同时通过官方 API、OpenCode Go 和第三方中转站使用同一模型（如 DeepSeek）的开发者，我希望 `Model Profile`（行为层）与 `Endpoint Capability Overlay`（协议与实测层）彻底解耦，以便跨端点复用同一套行为规则而不重复维护。
16. 作为开源贡献者或团队成员，我希望结构化配置采用 `.yaml`、原子 `Behavior Rule` 采用带 YAML Frontmatter 的 `.md`，并经 Zod 强校验与 JSON Schema 自动导出，以便在编辑器中获得补全且 PR 审查清晰直观。
17. 作为团队协作开发者，我希望配置遵循 `内置默认 < ~/.nbcl/ 用户全局 < <repo>/.nbcl/ 项目级 < CLI 参数` 的覆盖优先级，且项目级 `.nbcl/` 严禁包含任何密钥可安全提交 Git，而本地实测能力证据仅写入 `~/.nbcl/capabilities.local.yaml`，以便团队共享规则又保护个人凭据。
18. 作为控制提示词体积的开发者，我希望规则引擎支持按 `priority` 分层、按 `conflict_group` 互斥消解、按 `Host Profile.already_covered_tags` 自动去重宿主已覆盖规则，且默认在超过 `1500 tokens` 时仅作软告警而不静默丢弃规则（仅在显式 `strict_budget` 下确定性裁剪），以便避免关键护栏被意外吞掉。
19. 作为追求零心智负担的日常用户，我希望 `Task Profile` 默认隐形走 `default` 通用开发规则，仅当我显式传入 `--task <name>` 或在 `.nbcl/config.yaml` 指定时才切换任务覆盖，以便平时无需操心任务分类。
20. 作为想摸清某个第三方中转站真实协议能力与模型别名重定向的开发者，我希望按需执行 `nbcl probe`（支持 `--dry-run`），以不到 500 tokens 的 4 项极小微探针借用当前运行态鉴权完成探测并落盘带时间戳的能力证据（绝不落盘 API Key），以便让 NBCL 基于实测证据而非猜测做协议适配。
21. 作为开箱即用的开发者，我希望 NBCL 内置覆盖主流外部模型（Tier 1：`deepseek`、`glm`、`kimi`、`generic-external`；Tier 2 骨架：`qwen`、`minimax`）、3 套常见端点预设（`deepseek-official`、`opencode-go`、`generic-relay`）以及 10 条高信噪比原子 `Behavior Rule`，以便安装后立刻获得可观的工程行为改善。

### 薄 Gateway 协议修补与流式净化

22. 作为需要修补多端点协议硬伤的开发者，我希望执行 `nbcl run claude` 或 `nbcl run codex` 时自动在 `127.0.0.1:0` 拉起进程级临时薄 Gateway，通过进程级参数（`--settings` / `--profile nbcl -c ...`）串联至 CC Switch `:15721` 或原上游端点，退出后自动销毁并原样透传宿主退出码，以便支持多终端并发且零持久配置污染。
23. 作为在 Windows 上开启了系统代理软件的开发者，我希望 NBCL 所有本机回环通信均直连 `127.0.0.1` 绕过系统代理，且 `nbcl run` 自动向宿主子进程合并注入 `NO_PROXY=127.0.0.1,localhost`（兼 `no_proxy`），以便避免本地回环请求被代理软件劫持超时。
24. 作为使用 Codex CLI 连接外部端点的开发者，我希望薄 Gateway 能在 Node 20 与 Node ≥ 22.15 下均自动解压 Codex 默认的 `Content-Encoding: zstd` 请求体（无需 Windows C++ 编译依赖），并通过隔离的 `$CODEX_HOME/nbcl.config.toml` 挂载外置 `model_catalog_json` 收敛工具方言，以便外部模型稳定使用标准工具调用。
25. 作为使用 Claude Code 连接未识别外部模型的开发者，我希望 `nbcl run claude` 自动收敛未知模型的上下文窗口、最大输出 Token 与完整系统提示词环境变量，并开启网关提示头，以便避免宿主误按 1M 窗口或实验性参数发送非法请求。
26. 作为使用 DeepSeek 思考模式或其他推理模型执行多轮工具调用的开发者，我希望薄 Gateway 通过纯内存 `Reasoning State Store` 自动捕获并回填多轮工具循环中丢失的 `thinking`（含 `signature`）/ `reasoning_content` / `reasoning` 块，且严禁将推理内容落盘，以便彻底消除第 2 轮 HTTP `400` 断链同时保护隐私。
27. 作为使用 OpenCode Go 端点的开发者，我希望薄 Gateway 自动透传或兜底补齐稳定的 `x-opencode-session` 请求头与合规 Coding Agent `User-Agent`，以便避免因代理丢失会话头导致限流或报错。
28. 作为通过不稳定中转站使用外部模型的开发者，我希望薄 Gateway 仅在 `Capability Registry` 明确标记参数为 `unsupported` 时才对 `tool_choice` 或 `tools[].type: "custom"` 等违禁参数保守降级，并在出向出口干净剥离 `x-nbcl-*` 内部诊断头，以便与 CC Switch `:15721` 职责正交、互不干扰。
29. 作为遭遇中转站流式 SSE 异常的开发者，我希望 `SSE Sanitizer` 在思考与正文零缓冲直出的前提下，实时重排跳跃的 `content_block` 索引、将 HTTP `200` 流内错误或缺失终止事件的断流转为标准错误事件、在慢思考静默超过 15s 时注入保活心跳，并仅在命中污染特征时将 `<think>...</think>` 正文污染拆回结构化 `thinking` 块，以便防止宿主假死、历史污染与误伤正常代码。
30. 作为遭遇模型输出轻微畸形工具参数的开发者，我希望 `SSE Sanitizer` 仅对单个工具调用参数块短时缓冲并执行无损 JSON 语法修复（如尾随逗号）及对照请求 Schema 的显式类型归一化（如 `"10"` → `10`），但遇到截断 JSON 或缺失必填字段时绝不猜补伪造副作用参数而是转为标准流式错误交由宿主重试，以便兼顾容错率与操作安全性。
31. 作为需要将薄 Gateway 接入 IDE 插件或 CC Switch 透传卡片的进阶用户，我希望通过 `nbcl gateway start --port <port>` 启动可选常驻薄 Gateway，以便在命令行之外复用协议修补能力。

### 诊断、可观测性与安全红线

32. 作为排查环境或规则生效情况的开发者，我希望运行 `nbcl doctor`（支持 `--strict` 与 `--json`）一键检查 Node/宿主版本、Shim 完整性、Hook 状态、Codex `/hooks` 审批提示、CC Switch `:15721` 连通性与 Schema 合法性，并通过清晰的退出码（`0`/`1`/`2`/`3`）集成到脚本中。
33. 作为想确认“当前模型到底命中了哪些规则、占了多少 Token”的开发者，我希望运行 `nbcl explain`（支持 `--host`/`--model`/`--endpoint`/`--task`/`--strict-budget`/`--json` 离线模拟干跑）查看完整的四级模型感知链、画像合成链路、命中/跳过/互斥的 `Behavior Rule` 列表、`Prompt Manifest` 哈希与 Token 预算占比，以便规则行为完全透明可审计。
34. 作为注重凭据安全的开源用户，我希望 NBCL 所有 CLI 输出、JSON 报告、评测产物与本地日志均自动脱敏（环境变量仅显示 `[SET, redacted]`，URL 剥离 userinfo 与敏感 query 参数），且绝不提供 `--show-secrets` 逃生舱，以便分享诊断报告或提交 Issue 时零密钥泄露风险。

### 无原生模型依赖的 B/C 对照评测

35. 作为验证 NBCL 真实工程价值的开发者，我希望通过 `nbcl eval` 在无原生闭源模型依赖的前提下，对同一外部模型运行 `B`（绝对零污染裸连）vs `C-native` vs `C-gateway` 三档无头对照评测，并自动在临时 Git 沙盒中还原每道题的工作区（Windows 下零 Docker 依赖），以便客观复现行为改进效果。
36. 作为评估协议修补可靠性的维护者，我希望拥有双层 `Synthetic Fault Fixture`（零费用本地 Mock Fault Server 用于 CI 协议回归 + 透明故障注入代理串联真实模型用于 `B vs C-gateway` 实测），以便可控复现丢推理块、残缺 SSE 工具参数、HTTP `200` 假成功与断流场景。
37. 作为把关 MVP 验收门槛的维护者，我希望 `nbcl eval` 将双宿主结构化事件流归一化为 `Normalized Eval Trace`，自动计算任务通过率、完成前主动验证率、工具调用有效率、错误恢复率与 Token/耗时开销，支持开发期 `k=1` 与验收期 `k=3`，并按硬门禁（主指标提升 `>= 15pp`、回归 `<= 10%`、额外 Token `<= 25%`）输出脱敏 `summary.json`、`report.md`、`trace.jsonl`、`workspace.diff` 与明确退出码，以便科学决策规则合入与版本发布。

## Implementation Decisions

### 1. 技术栈与模块化单体架构（ADR-0001、ADR-0002）

- **全栈统一 TypeScript + Node.js**：基于 `pnpm` workspace 构建模块化单体（运行基线 Windows `Node >= 20.19.5`、`pnpm 12.x`），不引入 Python 或跨语言服务，确保 Zod Schema、协议类型与测试用例零成本共享。
- **模块划分与职责边界**：
  - **Core（画像、能力与规则引擎）**：承接 `Host Profile`、`Model Profile`、`Endpoint Capability Overlay`、`Task Profile`、`Behavior Rule`、`Capability Registry` 的 Zod 校验、三层叠加合并、规则匹配/互斥/去重及 `Prompt Addendum` + `Prompt Manifest` 组装。
  - **Adapters（宿主配置与模型感知）**：包含 `Host Config Adapter`（Claude Code 与 Codex CLI 两个薄适配实现）、零密钥四级模型感知器、原子文件备份/写盘/回滚引擎与固定 Shim 安装器。
  - **Hook Runner（统一生命周期执行器）**：跨宿主共享的单一执行逻辑，经构建产出**零重型启动依赖的轻量单文件 ESM bundle**（安装至 `~/.nbcl/bin/nbcl-hook.mjs`），在热路径严禁调用 `tsx` 或全量加载 CLI 依赖，守住 Windows `~135–240ms` 冷启动基线。
  - **Thin Gateway（薄协议代理层）**：包含 `Host Protocol Adapter`（Anthropic Messages、OpenAI Responses）、`Canonical IR`、`Request Normalizer`、`Reasoning State Store`、`SSE Sanitizer` 与 `Provider Adapter`（同协议无损透传优先）。
  - **Eval（确定性评测层）**：包含 `Benchmark Suite` 沙盒执行器、双宿主无头驱动（Claude `stream-json` / Codex `exec --json`）、`Normalized Eval Trace` 归一化器、指标与门禁计算器、双层 `Synthetic Fault Fixture` 与脱敏报告生成器。
  - **CLI（开发者命令行面）**：统一收口 8 个一级子命令、参数解析、Windows 终端友好输出、退出码规范与全局脱敏管线。
- **与 CC Switch v4.0+ 正交共存禁区**：
  - 严禁修改 `~/.codex/config.toml`、`~/.codex/cc-switch-model-catalog.json`、全局 `~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md` 以及宿主配置中的 `env` 路由/密钥字段（如 `ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY`）。
  - 仅增量维护 `~/.claude/settings.json` 的 `hooks` 键、`~/.codex/hooks.json`，以及由 `nbcl run codex` 按需挂载的独立 Profile V2 文件 `$CODEX_HOME/nbcl.config.toml`（配套外置 `model_catalog_json`）。
  - **摒弃静态规则文件**：按 ADR-0006 最终决议，Claude Code 侧不再生成 `~/.claude/rules/nbcl-*.md`，所有 `Prompt Addendum` 统一通过动态 Hook `additionalContext` 注入。

### 2. 分层 Profile Schema、能力探测与规则引擎（ADR-0003）

- **模型与端点解耦**：
  - `Model Profile`（`.yaml`）：绑定规范模型家族/权重，定义跨端点共享的行为特征、理想默认能力、关联 `Behavior Rule` 与窗口/输出参数建议。
  - `Endpoint Capability Overlay`（`.yaml`）：按 `(Provider, Endpoint, Model ID)` 三元组寻址，定义别名映射（`alias -> canonical_model`）、协议裁剪覆盖、特定请求头需求（如 `x-opencode-session`）、污染特征开关（如 `thinking_to_content`）及能力状态枚举（`supported` | `partial` | `unsupported` | `unknown`）。
  - `Behavior Rule`（带 YAML Frontmatter 的 `.md`）：Frontmatter 包含 `id`、`applies_to`（`host` / `model_family` / `capability` / 可选 `task`）、`priority`（默认层级：`Safety/Protocol 100 > Host 70 > Model 50 > Task 30`）、可选 `conflict_group`、`tags`（用于匹配 `Host Profile.already_covered_tags`）与 `evidence`（`level: hypothesis | observed | benchmarked` + `source` 摘要）；Markdown 正文采用客观陈述句式，避免触发宿主反提示注入误判。
  - 所有配置结构统一以 Zod 定义强校验，并导出 JSON Schema 支撑编辑器自动补全。
- **配置叠加优先级与存储边界**：
  - `内置默认 < ~/.nbcl/ 用户全局 < <repo>/.nbcl/ 项目级 < CLI 参数`。
  - 项目级 `.nbcl/` 严禁含任何密钥，可安全提交 Git；`nbcl probe` 生成的带时间戳实测能力证据仅落盘至 `~/.nbcl/capabilities.local.yaml`。
  - `Task Profile` 保留为可选隐形扩展槽，默认 `default`，仅在显式 `--task <name>` 或 `.nbcl/config.yaml` 指定时生效。
- **规则组合与体积控制**：
  - 按 `applies_to` 过滤 → 按 `Host Profile.already_covered_tags` 跳过冗余规则 → 同 `conflict_group` 仅保留最高 `priority` 一条 → 按 `priority` 降序组装 `Prompt Addendum` 并计算内容哈希生成 `Prompt Manifest`。
  - 默认软告警阈值 `1500 tokens`（超限仅在诊断与 `Prompt Manifest` 中提示，绝不静默丢弃规则）；仅在显式 `strict_budget` 模式下按 `priority` 确定性裁剪并记录丢弃原因。
- **按需轻量探测（`nbcl probe`）**：
  - 未探测的第三方中转站默认应用保守安全能力集，绝不后台静默发包。
  - `nbcl probe` 发送 4 项极小微探针（总计 `< 500 tokens`）：① 连通性与响应真实 `model` 名（识别别名重定向）；② 最小工具调用 JSON 闭合；③ 思考模式多轮工具回传（检测漏传推理块是否报 `400`）；④ `tool_choice` 约束（检测 `required`/具名工具是否被拒）。实时借用当前环境或 CC Switch 运行态鉴权，用完即弃，严禁落盘密钥。
- **MVP 首批内置知识包**：
  - **Tier 1 `Model Profile`**：`deepseek`（覆盖 `deepseek-flash`/`deepseek-v4.1-flash`/`deepseek-v4-pro`）、`glm`（`glm-5.4`/`glm-5`）、`kimi`（`kimi-k3.1-pro`/`kimi-k2.5`）、`generic-external`。
  - **Tier 2 骨架 `Model Profile`**：`qwen`（`qwen4-max`）、`minimax`（`minimax-m4`），显式标注未验证状态。
  - **3 套内置 `Endpoint Capability Overlay`**：`deepseek-official`、`opencode-go`、`generic-relay`。
  - **10 条内置原子 `Behavior Rule`**（目标总注入 `~600–900 tokens`）：
    - Priority 100：`verify-before-completion`、`no-fabricated-evidence`、`strict-scope-boundary`。
    - Priority 70：`read-before-edit`、`windows-path-and-shell-hygiene`、`codex-apply-patch-format`（仅 Codex）。
    - Priority 50：`tool-error-recovery-loop`、`concise-tool-first-execution`（`conflict_group: "reasoning-verbosity"`）、`thinking-model-convergence`（思考模型专用，`conflict_group: "reasoning-verbosity"`，`priority: 55` 覆盖前者）、`conservative-tool-args`（能力 `unknown` / 中转站端点）。

### 3. 双宿主统一 `Hook Runner`、零密钥感知与原子安装（ADR-0006）

- **完整三段式事件注册与宿主契约**：
  - **Claude Code**：注册 `SessionStart`、`PostModelSwitch`、`SubagentStart`、`UserPromptSubmit`、`PreCompact`（上下文注入）、`PreToolUse`（匹配 `Bash|PowerShell` 与 `Write|Edit` 并执行 Windows 反斜杠路径归一化）、`PostToolUseFailure` 与 `Stop`（完成前验证门禁）。`additionalContext` 严格不超过 `10,000` 字符；Windows 下必须以 Exec Form（`"command": "node"`, `"args": [...]`）调用固定 Shim，严禁使用 `.cmd` shim。
  - **Codex CLI**：注册 `SessionStart`、`SubagentStart`、`UserPromptSubmit`（上下文注入）、`PreToolUse`（匹配 `Bash` 与 `apply_patch` 并解析补丁头）、`PostToolUse` 与 `Stop`。配置同时写入 `command` 与 `commandWindows`；在上下文注入 Handler 显式调高 `additionalContextLimit`（如 `6000`）；`PreToolUse` 输出序列化器严禁返回 `continue`、`suppressOutput`、`stopReason` 或 `permissionDecision: "ask"`。
  - **全链路 Fail-Open 与熔断**：检测到 `NBCL_DISABLED=1` 立即 `exit 0` 输出 `{}`；任何未预期异常（含畸形 `stdin` JSON、文件权限错误、本地状态接口超时）一律记录至 `~/.nbcl/logs/` 并 `exit 0` 输出 `{}`。
- **零密钥四级实时模型感知链**：
  1. 解析 Hook `stdin.model`：直接解码 CC Switch 聚合前缀 `ccs-claude-<key>--<model>[1m]` 与 `ccs-<key>/<model>`。
  2. 通过 `node:http` 直连查询 CC Switch 本地只读接口 `GET http://127.0.0.1:<port>/status`（`150ms`–`200ms` 硬超时，绕过系统代理）。
  3. 按白名单提取宿主非敏感配置元数据（如 `ANTHROPIC_BASE_URL` 域名/端口、`ANTHROPIC_DEFAULT_*_MODEL_DESCRIPTION`），严格忽略所有密钥字段，且将空串墓碑 `""` 统一视为 `unset`。
  4. 只读 `~/.cc-switch/live-state.json`。
- **判定分支与会话去重**：
  - 识别为官方原生模型直连 → `Auto-Bypass`（除非用户显式强制开启）。
  - 确认为非官方外部端点但未建档或无法穿透路由底层模型 → 降级 `generic-external` 并在首轮轻量提示执行 `nbcl probe`。
  - 完全无有效判定信号 → 静默 `Auto-Bypass` 并记录日志。
  - 维护轻量无密钥会话状态文件（`~/.nbcl/runtime/sessions/<hash>.json`，带 TTL 清理），仅存上次注入的规范模型与规则哈希：`UserPromptSubmit` 对比无变化则零开销跳过，一旦发现换模（弥补 Codex 缺少 `PostModelSwitch`）或上下文压缩后立即补发新 `Prompt Addendum`。
- **原子化无侵入安装与回滚**：
  - 安装生成固定入口 `~/.nbcl/bin/nbcl-hook.mjs`；`node` 可执行文件优先探测 PATH 写 `"node"`，不可达时回退 `process.execPath`（支持 `--node-path` 覆盖）。
  - 对 `~/.claude/settings.json#hooks` 与 `~/.codex/hooks.json` 仅按固定 Shim 路径特征识别与幂等增删，**严禁写入任何非标自定义 JSON 键**防止触发宿主 Schema 报错。
  - 首次修改共享文件前在 `~/.nbcl/backups/` 留存字节级原样备份；原文件 JSON 语法无效则中止；写盘严格执行“JSON 语法校验 → 同目录 `.tmp` 写入 → 原子 `rename`”。

### 4. 薄 `Gateway Integration`、纯内存推理状态与流式净化（ADR-0005）

- **协议与生命周期边界**：
  - MVP 仅承接同协议无损透传与精准字段修补（Anthropic `Messages → Messages`、OpenAI `Responses → Responses`），经 `Canonical IR` 为未来跨协议翻译预留缝隙；跨协议转换、反应式报错重试（`400/429/500`）、熔断故障转移与纯文本图片降级交由 CC Switch `:15721` 或宿主原生重试承担，杜绝重试放大。
  - `nbcl run` 默认绑定 `127.0.0.1:0` 按进程临时拉起薄 Gateway，随宿主子进程退出自动销毁；另提供可选 `nbcl gateway start --port <port>` 常驻模式。
  - **Windows 真机网络与解压硬约束（来自原型冒烟验证）**：
    - `Content-Encoding: zstd` 请求体解压必须采用运行时能力探测：Node ≥ 22.15 走原生 `node:zlib`，Node < 22.15（如 `v20.19.5`）自动回退纯 JS 解码库（`fzstd`），零 `node-gyp` C++ 编译依赖。
    - 本机回环探测与代理转发一律使用 `node:http` 直连以绕过 Windows WinINET/系统代理；`nbcl run` 启动宿主子进程时强制合并注入 `NO_PROXY=127.0.0.1,localhost`（兼 `no_proxy`）。
  - **宿主进程级启动参数收敛**：
    - `nbcl run claude` 通过高优先级 `--settings` 临时指向本地薄 Gateway，并按生效 `Model Profile` 收敛 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`、`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS`、`CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=0` 与 `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`。
    - `nbcl run codex` 自动挂载独立的 `$CODEX_HOME/nbcl.config.toml`（含生成的 `model_catalog_json` 收敛标准 JSON `function` 工具与窗口，以及非替换式的 `developer_instructions`），通过 `-c` 覆盖当前进程的上游地址指向薄 Gateway。
- **出向 `Request Normalizer`**：
  - 依次执行：① `zstd` 自动解压；② 出口剥离所有 `x-nbcl-*` 内部追踪头（避开 CC Switch 对 `_` 前缀 JSON 字段的清理规则）；③ 针对 OpenCode Go 端点透传/兜底补齐稳定 `x-opencode-session` 与合规 `User-Agent`；④ 从 `Reasoning State Store` 回填多轮工具循环缺失的 `thinking`（含 `signature`）/ `reasoning_content` / `reasoning` 块；⑤ **仅当 `Capability Registry` 明确标记为 `unsupported` 时**，才对思考模式违禁 `tool_choice`（降级为 `auto`）或非法 `tools[].type: "custom"` 执行保守改写，对 `unknown` 端点原样透传。
- **纯内存 `Reasoning State Store`**：
  - 严格纯内存 LRU 存储，严禁落盘，随进程退出清零。
  - 双索引键：主索引 `tool_call_id` / `tool_use_id`，会话指纹（`x-opencode-session` 或首条消息哈希）兜底；配置 TTL 与单会话条目上限防内存泄漏。
- **入向 `SSE Sanitizer`**：
  - **零首字延迟 + 单工具块短时缓冲**：思考与正文增量零缓冲直出；仅对单个 `tool_use` / `function_call` 参数块在内存中短时缓冲至块结束，一次性校验放行。
  - **四项核心净化**：
    1. 稀疏/跳跃 `content_block` 索引实时重排为连续 `0, 1, 2...`。
    2. HTTP `200` 流内错误帧或缺失终止事件（`message_stop` / `response.completed`）的异常断流：首字节发出前转为标准 HTTP 错误码，开流后转为标准 SSE `error` 事件，触发宿主安全重试。
    3. 慢思考静默超过 `15s` 自动注入保活心跳（Anthropic `event: ping` / OpenAI Responses `: keep-alive`）。
    4. 仅在探测或端点配置明确启用 `thinking_to_content` 污染开关时，将正文中的 `<think>...</think>` 拆回结构化 `thinking` 块并写入 `Reasoning State Store`。
  - **工具参数容错红线**：仅允许修复无害 JSON 语法瑕疵（尾随逗号、合法转义）及对照请求中对应工具的 JSON Schema 执行显式类型归一化（`"10"` → `10`、`"true"` → `true`）；遇**截断 JSON** 或**缺失必填字段**绝不猜补或伪造副作用参数，一律转为标准流式错误事件交由宿主重试。

### 5. 无原生模型依赖的 B/C 评测基准（ADR-0004）

- **三档分组与 B 组双保险零污染隔离**：
  - 支持 `B`（绝对无 NBCL 裸连）vs `C-native` vs `C-gateway`。
  - 无头执行：Claude Code 使用 `-p --output-format stream-json --dangerously-skip-permissions --max-budget-usd`；Codex CLI 使用 `codex exec --json -C <sandbox> -s workspace-write --ephemeral`。
  - B 组隔离：全量注入 `NBCL_DISABLED=1`；Codex B 组禁用 hooks（`--disable codex_hooks`）且不加载 `-p nbcl`；Claude Code B 组创建临时 `CLAUDE_CONFIG_DIR` 拷贝（继承当前 CC Switch 连接配置，自动排除 NBCL hooks 与任何残留规则文件）。
- **沙盒与 `Benchmark Suite`**：
  - 随仓库维护 **8–12 道 TypeScript/Node 小型确定性微任务**（单题 1–3 分钟），覆盖：多步代码检索修改后主动跑测、工具参数容错与错误恢复、长指令边界约束（`git diff` 断言）、以及双层 `Synthetic Fault Fixture`（零费用本地 Mock Fault Server 跑 CI 回归 + 透明故障注入代理串联真实模型跑 `B vs C-gateway`）。
  - 每题复制至独立临时目录并 `git init`，零 Docker 依赖，运行后执行确定性测试与边界断言，留存脱敏 `workspace.diff` 后销毁临时目录。
- **`Normalized Eval Trace`、方差与门禁**：
  - 归一化双宿主事件流为统一轨迹（`ToolCall` / `ToolResult` / `AssistantTurn` / `Usage` / `ExitStatus`），计算 `Task Pass Rate`、`Pre-Completion Verification Rate`、`Valid Tool Call Rate`、`Error Recovery Rate` 及 Token/耗时开销。
  - 开发期默认 `k=1`，验收期跑 `k=3`（统计 `pass@1` 均值与一致性），全量配单题硬超时与预算上限。
  - **MVP 验收门禁**：`Task Pass Rate` 或 `Pre-Completion Verification Rate` 至少一项提升 `>= 15pp`，且原 B 组通过题目的回归率 `<= 10%`，且额外 Token 增幅 `<= 25%`（或单轮绝对指令开销 `<= 1500 tokens`）。
  - 脱敏产物写入 `.nbcl-eval/runs/<timestamp>-<host>-<model>/`（默认 `.gitignore`）：`summary.json`、`report.md`、`trace.jsonl`、`workspace.diff`。

### 6. CLI 命令面、退出码与零密钥脱敏规范

- **8 个一级子命令（`--help` 分核心组与进阶组展示）**：
  - 核心组：`nbcl install`、`nbcl uninstall`、`nbcl run <claude|codex>`、`nbcl probe`、`nbcl doctor`、`nbcl explain`（参数签名与选项严格遵循 10 号决策单）。
  - 进阶组：`nbcl gateway start`、`nbcl eval`。
- **终端与退出码契约**：
  - 默认输出适配 Windows PowerShell 5.1 与 Windows Terminal 的清晰纯文本与 ASCII 表格（非 TTY 管道自动禁用 ANSI 颜色）；诊断与评测命令均支持 `--json`；写盘与发包命令均支持 `--dry-run`。
  - 退出码：`0` 成功/通过；`1` 运行时/网络/I/O 异常；`2` CLI 参数或 Profile/Rule Schema 校验失败；`3` `nbcl doctor` 存在 Error（或 `--strict` 遇 Warning）或 `nbcl eval` 未达门禁；（`nbcl run` 正常启动宿主后原样透传宿主退出码）。
- **全局零密钥脱敏红线**：所有 CLI 输出、JSON 报告与日志均严禁出现 API Key / Bearer Token / 敏感 Header；环境变量仅输出键名与 `[SET, redacted]`；URL 自动剥离 userinfo 与敏感 query 参数；**不提供 `--show-secrets` 逃生舱**。

## Testing Decisions

### 测试理念与框架选型

- **行为驱动、只测外部契约**：所有自动化测试优先围绕对外可观测行为（CLI 退出码/输出/落盘文件、Hook `stdin/stdout` 契约、HTTP/SSE 线协议行为、评测轨迹与门禁判定）编写，不耦合内部类结构或私有辅助函数，允许自由重构实现细节。
- **测试运行器与 CI 边界**：统一采用 **Vitest**（原生支持 TypeScript/ESM，与 `pnpm` workspace 及 Zod 契合度高）。常规 `pnpm test` 与 CI 流水线**仅运行零费用本地 Seam 测试**（无真实网络请求、无 API 密钥依赖）；调用真实外部模型的 `nbcl eval` 仅由开发者在本地按需手动触发。

### 四个最高层黑盒测试 Seam

1. **CLI 与配置适配 Seam（子进程 CLI + 隔离临时目录 + 本地 Mock HTTP 服务）**：
   - 覆盖 `nbcl install`、`uninstall`、`doctor`、`explain`、`probe`、`run`、`gateway`。
   - 验证：原子安装与幂等重装、无非标字段增量编辑、损坏 JSON 安全中止、首次字节级备份与 `--restore-backup`/`--purge`、四层配置覆盖与 Zod Schema 校验（退出码 `2`）、`nbcl explain` 规则优先级/互斥/宿主去重/软硬预算、`nbcl probe` 写入 `capabilities.local.yaml` 且零密钥落盘、`nbcl run` 注入 `NO_PROXY` 与进程级临时路由、以及全局脱敏红线。
2. **Hook Runner Seam（单文件构建产物 `nbcl-hook.mjs` 子进程 `stdin` JSON → `stdout` JSON + 退出码）**：
   - 在隔离临时 `HOME` 与本地 Mock `:15721/status` 环境下真实拉起打包后的单文件 ESM Shim。
   - 验证：四级零密钥感知（含 `ccs-*` 聚合前缀解码、`""` 空串墓碑、`:15721` 150–200ms 快速退避、`live-state.json` 兜底）、原生模型 Auto-Bypass、未知外部模型降级 `generic-external`、会话状态去重与 Codex 中途换模补发、Claude 10k 字符上限与路径归一化、Codex `PreToolUse` 禁出字段红线、`NBCL_DISABLED=1` 熔断、畸形输入 Fail-Open，以及 Windows 冷启动耗时预算回归检查。
3. **Thin Gateway Seam（真实 `node:http` 客户端 → `127.0.0.1:0` 薄 Gateway → 本地 Mock Fault Server）**：
   - 复用并产品化 Layer 1 `Synthetic Fault Fixture`。
   - 验证：Codex `Content-Encoding: zstd` 解压（覆盖 Node 20 `fzstd` 回退路径）、`x-nbcl-*` 出口剥离、OpenCode Go `x-opencode-session` 注入、仅对 `unsupported` 保守降级违禁参数、纯内存 `Reasoning State Store` 多轮回填（Anthropic `thinking`+`signature` 与 OpenAI Responses `reasoning`）及 LRU/TTL 清理、以及 `SSE Sanitizer` 四项净化与工具参数无损修复 vs 截断 JSON 不猜补红线。
4. **Eval Harness Seam（临时沙盒夹具 + 模拟宿主 CLI 可执行脚本）**：
   - 以本地轻量模拟脚本替代真实 `claude`/`codex` 输出录制好的 `stream-json` 与 `exec --json` 轨迹。
   - 验证：B 组双保险零污染隔离（`NBCL_DISABLED=1`、`--disable codex_hooks`、临时 `CLAUDE_CONFIG_DIR` 拷贝）、临时 Git 沙盒创建与清理、`Normalized Eval Trace` 归一化解析、4 项核心指标与 MVP 验收门禁（退出码 `0` vs `3`）、以及脱敏评测产物完整性。

### 定向纯函数补充测试与先例参考

- **定向纯函数单测**：Core 规则引擎主要经由上述 4 个高层 Seam 覆盖；仅对边界状态密集的纯算法组件（如流式 SSE 分帧状态机、工具 JSON 语法修复与 Schema 类型归一化、`<think>` 标签流式切分器、`ccs-*` 别名解析器）补充少量高密度纯函数边界单测。
- **既有先例（Prior Art）**：仓库 `.scratch/nbcl-mvp/prototype-smoke/` 中已通过 10/10 断言的 `smoke-gateway.mjs` 与 `smoke-hook-runner.mjs` 即为 Seam 2 与 Seam 3 的直接黑盒先例，正式测试套件应延续其“真实回环 HTTP + 真实子进程 Shim + 零密钥隔离环境”的验证风格。

## Out of Scope

- **独立桌面端 GUI 管理界面**：MVP 仅交付 CLI、声明式配置与按需本地轻量网关，可视化切换继续依托现有 CC Switch。
- **DSH（DeepSeek Harness）及其他宿主适配**：本轮聚焦 Claude Code 与 Codex CLI，仅通过清晰的 `Host Profile`、`Host Config Adapter` 与 `Host Protocol Adapter` 抽象为未来扩展预留缝隙。
- **完整跨协议大翻译器与独立重试/熔断器**：MVP 薄 Gateway 不实现完整的 `Responses ⇄ Chat Completions` 全量协议转换，也不重复实现 `400/429/500` 请求级重试、多供应商故障转移与图片降级（此类能力与 CC Switch `:15721` 正交分工）。
- **云端配置同步、多租户账号与远程托管服务**：定位为纯本机运行（`127.0.0.1`）的开源开发者工具。
- **强制依赖原生闭源模型（A 组）的在线跑分门禁与 LLM-as-a-Judge 主观裁判**：MVP 验收坚持同一外部模型的确定性 B/C 对照基准。

## Further Notes

- **只读决策档案与领域基线**：本规格书完整收敛自只读决策档案 [`.scratch/nbcl-mvp/map.md`](../nbcl-mvp/map.md) 及其 11 张已结单决策单（`01`–`11`），严格遵循 [`GLOSSARY.md`](../../GLOSSARY.md) 统一术语与 [`docs/adr/0001`–`0006`](../../docs/adr/) 全部架构决策。
- **ADR 演进说明**：ADR-0006 正式确立了“全动态 Hook `additionalContext` 注入、弃用静态 `~/.claude/rules/nbcl-*.md`”的最终方案，取代 ADR-0002/0004 早期关于静态规则文件的表述；Claude Code B 组评测隔离仍保留临时 `CLAUDE_CONFIG_DIR` 拷贝以同时排除 NBCL Hooks 及任何历史残留规则文件。
- **下一步衔接**：本规格书已标记 `ready-for-agent`，可直接交由 `/to-tickets` 拆解为按阻塞依赖排序的纵向 Tracer-Bullet 实施工单（存放于 `.scratch/nbcl-mvp-build/issues/`）。
