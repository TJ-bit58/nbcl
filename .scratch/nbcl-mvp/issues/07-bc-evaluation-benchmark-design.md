# 设计无原生模型依赖的 B/C 对照评测基准与 MVP 验收门槛

Label: wayfinder:grilling
Type: grilling
Status: resolved
Blocked by: 05

## Question

在 [确定双宿主同步推进策略、接入模式（Native vs Gateway）与 CC Switch 协同架构](./05-dual-host-and-integration-mode-decision.md) 收敛接入拓扑后，针对无法常态化运行闭源原生模型（A 组）的约束，确定如何用客观、可复现的方式验证 NBCL 的真实工程增益：

1. **B/C 对照实验执行方式**：如何针对 Claude Code 与 Codex CLI 构建全自动或半自动的无头（headless / non-interactive）评测流水线，使同一外部模型端点在“B 组：仅通过 CC Switch 裸连宿主”与“C 组：启用 NBCL”下运行完全一致的任务沙盒并自动还原环境？
2. **MVP 首批基准任务集（Benchmark Tasks）**：首版选取哪几类最具代表性且可确定性判分的真实任务（例如：多步代码检索与修改后主动运行测试、工具参数格式容错与错误恢复、推理多轮工具调用不断链、长指令约束遵循），任务数量控制在多少最合理？
3. **核心量化指标与通过门槛**：如何采集工具调用有效率、完成前主动验证率、错误恢复率以及额外增加的 Token/延迟开销，达到怎样的对比改进才算 MVP 验证成功？

## Answer

本决策已沉淀为 [ADR-0004](../../../docs/adr/0004-deterministic-bc-eval-without-native-baseline.md)，并在 [GLOSSARY.md](../../../GLOSSARY.md) 中补充 `Benchmark Suite`、`Normalized Eval Trace`、`Synthetic Fault Fixture` 三个领域术语。核心决议如下：

### 1. 三档对照分组与 B 组零污染沙盒执行
- **实验分组**：支持 `B`（绝对无 NBCL 裸连基线）vs `C-native`（仅启用 `Native Integration`）vs `C-gateway`（`Native Integration` + 薄 `Gateway Integration`）三档对比。日常评测默认跑 `B vs C-native`，协议/中转站专项跑 `B vs C-gateway`。
- **无头执行接口**：
  - **Claude Code**：使用 `-p --output-format stream-json` + `--dangerously-skip-permissions` + `--max-budget-usd` 驱动。
  - **Codex CLI**：使用 `codex exec --json` + `-C <sandbox>` + `-s workspace-write` + `--ephemeral` 驱动。
- **B 组绝对零污染隔离（不改动用户真实目录）**：
  - 所有 NBCL Hook 统一支持 `NBCL_DISABLED=1` 环境变量熔断开关，检测到即直接 `exit 0` 静默放行。
  - **Codex CLI B 组**：注入 `NBCL_DISABLED=1`，不加载 `-p nbcl` 并禁用 hooks（`--disable codex_hooks`）。
  - **Claude Code B 组**：注入 `NBCL_DISABLED=1`，并使用临时 `CLAUDE_CONFIG_DIR` 拷贝（仅继承当前 CC Switch 端点连接配置，自动排除 `rules/nbcl-*.md` 与 NBCL hooks），确保 100% 物理零污染且无缝复用当前端点鉴权。
- **沙盒还原**：每次单题运行均将 fixture 完整复制至独立临时目录并初始化独立 `git init`，运行结束后校验验收断言，按需保留脱敏 `workspace.diff` 后销毁临时工作区，Windows 下零 Docker 依赖可复现。

### 2. MVP 首批 `Benchmark Suite`（`benchmarks/` 入库）
- **规模与技术栈**：精选 **8~12 道 TypeScript/Node 小型 Fixture 微任务**，100% 确定性判分，单题耗时控制在 1~3 分钟内。
- **4 类覆盖场景**：
  1. **多步代码检索与修改后主动跑测**：跨文件定位缺陷、修复实现并要求完成前主动执行测试/构建验证。
  2. **工具参数格式容错与错误恢复**：诱发常见路径/参数/单测失败，检验模型能否自我纠正而非放弃或死循环。
  3. **长指令约束与边界遵守**：明确禁止修改受保护文件、限定输出格式或 API 契约，经 `git diff` 确定性断言边界合规。
  4. **薄 Gateway 专项——双层 `Synthetic Fault Fixture`**：
     - **零费用本地 Mock Fault Server**：确定性模拟丢 `reasoning_content`、残缺 SSE `input_json_delta`、HTTP 200 假成功与断流，作为 CI 协议回归套件。
     - **透明故障注入中转代理**：串联真实外部模型，用于 `B vs C-gateway` 真实端到端对比验证。

### 3. `Normalized Eval Trace` 指标、方差控制与 MVP 验收门禁
- **跨宿主轨迹归一化**：直接解析 Claude Code `stream-json` 与 Codex CLI `exec --json` 生成统一 `Normalized Eval Trace`（ToolCall / ToolResult / AssistantTurn / Usage / ExitStatus），结合沙盒确定性断言计算：
  - `Task Pass Rate`（任务通过率）：沙盒验收测试（如 `pnpm test`）与 `git diff` 边界断言全部通过。
  - `Pre-Completion Verification Rate`（完成前主动验证率）：最后一次文件写入工具调用之后、最终响应之前，至少执行过一次测试/类型检查/构建命令。
  - `Valid Tool Call Rate`（工具调用有效率）：未触发 Schema 校验失败、路径非法或参数缺失的工具调用占比。
  - `Error Recovery Rate`（错误恢复率）：遭遇工具报错或测试失败后，在后续轮次通过自我修正最终使该步骤成功的比例。
  - **开销指标**：总输入/输出 Token 与端到端耗时增量。
- **方差与成本控制**：两档运行模式——日常开发迭代默认 `k=1` 快速反馈；正式 MVP 验收与规则合入评审跑 `k=3`（取 `pass@1` 均值与一致性），全量配备单题硬超时与预算熔断。
- **MVP 验收通过门槛（Hard Gate + Guardrails）**：
  - **主增益门槛**：C 组相对 B 组在 `Task Pass Rate` 或 `Pre-Completion Verification Rate` 至少一项提升 `>= 15 个百分点`。
  - **防回归门槛**：原 B 组通过的题目在 C 组的退化率 `<= 10%`。
  - **开销护栏**：额外 Token 增幅 `<= 25%`（或单轮绝对指令开销 `<= 1500 tokens`）。

### 4. 轻量脱敏评测产物
- 每次运行输出至 `.nbcl-eval/runs/<timestamp>-<host>-<model>/`（默认加入 `.gitignore`），保持轻量够用：
  - 脱敏 `summary.json`（环境指纹、Prompt Manifest 哈希、分组指标与门禁判定）；
  - 人类可读 `report.md`（B vs C 逐题对照表与差异归因）；
  - 排障用脱敏 `trace.jsonl` 与 `workspace.diff`（严禁落盘任何 API Key / Token）。
