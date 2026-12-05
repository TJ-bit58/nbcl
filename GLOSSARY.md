# Native Behavior Compatibility Layer (NBCL)

NBCL 是位于上游 Agent 运行环境（Host）与外部大语言模型服务商（Provider）之间的跨宿主兼容层，通过显式行为规范、能力画像、协议适配与基线评测使外部模型契合目标宿主的工作预期。

## Language

### Ecosystem & Integration Modes

**Host**:
被 NBCL 适配的上游 Agent 运行环境（如 Claude Code、Codex CLI、未来的 DSH），独自掌握任务循环、工具执行与用户权限审批主权。
_Avoid_: Harness (when naming a concrete integration target), Client

**Provider**:
拥有或分发外部大语言模型推理服务的上游提供方（如 DeepSeek 官方、OpenCode Go 或第三方聚合服务商）。
_Avoid_: Vendor, Model Backend

**Endpoint**:
承载模型请求的具体 API 接入地址与协议表面（包括官方原生端点、OpenCode Go 订阅端点或基于 One API / New API 的第三方中转站端点）；同一模型权重在不同 Endpoint 下可能呈现不同的协议支持度、字段裁剪与流式行为。
_Avoid_: Base URL (when referring to the full protocol and capability surface)

**Config Switcher**:
用户本机已有的多宿主模型与供应商配置切换工具（如 CC Switch），负责管理 API 密钥、端点切换与基础配置预设；NBCL 的接入必须与其无冲突协同而非相互覆盖。

**Native Integration**:
仅利用 Host 公开支持的配置、指令文件与原生生命周期钩子注入兼容能力的轻量接入模式，模型请求不经过本地代理。
_Avoid_: Direct Mode, Static Mode

**Gateway Integration**:
在 Host 与 Provider 之间架设本地请求级代理，用于协议语义转换、动态指令追加与流式响应校验的深度接入模式。
_Avoid_: Proxy Mode

### Adapters & Representation

**Host Config Adapter**:
面向特定 Host 的配置体系安装、备份与回滚兼容配置及原生钩子的适配组件。
_Avoid_: Host Adapter (ambiguous)

**Host Protocol Adapter**:
面向特定 Host 的通信协议（如 Anthropic Messages、OpenAI Responses）进行请求解析与响应序列化的适配组件。
_Avoid_: Host Adapter (ambiguous)

**Provider Adapter**:
在 Canonical IR 与特定 Provider API 端点之间双向映射参数、工具调用、推理状态与流式事件的适配组件。
_Avoid_: Model Adapter

**Hook Runner**:
跨宿主共享的本地生命周期钩子执行器，负责归一化不同 Host 的钩子事件与 JSON 载荷，执行零密钥模型感知、动态 `Prompt Addendum` 注入与工具/收尾护栏，并遵循 Fail-Open 容错原则。

**Canonical IR**:
位于 Host Protocol Adapter 与 Provider Adapter 之间、完整保留原始协议字段与事件顺序的无损优先（lossless-first）请求与响应中间表示。
_Avoid_: Flattened Chat Payload

**Reasoning State Store**:
薄 Gateway 内的纯内存会话级推理状态暂存组件，按工具调用标识与会话指纹关联保存上游返回的原始推理轨迹及加密签名，用于在多轮工具循环中回填被宿主或中转站剥离的推理块，随进程退出销毁且严禁落盘。

**Request Normalizer**:
薄 Gateway 面向出向请求（Host → Provider）的预防式前置改写组件，基于 `Endpoint Capability Overlay` 执行请求解包、会话亲和头保活、推理块回填与明确标记为 `unsupported` 的违禁参数降级，不承担报错重发职责。

**SSE Sanitizer**:
薄 Gateway 面向入向流式响应（Provider → Host）的实时净化组件，负责连续重排内容块索引、拦截 HTTP 200 流内错误与异常断流、注入慢思考保活心跳，并对单个工具调用参数块执行无损语法修复与严格 Schema 类型归一化（绝不猜补截断语义）。

### Profiles, Capabilities & Rules

**Host Profile**:
描述特定 Host 及其版本范围的行为约定、原生配置能力、通信协议与生命周期扩展点的声明式画像。

**Model Profile**:
绑定到规范模型家族或权重版本（如 `deepseek-v4.1-flash`、`glm-5.4`）的声明式行为画像，描述其跨端点共享的行为特征、已知局限、理想默认能力及关联 `Behavior Rule` 集，不绑定具体接入地址。

**Endpoint Capability Overlay**:
按 `(Provider, Endpoint, Model ID)` 三元组定义的协议与能力覆盖层，用于记录特定端点上的模型别名映射（Alias Mapping）、协议裁剪差异及 `nbcl probe` 实测能力证据，叠加在 `Model Profile` 之上生效。

**Task Profile**:
面向特定任务类型（如 `default`、Research、Review）定义的可选行为期望覆盖画像；日常默认隐形生效（零心智负担），仅在用户显式指定时切换。

**Behavior Rule**:
带有唯一标识、适用范围、能力前置条件与评测证据的最小可组合显式行为规范单元。
_Avoid_: Prompt Snippet, System Prompt Override

**Capability Registry**:
按精确 Provider、模型 ID、端点与验证证据记录各项能力状态（`supported`、`partial`、`unsupported`、`unknown`）的注册表。

**Prompt Addendum**:
根据当前生效的 Host、Model、Task 画像及 Token 预算组装出的增量兼容指令及其来源清单（Prompt Manifest）。
_Avoid_: System Prompt Replacement

### Evaluation & Verification

**Benchmark Suite**:
一组随仓库维护的标准化评测微任务集合，每道题包含独立沙盒夹具、任务提示词与确定性验收脚本，用于在无原生闭源模型依赖下对比同一外部模型启用 NBCL 前后的工程增益。
_Avoid_: Test Suite (when distinguishing behavioral eval benchmarks from unit tests)

**Normalized Eval Trace**:
将不同 Host 无头运行输出的结构化事件流（如 Claude Code `stream-json`、Codex CLI `exec --json`）归一化后的统一评测轨迹，用于跨宿主一致地度量任务通过率、完成前主动验证率、工具调用有效率、错误恢复率与 Token 开销。

**Synthetic Fault Fixture**:
用于可控复现上游 Endpoint 协议退化（如丢弃推理字段、残缺流式工具参数、HTTP 200 假成功、断流）的本地故障夹具，分为零费用 Mock 服务端与串联真实上游模型的透明故障注入代理两层。
