# 03: 零密钥四级模型感知与轻量单文件 ESM `Hook Runner`

**What to build:** 交付双宿主共享的动态 `Hook Runner` 及其零重型启动依赖的单文件 ESM 构建产物（供后续安装至 `~/.nbcl/bin/nbcl-hook.mjs`），使 Claude Code 与 Codex CLI 在每次会话启动、换模、压缩、工具调用及收尾时均能以零密钥方式实时识别当前模型与端点、按需动态注入 `Prompt Addendum` 并执行工具/收尾护栏，同时让 `nbcl explain` 在不传离线模拟参数时复用同一四级运行态感知链展示本机当前实时解析结果。

**Blocked by:** 01: 工程骨架与规则引擎纵向贯通（`nbcl explain` 基础闭环）

**Status:** resolved

- [x] 实现零密钥四级只读模型感知链（严禁读取或打印任何 API Key 字段）：
  1. 解析 Hook `stdin.model`，精准解码 CC Switch 聚合前缀 `ccs-claude-<key>--<model>[1m]` 与 `ccs-<key>/<model>`
  2. 使用 `node:http` 直连查询 `GET http://127.0.0.1:<port>/status`（`150ms`–`200ms` 硬超时，绕过 Windows 系统代理）
  3. 按白名单提取宿主非敏感配置元数据（如 `ANTHROPIC_BASE_URL` 域名/端口、`ANTHROPIC_DEFAULT_*_MODEL_DESCRIPTION`），并将 Claude 热切换期间的空串墓碑 `""` 统一视为 `unset`
  4. 只读 `~/.cc-switch/live-state.json` 兜底
- [x] 判定分支完整符合规格：官方原生模型直连自动 `Auto-Bypass`（支持用户显式配置强制开启）；确认为外部非官方端点但未建档或无法穿透底层模型时降级为 `generic-external` 并在首轮轻提示执行 `nbcl probe`；完全无信号来源时静默放行并写日志
- [x] 维护轻量无密钥会话状态文件（`~/.nbcl/runtime/sessions/<hash>.json`，带 TTL 自动清理），仅记录上次注入的规范模型与规则哈希：`UserPromptSubmit` 对比无变化时零开销跳过，检测到换模（弥补 Codex 缺少 `PostModelSwitch`）或上下文压缩后立即补发新 `Prompt Addendum`
- [x] 完整实现双宿主三段式 Hook 事件处理与宿主硬契约：
  - Claude Code：覆盖 `SessionStart`/`PostModelSwitch`/`SubagentStart`/`UserPromptSubmit`/`PreCompact`（`additionalContext` 严格 `<= 10,000` 字符、客观陈述句）、`PreToolUse`（`Bash|PowerShell` 与 `Write|Edit` Windows 反斜杠路径归一化）、`PostToolUseFailure` 与 `Stop`（完成前验证门禁）
  - Codex CLI：覆盖 `SessionStart`/`SubagentStart`/`UserPromptSubmit`、`PreToolUse`（`Bash` 与 `apply_patch` 补丁头解析，输出序列化器严禁包含 `continue`/`suppressOutput`/`stopReason` 或 `permissionDecision: "ask"`）、`PostToolUse` 与 `Stop`
- [x] 全链路 Fail-Open 与熔断开关生效：检测到 `NBCL_DISABLED=1` 立即 `exit 0` 输出 `{}`；任何未预期异常（含畸形 `stdin` JSON、磁盘不可写、状态接口超时）一律记录脱敏日志至 `~/.nbcl/logs/` 并 `exit 0` 输出 `{}`
- [x] 构建产出零重型启动依赖的单文件 ESM bundle（热路径严禁调用 `tsx` 或全量加载 CLI 依赖），且 `nbcl explain` 无离线覆盖参数时直接复用同一四级运行态感知链展示识别来源与结果
- [x] 通过 Seam 2（在隔离临时 `HOME` 与本地 Mock `:15721/status` 下真实拉起打包后的单文件 `nbcl-hook.mjs` 子进程）及 `ccs-*` 解析纯函数边界单测覆盖上述全部场景，并附带 Windows 冷启动延迟基准断言（守住轻量化预算）

## Comments

Implemented in commit `df3f47c` (including two-axis Standards + Spec code-review fixes: Tier 2 `/status` timeout logging, uncataloged `/status` endpoint degradation to `generic-relay`, official provider behind loopback `:15721` Auto-Bypass, explicit non-loopback `baseUrl` skipping `:15721`, Tier 3 `ANTHROPIC_DEFAULT_*_MODEL` slot fallback, Codex `apply_patch` `*** End Patch` validation, `nbcl explain` 4-tier ASCII table, and `SessionState.bypassed` / `decodeModelId` / `SessionContext` cleanups). Built standalone zero-Zod single-file ESM bundle `packages/hook-runner/dist/nbcl-hook.mjs` (~143 KB, pure `node:*` imports, Windows cold-start median ~197ms). Verified with `pnpm build`, `pnpm typecheck`, and `pnpm test` (5 test files, 62/62 passed).
