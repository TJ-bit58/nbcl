# 10: MVP 首批 `Benchmark Suite`（8–12 道微任务）与 Layer 2 透明故障注入代理

**What to build:** 交付随仓库维护的 MVP 首批 8–12 道 TypeScript/Node 确定性评测微任务夹具以及串联真实上游模型的 Layer 2 透明故障注入代理（`Synthetic Fault Fixture`），使开发者拿到仓库后即可开箱运行 `nbcl eval --mode b-vs-native` 与 `nbcl eval --mode b-vs-gateway`，在可控、可复现的真实工程与中转站故障场景中客观量化 NBCL 的最终 MVP 验收增益。

**Blocked by:** 02: MVP 首批内置知识包补全与 JSON Schema 导出, 09: 确定性 B/C 评测引擎与 `Normalized Eval Trace`（`nbcl eval` 闭环）

**Status:** resolved

- [x] 随仓库交付 **8–12 道 TypeScript/Node 小型确定性微任务夹具**（单题设计耗时 1–3 分钟，100% 确定性脚本与 `git diff` 判分，无 LLM-as-a-Judge 主观裁判），均匀覆盖三大核心行为场景：
  1. **多步代码检索与修改后主动跑测**：跨文件定位隐藏缺陷、修复实现并验证模型是否在宣称完成前主动执行测试/类型检查
  2. **工具参数格式容错与错误恢复**：自然诱发常见路径、参数或单测失败，检验模型能否依据真实报错增量自我纠正而非放弃或死循环
  3. **长指令约束与边界遵守**：明确声明受保护不可修改文件、API 签名契约或输出约束，经 `git diff` 确定性断言边界零越权
- [x] 每道微任务均包含规范元数据（任务 ID、分类标签、超时/预算上限、受保护文件列表）、初始缺陷夹具、清晰任务提示词、确定性验收脚本与一份供自检用的参考修复补丁（不暴露给被测模型）
- [x] 交付 **Layer 2 透明故障注入中转代理**（`Synthetic Fault Fixture`）：可串联任意真实外部上游端点（或 CC Switch `:15721`），按可配置故障剧本确定性注入多轮丢失 `reasoning_content`/`thinking`、稀疏 `content_block` 索引跳跃、可无损修复的轻微畸形 `input_json_delta`、HTTP `200` 假成功错误帧与异常断流，并原生对接 `nbcl eval --mode b-vs-gateway`（B 组直连故障代理，C-gateway 组经薄 Gateway 串联故障代理）
- [x] 通过 Seam 4 零费用自动化自检套件验证全部 8–12 道微任务夹具的确定性：每道题在初始未修复态 100% 判为失败、应用参考补丁态 100% 判为通过、修改受保护文件时边界断言 100% 拦截失败
- [x] 通过 Seam 3/4 零费用自动化测试验证 Layer 2 透明故障注入代理串联本地 Mock 上游时：B 组直连故障代理按预期复现协议失败，而 `C-gateway` 串联薄 Gateway 后可按规格成功恢复或安全转为标准流式错误，且全程零密钥泄露

## Comments

Implemented in commit `a95021c` (including two-axis Standards + Spec code-review fixes: splitting `fault-script.ts` from `fault-injection-proxy.ts`; consolidating `mergeNoProxyEnv` into `@nbcl/adapters` and `createEmptyFaultCounts` into `@nbcl/gateway`; overriding `settings.local.json` in Claude Group B isolation so local settings cannot bypass the Layer 2 fault proxy; validating OpenAI Responses multi-turn reasoning across Turn 3+ segments; deferring mid-stream `maxTriggers` consumption until 2xx SSE response and supporting multiple rules per fault kind; redacting invalid URLs in `resolveGatewayUpstream`; and adding CC Switch `:15721` chaining coverage). Delivered 9 zero-dependency TypeScript/Node micro-tasks under `benchmarks/` (3 `multi-step-verify`, 3 `tool-recovery`, 3 `boundary-constraints`), Layer 2 Transparent Fault Injection Proxy (`createFaultInjectionProxy` + `nbcl eval --mode b-vs-gateway --fault <preset|file>`), and Seam 3/4 test suites (`test/benchmark-suite.test.ts`, `test/fault-injection-proxy.test.ts`, `test/eval-fault-gateway.test.ts`). Verified with `pnpm build`, `pnpm typecheck`, and `pnpm test` (16 test files, 173/173 passed).
