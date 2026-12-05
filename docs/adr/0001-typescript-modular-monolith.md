# 采用纯 TypeScript + Node.js 模块化单体作为全栈统一实现

我们决定使用 TypeScript + Node.js（基于 `pnpm` workspace 的模块化单体）统一实现 NBCL 的全链路组件——包括 Core（Profile 解析与 Prompt 组合）、CLI 与配置管理、原生 Hooks 脚本、可选本地 Gateway 以及 Evaluation 评测运行器，而不是按 V0.1 建议书初稿将评测层拆分为 Python 或用异构语言编写网关。Claude Code、Codex CLI 及周边工具链本身深度植根于 Node 生态，统一为单一 TypeScript 技术栈可让 Schema 校验（Zod / JSON Schema）、协议类型定义与测试用例跨模块零成本复用，同时规避 Windows 环境下跨语言打包及本机旧版全局 Python（`3.8.10`）带来的协作与分发摩擦。
