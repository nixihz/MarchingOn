# 功能与验证入口映射

本映射帮助维护者回答：某项用户能力要求什么行为、哪些已有检查与它相关、哪些条件仍需人工或真实环境核实。可机读来源为 [`verification-map.json`](../apps/workbench/verification-map.json)。

**映射审计成功只表示登记关系可核实，没有执行测试，也不代表某份成果已通过验收。** 具体任务仍沿用成果指纹、工程操作、浏览器报告、反馈复验和发布预检的既有约束。

## 当前覆盖

| 功能 ID | 验收重点 | 验证方式与边界 |
| --- | --- | --- |
| `role-based-user-manual` | 普通用户与管理员步骤分开；章节链接可刷新，窄屏可访问，任务 API 失效时仍可阅读 | 桌面与窄屏 Chromium；角色仅用于阅读，不授予权限 |
| `self-service-project-import` | 已验签用户接入只读多仓资料、核对原回执，并用原任务保存上下文包 | 隔离签名身份、临时 SQLite 与 Chromium；不验证真实托管网关或远端 Git 连接 |
| `versioned-context` | 来源与任务变化不能继续使用旧输入 | 自动化套件；不判断业务知识是否正确 |
| `cross-host-plan-review` | 同版包与指定分析的跨宿主交接；不可用不回退；独立固定评测 | 工作台 HTTP、Chromium 和原生 Claude CLI 回环；真实模型语义评测另做 |
| `agent-harness-mcp` | 外部宿主接续同一任务，更新状态、跟进变化、冻结资料并回读分析和固定工程证据 | 独立 MCP stdio 进程、HTTP、SQLite、Git 和本地检查；分析用固定替身，不调用模型或发布 |
| `reviewed-plan-implementation` | 原检查、分析、上下文和决定进入实际代码模型输入；刷新与丢回执不换依据；旧建议不能写入 | 临时 Git、SQLite、真实 HTTP 与窄屏 Chromium；模型替身不证明建议质量 |
| `versioned-engineering` | 明确源码对应固定构建，缺失或漂移产物不能进入预览 | 自动化套件；不代替业务行为验证 |
| `browser-list-recovery` | 固定列表失败后清理、恢复、空态，以及错误页面能被发现 | Chromium 验证器套件；本地 fixture，不连接真实后端 |
| `browser-mobile-layout` | 390px 视口中区分容器滚动和页面横向溢出 | Chromium 验证器套件；不代表全部设备和无障碍验收 |
| `repair-reverification` | 新成果、同版回归、原场景复验共同支持技术关闭 | 自动化套件；业务验收分别记录 |
| `feedback-scope-reverification` | 原反馈与调查留存，当范围变化时仍可接续处理 | HTTP、选择器和窄屏 Chromium；旧报告不能替代当前范围的复现或复验 |
| `local-release-recovery` | 预检、幂等、回执丢失和进程中断后正确回读 | 本机提供方套件；不证明生产授权与云端恢复 |
| `manual-release-handoff` | 固定已验收成果，绑定明确历史运行，恢复原回执并保留历史 | 隔离 Git、SQLite、HTTP、真实归档与 Chromium；外部 CLI 为固定替身，不证明生产发布 |
| `delivery-outcome` | 分别登记外部执行、线上验收、实际采用和后续反馈，未知结果不冒认完成 | HTTP、重启恢复与窄屏 Chromium；人工声明和真实生产版本仍需核实 |
| `real-backend-integration` | 真实鉴权、接口、数据库与前端共同满足目标 | `unavailable`，真实环境和验收入口待核实 |
| `task-acceptance-checklist` | 条件统一、证据归属、版本失效、损坏证据与并发回读 | 自动化套件验证记录机制；界面实测另留证 |
| `bounded-acceptance-repair` | 固定范围、限次复验、单次派发、停止、未知结果、重启与同次回执 | 真实文件与工程进程套件；UI 另用 Chromium，模型替身不证明修复质量 |
| `defect-project-checks` | 原失败与修复归档双向证明、配置提交、当前整组检查、证据归属、启动摘要、可恢复轮换及防篡改 | 真实归档与 Chromium 套件；完整 UI 链路另留证，只支持登记场景 |
| `validated-command-receipts` | 验收、返修和项目检查按同源契约核对结构与身份，未确认时保留原请求 | API 行为测试与完整隔离 HTTP 链路；其他历史 API 不在本轮契约迁移范围 |
| `acceptance-feature-boundaries` | 公开入口、登记路由、实际请求与响应解析，原鉴权及返修守卫保持 | AST 正反例及真实 HTTP；任务验收为首个模块样板 |
| `reproducible-engineering-loop` | 失败、两轮返修、双向证明、配置启用、新任务继承、再次失败与同组复验 | 隔离 Git、SQLite、HTTP、Vite、预览与 Chromium；缺工具、失败、中断和资源清理均验证 |
| `business-acceptance` | 负责人确认目标达成、实际采用与维护责任 | `manual`，逐条核对任务验收清单，另核实采用与维护 |
| `production-delivery` | 本次授权、不可变制品、线上版本与恢复依据对应 | `unavailable`，当前历史只读查询及本机演练不能替代 |

`automated` 表示已有可定位的自动化套件，**不表示本次已运行或通过**。`manual` 表示需要实际负责人判断，`unavailable` 表示当前尚缺可用的验证条件；两者都会出现在 CLI 的待验证清单中。

完整链路可通过 `task verification:loop -- --output /tmp/marchingon-engineering-loop` 留下本次报告。模型输出采用固定替身，具体行为、报告结构和适用边界见[验收契约与隔离闭环](feature-contracts.md)。该命令实际执行技术流程；映射审计仍只核对登记。

## 目标工作台界面走查

[目标体验草案](../DESIGN.md#目标体验草案)中的交互要在对应功能可运行后，用真实流程走查。至少覆盖：

- 非研发成员保存不完整的目标；补齐上下文后启动任务。
- 浏览器验收失败；跨会话接续原任务。
- 发布请求结果未知；批准后修订改变；外部系统不支持取消。

观察用户能否理解当前状态并找到下一步，不以截图美观替代流程可用。以上是待验证场景，不是已实现或已通过的结论。规划展示页的浏览器结果另见 [Sites 验证记录](../sites/marchingon-builder-map/VERIFICATION.md)。

## 使用方法

使用项目固定工具链，在仓库根目录执行：

```sh
task verification:map
node apps/workbench/scripts/check-verification-map.mjs --json
```

本机可用 `volta run --node 24.11.0 --pnpm 10.20.0 task verification:map` 显式选择已安装工具链；其他机器使用自身版本管理器，不需要为了此命令更改全局默认版本。

输出中的 `status: valid` 只代表映射有效，`executionStatus` 始终为 `not-run`。错误映射返回退出码 1；字段有效且明确登记了人工或不可用项时返回 0，并继续显示这些缺口。不能将退出码 0 用作业务验收或发布放行依据。

需要执行检查时，使用映射中相应的 `verification.procedure`，或运行项目统一测试入口。浏览器套件需要已有的 Playwright Chromium；缺少运行环境时应修复环境并重跑，不能把未运行当作通过。套件验证的是工作台及验证器的行为；某份业务成果还必须通过工作台执行它自己的场景，保存对应版本和制品的报告。

## 维护规则

每个条目包含稳定功能 ID、用户名称、可观察验收条件、实现文件、验证方式、套件和代表性用例，以及未覆盖范围。修改实现或验收后，应同时检查映射是否仍准确；新增功能按实际覆盖登记，尚未实现的验证保留为 `manual` 或 `unavailable`。

审计器会拒绝缺失字段、重复 ID、越界或缺失文件、自动化项缺少套件、用例已删除等情况。它复用现有 TypeScript 编译器解析 `node:test` 的顶层静态声明，防止注释或普通字符串冒充用例；直接 `skip`、`todo`、`only`、重复名称、无回调或无法静态核实的选项也不能支撑映射。支持默认导入及具名 `test` 导入别名。

静态声明存在不证明断言有效，也不能判断运行时跳过、条件分支或环境问题。完整测试结果与固定反例仍是必要依据。当前映射选择关键用例而非完整测试清单，也没有自动推断变更影响范围；功能间的业务关系继续由维护者依据实际需求核实。

这一方式落实了 [poteto 参考中的可信交付思路](references/poteto-trust-first.md)：让工程约束与可观察验收对应，并保持验证覆盖的边界可见。
