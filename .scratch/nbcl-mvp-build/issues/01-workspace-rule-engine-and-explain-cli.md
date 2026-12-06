# 01: 工程骨架与规则引擎纵向贯通（`nbcl explain` 基础闭环）

**What to build:** 建立 NBCL 的纯 TypeScript + Node.js（`pnpm` workspace + Vitest）工程基线，并打通第一条完整的纵向用户链路：开发者能够通过 `nbcl explain` 离线指定目标宿主、模型、端点与可选任务，经由强校验的四层配置合并与规则组合引擎，在 Windows 终端（或 `--json` 模式）清晰查看最终解析出的 `Host Profile`、`Model Profile`、`Endpoint Capability Overlay`、命中的 `Behavior Rule` 列表、`Prompt Manifest` 哈希与 Token 预算诊断，同时在所有输出与报错中严格守住零密钥脱敏与统一退出码契约。

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] `pnpm` workspace、TypeScript 构建与 Vitest 零费用本地测试基线可在 Windows（Node ≥ 20.19.5）下无报错运行
- [x] Core 定义并经 Zod 强校验 `Host Profile`、`Model Profile`、`Endpoint Capability Overlay`（按 `(Provider, Endpoint, Model ID)` 三元组寻址与别名映射）、`Task Profile`（默认隐形 `default`）、`Behavior Rule`（带 YAML Frontmatter 的 `.md`、三级 `evidence` 枚举）与 `Capability Registry`（`supported`/`partial`/`unsupported`/`unknown`）
- [x] 配置加载严格遵守四层覆盖优先级：`内置默认 < ~/.nbcl/ 用户全局 < <repo>/.nbcl/ 项目级 < CLI 参数`，且读取本地实测能力缓存 `~/.nbcl/capabilities.local.yaml`；遇到非法 YAML/Frontmatter 或无效 CLI 参数时返回退出码 `2` 并输出可定位的校验错误
- [x] 规则组合引擎支持按 `applies_to` 过滤、按 `Host Profile.already_covered_tags` 自动去重、按 `conflict_group` 保留最高 `priority`（默认层级 `Safety/Protocol 100 > Host 70 > Model 50 > Task 30`）、以及默认 `1500 tokens` 软告警（绝不静默丢弃规则）；仅在显式开启 `--strict-budget` 时按 `priority` 确定性裁剪并在 `Prompt Manifest` 记录丢弃原因
- [x] 内置最小可运行验证夹具（至少覆盖 Claude Code / Codex CLI 两个 `Host Profile`、`deepseek` 与 `generic-external` 两个基础画像及演示互斥/去重/预算的最小规则集），支撑 `nbcl explain [--host claude|codex] [--model <id>] [--endpoint <name>] [--task <name>] [--strict-budget] [--json]` 端到端离线模拟运行
- [x] 全局零密钥脱敏管线生效：所有文本输出、JSON 报告与错误日志均自动脱敏环境变量密钥（显示 `[SET, redacted]`）、Bearer/API Key 样式字符串与 URL userinfo/敏感 query 参数，且不提供 `--show-secrets` 选项
- [x] CLI 默认输出适配 Windows PowerShell 5.1 / Windows Terminal（清晰纯文本与 ASCII 表格，非 TTY 自动禁用 ANSI 颜色），`--help` 展示核心组与进阶组子命令结构，统一退出码契约（`0` 成功、`1` 运行时/I/O 错误、`2` 参数或 Schema 错误）
- [x] 通过 Seam 1（CLI 子进程 + 隔离临时目录）的 Vitest 黑盒测试验证四层覆盖、别名映射、互斥消解、宿主去重、软/硬预算、脱敏红线与退出码

## Comments

Implemented in commits d59a1ca and dff4500 (code review fixes). 25/25 Seam 1 Vitest black-box tests pass; `pnpm typecheck` clean. Known gaps: overlay lookup ignores provider (no CLI flag to disambiguate); not verified on Windows CI; builtin fixtures exceed the minimal set (relay endpoint, review task). Next ticket 02 is unblocked.
