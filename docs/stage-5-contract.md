# 阶段五：反馈、排障与跨项目执行契约

2026-11-14。用户授权核实真实日志、监控和反馈，接通版本关联、复现、返修、验证与结果回读，同时推进跨项目执行。本契约确定工程切片；全量线上、远端资源、多端及费用验收仍按六阶段计划保留。

## 事实与本轮验收

本机工作台、隔离 Conduit `/healthz`、平台自有前端演练可读。真实云端有两个同名 demo 服务但处于不同集群和命名空间、使用不同镜像；必须保留精确运行身份。Sentry、Grafana、云日志服务、反馈入口成熟度以本次实际读取为准，不因配置存在称已接通。

独立角色已在第三阶段第二版固定产物复现390px业务页横向溢出，属于新增移动体验目标。保留旧发布清单和原列表恢复目标，创建关联新任务；不制造故障，也不重算已关闭历史问题。

本轮必须实际验证：真实只读观测与局限 → 原发布版本关联 → 新目标分流 → 旧产物同场景复现 → 明确授权的返修新成果 → 固定检查及构建 → 独立同场景复验 → 版本匹配的当前结果回读。技术解决不代表业务验收或生产发布。

## 分工与文件归属

- 反馈模块、迁移和统一 API：后端 Agent，新增 `feedback-store.mjs`、`feedback-manager.mjs`；整合 app/index/store/schema5/package。
- 本机观测：提供方 Agent，新增 `telemetry-adapter.mjs`、测试及说明；在 release-provider 增加仅服务端可调用的 `observationTarget(manifestId)`，从当前自有实例映射取地址，不能信任请求 URL 或旧观测 URL。
- 云端只读：核查 Agent，新增 `observability-cloud.mjs`、测试及说明；执行固定 kubectl/Get 日志摘要，不输出正文。具体目标以核查锁定登记。
- 跨项目：执行 Agent，新增 `execution-store.mjs`、`execution-manager.mjs`、`execution-targets.mjs`、`execution-claims.mjs` 及测试；持久 claim 与 engineering 共享，相关最小修改由此 Agent 负责。与后端直接对齐组合。
- 前端 Agent：types/api/新 FeedbackPanel、ExecutionPanel、TaskDetail、styles及 workbench/DESIGN；不改服务端。
- 真实业务返修由独立 Agent处理已复现横溢；root先捕获旧成果再通知改动。原有dirty保留。
- root统一真实联调、证据和原Sites发布；不为方便自动创建业务工单、生产批准或云端写入。

## 观测、关联与反馈 API

采用 `.scratch/stage5-verification/architecture-proposal.md` 中 Signal、Association、Incident、Investigation 的对象形状和下列路径。事实、候选、假设和人工报告分别标注；不接收自由命令、URL、文件读取路径或原始 provider payload。

```
GET  /api/observation-sources
GET  /api/signals
POST /api/signals
POST /api/observation-sources/:sourceId/collect
POST /api/signals/:signalId/route
GET  /api/tasks/:taskId/incidents
POST /api/tasks/:taskId/incidents/:incidentId/investigations
POST /api/tasks/:taskId/incidents/:incidentId/resolve
```

人工 Signal 输入固定字段 `{sourceId:'manual-feedback',sourceEventId,requestId,occurredAt,title,summary,severity,scenario,expected,actual,evidence,versionHint}`。evidence为不执行的文字引用和 SHA，不能触发读取路径。自动 collect 输入 `{requestId,manifestId?}`，只接受登记源。sourceEventId去重，同事件不同内容409；请求与内容指纹持久关联。失败查询保留 `unknown/unavailable` 与原因，不断言业务故障。

Association `exact` 是服务端核对原任务→清单→成果→构建→产物关系后的身份结论，依赖客户端或人工报告的事实来源仍单列。人工提供 manifestId不自动精确：至少核对 report声称的 revision/source/artifact、清单digest及原任务；自动本机回读还须匹配响应正文及版本头。云端 deploymentUID/podUID/imageID可精确到运行实例，未有源码映射时不能精确到当前任务；短tag仅候选。身份精确不证明因果。

Route 输入 `{requestId,route:'original-task'|'new-task',taskId,version,newTask?}`，其中taskId为原关联任务。newTask沿用Task必填字段。原目标路由要求当前范围仍一致；新目标创建与 incident 链接在同一事务完成。Incident保留originTaskId/originRevisionId/originManifestId，taskId为处理任务；不移动旧成果。

Investigations首轮允许固定外部执行报告导入，必须显示 `origin:'external-report'`，不能宣称工作台自动驱动浏览器。输入：

```
{version,requestId,kind:'reproduction'|'repair-validation'|'effect-readback',
 revisionId,buildOperationId?,recipeId:'demo-mobile-390'|已登记场景,
 baselineEvidenceId?,outcome:'reproduced'|'not-reproduced'|'passed'|'failed'|'unknown',
 facts:{viewportWidth?,scrollWidth?,clientWidth?},
 evidence:[{reference,sha256}],limitations:[string]}
```

只接受已登记recipe和可解释尺寸规则：390px复现必须scrollWidth>clientWidth且clientWidth=390；修复passed必须clientWidth=390且scrollWidth<=390，仍明确其观测来自外部报告。任务、revision、成功build和artifact均由服务端重新关联；未知报告不算成功。reproduction可引用原关联任务的真实旧成果/构建，repair-validation必须处理任务当前成果，包含与旧成果不同的真实代码指纹、同recipe和baseline证据。effect-readback通过 telemetry 对处理任务所选真实预览或演练实例核实，不能用一般verify替代场景复验。

解决输入 `{version,resolutionRevisionId,verificationId,repairValidationId}`，要求：当前处理任务未归档、范围一致；新代码有实际变化；同版成功verify；匹配原复现且passed的repair-validation；当前源码重新核对。解决只表示技术处理有依据，业务验收另列未核实。

本机适配器 `createTelemetryAdapter({conduit,releaseProvider,getReleaseProvider,store,fetchImpl})` 提供 `sources()/collect(sourceId,{manifestId})`，返回安全观测字段 `{sourceId,kind,environment,classification,title,summary,severity,state,observedAt,occurredAt,facts,versionHint,evidence,limitations}`。可通过注入 getter在启动后访问 provider。工作台健康可用固定同源配置；Conduit从受限runtime取得固定base及/healthz。健康核对JSON结构、字节上限、Content-Type、超时及禁止重定向；旧实例离线不自动激活。

## 跨项目计划与占用

采用提案的 ExecutionProject / ExecutionPlan / Attempt / StepReceipt / Claim 形状，新增读取登记与计划路径：

```
GET /api/execution-projects
GET /api/executors
GET /api/resources
GET /api/plan-recipes
POST /api/tasks/:taskId/execution-plans
POST /api/tasks/:taskId/execution-plans/:planId/run
GET /api/tasks/:taskId/execution-plans
GET /api/tasks/:taskId/execution-plans/:planId
POST /api/tasks/:taskId/execution-plans/:planId/recover
POST /api/tasks/:taskId/execution-plans/:planId/cancel
```

固定配方 `conduit-provider-contract`：MarchingOn实际固定Node检查并产生不可覆写v2计划/签名契约工件 → Conduit实际固定离线签名/领域检查，消费同工件经原计划validate/diff只读验证 → 回读receipt核对实际消费digest和两端source digest。不能只运行两个目录检查就称跨项目。允许绑定既有明确delivery作验证，但不修改发布计划/确认/尝试。无HEAD的MarchingOn显式内容基线，head=null；Conduit保留当前Git版本与dirty。执行目标快照供计划使用，不必先侵入原engineering revision的Git契约。

创建计划输入 `{version,requestId,recipeId,deliveryId}`；服务端捕获两端内容快照及固定能力配置、runtime身份、工作区与交接delivery，冻结plan。run/recover绑定同plan和输入；recover只恢复经过核对的失败/阻断步骤，成功步骤工件重验后复用。未知不可绕过。实际命令、路径、隔离target/cache目录及环境由登记固定，HTTP不能覆盖。

副作用前持久占用，所有工程和跨项目动作共用全局保守串行guard。重启死owner只说明中断，不证明自有子进程停止；claim保留unknown，未核清前所有冲突动作拒绝。无TTL自动释放。至少记录owner实例nonce、子进程组/回执及可复查证据；只终止归属明确的平台自有进程，不清理业务dirty。不支持可信回收的场景就保持阻断并说明缺口，不能标已恢复。

首轮均为本机执行端，不称远端资源已接通；耗时、归属和用量可以记录，费用无接口则null，不能填0冒充免费。固定检查允许写其登记缓存或本仓.local；不得写Conduit业务源码或原生产配置。

## 兼容与最终验证

schema5导出增加signals/associations/incidents/investigations/plans/attempts/claims，保留全部阶段1–4记录。所有HTTP写入延续Host/Origin/JSON/乐观锁。真实环境核查和新UI失败场景、错误版本、重复事件、同键异内容、旧范围、部分失败、未知占用、进程重启与显式恢复都要有独立行为依据。只做有意义测试，不写字段自证测试。

独立Agent复验实际390px旧失败与新版结果，不将外部报告标为自动机器事实。Sites只发布成熟度、流程、摘要及剩余任务，不含云日志、业务正文、身份、密钥、本机数据库或操作入口；原脑图bytes、CSP、sandbox与访问范围保持。
