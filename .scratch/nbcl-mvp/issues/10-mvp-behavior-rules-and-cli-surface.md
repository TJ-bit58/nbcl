# 收敛 MVP 首批核心 Behavior Rules 清单与 CLI 命令面规范

Label: wayfinder:grilling
Type: grilling
Status: resolved
Blocked by: 06, 08, 09

## Question

在 [定义分层 Profile Schema、多端点能力探测机制与 Prompt 组合规则](./06-profile-schema-and-capability-probing.md)、[设计薄 Gateway 的无损透传 IR、推理状态回填与 SSE 流式净化策略](./08-thin-gateway-ir-and-stream-sanitizer.md) 与 [设计双宿主统一 Hook Runner、零密钥模型感知与 Windows 安全安装机制](./09-dual-host-hooks-and-model-detection.md) 全部落地后，收敛交付给开发者的最终产品界面与内置知识包：

1. **MVP 首批内置 `Behavior Rule` 与 `Model Profile` 清单**：首版随包附带哪些高价值、有实测证据的原子规则（如工具优先读取再编辑、严禁伪造测试结果、Patch 格式对齐、非原生思考模型收敛策略）以及优先覆盖哪些外部模型家族（如 `deepseek-v4.1-flash`、`deepseek-v4-pro`、`glm-5.4`、`kimi-k3.1-pro`、`minimax-m4`、`qwen4-max`）？
2. **CLI 命令面与诊断输出规范**：统一收口 `nbcl install`、`nbcl uninstall`、`nbcl run`、`nbcl probe`、`nbcl doctor`、`nbcl explain`（查看当前生效的 Profile / Capability / `Prompt Manifest`）的命令签名、退出码、Windows 终端可读输出以及脱敏审计要求。

## Answer

已通过两轮 Grilling 正式拍板（未新增非必要 ADR，既有术语与 `GLOSSARY.md` 完全一致）：

### 1. MVP 首批内置知识包（分级覆盖）
- **Tier 1 精调主力 `Model Profile`**：
  - `deepseek` 家族（覆盖 `deepseek-flash` / `deepseek-v4.1-flash` / `deepseek-v4-pro` 等别名）
  - `glm` 家族（覆盖 `glm-5.4` / `glm-5` 等）
  - `kimi` 家族（覆盖 `kimi-k3.1-pro` / `kimi-k2.5` 等）
  - `generic-external`（未建档或无法穿透路由底层模型时的保守安全兜底画像）
- **Tier 2 扩展骨架 `Model Profile`**：
  - `qwen`（如 `qwen4-max`）与 `minimax`（如 `minimax-m4`）作为基础骨架预置，显式标注 `evidence: unverified` 供后续实测与社区补充。
- **3 套内置 `Endpoint Capability Overlay` 预设**：
  - `deepseek-official`（官方原生端点，含多轮思考回传与 `tool_choice` 限制）
  - `opencode-go`（`opencode.ai/inference/go`，含 `x-opencode-session` 亲和头与思考约束）
  - `generic-relay`（通用 One API / New API 中转站，默认保守能力集与常见 SSE 净化开关）

### 2. MVP 首批内置 `Behavior Rule` 清单（10 条高信噪比原子规则，目标总注入 ~600–900 tokens）
- **证据等级与互斥组**：`evidence` 采用三级枚举（`hypothesis` / `observed` / `benchmarked`）+ 来源摘要；首批规则按 01–04 号实测调研标注 `observed` 或 `hypothesis`，待 `nbcl eval` 跑通后晋升 `benchmarked`；预置 1 个典型互斥组 `conflict_group: "reasoning-verbosity"` 验证消解引擎。
- **规则清单（按 `priority` 分层，受 `Host Profile.already_covered_tags` 自动去重）**：
  1. **Safety / Protocol（Priority 100）**：
     - `verify-before-completion`：修改代码后、宣称完成前必须执行相关测试/类型检查/构建命令。
     - `no-fabricated-evidence`：严禁伪造未执行的命令输出、测试结果或文件内容。
     - `strict-scope-boundary`：严守明确禁止修改的文件、API 契约与任务范围，不擅自重构无关代码。
  2. **Host Alignment（Priority 70）**：
     - `read-before-edit`：编辑文件前必须先读取目标区域真实上下文，禁止凭记忆盲改。
     - `windows-path-and-shell-hygiene`：Windows 路径规范与 PowerShell/Bash 语法对齐，避免反斜杠转义与 POSIX 标志误用。
     - `codex-apply-patch-format`（仅 Codex）：`apply_patch` 严格遵循补丁头与上下文行格式。
  3. **Tool & Recovery（Priority 50）**：
     - `tool-error-recovery-loop`：遭遇工具或测试报错时基于真实报错增量修正，连续 2 次同类失败须切换排查思路，避免盲目重复。
     - `concise-tool-first-execution`（`conflict_group: "reasoning-verbosity"`）：优先调用工具核实事实，减少冗长空谈。
  4. **Model / Endpoint Specialization（Priority 50）**：
     - `thinking-model-convergence`（针对思考模型，`conflict_group: "reasoning-verbosity"`，`priority: 55` 覆盖通用规则）：收敛过度自我怀疑与无休止规划循环，及时落地工具调用。
     - `conservative-tool-args`（针对能力 `unknown` / 中转站端点）：严格按工具 Schema 传递原始 JSON 类型参数，不省略必填项。

### 3. CLI 命令面与子命令签名规范（8 个一级子命令分组收口）
- **核心组（6 个）**：
  - `nbcl install [--host claude|codex|all] [--node-path <path>] [--dry-run]`：默认 `--host all`（自动跳过未安装宿主并提示），幂等安装固定 Shim 与正交 Hook，首次改写共享文件前字节级备份，`--dry-run` 预览精确 diff。
  - `nbcl uninstall [--host claude|codex|all] [--restore-backup] [--purge] [--dry-run]`：默认精准摘除 NBCL Hook 条目并保留用户配置与 `~/.nbcl/capabilities.local.yaml`；`--restore-backup` 整文件还原；`--purge` 清理 `~/.nbcl/` 全部数据。
  - `nbcl run <claude|codex> [--gateway | --no-gateway] [--task <name>] [--strict-budget] [-- <host-args...>]`：默认拉起按进程临时薄 Gateway（`127.0.0.1:0`），原样透传宿主退出码，并对无歧义尾随参数容错透传。
  - `nbcl probe [--host claude|codex] [--endpoint <url>] [--model <id>] [--dry-run]`：默认借用当前宿主/CC Switch 运行态发送 4 项 <500 tokens 微探针并将结果写入 `~/.nbcl/capabilities.local.yaml`；`--dry-run` 仅预览不发包。
  - `nbcl doctor [--strict] [--json]`：环境与安装健康体检（Node/宿主版本、Shim 完整性、Hook 注入状态、Codex `/hooks` 审批提示、CC Switch `:15721` 连通性、Profile/Rule Schema 校验、脱敏环境变量状态）；存在 Error 返回退出码 `3`，Warning 默认返回 `0`（`--strict` 时返回 `3`）。
  - `nbcl explain [--host claude|codex] [--model <id>] [--endpoint <name>] [--task <name>] [--strict-budget] [--json]`：复现 `Hook Runner` 四级零密钥模型感知链，输出解析后的 `Host Profile` → `Model Profile` → `Endpoint Capability Overlay`、命中/跳过/互斥的 `Behavior Rule` 列表、`Prompt Manifest` 哈希与精确 Token 预算占比；支持传参离线模拟干跑。
- **进阶组（2 个，在 `--help` 中分组展示）**：
  - `nbcl gateway start [--port <port>] [--host claude|codex]`：可选常驻薄 Gateway 模式（供 IDE 插件或 CC Switch 透传卡片复用）。
  - `nbcl eval [--host claude|codex|all] [--mode b-vs-native|b-vs-gateway|all] [--k 1|3] [--suite <filter>] [--json]`：运行 B/C 对照评测基准并按 MVP 门禁返回退出码。

### 4. Windows 终端输出、退出码与脱敏红线
- **双模式输出**：默认输出 Windows 终端（PowerShell 5.1 / Windows Terminal）友好的清晰纯文本与 ASCII 表格（非 TTY 管道自动禁用 ANSI 颜色）；所有诊断与评测命令均支持 `--json` 稳定结构化输出。
- **统一退出码语义**：
  - `0`：执行成功 / 体检或评测门禁通过；
  - `1`：运行时异常或网络/I/O 错误；
  - `2`：CLI 参数错误或 YAML/MD Profile Schema 校验失败；
  - `3`：`nbcl doctor` 体检存在 Error（或 `--strict` 遇 Warning）或 `nbcl eval` 未达 MVP 验收门禁；
  - （`nbcl run` 正常拉起宿主后原样透传宿主子进程退出码）。
- **全局零密钥脱敏红线**：所有 CLI 输出、JSON 报告与日志均严禁打印任何 API Key / Authorization Token / 敏感 Header；环境变量仅显示键名与脱敏状态（如 `ANTHROPIC_API_KEY: [SET, redacted]`），URL 自动剥离 userinfo 与敏感 query 参数，且**不提供 `--show-secrets` 逃生舱**。
