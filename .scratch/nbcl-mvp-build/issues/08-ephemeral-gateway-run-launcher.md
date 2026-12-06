# 08: 进程级薄网关串联启动器（`nbcl run claude` / `nbcl run codex`）

**What to build:** 打通开发者按需启用深度协议修补的统一命令行入口 `nbcl run claude` 与 `nbcl run codex`：每次启动自动在 `127.0.0.1:0` 拉起专属进程级薄 Gateway 并串联至 CC Switch `:15721` 或原上游端点，向宿主注入进程级临时路由、防 Windows 系统代理劫持的 `NO_PROXY` 与模型窗口收敛参数，支持多终端并发、零持久配置污染，并在宿主进程退出时自动关闭薄 Gateway 并原样透传宿主退出码。

**Blocked by:** 04: 双宿主原子安装、卸载与环境体检（`nbcl install` / `uninstall` / `doctor`）, 07: 薄 Gateway 流式净化（`SSE Sanitizer` 与工具参数容错红线）

**Status:** resolved

- [x] 支持完整命令签名 `nbcl run <claude|codex> [--gateway | --no-gateway] [--task <name>] [--strict-budget] [-- <host-args...>]`，对无歧义的尾随宿主参数也支持容错透传；默认开启 `--gateway`（传 `--no-gateway` 时不拉起本地薄网关，直接以指定任务/预算环境变量启动宿主）
- [x] 开启网关时自动在 `127.0.0.1:0` 绑定临时薄 Gateway，智能解析当前生效的上游目标（优先串联运行中的 CC Switch `:15721`，否则回退宿主当前直连端点），原样透传鉴权头且严禁落盘密钥；宿主子进程正常退出、报错退出或收到中断信号（`SIGINT`/`SIGTERM`）时均自动清理临时文件并销毁薄 Gateway，避免端口冲突与僵尸进程
- [x] **Windows 防代理劫持强约束**：启动宿主子进程时自动将 `127.0.0.1,localhost` 安全合并写入环境变量 `NO_PROXY` 与 `no_proxy`（保留用户已有的其他 `NO_PROXY` 项），防止系统代理软件劫持宿主发往本地薄 Gateway 的回环请求
- [x] **Claude Code 进程级无污染挂载**：生成临时 `--settings` 文件（退出即删）覆盖当前进程的上游地址指向薄 Gateway，不改动 `~/.claude/settings.json`；并按生效 `Model Profile` 自动收敛 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`、`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS`、`CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT=0` 与 `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`
- [x] **Codex CLI 进程级无污染挂载**：确保独立的 `$CODEX_HOME/nbcl.config.toml`（含外置 `model_catalog_json` 与 `developer_instructions`）已就绪并通过 `--profile nbcl` + `-c` 进程级参数将上游指向本地薄 Gateway，严禁修改 `~/.codex/config.toml` 主文件
- [x] 正常拉起宿主后，原样透传宿主子进程的退出码与标准 I/O（交互式 TTY 与管道模式均正常）；支持通过环境变量将 `--task` 与 `--strict-budget` 意图传递给当前会话的 `Hook Runner`
- [x] 通过 Seam 1（CLI 子进程 + 模拟 `claude`/`codex` 可执行脚本 + 本地 Mock 上游服务）验证完整启动/串联/请求过网关/环境变量合并/临时文件清理/退出码透传/多实例并发零冲突，以及对 `~/.claude/settings.json` 与 `~/.codex/config.toml` 零写入断言

## Comments

Implemented in commit `066cdbd` (including two-axis Standards + Spec code-review fixes: rejecting `--show-secrets` after `<host>`, keeping shared `$CODEX_HOME/nbcl.config.toml` and `nbcl-model-catalog.json` deterministic/session-independent while passing session `--task`/`--strict-budget` via `NBCL_TASK`/`NBCL_STRICT_BUDGET` and uncataloged model catalogs via ephemeral `-c model_catalog_json`, supporting multiline TOML `developer_instructions` in `$CODEX_HOME/config.toml`, propagating `NBCL_GATEWAY_PORT` so Hook Runner never probes NBCL's own gateway port as CC Switch and still sees the underlying upstream endpoint, prioritizing CC Switch active target endpoint inference over stale direct URLs, preserving interactive Windows TTY Ctrl+C while terminating `.cmd` process trees cleanly on `SIGTERM`/non-TTY `SIGINT` without zombies or latched exit codes, and deduplicating `appTypeMatchesHost`/`resolveCcSwitchPort`/`atomicWriteBytesIdempotent`/`readClaudeSettingsNoProxy` and Codex catalog helpers). Verified with `pnpm build`, `pnpm typecheck`, and `pnpm test` (11 test files, 146/146 passed).
