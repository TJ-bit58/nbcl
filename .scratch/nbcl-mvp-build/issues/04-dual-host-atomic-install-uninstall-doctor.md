# 04: 双宿主原子安装、卸载与环境体检（`nbcl install` / `uninstall` / `doctor`）

**What to build:** 交付面向日常 `Native Integration` 的完整双宿主安装、回滚与健康诊断体验：开发者在 Windows 上执行一次 `nbcl install` 即可在不干扰 CC Switch 任何受管配置的前提下为 Claude Code 与 Codex CLI 幂等安装固定薄入口 Shim 与正交 Hooks，之后日常照常直接运行 `claude` / `codex` 即可无感生效，并可随时通过 `nbcl doctor` 排查环境状态或通过 `nbcl uninstall` 干净回滚。

**Blocked by:** 01: 工程骨架与规则引擎纵向贯通（`nbcl explain` 基础闭环）, 03: 零密钥四级模型感知与轻量单文件 ESM `Hook Runner`

**Status:** resolved

- [x] `nbcl install [--host claude|codex|all] [--node-path <path>] [--dry-run]` 默认 `--host all`，自动探测本机已安装宿主并跳过未安装宿主给出清晰提示；将单文件构建产物部署至固定路径 `~/.nbcl/bin/nbcl-hook.mjs`，`node` 优先探测 PATH 写 `"node"`，不可达时回退 `process.execPath`（支持 `--node-path` 覆盖）
- [x] Claude Code `Host Config Adapter` 仅增量维护 `~/.claude/settings.json` 的 `hooks` 键（Windows 下严格采用 Exec Form `"command"` + `"args"`，禁止 `.cmd` shim），严禁生成静态 `~/.claude/rules/nbcl-*.md`，严禁修改 `env`、权限、插件或全局 `~/.claude/CLAUDE.md`
- [x] Codex CLI `Host Config Adapter` 仅增量维护 `~/.codex/hooks.json`（同时写入 `command` 与 `commandWindows`，并在上下文注入 Handler 显式调高 `additionalContextLimit` 如 `6000`）以及独立 Profile V2 文件 `$CODEX_HOME/nbcl.config.toml`（配套生成外置 `model_catalog_json` 与非替换式 `developer_instructions`）；严禁触碰 `~/.codex/config.toml`、`~/.codex/AGENTS.md` 与 `~/.codex/cc-switch-model-catalog.json`；安装或更新 Codex Hooks 后明确引导用户执行一次 `/hooks` 哈希信任审批
- [x] 共享文件编辑严格执行零非标字段识别与原子写盘：仅按固定 Shim 路径特征做幂等增删（严禁注入自定义 JSON 键）；首次改写前在 `~/.nbcl/backups/` 留存字节级原样备份；若原文件存在 JSON 语法错误则直接安全中止并返回非零退出码；落盘走“语法校验 → 同目录 `.tmp` → 原子 `rename`”；`--dry-run` 仅输出精确变更预览且零文件写入
- [x] `nbcl uninstall [--host claude|codex|all] [--restore-backup] [--purge] [--dry-run]` 默认精准摘除 NBCL Hook 条目并完整保留用户其他 Hooks 与 `~/.nbcl/capabilities.local.yaml`；`--restore-backup` 从 `~/.nbcl/backups/` 整文件还原；`--purge` 额外清理 `~/.nbcl/` 下全部本地数据
- [x] `nbcl doctor [--strict] [--json]` 检查 Node/宿主版本、Shim 文件完整性、双宿主 Hook 注册状态、Codex `/hooks` 审批提示、CC Switch `:15721` 直连连通性（绕过系统代理）、Profile/Rule Schema 校验与脱敏环境变量状态；存在 Error 返回退出码 `3`，仅存在 Warning 时默认返回 `0`（传 `--strict` 返回 `3`），全量遵循零密钥脱敏红线
- [x] 通过 Seam 1（CLI 子进程 + 隔离临时目录 + 本地 Mock `:15721`）验证幂等重装、保留用户既有 Hooks 与 CC Switch 字段、损坏 JSON 安全中止、备份与 `--restore-backup`/`--purge`、`--dry-run` 零副作用以及 `nbcl doctor` 各退出码分支

## Comments

Implemented in commit `06e8635` (including two-axis Standards + Spec code-review fixes: `--node-path` rejecting `.cmd`/`.bat` shims, Codex spaced-path PowerShell `& "..."` & POSIX single-quote escaping, strict validation aborting on malformed non-object `hooks` fields, refusing single-host `--purge` when the untargeted host still has NBCL hooks registered, guarded shim file reads in `doctor`, `CODEX_API_KEY`/`CODEX_ACCESS_TOKEN` redaction, removing unrequested `web_search` from `nbcl.config.toml`, `--dry-run` exact change preview, and deduplicating CC Switch loopback probing & host config path/ASCII format helpers). Verified with `pnpm build`, `pnpm typecheck`, and `pnpm test` (6 test files, 75/75 passed).
