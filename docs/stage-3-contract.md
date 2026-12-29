# 阶段三：研发闭环实施契约

2026-11-14。当前范围为本机单用户、服务端登记的代码现场。试点为 demo-demand 公共列表在新查询失败后继续展示旧结果的问题；现有真实源码已复现。实施由本轮 Codex 完成，独立 Agent 检查实际成果，工作台提供工具调用、版本、预览和返修记录。文字分析运行不冒充自动编码运行。

## 现场与工具

- 复用干净的 `/path/to/workspace/demo-demand` 现有工作树，基线 `483a5edc160ff146364dac865b9626a8fb201d43`，本地分支 `feature/marchingon-list-recovery`。桌面 worktree 创建接口超时后，经回读确认没有新建；不重复创建。
- codetree 0.7.1 实际连接正式配置，查询环境与状态。它没有外部工作树 attach 接口；平台单独登记并用 Git 核实本次现场，不伪称 codetree 创建。
- HTTP 仅接受目标 ID 和动作 ID。路径、分支、基线、命令及环境由服务端登记；不接受自由 shell、URL 或配置内容。
- `verify` 执行真实试点回归检查；`build` 执行真实前端构建；`preview` 从通过构建的版本化产物提供独立本机预览；`preview.stop` 只关闭平台自有预览。
- 预览使用明确标识的本地 fixture，仅证明真实前端行为，不代表后端、鉴权、数据库或线上业务验收。预览另起本机端口，不与工作台 API 同源。
- 不自动调用 codetree create/update/delete，不覆盖已有修改，不运行生产发布或自动合并。

## 数据与接口

保留原 `Task`、分析 `Run` 和人工证据语义；新增工程表，导出 schemaVersion 3。

```
GET /api/codetree
GET /api/execution-targets
GET /api/tasks/:id/engineering
POST /api/tasks/:id/revisions
  {version,targetId,bundleId,implementationRef}
POST /api/tasks/:id/operations
  {version,targetId,revisionId,actionId,requestId}
POST /api/tasks/:id/operations/:operationId/cancel {}
POST /api/tasks/:id/feedback
  {version,revisionId,location,scenario,expected,actual}
POST /api/tasks/:id/feedback/:feedbackId/resolve
  {version,resolutionRevisionId,verificationId}
```

`GET /api/execution-targets` 返回 `{targets}`。目标字段：`id,name,rootPath,expectedBranch,baseHead,origin,actions:[{id,label}],available,error`；可用性以真实 Git 核实为准。

`GET engineering` 返回 `{revisions,operations,feedback}`，列表按新到旧。

Revision：`{id,taskId,targetId,bundleId,scopeVersion,createdAt,baseHead,head,branch,digest,files:[{path,sha256,bytes}],changedFiles,implementationRef,stale}`。代码清单包含登记范围的 tracked 与非 ignored untracked 文件及删除事实，不跟随符号链接，不读取仓库外文件。不对外返回源文件内容。任务输入及成果版本不可覆写。

Operation：`{id,taskId,targetId,revisionId,actionId,requestId,status,createdAt,startedAt,finishedAt,exitCode,log,error,result,stale}`。状态为 `queued|running|succeeded|failed|cancelled|interrupted`。结果可包含 `artifactDigest,previewUrl,previewAvailable,report`。日志有长度上限并去除凭据模式；不继承桌面工具 IPC 或业务凭据。

Feedback：`{id,taskId,revisionId,scopeVersion,location,scenario,expected,actual,status,createdAt,resolutionRevisionId,verificationId,resolvedAt,stale}`；status 为 `open|resolved`。关闭必须引用同任务同目标的新成果版本和该版本成功的 `verify`；任务范围或代码漂移时拒绝关闭。独立验证者的发现属于有来源的检查，不自动代替业务负责人批准。

创建成果和操作返回 `{task,revision}` / `{task,operation}`；反馈返回 `{task,feedback}`。工程操作先持久登记再执行；当前本地数据库全局只允许一个活跃工程操作，requestId 对同输入幂等。反馈等人工变更使用原任务乐观锁；后台更新不覆盖任务对象。可在 engineering 接口轮询状态。

## 成果与失败

执行前核对目录、分支、基线归属、任务范围及完整代码指纹；执行后再次核对，漂移结果不能作为当前通过依据。构建退出 0 但没有有效 index.html 时失败；复制产物并计算指纹后才允许预览，后续代码修改不静默修改历史预览。预览终态表示启动操作结束，当前可访问性另行表示；服务重启后旧预览显示不可用，不自动重跑工程操作。

取消仅终止自有进程组。服务中断、重复请求、分支不符、测试失败、产物缺失、源码漂移和旧版本关闭反馈都必须有明确行为验证。独立审查和返修至少形成两份真实成果版本，并保留失败发现及重验依据。

阶段三研发工程闭环与外部业务采用分开记录。真实后端联调、业务 owner 验收、Meegle 流转、MR 合并和发布在取得相应依据前保持未完成。
