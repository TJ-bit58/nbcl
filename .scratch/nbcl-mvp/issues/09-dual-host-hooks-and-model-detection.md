# 设计双宿主统一 Hook Runner、零密钥模型感知与 Windows 安全安装机制

Label: wayfinder:grilling
Type: grilling
Status: resolved
Blocked by: 06

## Question

基于 [确定双宿主同步推进策略、接入模式（Native vs Gateway）与 CC Switch 协同架构](./05-dual-host-and-integration-mode-decision.md) 确立的双轨无感安装模式，并在 [定义分层 Profile Schema、多端点能力探测机制与 Prompt 组合规则](./06-profile-schema-and-capability-probing.md) 锁定规则组合逻辑后，需敲定双宿主 `Native Integration` 层的统一工程实现：

1. **统一 Node Exec Form Hook Runner 与事件映射**：如何用单一 TypeScript Hook 执行器同时适配 Claude Code（`SessionStart`、`PostModelSwitch`、`SubagentStart`、`UserPromptSubmit`、`PreToolUse`、`PostToolUseFailure`、`PreCompact`、`Stop`）与 Codex CLI（14 事件子集 + `/hooks` 哈希审批引导）的 JSON I/O 差异，并统一处理 Windows 反斜杠路径、`Bash|PowerShell` 双匹配与 10,000 字符 / 2,500 token 注入上限？
2. **零密钥实时模型与端点感知链路**：在 CC Switch 直连、路由（`:15721`）与聚合（`ccs-*`）三种模式下，Hook 启动时按何种顺序无密钥识别当前生效的 `(Provider, Endpoint, Model ID)`（含 Claude 两阶段空串墓碑兼容）？当识别失败或处于未知中转站时的降级策略是什么？
3. **原子化安装、备份、诊断与卸载（`nbcl install` / `doctor` / `uninstall`）**：如何在不触碰 `~/.codex/config.toml` 主文件与全局 `CLAUDE.md`/`AGENTS.md` 的前提下，对 `~/.claude/settings.json` 的 `hooks` 键、`~/.claude/rules/nbcl-*.md`、`~/.codex/hooks.json` 与 `$CODEX_HOME/nbcl.config.toml` 实现幂等安装、精确 diff 备份与一键干净回滚？

## Answer

已通过两轮 Grilling 正式拍板（架构决策沉淀至 [`docs/adr/0006-dynamic-hook-runner-zero-secret-detection-and-atomic-install.md`](../../docs/adr/0006-dynamic-hook-runner-zero-secret-detection-and-atomic-install.md)，同步更新 [`GLOSSARY.md`](../../GLOSSARY.md)）：

1. **全动态注入与完整三段式 Hook 闭环（Fail-Open）**：
   - **摒弃静态规则文件**：Claude Code 侧不写 `~/.claude/rules/nbcl-*.md`，所有 `Prompt Addendum` 统一通过动态 Hook `additionalContext` 注入，确保换模或切回原生模型时零静态残留。
   - **MVP 注册事件面**：双宿主统一注册完整三段式闭环——上下文注入（Claude：`SessionStart`/`PostModelSwitch`/`SubagentStart`/`UserPromptSubmit`/`PreCompact`；Codex：`SessionStart`/`SubagentStart`/`UserPromptSubmit`）+ 工具护栏（Claude：`PreToolUse` [`Bash|PowerShell`、`Write|Edit` 路径反斜杠归一化] + `PostToolUseFailure`；Codex：`PreToolUse` [`Bash`、`apply_patch` 补丁头解析] + `PostToolUse`）+ 收尾验证门禁（双宿主 `Stop`）。
   - **宿主输出契约与全链路 Fail-Open**：Claude 侧 `additionalContext` 严格遵守 10,000 字符上限与客观陈述句规范；Codex 侧在 Handler 上显式调高 `additionalContextLimit`（如 `6000`），且 `PreToolUse` 序列化器严禁输出 `continue`、`suppressOutput`、`stopReason` 或 `permissionDecision: "ask"`。`Hook Runner` 内部任何未预期异常一律记录至 `~/.nbcl/logs/` 并 `exit 0` 放行（同时支持 `NBCL_DISABLED=1` 熔断），绝不阻塞日常开发。
2. **零密钥四级实时模型感知、Auto-Bypass 与分级降级**：
   - **四级只读识别链**：① 解析 Hook `stdin.model`（含解码 CC Switch 聚合前缀 `ccs-claude-<key>--<model>[1m]` 与 `ccs-<key>/<model>`）；② 查询 CC Switch 本地路由无鉴权只读接口 `GET http://127.0.0.1:<port>/status`（`150ms`–`200ms` 短超时防阻塞）；③ 白名单提取宿主非敏感元数据（如 `ANTHROPIC_BASE_URL` 域名/端口、`ANTHROPIC_DEFAULT_*_MODEL_DESCRIPTION`，严格忽略密钥键，且将空串墓碑 `""` 统一视为 `unset`）；④ 只读 `~/.cc-switch/live-state.json`。
   - **原生模型自动退让（Auto-Bypass）**：识别为官方原生模型直连时，默认跳过外部模型补偿规则注入与纠偏门禁（允许用户通过配置显式强制开启）。
   - **未知模型分级降级**：确认是非官方外部端点但未建档或无法穿透路由底层模型（场景 A/B）→ 降级为 `generic-external` 保守通用护栏并在首轮轻量提示运行 `nbcl probe`；完全无法判定信号来源（场景 C）→ 静默放行（Auto-Bypass）并记日志。
   - **防重复注入与 Codex 中途换模**：维护轻量无密钥会话状态文件（`~/.nbcl/runtime/sessions/<hash>.json`，带 TTL 自动清理），仅记录上次注入的模型与规则哈希；`UserPromptSubmit` 对比无变化则零开销跳过，一旦发现换模（尤其弥补 Codex 缺少 `PostModelSwitch`）或压缩后立即补发新 `Prompt Addendum`。
3. **固定 Shim 入口与原子化无侵入安装/卸载**：
   - **稳定入口降低重审摩擦**：`nbcl install` 在 `~/.nbcl/bin/nbcl-hook.mjs` 生成固定薄转发入口，双宿主配置统一指向该入口（Claude 用 Exec Form `"command"` + `"args"`，Codex 用 `command` + `commandWindows`）；`node` 优先探测系统 PATH 写 `"node"`，不可达时回退 `process.execPath`（支持 `--node-path` 覆盖）。安装/更新 Codex Hooks 后明确指引用户执行一次 `/hooks` 哈希信任审批。
   - **共享文件零冲突修改与回滚**：严禁触碰 `~/.codex/config.toml`、`~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md` 及 `env` 路由/密钥键；仅增量维护 `~/.claude/settings.json#hooks`、`~/.codex/hooks.json` 以及独占文件 `$CODEX_HOME/nbcl.config.toml`。按固定 Shim 路径特征做零非标字段识别与幂等增删（绝不注入自定义 JSON 键防 Schema 报错）；首次修改共享文件前在 `~/.nbcl/backups/` 留存字节级原样备份，若原文件存在 JSON 语法错误则直接中止；写盘走“语法校验 → 同目录 `.tmp` → 原子 `rename`”；`nbcl uninstall` 默认精准摘除 NBCL 条目并保留用户其他 hooks，附带 `--restore-backup` 供紧急整文件还原。
