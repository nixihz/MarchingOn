# 阶段一、二实施契约

日期：2026-11-14。六阶段中的前两步，本地单项目；不扩大为业务发布或通用无人执行平台。

## 阶段一：可复用的项目认知

保留已有任务记录。新增服务端登记的来源目录，以及任务上下文包。初始来源包括本项目产品、术语、全量蓝图、接口说明与 workspace README；所有资料仍需核实，文件存在不代表知识正确。

来源只接受目录内的固定 ID。服务端读取固定文件，不接受用户路径、URL 或 shell；限制单文件与总大小，检查真实路径、符号链接和普通文件类型。读取失败单独显示，不能静默省略后声称齐全。资料正文是数据，不是运行权限或系统指令。

- `GET /api/context-sources` → `{sources:[{id,title,path,origin,available,sha256,bytes,error}]}`
- `POST /api/tasks/:id/bundles` 输入 `{version,sourceIds:string[]}` → `201 {task,bundle}`
- `GET /api/tasks/:id/bundles` → `{bundles}`
- `GET /api/tasks/:id/bundles/:bundleId` → `{bundle}`

Bundle：`{id,taskId,taskVersion,scopeVersion,createdAt,digest,taskSnapshot:{title,goal,acceptance,contexts},sources:[{id,title,path,origin,sha256,bytes,content}],warnings:string[],stale:boolean}`。保存后不可覆写；至少选一项，缺失来源拒绝创建并说明。digest 覆盖任务快照与来源正文。任务范围改变则 stale；运行前重新核对所选来源指纹，变化时要求重建上下文包。

## 阶段二：持久 Agent 分析运行

复用现有 Codex CLI 与 API 凭据环境，首期只提供任务分析和独立方案检查两个角色。基于上下文包作分析，不执行代码修改、测试命令或发布。禁止从 HTTP 传入任意命令、模型参数、目录或宿主地址。当前仅登录态的接入尚未适配，不读取或复制宿主认证文件。

- `GET /api/capabilities` → `{host:{id:"codex",installed,version,mode:"analysis-only",executionEnabled,message},roles:[{id:"analyst"|"reviewer",name,skillVersion,description}]}`
- `POST /api/tasks/:id/runs` 输入 `{version,bundleId,role,requestId,parentRunId?}` → `202 {task,run}`
- `GET /api/tasks/:id/runs` → `{runs}`
- `GET /api/tasks/:id/runs/:runId` → `{run}`
- `POST /api/tasks/:id/runs/:runId/cancel` 输入 `{}` → `{run}`

Run：`{id,taskId,bundleId,bundleDigest,scopeVersion,role,requestId,parentRunId,status,createdAt,startedAt,finishedAt,hostVersion,skillVersion,hostThreadId,error,result,events,usage,stale}`。状态为 `queued | running | succeeded | failed | cancelled | interrupted`。Result：`{summary,findings:[{severity:"info"|"warning"|"critical",detail,sourceIds:string[]}],nextSteps:string[],limitations:string[]}`。结果是 Agent 建议，不自动变成通过证据或人工决定。

检查角色必须引用同一上下文包中成功的分析运行。首次运行和显式重跑各自独立；requestId 对同一输入幂等，输入变化不得复用。每次只允许一项本地活跃运行。输入必须有目标和验收，过期包禁止启动。执行开始后固定输入；完成时若范围已变，结果保留并标过期。

CLI 采用固定参数与 stdin，JSONL 事件中只保留事件类型、时间及必要运行事实，不保存推理文本或任意原始输出。结果按结构验证与大小限制接收；进程退出码为零但缺少合法结果时仍失败。超时、输出过大、缺少认证、协议错误如实记录。正常关闭尽量结束自有子进程；服务重启不自动重跑旧任务，不把未知运行伪报成功。

宿主配置必须确保本分析角色没有 shell、外部连接器或写入工具；不把提示词“只读”当权限控制。无法建立该条件时不启动，记录具体原因。单用户本机边界继续有效；持久记录不等同于分布式恢复或组织审批。

宿主进程使用独立临时工作目录、HOME、CODEX_HOME 与环境白名单，剔除桌面工具 IPC、线程和权限注入。只忽略用户配置或项目文档不足以排除全局指令和 Skill，必须核对实际模型请求。通过服务端 `MARCHINGON_CODEX_BIN` 选择经过验证的 CLI；HTTP 不能覆盖。只继承受支持的模型选择和现有 API 连接所需环境，不加载用户配置中的工具、MCP、hook 或项目指令。运行以 `host.profile` 事件记录固定配置版本，支持范围以实际宿主验证记录为准。

任务 JSON 导出升级为 `schemaVersion:2`，保留原 `task` 对象，新增顶层 `bundles` 与 `runs`。历史人工证据不改写为 Agent 自动验证。

## 界面与验收

“上下文”增加登记来源选择、打包与历史快照；任务增加“Agent”页签，展示角色、运行输入、状态、结构化结果、明确的停止与重跑入口。沿用现有设计系统、键盘与窄屏规范，不显示未实现动作。

必须验证旧库迁移、来源越界/变更、固定输入、幂等与并发、无效输出、取消、服务中断、刷新接续，以及至少一次真实宿主分析和独立检查。外部宿主实际失败时只能报告已实现和具体未验证项，不用测试替身宣称实跑。
