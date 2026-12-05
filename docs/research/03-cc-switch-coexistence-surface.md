# CC Switch 配置接管机制与 NBCL 无冲突协同边界调研报告

- **对应决策单**：[`.scratch/nbcl-mvp/issues/03-cc-switch-coexistence-surface.md`](../../.scratch/nbcl-mvp/issues/03-cc-switch-coexistence-surface.md)
- **一手调研基准**：开源仓库 [`farion1231/cc-switch`](https://github.com/farion1231/cc-switch) 最新正式版 **`v4.0.48`**（发布于 2026-12-04，主分支核验提交 [`519440492cfaafa1374a326f901f8f7887a191aa`](https://github.com/farion1231/cc-switch/commit/519440492cfaafa1374a326f901f8f7887a191aa)），严格基于公开官方文档、发行说明与 Rust/Tauri 源码审计完成，**未读取本机任何用户配置文件或凭据数据**。
- **核验日期**：2026-12-05
- **术语约定**：严格遵循仓库根目录 [`GLOSSARY.md`](../../GLOSSARY.md)（统一使用 `Host`、`Provider`、`Endpoint`、`Config Switcher`、`Native Integration`、`Gateway Integration`、`Host Config Adapter`、`Host Protocol Adapter`、`Provider Adapter`、`Canonical IR`、`Host Profile`、`Model Profile`、`Task Profile`、`Behavior Rule`、`Capability Registry`、`Prompt Addendum` 等领域术语）。

---

## 执行摘要（Executive Summary）

针对主流开源多宿主 `Config Switcher` —— **CC Switch**（`farion1231/cc-switch` v4.0.48，已支持 Claude Code、Codex、OpenCode、DeepSeek Harness 等 19 个 AI 编程客户端）的源码与文档审计表明，CC Switch 自 **v4.0** 起完成了两次对 NBCL 架构设计具有决定性意义的演进：

1. **配置写入机制由“整份快照覆盖”全面升级为“字段所有权局部补丁”（`src-tauri/src/live/`）**：
   - 在 v3.x 时代，CC Switch 切换 `Provider` 会用整份快照覆写宿主配置文件，冲掉用户或第三方工具写入的 `hooks` 与 MCP 配置；自 v4.0.0 起，其底层写入引擎严格限定**只接管连接/鉴权/模型/协议四类“关键字段（Floor Fields）”与白名单内的“供应商独有字段（Exclusive Fields）”**，其余所有键（如 `~/.claude/settings.json` 中的 **`hooks`、`permissions`、`enabledPlugins`、`statusLine`**，以及 `~/.codex/config.toml` 中的 **`[mcp_servers]`、`[projects]`、`[features]`、注释与排版**）均逐字节或保序原样保留（来源：[v4.0.0 Release Notes](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/release-notes/v4.0.0-zh.md)、[`src-tauri/src/live/floor.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/floor.rs)）。
   - **关键禁区**：CC Switch 的「提示词（Prompts）」与「项目（Profiles）」功能在启用时会**整文件覆盖**用户级全局指令文件（`~/.claude/CLAUDE.md`、`~/.codex/AGENTS.md` 等），且切换 `Provider` 时会无条件重写 `ANTHROPIC_BASE_URL`、`[model_providers.custom]` 与 `model_catalog_json`。因此 **NBCL 的 `Host Config Adapter` 绝不能直接修改上述关键路由字段或全局单文件 `CLAUDE.md` / `AGENTS.md`**。
2. **传输层代理、跨协议转换与协议报错整流已高度成熟，但“行为兼容、细粒度能力注册表与评测闭环”完全空白**：
   - CC Switch 已内置监听 `127.0.0.1:15721` 的本地路由服务（支持**直连 / 路由 / 聚合（Stack）**三模式）、Anthropic Messages ↔ OpenAI Chat Completions ↔ OpenAI Responses ↔ Gemini Native 双向流式转换、多供应商熔断故障转移，以及针对 `thinking` 签名报错、`budget_tokens` 约束、跨供应商 `encrypted_content` 密文拒绝与纯文本模型图片降级的**反应式整流器（Rectifiers）**。
   - 但 CC Switch **完全不做**分层可组合的 `Behavior Rule` 与按模型动态组装的 `Prompt Addendum`（其 Prompts 只是与模型解耦的单文件静态预设），**不做**宿主原生生命周期 Hooks 协同与工具执行前后置护栏，**不做**面向软件工程 Agent 循环的行为缺陷补偿（如盲改不读、跳步不验证、工具调用语义修复），也**没有任何**基于实测证据的结构化 `Capability Registry` 与回归评测框架（Evaluation Harness）。这清晰划定了 NBCL“复用传输切换基建、专注行为与工具语义兼容”的差异化边界。
3. **正交无冲突协同架构（默认 `Native Integration` 正交挂载 + 按需无状态 `Gateway Integration` 串联）**：
   - **默认主路径（`Native Integration`）**：NBCL 挂载在 CC Switch 永不触碰的正交配置平面（Claude Code 的 `settings.json#hooks` + `~/.claude/rules/nbcl-*.md` + `SessionStart`/`PostModelSwitch`/`UserPromptSubmit` 动态上下文注入；Codex CLI 的 Hooks / CLI 级覆盖），并通过 **Hook `stdin` 模型标识（含直接解码聚合模式 `ccs-claude-<key>--<model>` 与 `ccs-<key>/<model>` 前缀）+ 本地路由只读无密钥接口 `GET http://127.0.0.1:15721/status` + `~/.cc-switch/live-state.json`** 实现**零 API Key 接触**的实时 `Model Profile` 识别。
   - **深度可选路径（`Gateway Integration`）**：当需执行先于 Hook 发生的流式工具 JSON 修复、精密字段裁剪或协议评测录制时，禁止覆写宿主持久配置文件中的 Base URL，而是采用 **(a) CLI 会话级高优先级临时覆盖（`claude --settings` / `codex -c`）前置串联至 CC Switch `:15721` 或上游**，或 **(b) 将 NBCL Gateway 注册为 CC Switch 内的无状态 Header 透传自定义端点（凭据仍由 CC Switch 保管并注入）**，完美兼容 CC Switch 的聚合选模与故障转移队列。

---

## 1. 文件读写与覆盖范围审计（File Read/Write & Ownership Surface）

### 1.1 底层写入架构：`src-tauri/src/live/` 字段所有权引擎

自 v4.0.0 起，CC Switch 废弃了旧版的整文件快照替换与「通用配置片段（Common Config Snippet）」机制，改为基于 `src-tauri/src/live/` 的声明式投影与局部补丁引擎（来源：[`src-tauri/src/live/mod.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/mod.rs)、[`src-tauri/src/live/engine.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/engine.rs)、[5.1 配置文件说明](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/5-faq/5.1-config-files.md)，核验日期：2026-12-05）：

- **三类字段所有权划分（[`live/floor.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/floor.rs)）**：
  1. **关键字段（Floor / Key Fields）**：回答“请求发到哪、凭什么鉴权、用哪个模型名、走哪种协议”。完全归当前 `Provider` 所有——**每次切换或进出路由时一律先清空全部关键字段，再写入目标供应商的值**。任何外部工具手动改写这些字段，都会在下一次 CC Switch 切换、重启恢复或退出分离时被无条件覆盖。
  2. **供应商独有字段（Exclusive Fields）**：上游特定的兼容开关与窗口参数（如禁用实验性 beta 头、上下文窗口上限、禁用内置 `web_search`）。切入时按供应商配置写入；**切走时采用 `remove_if` 值比对策略——仅当当前文件中的值与上一家供应商带入的值完全一致（未被用户手动修改过）时才删除**（另在 [`live/residue.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/residue.rs) 中冻结清理 7 个 v3.x 遗留的超大窗口值）。
  3. **用户与客户端全局字段（User / Host Fields）**：除上述两类外的所有字段、表、键顺序、空白与注释。**CC Switch 既不投影也不删除**，在 JSON 中基于保序映射原位更新，在 TOML（`toml_edit::DocumentMut`）与 `.env` 中保持未改动行逐字节不变。
- **原子性与防损坏保护（[`live/engine.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/engine.rs)、[`mode/state.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/mode/state.rs)）**：
  - 写入前先解析目标文件并记录 SHA-256；**若目标配置文件存在语法错误（如非法 JSON / TOML），引擎立即中止写入且不产生临时文件，原文件分毫不改**；
  - 首次改写任意宿主文件前，在 `~/.cc-switch/backups/live-first-write/` 保存一份一次性字节级原始备份；
  - 多文件写入前先将写前意图（`Pending`：含写前/写后哈希与 `fsync` 临时文件路径）写入 `~/.cc-switch/live-state.json`，提交前重读比对哈希防止并发写覆盖，进程崩溃重启后自动前滚或清理。

---

### 1.2 Claude Code 配置文件读写矩阵

来源：[`src-tauri/src/live/floor.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/floor.rs)（第 13–118、255–280 行）、[`src-tauri/src/live/project/claude.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/project/claude.rs)（第 29–246、374–420 行）、[`src-tauri/src/claude_mcp.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/claude_mcp.rs)、[`src-tauri/src/claude_plugin.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/claude_plugin.rs)、[`src-tauri/src/services/prompt.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/services/prompt.rs)（核验日期：2026-12-05）：

| 本地文件路径 | 触发时机 | CC Switch 具体改写/覆盖的字段范围 | 明确保留（不触碰）的字段与范围 | 对 NBCL 的共存约束结论 |
| :--- | :--- | :--- | :--- | :--- |
| `~/.claude/settings.json`（或覆盖目录） | 切换 `Provider`、进出路由/聚合模式、退出/启动 CC Switch | **1. 顶层关键字段（`CLAUDE_FLOOR_TOP`，清空重写）**：`apiKeyHelper`, `apiBaseUrl`, `primaryModel`, `smallFastModel`, `apiKey`, `model`, `fallbackModel`, `modelOverrides`, `modelPicker`, `advisorModel`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`<br>**2. `env` 关键字段（`claude_floor_env`，清空重写）**：全部 `ANTHROPIC_*`、`AWS_*`、`VERTEX_REGION_*` 前缀键；`CLAUDE_CODE_USE_{BEDROCK,VERTEX,FOUNDRY,GATEWAY,MANTLE,ANTHROPIC_AWS,ANTHROPIC_GOOGLE_CLOUD}`；`CLAUDE_CODE_SKIP_*_AUTH`；`CLAUDE_CODE_SUBAGENT_MODEL`、`CLOUD_ML_REGION`、`GOOGLE_APPLICATION_CREDENTIALS`、`CLAUDE_CODE_OAUTH_{TOKEN,REFRESH_TOKEN,SCOPES}`、`CLAUDE_CODE_API_KEY_HELPER_TTL_MS`<br>**3. `env` 独有字段（`CLAUDE_EXCLUSIVE_ENV`，按值比对清理）**：`CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`、`CLAUDE_CODE_DISABLE_ARTIFACT`、`ENABLE_TOOL_SEARCH`、`CLAUDE_CODE_DISABLE_THINKING`、`DISABLE_INTERLEAVED_THINKING`、`CLAUDE_CODE_ALWAYS_ENABLE_EFFORT`、`CLAUDE_CODE_EXTRA_BODY`、`CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING`、`CLAUDE_CODE_SUBAGENT_MODEL_FORCE`、`CLAUDE_CODE_AUTO_MODE_SERVER`、`CLAUDE_CODE_MAX_CONTEXT_TOKENS`、`CLAUDE_CODE_AUTO_COMPACT_WINDOW`、`CLAUDE_CODE_MAX_OUTPUT_TOKENS`、`CLAUDE_CODE_DISABLE_1M_CONTEXT`、`CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT`、`CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY` | **顶层永久保留**：**`hooks`**、`permissions`、`enabledPlugins`、`statusLine` 及其他未知自定义顶层键（源码测试 `claude_floor_leaves_feature_switches_alone` 显式断言）<br>**`env` 永久保留**：非上述集合的功能/超时开关，如 `API_TIMEOUT_MS`、`DISABLE_TELEMETRY`、`CLAUDE_CODE_USE_POWERSHELL_TOOL`、`CLAUDE_CODE_USE_NATIVE_FILE_SEARCH`、`CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT`、`CLAUDE_CODE_GATEWAY_HINT_HEADERS` 等 | **安全挂载点**：NBCL 可安全向 `settings.json#hooks` 增量注册原生生命周期钩子，也可在 `env` 中设置非冲突运行开关；**严禁**写 `ANTHROPIC_*` 或 `CLAUDE_EXCLUSIVE_ENV` 内的窗口变量（会被切换冲掉或触发墓碑置空） |
| `~/.claude/CLAUDE.md` | **仅当**用户在「提示词」页启用/编辑/停用预设，或切换含 Prompt 槽位的「项目（Profile）」时（**切换 Provider 时不碰**） | 互斥启用单条预设时**整文件原子覆盖**；停用最后一条启用项时**将文件清空为 `""`**（首次覆盖未收录内容前会自动备份为一条 `原始提示词` 记录） | 若用户从未在 CC Switch 启用任何 Claude Prompt 预设，文件保持不动 | **高危冲突区**：NBCL **严禁**将 `Behavior Rule` 写入 `~/.claude/CLAUDE.md`，否则用户切换一次 Prompt 预设或 Profile 即全量丢失 |
| `~/.claude/rules/*.md` 及项目级 `.claude/**` | **从不读写** | 无（仓库全量源码检索确认无任何 `.claude/rules` 或工作区级 `.claude/settings*.json` 写入逻辑） | **100% 全部保留** | **黄金隔离区**：NBCL 静态全局/项目级规则可独占 `~/.claude/rules/nbcl-*.md` 或 `.claude/rules/nbcl-*.md` |
| `~/.claude.json` | 在「MCP」面板切换 Claude 开关，或开启「跳过初次安装确认」时（**切换 Provider 时不碰**） | 改写顶层 `mcpServers`（保留未导入 CC Switch 的手动条目，同名条目以 CC Switch 数据库为准；Windows 下自动将 stdio `npx`/`node`/`pnpm` 包装为 `cmd /c`）；按开关增删 `hasCompletedOnboarding` | `~/.claude.json` 中除受管同名 `mcpServers` 与 `hasCompletedOnboarding` 以外的全部历史状态与项目级 MCP | 若 NBCL 未来提供可选 MCP 工具，使用独立命名前缀（如 `nbcl-*`）且不导入 CC Switch 即可并存 |
| `~/.claude/config.json` | 开启/关闭「Claude 插件联动」（给 VS Code 扩展识读） | 仅增量写入或移除 `"primaryApiKey": "any"` | 同文件内 `"theme"` 等其余所有键值 | 零冲突 |
| `~/.claude/skills/<dir>/` | 在「Skills」面板安装/启用/更新/卸载技能时 | 管理由 CC Switch 安装的同名技能子目录（软链接、Windows junction 或复制自 `~/.cc-switch/skills/` 或 `~/.agents/skills/`） | 未归属 CC Switch 管理的独立本地技能目录（除非用户主动点击导入并随后卸载） | NBCL 若分发配套 Skill，使用独立 `nbcl-*` 目录名即可和平共处 |

> **源码级关键细节——Claude Code 热卸载“两阶段墓碑（Tombstone）”机制**：
> [`src-tauri/src/live/project/claude.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/project/claude.rs)（第 116–246 行）注释揭示：运行中的 Claude Code 监听 `settings.json` 热重载时，执行的是 `Object.assign(process.env, env)`——新增或改值的键立即生效，但**直接从 JSON 删除的键仍会残留在运行中进程的 `process.env` 里**。为此，CC Switch 切换供应商时，会先把上一家有、目标家没有的 `CLAUDE_HOT_UNSET_ENV` / `CLAUDE_HOT_UNSET_EXCLUSIVE_ENV` 键写成空字符串 `""` 迫使在线会话立即清除旧值，数秒后再执行 `tombstone_sweep` 将仍为 `""` 的键彻底移除。这意味着 NBCL 的 Hook 在读取 `settings.json` 或 `process.env` 时，**必须将空字符串 `""` 视为“未设置（unset）”**。

---

### 1.3 Codex CLI 配置文件读写矩阵

来源：[`src-tauri/src/live/floor.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/floor.rs)（第 120–163 行）、[`src-tauri/src/live/project/codex.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/project/codex.rs)、[`src-tauri/src/codex_config.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/codex_config.rs)、[`src-tauri/src/mcp/codex.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/mcp/codex.rs)、[Codex 官方登录保留指南](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/guides/codex-official-auth-preservation-guide-zh.md)（核验日期：2026-12-05）：

| 本地文件路径 | 触发时机 | CC Switch 具体改写/覆盖的字段范围 | 明确保留（不触碰）的字段与范围 | 对 NBCL 的共存约束结论 |
| :--- | :--- | :--- | :--- | :--- |
| `~/.codex/config.toml` | 切换 `Provider`、进出路由/聚合模式、MCP 同步 | **1. 顶层关键字段（`CODEX_FLOOR_TOP`，清空重写）**：`model_provider`, `openai_base_url`, `model`, `review_model`, `model_reasoning_effort`, `plan_mode_reasoning_effort`, `disable_response_storage`, `model_catalog_json`, `experimental_bearer_token`, `base_url`, `wire_api`<br>**2. 嵌套模型字段（`CODEX_FLOOR_NESTED`，仅改这 4 个键）**：`agents.default_subagent_model`, `agents.default_subagent_reasoning_effort`, `memories.extract_model`, `memories.consolidation_model`<br>**3. 供应商路由表**：固定改写 `[model_providers.custom]`（含 `name`, `base_url`, `wire_api`, `experimental_bearer_token`, `requires_openai_auth`；切回官方直连时改为休眠占位表以防按 provider id 分桶的历史会话无法恢复），并清理旧版遗留的保留名表（`openai`/`ollama`/`lmstudio`）<br>**4. 顶层独有字段（`CODEX_EXCLUSIVE_TOP`，按值比对清理）**：`web_search`, `model_context_window`, `model_auto_compact_token_limit`, `model_supports_reasoning_summaries`, `model_verbosity`<br>**5. MCP 同步时**：按开关增删 `[mcp_servers.<id>]` | **原位逐字节保留**：`[projects.*]`、`[features]`、`[desktop]`、`[permissions]` / `approval_policy` / `sandbox_mode`、`notify`、用户自建的非冲突 `[model_providers.<other>]` 表、`[agents]` 与 `[memories]` 表内的其他字段、未导入 CC Switch 的 `[mcp_servers.*]`，以及所有未改动行的空白与行尾注释 | **禁止争抢单值槽位**：NBCL **不可**改写 `model_provider`、`[model_providers.custom]` 或单值指针 `model_catalog_json`；若需通过 Gateway 串联，应使用 CLI `-c` 参数单次覆盖或在 CC Switch 内配置端点 |
| `~/.codex/auth.json` | 切换官方 / 第三方 `Provider`、授权中心切换托管 OAuth 账号 | **绝不写入第三方 API Key**（第三方 Key 一律写进 `config.toml` 的 `[model_providers.custom].experimental_bearer_token`）。路由/聚合模式下始终保留官方 `auth.json`；直连切往第三方时默认将官方凭据暂存至 `~/.cc-switch/codex-login-stash.json` 并删除 `auth.json`（切回官方自动还原），开启「非接管切换时保留官方登录」时则直连也原样保留 | 官方 ChatGPT OAuth 刷新令牌与 workspace 身份 | NBCL 完全不读不写 `auth.json` |
| `~/.codex/cc-switch-model-catalog.json` | 切换到配置了模型列表的供应商或开启聚合模式时 | 全量生成并原子覆写该 JSON 目录文件（含各模型 `slug`、`base_instructions`、`input_modalities`、`apply_patch_tool_type`、`auto_review_model_override` 等），并在 `config.toml` 写入 `model_catalog_json` 指向它 | 用户自己命名的外部目录文件本身不会被删，但 `config.toml` 顶层的 `model_catalog_json` 指针会在切换时被替换 | NBCL 切勿覆写 `cc-switch-model-catalog.json` 或争抢 `model_catalog_json` 顶层指针 |
| `~/.codex/AGENTS.md` | 启用/编辑/停用 Codex Prompt 预设或切换 Codex Profile 时 | 与 `~/.claude/CLAUDE.md` 相同：**整文件覆盖或置空**（切换 `Provider` 时不碰） | 未在 CC Switch 启用 Codex Prompt 预设时不动 | **高危冲突区**：NBCL 严禁直接改写全局 `~/.codex/AGENTS.md` |
| `~/.codex/hooks.json` 及项目级 `.codex/**` / `AGENTS.md` | **从不读写** | 无 | **100% 全部保留** | **安全挂载点**：NBCL 可安全使用 Codex Hooks 配置与项目级/CLI 级指令注入通道 |

---

### 1.4 共存式（累加式）宿主：OpenCode 与 DeepSeek Harness（DSH）

除 Claude Code 与 Codex CLI 两大切换式宿主外，CC Switch 对 OpenCode 与 NBCL 远期目标宿主 DeepSeek Harness（`dsh`）采用**“共存式（多供应商并列写入原生配置、不走 CC Switch 本地路由）”**模式（来源：[`src-tauri/src/opencode_config.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/opencode_config.rs)、[`docs/deepseek-harness-integration-zh.md`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/deepseek-harness-integration-zh.md)，核验日期：2026-12-05）：

- **OpenCode（`~/.config/opencode/opencode.jsonc` 或 `opencode.json`）**：通过 `JsoncDocument` 保留 JSONC 注释与格式，按供应商 ID 在 `provider.<id>`（V1）或 `providers.<id>`（V2 原生 Schema）下增删独立条目；设置默认模型时仅改顶层 `"model"`（`"small_model"`、`"theme"` 与其他供应商条目不动）；但 `~/.config/opencode/AGENTS.md` 同样受 Prompts 面板整文件接管。
- **DeepSeek Harness（`$DSH_HOME` / `~/.dsh`）**：遵循 DSH 原生 `<file>.lock`（含崩溃死锁 PID 回收），向 `profiles/{web,desktop[,headless,acp]}/cordis.patch.yml` 的 `llm-pi-ai.config.providers` 增量增删节点（拒绝覆盖同名异构节点及存在冲突的 home 级 `$DSH_HOME/cordis.patch.yml`），API Key 独立存入 `.credentials.yaml` 的 `refs` 并通过 `apiKeyEnv` 引用，但 `$DSH_HOME/AGENTS.md` 同样受 Prompts 面板接管。

---

## 2. CC Switch v4.0.48 现有内置能力盘点与边界划分

为避免 NBCL 重复建设基础设施，同时精准锁定 NBCL 不可替代的核心价值，下表基于源码逐模块盘点 CC Switch v4.0.48 **“已经做了什么”**与**“明确没做什么”**（来源：[`src-tauri/src/proxy/mod.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/mod.rs)、[`src-tauri/src/proxy/server.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/server.rs)、[`src-tauri/src/mode/stack.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/mode/stack.rs)、[`src-tauri/src/model_capabilities.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/model_capabilities.rs)，核验日期：2026-12-05）：

### 2.1 CC Switch 已经内置的能力（NBCL 应直接协同复用）

1. **多宿主供应商预设、凭据托管与授权中心**：
   - 内置 90+ 供应商预设（756 个图标/套餐变体），支持 OAuth 授权中心管理多账号订阅（Claude Official 快照隔离、ChatGPT/Codex OAuth、GitHub Copilot、xAI、Kimi Code、DeepSeek 账号、Antigravity、Qoder 等），查询实时额度剩余百分比、重置倒计时与账户余额。
2. **本地 HTTP 路由网关（`127.0.0.1:15721`）与三种连接模式**：
   - 支持 **直连（Direct）**、**路由（Routing）**、**聚合（Aggregation / Stack）** 三种模式（聚合模式当前支持 Claude Code、Codex、Claude Desktop 与 Antigravity）。
   - 进入路由/聚合后，自动将 Claude Code 的 `ANTHROPIC_BASE_URL` 指向 `http://127.0.0.1:15721`（仅写 `ANTHROPIC_AUTH_TOKEN = "PROXY_MANAGED"`，刻意不写 `ANTHROPIC_API_KEY` 以防触发 Claude Code 交互式自定义 Key 弹窗确认），将 Codex 的 `[model_providers.custom].base_url` 指向 `http://127.0.0.1:15721/v1`（`experimental_bearer_token = "PROXY_MANAGED"`）。退出 CC Switch 时自动执行 `detach` 写回直连供应商，下次启动自动 `attach` 重连。
   - **原始请求头大小写保真**：[`proxy/server.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/server.rs)（第 178–219 行）通过 TCP `stream.peek` 捕获 CLI 发出的原始 HTTP Header 大小写并经自定义 Hyper 客户端原样发往上游，规避严格校验请求头指纹的中转网关拦截。
   - **聚合模式前缀分发（[`mode/stack.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/mode/stack.rs)）**：为聚合成员分配永久不回收的短 slug `key`（持久化在 `live-state.json` 的 `stack.keys`），将多家供应商模型合并发布到宿主 `/model` 选择器——Claude Code 模型 ID 形如 `ccs-claude-<key>--<model>[1m]`（同时满足宿主 `GET /v1/models` 要求含 `claude` 子串且不以 `claude-` 开头从而使自定义窗口生效的规则），Codex 模型 ID 形如 `ccs-<key>/<model>`。
3. **跨协议双向流式转换（Envelope & Wire Protocol Translation）**：
   - **Claude 侧（发出 Anthropic Messages）**：支持透传 Anthropic Messages，或双向流式转换为 **OpenAI Chat Completions**、**OpenAI Responses API**、**Gemini Native `generateContent`**（[`proxy/providers/transform.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/providers/transform.rs) 自动剥离首行动态 `x-anthropic-billing-header` 保护前缀缓存，并将 `output_config.effort` / `thinking.budget_tokens` 钳制映射为目标模型支持的 `reasoning_effort`）。
   - **Codex 侧（发出 OpenAI Responses）**：支持透传原生 Responses，或双向流式转换为 **OpenAI Chat Completions**（[`transform_codex_chat.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/providers/transform_codex_chat.rs) 自动将 freeform `custom` 工具如 `apply_patch` 及 `tool_search` 包装成 64 字符内合法 `function` 工具，并在内存维护 `CodexChatHistoryStore`）及 **Anthropic Messages**（[`transform_codex_anthropic.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/providers/transform_codex_anthropic.rs)）。
4. **自动故障转移、熔断器与四大协议反应式整流器（Rectifiers）**：
   - **高可用队列（[`proxy/circuit_breaker.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/circuit_breaker.rs)）**：按应用独立的故障转移队列、三态熔断器、流式首字节与流式静默超时控制。
   - **Thinking 签名整流器（[`thinking_rectifier.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/thinking_rectifier.rs)）**：捕获上游因跨渠道/跨模型引发的 `Invalid signature in thinking block`、`must start with a thinking block` 等 7 类报错，自动剥离历史 `thinking`/`redacted_thinking` 块与残留 `signature`（必要时删顶层 `enabled` `thinking`）并单次重试。
   - **Thinking Budget & Disabled 整流器（[`thinking_budget_rectifier.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/thinking_budget_rectifier.rs)）**：自动修复 `budget_tokens >= 1024` 报错，并在常开思考模型（如 `MiniMax-M3.1-Flash`）拒绝 `thinking.type="disabled"` 时剥离 `thinking` 字段重试；此外 v4.0.48 新增对拒收 `temperature`/`top_p` 的 Responses 网关自动剥离参数重试。
   - **Responses 密文整流器（[`opaque_state_rectifier.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/opaque_state_rectifier.rs)）**：在 Codex 跨供应商切换导致上游报 `invalid_encrypted_content`、非 OpenAI 格式条目 ID 或不可识别压缩块时，自动剥离异源推理条目、替换加密片段为文本占位并重发。
   - **多模态纯文本降级与网关字段清洗**：[`model_capabilities.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/model_capabilities.rs) + `media_sanitizer.rs` 对确认纯文本模型（`deepseek-chat`、`deepseek-reasoner`、`glm-5.2`/`5.3`、`minimax-m2.7`、`qwen3-coder-*` 等）或图片报错上游自动将图片替换为 `[Unsupported Image]`；[`body_filter.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/body_filter.rs) 递归清理网关私有 `_` 前缀字段，同时精准豁免 JSON Schema 属性表（`properties`/`$defs`）与工具入参（`tool_use.input`/`arguments`）。
5. **基础 Codex 模型目录模板与资产同步**：
   - 对 DeepSeek 官方原生 Responses 自动套用内置 `codex_deepseek_catalog_template.json`（含官方 GPT-5 harness `base_instructions` 与 freeform `apply_patch`），对不支持 Codex 托管 `web_search` 的厂商/模型自动写 `web_search = "disabled"`；并提供跨工具 MCP 面板、Skills 同步、单文件 Prompts 库、会话阅读器与用量统计。

---

### 2.2 CC Switch 明确未覆盖的能力空白（NBCL 的核心职责边界）

| 能力维度 | CC Switch v4.0.48 现状与上限 | NBCL 的核心补位价值 |
| :--- | :--- | :--- |
| **系统指令与行为规范（Prompting & Behavior）** | 仅提供按工具互斥启用的**单文件静态全局文本预设**（覆写 `~/.claude/CLAUDE.md` / `~/.codex/AGENTS.md`）。**完全不感知当前模型与任务**——即使在聚合模式下从 Opus/GPT 切到 DeepSeek/GLM/Qwen，指令也毫无变化；无分层组合、无 Token 预算控制、无 `Prompt Manifest` 可观测溯源 | 构建声明式 **`Host Profile` × `Model Profile` × `Task Profile`** 三维组合引擎，在严格 Token 预算内按当前激活的具体外部模型能力短板，精准组装最小必要的 **`Behavior Rule` / `Prompt Addendum`** |
| **宿主原生生命周期钩子（Lifecycle Hooks）** | **完全未使用** Claude Code（34 个 Hook 事件）或 Codex CLI 的 Hooks 机制 | 通过 **`Host Config Adapter`** 无侵入挂载 `SessionStart`、`PostModelSwitch`、`UserPromptSubmit`、`PreToolUse`、`PostToolUseFailure`、`Stop` 等钩子，实现会话内换模即时重配指令、危险/低质操作前置拦截与完成度门禁 |
| **Agent 工程行为缺陷补偿** | 仅解决 HTTP/SSE 能不能连通、签名报错能不能重试，**完全不管模型回答的工程质量与宿主契约遵循度**（如未读先改、盲猜路径、修改后跳过验证直接结束、误用 Bash 代替专用工具、子代理滥发或格式跑偏） | 针对各外部模型在具体 `Host` 下实测暴露的高频失范模式，提供带前置条件与证据绑定的显式 **`Behavior Rule`** 及运行时 Hook 纠偏反馈 |
| **工具调用参数修复与预校验（Tool Call Repair）** | 在同协议透传路径（如 Anthropic 兼容中转站、原生 Responses 端点）上**不做任何 `tool_use.input` / `function_call.arguments` 语法修复或 Schema 类型归一化**；一旦外部模型输出尾随逗号、字符串化数字或截断 JSON，宿主在触发 Hook 前直接抛 `tool_use_error` | 在可选 **`Gateway Integration`**（`Canonical IR` 层）对模型流式/非流式工具调用参数执行确定性轻量修复与 Schema 对齐，消除因小语法瑕疵导致的工具轮次浪费 |
| **细粒度 `Capability Registry` 与基线评测（Evaluation）** | 仅有约 20 个硬编码纯文本模型名与 `web_search` 域名黑名单，以及简单的连通性/流式首字测速（Stream Check）；**无结构化能力证据库，无任务级回归评测** | 维护按精确 **`Provider × Model ID × Endpoint`** 索引的 **`Capability Registry`**（记录 `supported`/`partial`/`unsupported`/`unknown` 及探测证据），并配套可复现 **Evaluation Harness** 量化每条规则的兼容性收益与 Token 开销 |

---

## 3. NBCL 与 CC Switch 无冲突协同架构设计

### 3.1 零密钥接触（Zero-Secret）的实时模型与供应商状态识别机制

在 `Native Integration` 模式下，NBCL 需要在**严禁读取任何 API Key 或 OAuth 令牌**的前提下，准确获知当前请求究竟发往哪个 `Provider`、哪个 `Endpoint`、哪款真实上游模型。基于 CC Switch 源码结构，NBCL 可按以下**四级无密钥只读识别链**安全解析：

1. **第一优先级：解析 `Host` 原生 Hook `stdin` 载荷中的 `model` 字段（零外部依赖）**
   - Claude Code 在 `SessionStart`、`PostModelSwitch`、`UserPromptSubmit`、`PreToolUse` 等事件的 `stdin` JSON 中直接携带当前生效的 `model` 字符串：
     - **聚合（Stack）模式精确解码**：根据 [`src-tauri/src/mode/stack.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/mode/stack.rs)（第 33–40、160–210 行），若用户在聚合模式下选择了非默认成员模型，Claude Code 传入的 `model` 必为 `ccs-claude-<provider_key>--<upstream_model>`（末尾可能带 `[1m]`），Codex 必为 `ccs-<provider_key>/<upstream_model>`。**NBCL 仅凭一次纯字符串前缀解析，即可同时提取供应商标识 `<provider_key>` 与真实上游模型 ID `<upstream_model>`，无需读取任何磁盘文件！**
     - **直连模式直接命中**：若 `model` 为具体的第三方模型 ID（如 `deepseek-chat`、`glm-5.2`、`qwen3-coder-plus`），直接匹配 `Capability Registry`。
2. **第二优先级：查询 CC Switch 本地路由无鉴权只读状态端点 `GET http://127.0.0.1:15721/status`**
   - 当宿主处于**路由模式**（或聚合模式命中默认供应商）时，CC Switch 写给 Claude Code 客户端的档位模型名是固定代际别名（如 `claude-sonnet-5`、`claude-opus-5`、`claude-haiku-5-5`，见 [`live/project/claude.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/project/claude.rs) 第 338–341 行），单看别名无法得知真实上游。
   - 源码核验 [`src-tauri/src/proxy/server.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/server.rs)（第 316–317 行）与 [`src-tauri/src/proxy/types.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/types.rs)（第 25–66 行）确认：CC Switch 本地路由公开了 `GET /health` 与 **`GET /status`**，返回 `ProxyStatus` JSON——包含 `running`、`port` 及每个应用的 `active_targets: [{ app_type, provider_name, provider_id }]`，**响应体完全不含任何 API Key 或敏感凭据**（注：若用户在设置中更改了默认端口 `15721`，可从宿主环境中的本地回环 URL 端口动态提取）。
3. **第三优先级：读取宿主配置中的非敏感描述元数据字段（白名单字段投影）**
   - 在路由模式下，[`live/project/claude.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/project/claude.rs)（第 508–520、598–612 行）会将路由供应商名称与真实上游模型名明文写入 `settings.json` 的 `env.ANTHROPIC_DEFAULT_{SONNET,OPUS,HAIKU,FABLE}_MODEL_DESCRIPTION`，格式固定为 **`"<供应商名> · <上游模型名>"`**（或带 `· 1M`）。NBCL 的 `Host Config Adapter` 若需离线识别，只需采用**严格白名单键提取**（仅反序列化 `ANTHROPIC_BASE_URL` 的域名/端口、`ANTHROPIC_MODEL`、`ANTHROPIC_DEFAULT_*_MODEL` 及其 `*_DESCRIPTION`，显式忽略 `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`AWS_*` 等一切凭据字段）。
4. **第四优先级：只读读取 `~/.cc-switch/live-state.json`（确认无凭据）**
   - 源码核验 [`src-tauri/src/mode/state.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/mode/state.rs)（第 29–200 行）确认：`~/.cc-switch/live-state.json` **完全不存储任何 API Key 或登录令牌**，仅包含各应用的 `mode`（`"direct"` | `"proxy"`）、`attached`、`proxy_route`（供应商 ID）、`stack.enabled`、`stack.members` 与 `stack.keys`（聚合前缀 `key` 到 `provider_id` 的映射表）。
   - **安全红线警示**：NBCL **严禁读取** `~/.cc-switch/cc-switch.db`（`providers.settings_config` 含明文 API Key）、`~/.cc-switch/*_auth.json`、`~/.cc-switch/codex-login-stash.json` 与 `~/.codex/auth.json`；对于 `~/.cc-switch/settings.json`，虽然不含模型 API Key，但可能包含用户配置的 `webdavSync.password` 或 `s3Sync.secretAccessKey`（[`src-tauri/src/settings.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/settings.rs) 第 168–276 行），若非必要应避免读取，确需读取 `*ConfigDir` 覆盖路径时必须使用只含目标非敏感字段的窄 Schema 反序列化且绝不记入日志或评测产物。

---

### 3.2 协同接入方案全维度对比

围绕 NBCL 的 `Native Integration` 与 `Gateway Integration` 双模式定位，将四种候选协同技术路径对比如下：

| 维度 | 方案 B（推荐默认底座）：`Native Integration` 正交平面挂载 | 方案 A1（推荐深度网关姿势 1）：CLI 会话级临时覆盖前置串联 | 方案 A2（推荐深度网关姿势 2）：注册为 CC Switch 无状态透传卡片 | 反模式 X（严禁采用）：直接改写宿主持久配置文件中的 Base URL |
| :--- | :--- | :--- | :--- | :--- |
| **核心拓扑** | `Host`（加载 NBCL Hooks + `rules/nbcl-*.md`）→ CC Switch 直连或 `:15721` 路由/聚合 → `Provider` | `nbcl run claude/codex` 通过 `--settings` / `-c` 临时指向 `NBCL Gateway` → 转发至 CC Switch `:15721` 或原直连 `Endpoint` → `Provider` | 在 CC Switch 中添加指向 `http://127.0.0.1:<nbcl_port>/<route>` 的供应商卡片（Key 仍填在 CC Switch 内）→ `NBCL Gateway` 原样透传鉴权头 → `Provider` | NBCL 直接改写 `~/.claude/settings.json#env.ANTHROPIC_BASE_URL` 或 `~/.codex/config.toml#[model_providers.custom].base_url` |
| **CC Switch 切换存活率** | **100% 永久存活**（`hooks` 与 `rules/` 均不在 `floor.rs` 清理范围内，用户任意切换 Provider、Prompt、Profile 均不丢失） | **100% 无持久文件冲突**（不改磁盘宿主路由字段；单次会话内生效，退出即净） | **100% 原生融合**（本身就是 CC Switch 管理的合法卡片，可自由参与 CC Switch 托盘切换、**聚合模式（Stack）**与**故障转移队列**） | **0%（一触即溃）**：用户在 CC Switch 点一次切换、进出路由或退出重启 CC Switch，地址立即被 `floor.rs` 清空覆写 |
| **API Key 零接触安全性** | **极高**（NBCL 全程不经手请求头，零凭据接触） | **高**（仅在内存无状态透传 `Authorization` / `x-api-key` 请求头至原定下一跳，NBCL 不落盘存储任何 Key） | **高**（真实 API Key 仍加密/私有保存在 CC Switch 内，或由 `:15721` 转发时注入，NBCL 无状态透传鉴权头） | **差**（需备份并代管原配置中的真实 API Key，极易造成凭据残留或泄露） |
| **对 CC Switch 聚合/路由能力的复用** | **完全复用**（天然支持会话中途 `/model` 切换 `ccs-*` 模型并由 `PostModelSwitch` Hook 实时切换 `Prompt Addendum`） | **完全复用**（当下一跳为 `127.0.0.1:15721` 时，NBCL 先修工具/注入指令，CC Switch 再做 `ccs-*` 分发、协议转换与熔断故障转移） | **高度复用**（可作为聚合成员或路由节点，但若需跨协议转换需决定由 NBCL 还是 CC Switch 执行） | **破坏**（覆盖 `:15721` 后会导致 CC Switch 本地路由探针与聚合模式失效） |
| **可解决的兼容问题深度** | 分层 `Behavior Rule` 注入、会话内换模动态适配、工具调用前后置语义校验（`PreToolUse`/`PostToolUse`）、完成度门禁（`Stop`） | **全能力覆盖**：除方案 B 全部能力外，还可修复先于 Hook 报错的畸形工具 JSON、精密裁剪未知模型实验字段、注入 SSE 保活心跳、录制 `Canonical IR` 评测轨迹 | **全能力覆盖**：同 A1，且对 GUI / IDE 插件（如 VS Code Claude Code 扩展、Codex 桌面版）无需通过 `nbcl run` 命令行启动即可生效 | 不适用（架构不可行） |

---

### 3.3 对 NBCL 架构落地的具体工程规范建议

综合上述一手事实，建议 NBCL 在与 CC Switch 协同的工程实现中确立以下 5 条硬性设计准则：

1. **确立「正交分层所有权契约（Orthogonal Ownership Contract）」**：
   - **连接、凭据、多账号 OAuth、费用统计、基础跨协议转换与故障转移**完全交由 CC Switch（用户的 `Config Switcher`）主理，NBCL 绝不另建一套冗余的 API Key 密码箱或供应商切换面板；
   - **`Host Config Adapter` 写入白名单**：
     - 在 Claude Code 上，仅允许增量维护 `~/.claude/settings.json` 顶层 `"hooks"` 下带有明确 NBCL 标识的命令条目、以及独占命名空间的 `~/.claude/rules/nbcl-*.md`（或项目级 `.claude/rules/nbcl-*.md`）；**严禁**写入 `~/.claude/CLAUDE.md`、严禁修改 `CLAUDE_FLOOR_TOP` / `claude_floor_env` / `CLAUDE_EXCLUSIVE_ENV`。
     - 在 Codex CLI 上，仅使用 Codex Hooks 配置（`~/.codex/hooks.json`）、独立命名的 `~/.agents/skills/nbcl-*` 或进程启动时的 `-c` 覆盖参数；**严禁**写入 `~/.codex/AGENTS.md`、严禁争抢 `config.toml` 的 `model_provider`、`[model_providers.custom]` 或 `model_catalog_json`。
2. **原生适配 CC Switch 聚合模式（`ccs-*` 模型 ID 解码器 + `PostModelSwitch` 联动）**：
   - 在 NBCL Core 的模型解析器中内置 CC Switch Stack 前缀解码规则：将 `ccs-claude-<key>--<upstream_model>[1m]` 与 `ccs-<key>/<upstream_model>` 自动剥离还原为标准 `<upstream_model>`（及可选渠道 `<key>`）再去检索 `Capability Registry`；
   - 在 Claude Code 中同时绑定 `SessionStart` 与 **`PostModelSwitch`** Hook，使得用户在同一个终端会话内通过 `/model` 从 Claude/GPT 切到 `ccs-claude-deepseek--deepseek-chat` 的瞬间，NBCL 自动下发针对 DeepSeek 的增量 `Prompt Addendum`。
3. **`Gateway Integration` 采用「双入口无状态透传代理」设计**：
   - NBCL 本地 Gateway 默认绑定独立高位回环端口（避开 CC Switch 默认端口 `15721`），**本身不持久化任何上游 API Key**（原样转发请求头中的 `Authorization` / `x-api-key`）；
   - CLI 场景提供 `nbcl claude` / `nbcl codex` 轻量启动器：自动读取当前宿主配置原本指向的下一跳地址（若用户开启了 CC Switch 路由即为 `http://127.0.0.1:15721`，否则为直连上游），再通过 `claude --settings '{"env":{"ANTHROPIC_BASE_URL":"http://127.0.0.1:<nbcl_port>"}}'`（利用 `--settings` 高于用户级 `settings.json` 的优先级，且不落盘污染 `settings.json`！）将 NBCL Gateway 无缝串联在 Host 与 CC Switch 之间；
   - IDE 扩展 / 桌面端场景支持导出 `ccswitch://v1/import?resource=provider...` 深度链接（参考 [5.3 深度链接协议](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/5-faq/5.3-deeplink.md)），让用户一键在 CC Switch 内生成指向 NBCL Gateway 的供应商卡片。
4. **网关私有字段命名避让**：
   - 鉴于 CC Switch 的 [`proxy/body_filter.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/body_filter.rs) 在转发请求体时会递归删除所有非工具参数位置以 `_` 开头的 JSON 字段（如 `_meta`、`_debug`），当 NBCL Gateway 位于 CC Switch `:15721` 上游或下游串联时，任何跨跳诊断追踪标记应使用自定义 HTTP Header（如 `x-nbcl-*`，但转发至真实外部 Provider 前由出口网关剥离），不要依赖请求体内的 `_` 前缀私有字段。
5. **兼容 Claude Code 热卸载空串墓碑**：
   - NBCL 所有配置与环境变量读取器在解析字符串配置时，统一执行 `.trim()` 并将空字符串 `""` 视为 `undefined` / 未配置，避免在 CC Switch 执行 `with_tombstones` 热切换的数秒窗口内误将 `""` 当作有效 URL 或模型名。

---

## 4. 一手参考来源清单（Primary Sources）

以下来源均核验于 **2026-12-05**，对应 [`farion1231/cc-switch`](https://github.com/farion1231/cc-switch) `v4.0.48`（提交 SHA：`519440492cfaafa1374a326f901f8f7887a191aa`）：

1. **项目概览与版本演进**：
   - [CC Switch 中文主页 (`README_ZH.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/README_ZH.md)
   - [CC Switch v4.0.0 发行说明 (`docs/release-notes/v4.0.0-zh.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/release-notes/v4.0.0-zh.md)（架构重写说明：由整份快照覆盖改为关键字段局部替换、聚合模式推出）
   - [CC Switch v4.0.48 发行说明 (`docs/release-notes/v4.0.48-zh.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/release-notes/v4.0.48-zh.md)
2. **官方用户手册与专项指南**：
   - [5.1 配置文件说明 (`docs/user-manual/zh/5-faq/5.1-config-files.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/5-faq/5.1-config-files.md)
   - [2.2 切换供应商 (`docs/user-manual/zh/2-providers/2.2-switch.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/2-providers/2.2-switch.md)
   - [3.1 MCP 服务器管理 (`docs/user-manual/zh/3-extensions/3.1-mcp.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/3-extensions/3.1-mcp.md)
   - [3.2 Prompts 提示词管理 (`docs/user-manual/zh/3-extensions/3.2-prompts.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/3-extensions/3.2-prompts.md)
   - [3.3 Skills 技能管理 (`docs/user-manual/zh/3-extensions/3.3-skills.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/3-extensions/3.3-skills.md)
   - [4.1 本地路由服务 (`docs/user-manual/zh/4-proxy/4.1-service.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/4-proxy/4.1-service.md)
   - [4.2 应用路由 (`docs/user-manual/zh/4-proxy/4.2-routing.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/4-proxy/4.2-routing.md)
   - [4.3 故障转移 (`docs/user-manual/zh/4-proxy/4.3-failover.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/4-proxy/4.3-failover.md)
   - [4.6 聚合模式 (`docs/user-manual/zh/4-proxy/4.6-aggregation.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/user-manual/zh/4-proxy/4.6-aggregation.md)
   - [Codex Chat 路由攻略与 DeepSeek 迁移说明 (`docs/guides/codex-deepseek-routing-guide-zh.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/guides/codex-deepseek-routing-guide-zh.md)
   - [保留 Codex 官方登录配置攻略 (`docs/guides/codex-official-auth-preservation-guide-zh.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/guides/codex-official-auth-preservation-guide-zh.md)
   - [DeepSeek Harness 接入规范 (`docs/deepseek-harness-integration-zh.md`)](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/docs/deepseek-harness-integration-zh.md)
3. **核心 Rust 源码实现核验**：
   - 字段所有权边界定义：[`src-tauri/src/live/floor.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/floor.rs)、[`src-tauri/src/live/residue.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/residue.rs)、[`src-tauri/src/live/engine.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/engine.rs)
   - 宿主配置投影器：[`src-tauri/src/live/project/claude.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/project/claude.rs)、[`src-tauri/src/live/project/codex.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/live/project/codex.rs)、[`src-tauri/src/codex_config.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/codex_config.rs)、[`src-tauri/src/opencode_config.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/opencode_config.rs)
   - 模式控制器、设备状态与聚合前缀编码：[`src-tauri/src/mode/state.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/mode/state.rs)、[`src-tauri/src/mode/controller.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/mode/controller.rs)、[`src-tauri/src/mode/stack.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/mode/stack.rs)、[`src-tauri/src/settings.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/settings.rs)
   - 提示词、MCP、插件与项目快照同步：[`src-tauri/src/prompt_files.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/prompt_files.rs)、[`src-tauri/src/services/prompt.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/services/prompt.rs)、[`src-tauri/src/claude_mcp.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/claude_mcp.rs)、[`src-tauri/src/mcp/codex.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/mcp/codex.rs)、[`src-tauri/src/claude_plugin.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/claude_plugin.rs)、[`src-tauri/src/services/profile.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/services/profile.rs)
   - 本地路由服务器、跨协议转换与整流器：[`src-tauri/src/proxy/server.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/server.rs)、[`src-tauri/src/proxy/handlers.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/handlers.rs)、[`src-tauri/src/proxy/types.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/types.rs)、[`src-tauri/src/proxy/thinking_rectifier.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/thinking_rectifier.rs)、[`src-tauri/src/proxy/thinking_budget_rectifier.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/thinking_budget_rectifier.rs)、[`src-tauri/src/proxy/opaque_state_rectifier.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/opaque_state_rectifier.rs)、[`src-tauri/src/proxy/body_filter.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/proxy/body_filter.rs)、[`src-tauri/src/model_capabilities.rs`](https://github.com/farion1231/cc-switch/blob/519440492cfaafa1374a326f901f8f7887a191aa/src-tauri/src/model_capabilities.rs)
