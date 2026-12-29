# 阶段四隔离 Conduit 运行

运行脚本为 `apps/workbench/scripts/conduit-stage4-runtime.py`。它复用磁盘上的既有 Conduit 二进制与本机 PostgreSQL 容器，在独立数据库 `marchingon_stage4` 中初始化元数据。不会操作当前 `18080` 实例、演示数据库、Conduit 源码和已有交付记录。

本机演练地址为 `http://127.0.0.1:18180`；提供方由另一个受控进程监听 `127.0.0.1:4146`。演练身份是新生成的本地用户，不代表业务批准人，也不接入真实登录。

前提是本机已有 `/path/to/acme/public/infra/refactor/conduit/target/debug/conduit`、`web/dist` 与 `conduit-postgres-1` PostgreSQL 容器。脚本不构建 Conduit、不拉取依赖，也不启动或重启既有容器。从 MarchingOn 根目录执行：

```sh
python3 apps/workbench/scripts/conduit-stage4-runtime.py init
python3 apps/workbench/scripts/conduit-stage4-runtime.py start
python3 apps/workbench/scripts/conduit-stage4-runtime.py status
```

根 Taskfile 提供 `task conduit:init`、`task conduit:start`、`task conduit:status`，可从仓库子目录调用。这三个入口固定选择 `stage4`，不受调用终端的 `MARCHINGON_REHEARSAL` 影响。初始化不挂在普通安装、测试、构建或开发任务下；`--replace-bindings` 只在显式 `task conduit:init -- --replace-bindings` 时传入。完整行为见[Task 命令](task-commands.md)。

`start` 前台运行，`Ctrl+C` 只停止本次进程。发现 18180 已有可达服务时拒绝重复启动；重新启动不会自动创建交付或伪造执行结果。元信息、配置和随机签名密钥保存在 `apps/workbench/.local/conduit-stage4`；目录为 0700，文件为 0600。源码不包含签名密钥。脚本使用本地 PostgreSQL 演练账号连接独立数据库，未复用真实业务数据库凭据。

后台运行由调用方管理进程与日志，不提供按端口杀进程的操作。停止前先核实 PID 的命令及配置路径属于上述隔离目录；只停止本轮进程。改变能力配置前停止本轮服务，再运行 `init --replace-bindings`、检查差异并重启，不修改另一实例的配置。

初始化在创建本地状态或访问数据库前核对 Shipyard 目标；目标未登记时直接失败。数据库不存在时创建，已存在且有正确所有权标记才复用。未知同名数据库不会被接管、重置或删除。重复初始化只迁移并幂等补齐演练账号、工作区和成员，不写确认、尝试、回调或成功事实。

初始固定能力：

| 能力 | 目标 | 动作级别 | 事实来源 |
| --- | --- | --- | --- |
| `release.preflight` | `local-release://demo-demand` | auto | poll |
| `release.activate` | `local-release://demo-demand` | confirm | poll |
| `release.verify` | `local-release://demo-demand` | auto | poll |
| `shipyard.observe` | `shipyard://demo-demand/test` | auto | poll |
| `shipyard.observe` | `shipyard://demo-demand/prod` | auto | poll |

两条 Shipyard 目标已经按本轮流程核查结果固定登记；只能读取明确的历史 `execution_number`，不会触发发布、审批或回滚。配置已有差异时，脚本要求显式 `--replace-bindings`，变更后的计划必须按 Conduit 现有规则重新审阅，不能把启动动作当作自动配置替换。

工作台和提供方从 `apps/workbench/.local/conduit-stage4/runtime.json` 读取 `baseUrl`、`workspaceId`、`actorId` 与绝对路径 `secretFile`；这些值由本机初始化生成，不接受 HTTP 输入。`mode` 固定为 `local-rehearsal`。兼容字段 `conduitUrl` 与 `userId` 分别等于 `baseUrl` 与 `actorId`。运行文件只记录密钥位置，不记录密钥正文。

上述能力只是绑定；实际提供方必须校验固定目标、输入及签名，执行回读也必须有可定位依据。提供方未运行或不满足条件时，不能把本机能力登记称为发布已接通。

2026-11-14 初始化与幂等复核时，18180 健康、5 条绑定可读；独立数据库的 delivery、attempt 和 confirmation 均为 0，演练用户、工作区与成员各 1 条。该结果只验收隔离启动，不代替后续完整交付验收。

## 提供方协议

Conduit 发送 `POST /invoke`，JSON 包含 `workspace_id`、`capability`、`target`、`delivery_id`、`step_key`、`attempt_no`、`idempotency_key`、`params`、`callback_url`。提供方返回 `{external_ref,native_status?}`，缺少非空 external_ref 的 2xx 为未知，不是成功。

Conduit 只读轮询 `GET /status?capability=<原能力>&external_ref=<原引用>`，响应 `{status,native_status?,occurred_at?,payload?}`。状态接受 `accepted|running|succeeded|failed|unknown|cancelled|unsupported`；`payload` 保存具体观测，不能用总体 succeeded 代替服务或制品版本核验。

请求头 `x-conduit-timestamp` 为 Unix 秒，`x-conduit-signature` 为 `HMAC-SHA256(原始请求体字节 || timestamp UTF-8)` 的十六进制。GET 请求体为空，时间窗 ±300 秒；提供方使用随机密钥文件校验，密钥不进入参数、日志或页面。只有原幂等键和相同内容可重放原引用，不能重复副作用。

本轮绑定采用 poll，不要求提供方向任意 callback_url 发送请求。未知执行只核对原请求和原引用；没有外部引用时保持未知，不能另建一次执行掩盖缺口。
