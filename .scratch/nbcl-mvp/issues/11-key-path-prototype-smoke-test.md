# 关键链路最小抛弃式原型冒烟验证（Hook Runner 与薄 Gateway 串联）

Label: wayfinder:prototype
Type: prototype
Status: resolved
Blocked by: 08, 09

## Question

在 [设计薄 Gateway 的无损透传 IR、推理状态回填与 SSE 流式净化策略](./08-thin-gateway-ir-and-stream-sanitizer.md) 与 [设计双宿主统一 Hook Runner、零密钥模型感知与 Windows 安全安装机制](./09-dual-host-hooks-and-model-detection.md) 均已敲定架构边界后，评估并按需执行一组极轻量的抛弃式原型冒烟验证，确认两条最容易在 Windows 真机环境踩坑的关键链路在落入最终技术规格书前无隐性阻塞：

1. **薄 Gateway 推理回填与 CC Switch `:15721` 串联冒烟**：验证 `127.0.0.1:0` 临时代理前置串联至 CC Switch `:15721`（或本地 Mock 故障夹具）时，`zstd` 解压、`Reasoning State Store` 内存回填与单工具块短时缓冲净化在真实流式 SSE 下的行为是否符合预期。
2. **双宿主固定 Shim Hook Runner 冒烟**：验证 Windows 下 `~/.nbcl/bin/nbcl-hook.mjs` 经 Claude Code Exec Form 与 Codex CLI `commandWindows` 触发时，零密钥四级感知、空串墓碑兼容与 `additionalContext` 注入的实际延迟与输出兼容性。

## Answer

已在 Windows 本机（`Node v20.19.5`）完成零接触、零费用的抛弃式原型冒烟验证（资产留存于 [`prototype-smoke/smoke-gateway.mjs`](../prototype-smoke/smoke-gateway.mjs)、[`prototype-smoke/nbcl-hook-shim.mjs`](../prototype-smoke/nbcl-hook-shim.mjs)、[`prototype-smoke/smoke-hook-runner.mjs`](../prototype-smoke/smoke-hook-runner.mjs)），**10/10 核心断言全部通过**，并暴露出 **3 条必须写入最终技术规格书的 Windows 真机硬约束**：

### 1. 实测冒烟结果
- **薄 Gateway 关键链路（4/4 PASS）**：
  - `127.0.0.1:0` 临时随机端口代理启动与销毁无冲突；
  - `x-nbcl-*` 内部追踪头在出向出口干净剥离；
  - 纯内存 `Reasoning State Store` 在 Turn 1 捕获 `thinking` + `signature` 并在 Turn 2 缺失推理块时精准按 `tool_use_id` 回填通过上游 400 校验；
  - `SSE Sanitizer` 正确完成稀疏块索引重排（`0, 5 -> 0, 1`）、单工具块短时缓冲无损修复（去尾随逗号 + `"10" -> 10`），且在遇到截断 JSON 异常断流时坚决不猜补、转为标准 `event: error`。
- **双宿主固定 Shim Hook Runner 关键链路（6/6 PASS）**：
  - Claude Code + CC Switch 直连（带 `ANTHROPIC_MODEL=""` 空串墓碑）：`163ms`，精准命中 `deepseek` 画像并注入合规 `additionalContext`；
  - Claude Code 原生官方模型：`136ms`，自动退让（Auto-Bypass）输出 `{}`；
  - Codex CLI + CC Switch 聚合模式（`ccs-codex-deepseek/deepseek-v4-pro`）：`240ms`，精准解码聚合前缀并严守 Codex 输出契约；
  - Codex CLI `PreToolUse`：`189ms`，严格无 `continue` / `suppressOutput` / `stopReason` / `permissionDecision: "ask"`；
  - 未知信号源（CC Switch 代理未运行）：`205ms` 完成 `:15721` 快速退避并安全 Auto-Bypass；
  - 畸形 `stdin` JSON：`183ms`，全链路 Fail-Open（`exit 0` + `{}`）。

### 2. 必须落入最终技术规格书的 3 条 Windows 真机硬约束
1. **Node < 22.15 缺少原生 `zlib.zstdDecompress`**：本机 `Node v20.19.5` 的 `zlib.zstdDecompress` 为 `undefined`。薄 Gateway 解压 Codex CLI 默认 `Content-Encoding: zstd` 请求体时，必须采用**运行时能力探测 + 纯 JS 回退策略**（Node ≥ 22.15 走原生 `node:zlib`，Node 20 回退纯 JS 解码库如 `fzstd`，避免 Windows `node-gyp` C++ 编译依赖）。
2. **Windows 系统代理劫持 `127.0.0.1` 回环流量**：实测 WinINET/系统代理栈请求 `127.0.0.1:15721` 会超时阻塞（>1000ms），而 Node `node:http` 直连仅 `29ms` 即返回 `ECONNREFUSED`。规格书须强制要求：① 本地回环探测与 Gateway 串联一律使用 `node:http` 直连绕过系统代理；② `nbcl run` 启动宿主子进程时自动在环境变量中合并 `NO_PROXY=127.0.0.1,localhost`（兼 `no_proxy`），防止宿主将发往薄 Gateway 的请求误送入系统代理软件。
3. **Windows Hook 冷启动性能预算（单文件轻量打包）**：零依赖 `.mjs` Shim 在 Windows 上单次冷启动耗时 `135–240ms`；为守住日常体感流畅度，正式版 `~/.nbcl/bin/nbcl-hook.mjs` 必须构建为**零重型启动依赖的轻量单文件 ESM bundle**（延迟加载或预编译 Schema 校验），严禁在 Hook 热路径调用 `tsx` 或全量加载重量级 CLI 依赖。
