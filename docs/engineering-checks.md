# 工作台工程检查

依据：[poteto 工程参考](references/poteto-trust-first.md)。本轮在既有成果与证据版本校验之外增加开发检查，沿用当前架构和业务验收边界。

## 入口与顺序

```sh
task setup
task check
```

`setup` 按锁文件安装依赖。`check` 顺序执行服务端 ESLint、依赖边界、功能验证映射审计、Python 与 Node 行为测试、TypeScript 与 Vite 构建；任一步失败都不继续。它不启动工作台或发布，不把测试通过记为业务验收。

单独执行 `task lint` 可检查静态错误和依赖边界；`task verification:map` 可检查功能验证引用。工作台目录支持 `pnpm check:architecture --json` 和 `pnpm check:verification --json`，便于 Agent 读取结构化结果。

## 静态错误

`apps/workbench/eslint.config.mjs` 对 `server/**/*.mjs`、`scripts/**/*.mjs` 和自身配置启用 ESLint recommended 规则，包括未定义变量、不可达代码、恒定条件及无效绑定。警告同样导致命令失败。Node 全局按运行环境配置，浏览器验证文件中的页面回调另声明浏览器全局。

已有控制字符正则用于输入校验和日志清理，保持原行为，只在对应行说明例外。保留解释约束原因的注释，不禁止 React `useEffect`。前端继续使用严格 TypeScript 检查；服务端 ESLint 不等于全服务端类型检查。

## 依赖方向

检查器使用项目已有 TypeScript 解析器读取全部 `src` 和 `server` 源码，检查静态导入、重导出、类型导入、字面量动态导入及直接 `require`。

| 范围 | 允许的依赖 | 被拒绝的情况 |
| --- | --- | --- |
| 浏览器 `src` | 本目录模块、共享 `contracts`、静态资源及显式登记的 `react`、`react-dom`、`lucide-react` | Node 内置模块、服务端、开发脚本、未登记包或别名 |
| 服务端 `server` | 本目录模块、共享 `contracts`、Node 内置模块及 `package.json` 已声明运行时依赖 | 浏览器源码、开发脚本、未声明依赖、反向导入启动入口 |
| 共享 `contracts` | 本目录的纯 TypeScript 模块 | Node、React、浏览器源码、服务端实现和外部包 |
| 功能模块 `server/features/<功能>` | 本功能内部及其他功能的 `index.mjs` 公开入口 | 跨功能直接导入内部实现、未登记路由、缺少运行时请求或响应契约 |
| 存储模块 `store.mjs` / `*-store.mjs` | 数据与纯辅助模块 | 直接或经过辅助模块依赖 `*-manager.mjs`、`*-adapter.mjs`、`app.mjs` |
| 验收、返修、反馈和项目检查 manager | 浏览器管理器返回的 `taskReports`、`taskEvidence`、`proofEvidence` | 调用旧 `evidence()`，或用报告的原始 `purpose` 重新判断用途 |
| 项目配置 store | 项目接入 manager 签发的一次性提交凭据 | 其他生产模块导入提交授权，或直接提交未经核验的配置值 |
| 所有被检查源码 | 能静态定位的模块路径 | 计算式动态导入、未登记 `import.meta.glob`、缺失相对模块、源码树符号链接、语法错误 |

需要新增浏览器依赖时，先确认包的运行环境，再更新检查器登记和对应反例。共享前后端定义放在 `contracts/`，不能通过相对路径直接引用另一实现层。检查失败会指出源文件、行号及修复方向。任务验收是首个功能模块样板；旧 manager 路径仅重导出公开入口，其他模块的内部实现仍受边界检查约束。

源码树中的同层符号链接也会被拒绝，避免真实路径消除 `store`、`manager` 等模块角色。该检查防止常见导入错误，不是执行沙箱；第三方包只检查登记名称，不解析其 exports 或内部依赖，包及子路径是否可用仍需安装、构建与运行验证。不识别任意运行时生成或执行的代码，也不证明所有数据模块没有副作用。

## 验证检查是否有效

`tests/architecture.test.mjs` 在临时目录构造真实模块，验证跨层重导出、Node 动态导入、类型导入、开发依赖、存储层间接执行依赖、证据用途绕行、提交授权越界、越界链接和失效源码都会被拒绝，同时保留合法模块的通过路径。原始 `purpose` 规则扫描全部业务源码，覆盖点语法、可选链、方括号、解构、别名声明和新消费者；`JSON.stringify` 两侧的完整值等值比较仍可用于完整性核对。配置提交模块只接受 manager 的具名签发导入和 store 的具名消费导入，命名空间、默认、整模块、重导出、扩展名省略和动态加载都有反例。检查器会继续追踪合法导入的本地别名，并拒绝 `export { alias }`、别名默认导出以及把签发函数包进导出值的简单路径。

浏览器报告的终态切换使用持久恢复意图，而不是先覆盖文件再更新摘要。`tests/browser-verification.test.mjs` 用 SQLite trigger 让摘要确认失败，分别覆盖首次登记和已有摘要两种情况；移除故障后连续重启可完成轮换，第三次正文变化则保持原件并拒绝启动。

项目检查证明、任务检查批次和限次返修使用共享的[执行所有权](adr/0002-bound-repeated-decisions.md)。`tests/owned-run.test.mjs` 验证所有权只能消费一次，相同记录 ID 不能再次生成凭据，重放、停止和关闭不会重新启动外部动作。该追踪器只在单进程服务内提供派发约束；数据库回执负责重启后的回读，未知外部动作仍进入人工核对。

`tests/verification-map.test.mjs` 检验失效或被禁用的验证引用；`tests/test_taskfile.py` 通过真实 Task 调度和失败退出验证后续测试、构建不会继续。检查器的反例与业务行为测试一起运行，不能靠新增一个始终成功的命令满足要求。

功能验收条件、代表性用例和未覆盖范围见[功能验证映射](feature-verification.md)。本轮完成证据见本地事项。

共享契约同时参与运行验证。验收路由解析请求和响应，验收、返修、项目检查与配置启用的 manager 复用请求契约，直接调用 manager 也不能跳过输入校验。客户端在清除待核对请求前检查回执结构与原命令身份；无法确认时保留原请求。完整操作与边界见[验收契约与隔离闭环](feature-contracts.md)，本轮记录见功能契约事项。
