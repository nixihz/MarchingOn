# MarchingOn 仓库地图

本项目在同一仓库维护项目手册、流程和 Web 工作台。先根据工作目标选择入口。

| 目标 | 入口 | 说明 |
| --- | --- | --- |
| 核对产品范围 | PRODUCT.md、GLOSSARY.md | 产品目标和领域术语 |
| 查架构依据 | docs/architecture.md、docs/adr | 目标边界与既有工程决策 |
| 修改手册与流程 | apps/workbench/server/mono.mjs、mono-store.mjs | 发布校验、版本存储与按需读取 |
| 修改工作台 | apps/workbench/src/main.tsx、Mono.tsx | 首页和文档、流程编辑 |
| 修改 Agent 接入 | apps/workbench/server/mono-tools.mjs、scripts/harness-mcp.mjs | MCP 工具定义和本地接入入口 |
| 调整 Agent 使用方式 | docs/agent-harness.md、apps/workbench/server/mcp/harness-tools.mjs | MCP 接入指引与跨会话接续 |
| 验证变更 | apps/workbench/tests、tests | MCP、应用和项目工具回归 |

仓库文档由 Git 维护。工作台发布记录保存在当前实例数据库中。变更仓库文档后，核对来源，再在手册中更新引用。
