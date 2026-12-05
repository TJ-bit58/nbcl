# 定义分层 Profile Schema、多端点能力探测机制与 Prompt 组合规则

Label: wayfinder:grilling
Type: grilling
Status: resolved
Blocked by: 04, 05

## Question

在完成 [核验官方 API、中转站与 OpenCode Go 的多端点协议差异与推理字段行为](./04-external-endpoints-protocol-surface.md) 与 [确定双宿主同步推进策略、接入模式（Native vs Gateway）与 CC Switch 协同架构](./05-dual-host-and-integration-mode-decision.md) 后，针对“双宿主 + 多类型端点（官方 / 中转站 / OpenCode Go）”的复杂现实，敲定 NBCL 核心配置与规则引擎设计：

1. **模型与端点的解耦建模**：当中转站或聚合 API 用自定义别名掩盖真实模型版本、或对同一模型裁剪了不同能力时，`Model Profile` 与 `Endpoint` 配置如何分层定义？对于能力状态为 `unknown` 的中转站端点，MVP 是否引入轻量主动探测命令（如 `nbcl probe` 发送最小工具调用/推理测试请求生成本地证据）？
2. **三层 Profile 与 Behavior Rule 的精确 Schema**：`Host Profile`、`Model Profile`、`Task Profile` 与原子 `Behavior Rule` 需要哪些必填字段、激活条件、优先级与冲突消解策略，既保持轻量易读（YAML + Zod/JSON Schema），又能支撑后续开源共建？
3. **Token 预算与宿主指令去重**：Prompt Composer 如何控制注入的 `Prompt Addendum` 体积，避免与 Claude Code / Codex CLI 原生内置提示词冲突或稀释模型注意力？

## Answer

已通过三轮 Grilling 正式拍板（架构决策沉淀至 [`docs/adr/0003-decoupled-model-endpoint-schema-and-rule-engine.md`](../../docs/adr/0003-decoupled-model-endpoint-schema-and-rule-engine.md)，同步更新 [`GLOSSARY.md`](../../GLOSSARY.md)）：

1. **模型与端点的解耦建模**：
   - **`Model Profile`（行为层）**：绑定规范模型家族/权重（如 `deepseek-v4.1-flash`、`glm-5.4`），记录跨端点共享的行为弱点、默认理想能力及推荐 `Behavior Rule` 集，不绑定具体接入地址。
   - **`Endpoint Capability Overlay`（协议与实测层）**：按 `(Provider, Endpoint, Model ID)` 三元组叠加在 `Model Profile` 之上，维护中转站别名映射（`alias -> canonical_model`）、协议裁剪覆盖以及本地实测能力证据。
   - **配置覆盖优先级**：`内置默认 < ~/.nbcl/ 用户全局 < <repo>/.nbcl/ 项目级 < CLI 参数`。项目级 `.nbcl/` 可安全提交 Git 供团队共享（严禁含密钥），实测证据仅落盘至 `~/.nbcl/capabilities.local.yaml`。
2. **未知端点探测机制（保守兜底 + 按需轻量 `nbcl probe`）**：
   - 未探测的第三方中转站默认应用保守安全能力集，绝不后台静默发请求。
   - 用户可主动执行 `nbcl probe` 发送 **4 项极小微探针（总消耗 < 500 tokens）**：① 连通性与真实返回 `model` 名（识别别名重定向）、② 最小工具调用 JSON 闭合、③ 思考模式多轮工具回传（测 `reasoning_content`/`thinking` 400 校验）、④ `tool_choice` 约束（测 `required`/具名工具是否被拒）。
   - 探针鉴权实时借用当前环境/CC Switch 运行态，用完即弃、绝不落盘任何 API Key，仅将带时间戳的能力状态与证据摘要写入 `~/.nbcl/capabilities.local.yaml`。
3. **Schema、格式与规则组合模型**：
   - **文件格式与校验**：`Host Profile`、`Model Profile`、`Endpoint Capability Overlay` 等纯结构化配置使用 `.yaml`；原子 `Behavior Rule` 使用带 YAML Frontmatter 的 `.md`（元数据在顶部、自然语言规则正文用 Markdown 书写，对开源 PR 审查最友好）。所有文件统一经 Zod 强校验并自动导出 JSON Schema 支撑编辑器补全。
   - **规则匹配与冲突消解**：每条 `Behavior Rule` 声明 `id`、`applies_to`（`host` / `model_family` / `capability` / 可选 `task` 条件）、`priority`（默认分层：`Safety/Protocol 100 > Host 70 > Model 50 > Task 30`）、可选 `conflict_group`（同互斥组只保留最高优先级一条）以及 `evidence` 来源。
   - **`Task Profile` 极简化**：保留为 Schema 中的可选隐形扩展槽，日常无感使用默认统一走 `default` 通用开发规则，仅当用户显式传 `--task <name>` 或在 `.nbcl/config.yaml` 指定时切换。
4. **Prompt 体积控制与宿主原生去重**：
   - **软阈值提示 + 可选硬裁剪**：默认设置软告警阈值（`1500 tokens`），超限时仅在诊断输出与 `Prompt Manifest` 中提示，**绝不静默丢弃规则**；仅在用户或评测显式开启 `strict_budget` 时按 `priority` 确定性裁剪并在 `Prompt Manifest` 记录丢弃原因。
   - **宿主显式去重**：`Host Profile` 声明 `already_covered_tags`（列出 Claude Code / Codex CLI 原生系统提示词已强覆盖的行为标签），Prompt Composer 自动跳过冗余规则。
