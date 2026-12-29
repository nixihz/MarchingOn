# 阶段四：Conduit 接入实施契约

2026-11-14。用户授权核实真实发布流程，接通清单、预检、审批与执行回读。现已确认 Conduit 存在可运行内核，当前 18080 实例为本地替身；Shipyard 真实发布历史可只读查询。实现复用现有 Conduit 的计划修订、步骤确认、执行尝试和状态机，MarchingOn 不另建可写发布事实。

## 范围与验收

- 不覆盖 Conduit 仓库原有未提交改动，不修改原 18080 实例及其数据。独立数据库 `marchingon_stage4`、工作区和本机端口 18180 用于本轮联调；身份明确为本地演练替代身份。
- 工作台把任务、第二阶段输入及第三阶段成果关联到不可覆写发布清单，再关联现有 Conduit 的 v2 交付实例。
- 本机发布演练必须真实读取通过构建的业务前端产物：预检 → 演练负责人确认 → 固定产物激活 → HTTP 版本回读。它不是 Shipyard 业务发布，不生成真实人员批准。
- Shipyard 固定登记 demo-test / demo-prod；仅查询已存在的明确运行。保留历史、原生状态、读取时间和证据范围，不把历史成功算作本次发布，不触发 Start、Approve 或 Rollback。
- 清单或任务范围、代码或构建产物变化后，旧清单不能发出新的激活动作；Conduit 修订变化后旧确认不能复用。未知结果只查询，不重发。失败、取消、中断与外部未知分别记录。
- 没有真实负责人、确定制品、真实发布资格及写接口验证前，业务发布保持未接通。阶段四的本地工程验收与真实业务发布验收分开。

## 数据归属

工作台 schema4，保留 schema1–3 全部任务、包、运行和工程记录。新增 `release` 存储：

Manifest：不可覆写的 `{id,taskId,scopeVersion,revisionId,buildOperationId,targetId,title,changeSummary,rollbackPlan,checklist,sourceDigest,artifactDigest,digest,createdAt,stale}`。targetId 当前仅 `local-demo`。checklist 是 `{key,label,category,state,evidence}`，category 为 engineering/business/release；state 为 pending/not-applicable。机器预检另保存观测，不能把用户文本自动升级为 pass。业务负责人、真实后端、发布权限、迁移和回退条件缺口须可见。

Link：`{id,taskId,manifestId,requestId,mode:'local-rehearsal',deliveryId,workspaceId,revisionNo,flowSha,createdAt,status,error}`。它只是外部关联，status 为 creating/linked/unknown/failed，不是执行状态。创建前保存 requestId；回执不明时沿用相同 Conduit request_key 核对，不能换键重建。

Observation：`{id,taskId,linkId,observedAt,detail,documents,report,currentAvailability,error}`。detail 为 Conduit 白名单投影，包含其 revision、步骤、确认、尝试、外部引用和阻塞；不返回令牌、密钥或任意 provider payload。Conduit 是执行与确认的事实来源，提供方原生状态保留在实际回读依据中，接口没有的字段不臆造。`currentAvailability` 单独核实本机实例，不能用历史成功代替当前在线。外呼确认前，同一事务另存 `confirmationRequested:true` 请求事实；回执全失或服务重启后，同一关联也不能再次发出确认。

Preflight：`{id,taskId,manifestId,observedAt,manifestDigest,checks,eligible,limitations}`。checks 包含真实任务范围、源码指纹、该版 verify/build、未关闭反馈、产物指纹、目标及回退范围。eligible 只表示当前本机演练可继续，不表示业务发布可继续。确认前必须重新检查；无任意 TTL 替代当前核对。

## 工作台 API

```
GET /api/release-capabilities
GET /api/tasks/:id/releases
  => {manifests,links,preflights,observations}
POST /api/tasks/:id/release-manifests
  {version,revisionId,buildOperationId,title,changeSummary,rollbackPlan}
  => {task,manifest}
POST /api/tasks/:id/release-preflights
  {version,manifestId}
  => {task,preflight}
POST /api/tasks/:id/release-links
  {version,manifestId,requestId}
  => {task,link}
POST /api/tasks/:id/release-links/:linkId/readback
  {}
  => {observation}
POST /api/tasks/:id/release-links/:linkId/confirm
  {version,expectedRevision,manifestDigest}
  => {task,observation}
GET /api/shipyard/targets
GET /api/shipyard/targets/:targetId/runs
GET /api/shipyard/targets/:targetId/runs/:executionNumber
```

所有请求继续遵守本机 Host/Origin/JSON/乐观锁规则。不接受自由路径、shell、URL、身份、目标或批准人。confirm 仅代理本地演练实例的 `activate` 步骤，并重新核对清单、Conduit 当前修订和步骤负责人资格；显示并保存本地替代身份，不声明真实业务批准。真实 Shipyard 审批只读展示已观测信息，不提供批准按钮。

## Conduit v2 交付

服务端固定工作区/身份/URL 从 `.local/conduit-stage4/runtime.json` 读取，不从 HTTP 输入。Conduit 负责校验、指纹、白名单、确认和持久尝试。工作台生成：

```
preflight: release.preflight / local-release://demo-demand / auto
activate:  release.activate / local-release://demo-demand / confirm / needs:[preflight]
verify:    release.verify / local-release://demo-demand / auto / needs:[activate]
```

每步固定 params `{manifest_id,manifest_digest}`。三个步骤都需要 owner，空负责人步骤登记明确标识的本地演练身份，已有不同负责人不覆盖。创建后通过现有 documents API 生成上线文档，文档审阅不等于动作批准；工作台可以展示文档及来源，不修改其事实。

Conduit 现有接口 detail 不暴露 execution_sha 时，桥接保存当前 flow_sha 及原步骤绑定指纹，不臆造执行指纹；当前预检包含 binding 与清单核对，确认仍由 Conduit 锁内资格判定。

## 提供方与协议

`createShipyardAdapter({executable,env,timeoutMs,maxOutputBytes,targets})`，`discover()/listRuns(targetId)/inspectRun(targetId,executionNumber)`。固定 Get/List CLI，严格归属与分页核对、状态白名单映射。结果 `historical:true,readOnly:true`；丢弃 params/result/raw，无法确定单一 commit 时为 null。

`createReleaseProvider({store,artifactRoot,secret,shipyard,resolveManifest,journalPath,expectedWorkspaceId})` 返回 `{server,listen,close,availability}` 等服务句柄。4146 只监听 loopback，由 index 组合启动。journal 永久绑定工作区；不匹配或非空旧日志缺绑定时拒绝接管。`resolveManifest(id,digest)` 返回当前核实的 manifest 及 `{directory,checks,limitations,eligible}`；目录是服务端既有工程归档，不接受 provider 请求里的路径。

POST `/invoke` 使用 Conduit HMAC `raw body || timestamp`、固定能力/目标和输入；持久 idempotency_key+请求指纹，先保存 unknown 占位，再执行自有动作。重复原键不重执行；同键不同内容拒绝。

GET `/status` 对空 body 与 timestamp 验签，只读取原 external_ref 对应记录/当前自有实例，不新发动作。统一结果 `{status,native_status,occurred_at,payload}`，payload 限定 summary/evidence_ref/manifest及实际技术事实。

`release.preflight` 保存真实检查结果；`release.activate` 在确认后调用现有 createPreview 服务固定业务构建，明确“本地发布演练”；`release.verify` 请求该实例的健康及版本头核实。服务重启后的激活实例失去可访问性，查询返回 unknown，不把持久 succeeded 当当前在线，也不自动激活。

`shipyard.observe` 对 `shipyard://demo-demand/test|prod` 仅调用固定只读适配器，params 只接受 `execution_number`；execution_ref 对应该次历史读取，返回事实仍明确 historical，不调用云端发布。真实发布回读和本机演练之间不得混用。

## 交付依据

需实际跑通工作台 → Conduit → 本机真实产物 → Conduit 回读，并保存版本清单、预检、演练确认和 HTTP 核验；独立验证绑定实际版本。真实 Shipyard 至少一次只读运行及阶段回读。测试必须覆盖来源漂移、旧修订确认、未完成预检、重复请求、回执不明、服务重启和状态映射，不能只断言自造对象。

Sites 只发布能力、流程与证据摘要，保留原项目及访问范围；不包含云端业务正文、凭据、本机数据库或真实操作入口。
