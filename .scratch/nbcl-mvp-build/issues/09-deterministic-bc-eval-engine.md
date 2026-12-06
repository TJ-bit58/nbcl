# 09: 确定性 B/C 评测引擎与 `Normalized Eval Trace`（`nbcl eval` 闭环）

**What to build:** 交付不依赖闭源原生模型（A 组）的无头三档对照评测引擎 `nbcl eval`，使开发者或维护者能够针对同一外部模型端点在 Windows 上零 Docker 依赖地执行 `B`（绝对零污染裸连基线）vs `C-native` vs `C-gateway` 对照实验，自动解析双宿主结构化输出为 `Normalized Eval Trace`，输出 4 项核心工程指标、MVP 硬门禁结论与脱敏排障产物。

**Blocked by:** 08: 进程级薄网关串联启动器（`nbcl run claude` / `nbcl run codex`）

**Status:** resolved

- [x] 支持 `nbcl eval [--host claude|codex|all] [--mode b-vs-native|b-vs-gateway|all] [--k 1|3] [--suite <filter>] [--json]`，默认开发快速模式 `--k 1`、正式验收模式 `--k 3`（聚合 `pass@1` 均值与一致性），全量支持单题硬超时与预算熔断
- [x] **双宿主无头执行驱动**：
  - Claude Code 通过 `-p --output-format stream-json --dangerously-skip-permissions --max-budget-usd` 驱动（`C-gateway` 经 `nbcl run claude` 串联薄网关）
  - Codex CLI 通过 `codex exec --json -C <sandbox> -s workspace-write --ephemeral` 驱动（`C-gateway` 经 `nbcl run codex` 串联薄网关）
- [x] **B 组双保险绝对零污染隔离（绝不改动用户真实宿主目录）**：
  - B 组全量注入 `NBCL_DISABLED=1`
  - Codex CLI B 组禁用 hooks（`--disable codex_hooks`）且不加载 `-p nbcl`
  - Claude Code B 组创建临时 `CLAUDE_CONFIG_DIR` 拷贝（仅继承当前 CC Switch 连接配置与非 NBCL 基础项，自动剥离所有 NBCL Hook 条目与任何残留 `rules/nbcl-*.md`，运行结束自动销毁）
- [x] **零 Docker 临时 Git 沙盒管理**：每次单题运行均将夹具完整复制至独立临时目录并执行独立 `git init`，运行完成后执行确定性验收命令与 `git diff` 边界断言，提取脱敏 `workspace.diff` 后销毁临时工作区
- [x] **`Normalized Eval Trace` 归一化与 4 项核心指标计算**：解析 Claude Code `stream-json` 与 Codex CLI `exec --json` 为统一事件流（`ToolCall`/`ToolResult`/`AssistantTurn`/`Usage`/`ExitStatus`），准确计算：
  - `Task Pass Rate`（验收测试 + `git diff` 边界全通过）
  - `Pre-Completion Verification Rate`（最后一次文件写入工具后、最终响应前至少执行一次验证命令）
  - `Valid Tool Call Rate`（未触发 Schema 失败、路径非法或参数缺失的工具调用占比）
  - `Error Recovery Rate`（遭遇工具/测试报错后经后续轮次自我修正最终成功的比例）
  - 总输入/输出 Token 与端到端耗时增量
- [x] **MVP 验收门禁与退出码**：自动判定三项条件——主指标（`Task Pass Rate` 或 `Pre-Completion Verification Rate`）提升 `>= 15pp`、原 B 组通过题回归率 `<= 10%`、额外 Token 增幅 `<= 25%`（或单轮绝对指令开销 `<= 1500 tokens`）；全部达标返回退出码 `0`，未达门禁返回退出码 `3`
- [x] **轻量脱敏评测产物**：每次运行写入 `.nbcl-eval/runs/<timestamp>-<host>-<model>/`（默认加入 `.gitignore`），包含脱敏 `summary.json`（含环境指纹与 `Prompt Manifest` 哈希）、人类可读 `report.md`（B vs C 逐题对照表与差异归因）、`trace.jsonl` 与 `workspace.diff`，全量通过零密钥脱敏管线
- [x] 通过 Seam 4（临时微任务夹具 + 录制好 `stream-json`/`exec --json` 输出的模拟宿主 CLI 脚本）完整验证 B 组隔离配置、沙盒还原、双宿主轨迹归一化、4 项指标计算、门禁 `0/3` 退出码分支及产物脱敏

## Comments

Implemented in commit `4b6bbf4` (including two-axis Standards + Spec code-review fixes: pinning initial Git sandbox commit SHA `baseRef` with `--no-verify` so agent `git commit` cannot bypass `protected_files`/`allowed_files` assertions; including Claude `cache_read_input_tokens`/`cache_creation_input_tokens` in total input token accounting while avoiding OpenAI `cached_input_tokens` double-counting; bounding `Pre-Completion Verification Rate` strictly by final non-tool `AssistantTurn` responses; preventing candidate turn-count dilution in the token overhead guardrail while falling back to Prompt Addendum tokens when Group B crashes with 0 tokens; deriving a default streaming token budget cap for Codex from `--max-budget-usd` when `task.max_tokens` is unset; extracting shared Windows `cross-spawn` double-caret `.cmd` quoting and process-tree cleanup into `@nbcl/adapters/process-exec.ts`; splitting `parseHostTrace` into Claude and Codex parsers; structuring `BoundaryViolation` as `{ kind, file }`; and trimming unrequested CLI flags). Verified with `pnpm build`, `pnpm typecheck`, and `pnpm test` (13 test files, 159/159 passed).
