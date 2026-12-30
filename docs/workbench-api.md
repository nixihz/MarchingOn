# 本地工作台接口约定

版本：0.8.0，2026-12-29。实现目录 `apps/workbench`，项目库为 schema10，已有工作区或首次创建工作区后根库为 schema12，任务与治理导出保持 schema8。服务默认 `127.0.0.1:4140`，Node.js 24 内置 SQLite；单用户本地运行，不暴露公网或当作组织权限系统。当前覆盖任务与输入、只读 Agent 分析、登记工程目标、成果版本、固定检查与构建、产物预览、定位反馈、人工证据、发布清单、Conduit 本机演练、Shipyard 历史回读、版本关联的观测调查、登记项目之间的契约工件执行，以及知识复核、能力评测、模板实例与按证据派生的上手进度。真实生产发布与通用远端执行未接通。

分析 `Run` 仍只提供建议。工作台另有受限的代码实现工具：Codex 接收冻结输入并生成结构化变更，手动流程由操作者审阅后应用到登记演练副本。任务验收的限次返修允许在一次明确范围授权后自动应用并复验，生产发布仍未接入。工程脚本通过独立连接器在本机运行，工作树不能视为操作系统沙箱。

## 工作区目录

`GET /api/teams` 返回 `{subject,teams}`，限本人所在工作区。每项包含 `id,name,version,admin,slug,prefix,members,groups,projects`。仅列本人可读的项目，只有项目负责人可见该项目的授权名单。工作区请求不带项目选择器，MCP 不提供目录写操作。

`POST /api/teams` 接受 `action,requestId`。`create` 传 `name`；其余操作另传 `teamId,version`。管理员使用 `settings(slug,prefix)`、`addMember(subject,name)`、`removeMember(subject)`、`saveGroup(groupId?,name,subjects)`、`removeGroup(groupId)`、`createProject(name)`、`attachProject(projectId)`。项目负责人使用 `grant(projectId,kind,target,role)`，`kind` 为 `member` 或 `group`，`target` 为用户 ID 或组 ID，`role:null` 移除该项。成功与同输入重放均返回 200 和最新目录。版本冲突、请求标识复用冲突、移除最后负责人返回 409。详见[工作区接入和升级](project-access.md)。

工作区项目在 `GET /api/projects` 中提供 `teamId,teamName,access`，不再使用旧项目创建和外部分组接口。`canAttach:true` 表示当前身份有资格将该旧项目纳入本人管理的工作区。旧接口如下。

## 项目空间

所有项目级接口共用下列范围规则。用户身份、个人 Token、健康检查是实例级入口。托管 MCP 不提供创建项目、管理链接、上传资料或修改成员的工具。

- `GET /api/projects` 返回 `{projects,legacyProjectId,multiple}`。仅列本次身份可读的项目，没有可读项目时返回 403。`legacyProjectId` 是可见的原项目 ID，否则为 `null`；`multiple` 表示实例内有多个项目，不是当前身份的可见数。项目包含 `id,name,rootPath,canCreateProject,access?`；新建项目另有 `managed:true`，`rootPath` 为空，不能提交本机路径。
- 通过 `X-MarchingOn-Project: <ID>` 或 `?project=<正式 ID 或精确名称>` 选择项目，作用于任务、工作记录、手册、流程、接入、知识、成员、执行及导出等业务接口。目录查询指定范围时只返回选中项。多个位置指定项目必须一致；空值、重复参数、冲突或未授权均不回退到其他项目。
- 旧单项目调用仍可省略范围。多项目时，Mono 发布路径、任务创建和成员操作的 `projectId`、工作记录的 `project` 均可确定项目。只传任务 ID 的旧链接和接口在获权项目中查找唯一可读任务，指定项目后不跨库寻找。没有项目的列表、搜索及其他无法定位的请求返回 `409 project_required`。
- `POST /api/projects` 必须在请求头或查询参数中指定来源项目，JSON `{requestId,name,ownerGroupId?,importId?,importDigest?}`。名称 1–100 个字符，去首尾空格，按 Unicode NFKC 和小写查重，不得使用 UUID 或只读资料 ID。启用组授权须从本人在来源项目担任负责人的组中选一个；未启用时不得指定组。实例最多 64 个项目，含原项目。
- `POST /api/project-links` 同样显式指定来源项目，JSON `{requestId,targetProjectId,importId,importDigest}`，目标为另一已建的 `managed` 项目。原上传人须能管理两边的项目，快照在来源库仍有效且完整指纹一致。创建时关联使用同样的原始版本，不接受转授链接。
- 两个写接口均返回 `201 {project,requestId,sourceProjectId,reused:false}`；原操作者用同一请求标识和输入重放返回 200 和 `reused:true`。同键异输入或已关联同版本返回 409。请求标识为 8–128 位字母、数字、下划线或连字符，回执不明须保留原来源、标识和输入。详见[创建权限与备份恢复](project-access.md)。

## 项目成员与权限

[配置、接入条件和升级](project-access.md) · [权限矩阵](architecture.md#项目权限矩阵rbac)。每次调用按所选工作台项目鉴权，不接受客户端指定的操作者、所属组或权限。

- 未启用时原项目保留原访问范围，新增项目仅创建身份可见，`/api/project-access` 返回 404。已启用时，`GET /api/projects` 在组授权项目上增加 `access:{version,memberships,permissions}`，只含本人的组关联及去重权限。缺少项目读取权限返回 403，不返回业务数据。个人资料、个人 Token 列表及撤销仍按本人验签，签发还需项目读取权限。
- `GET /api/project-access[?before=N]` 返回 `{projectId,summary,groups,events,hasMore}`。summary 同 access；负责人可查看目录及每组当前角色（未关联为 null）、倒序审计（每次最多 30 条，before 不含该版本）。其他成员只能查看本人摘要，目录与审计为空，不能翻页。
- `POST /api/project-access` 使用工作台写入来源校验和 JSON `{projectId,version,requestId,groupId,role}`。role 是 Owner、Maintainer、Member、Viewer 或移除关联的 null。仅负责人可提交；必须是已登记组且确有变更。错误输入返回 400，越权或跨项目返回 403，旧版本、请求标识冲突或移除最后负责人返回 409。
- 成功返回 200 和 `{projectId,version,requestId,groupId,previousRole,role,actor,at}`。版本从初始化的 1 起递增。actor 为操作者摘要或初始化的 system。同一授权操作者以原版本、请求标识、组及角色重试返回原回执，不重复写入。结果不明先按请求标识核对审计，禁止换标识自动重发。

## 当前用户 API（托管版）

`GET /api/me` 返回 `{displayName, avatarUrl}`，响应使用 `Cache-Control: no-store`。没有可展示的平台头像时 `avatarUrl` 为 `null`。接口不返回邮箱、用户标识、组权限或原始令牌，本地模式返回 404。

托管任务 API 同样要求有效的托管平台逐请求签名，现有来源检查和业务限制仍适用。无效或缺失签名返回 401，验签服务不可用返回 503；容器直接健康检查 `GET /api/health` 不要求签名，但公钥未就绪时返回 503。详见[托管说明](hosted.md)。

## 个人工作记录

个人工作记录不改变任务导出版本。托管版从验签用户或个人 MCP Token 解析操作者，本机工作台共用本机身份。新任务由服务端写入 `visibility=private` 与创建者摘要。详情、关联读取和导出对其他身份返回 404。旧任务保留原范围，接续工具标记为 `legacy`。个人记录通过新任务的 `source` 引用旧任务。

`POST /api/work/records` 对应 MCP 的 `record_progress`。每次传 `project,requestId,kind,text`，项目取工作台 ID 或名称，标识为 8 至 128 位字母、数字、下划线或连字符。首次传 `title,goal`，可传 `source,setupId`。新任务省略 `setupId` 时标记为 `workOnly=true`，支持记录与查阅，工程执行请求返回 `409/work_only`。显式绑定时核验工程配置。后续传 `taskId,scopeVersion`。有流程依据时传 `basis={manualVersion,workflowId,workflowVersion}`。

| kind | 约定 |
| --- | --- |
| goal、progress、blocker | 保存目标、进展或阻塞事实 |
| decision | 必填 `topic,reason`。同主题存在不同结论时提示复核 |
| artifact | 必填 `reference`，说明成果位置与版本 |
| next_step | 可传 `attention=decision` 或 `acceptance`，标明需要人处理的事项 |
| correction | 必填有效记录 ID `replaces` 和 `reason`。传 `resolved=true` 可关闭阻塞或下一步 |

成功返回 `{task,recordId,reused}`。同一操作者用原请求标识重放相同输入时回读原记录。不同输入、旧范围、归档、旧工作台共享任务或失效的纠正目标返回 409。常规追加只递增任务修订号。接续摘要按当前范围计算，历史记录保留。回执未知时按原标识核对。

## 任务验收清单

2026-11-17 增量沿用 schema8。旧任务没有 `acceptanceRecords` 时按空清单读取；确认清单、追加判断、任务修订、活动及请求回执在同一事务保存。客户端通过以下入口操作，不直接修改内部记录。

| 接口 | 输入或返回 |
| --- | --- |
| `GET /api/tasks/:id/acceptance` | 当前清单、成果、逐项状态、证据候选及历史 |
| `POST /api/tasks/:id/acceptance/checklists` | `{version,requestId,confirmedBy,items:string[]}` |
| `POST /api/tasks/:id/acceptance/judgments` | `{version,requestId,checklistId,itemId,revisionId,verdict,judgedBy,rationale,evidence}` |
| `GET /api/tasks/:id/acceptance/requests/:requestId` | `{receipt,task}`；未找到回执时 `receipt:null` |

写入返回 `{task,acceptance,receipt,reused}`。`receipt` 包含 `requestId,kind,recordId,taskVersion`，`kind=checklist|judgment`。同请求标识与相同输入重试只回读原记录，异输入复用返回 409。归档任务拒绝新写入；任务修订冲突不会覆盖已有记录。写入完成但回读期间持续变化时，`409/acceptance_changed` 可能已有持久回执，客户端必须保留原请求并核对，不能当作未保存。导出期间版本变化返回 `409/export_changed`，重试只读取新的一致快照。

确认清单将条目去首尾空白后按换行连接为 `task.acceptance`，条件与任务文字只有一个生效来源。文字变化才递增 `scopeVersion`，已有上下文与成果按原规则失效；文字不变时允许用既有成果重新选择证据。每次确认产生新清单，旧判断不自动继承。新上下文包和 Agent 继续消费任务验收文字，无需另一套条件摘要。

读取返回 `taskId,taskVersion,scopeVersion,readOnly,currentRevision,checklist,checklistStale,items,evidence,checklists,judgments,summary`。`summary` 分别统计 `total,pass,fail,unverified,needs_judgment`。每项包含条件、当前状态、原判断及 `invalidReasons`；历史判断还带 `effective`。旧判断保留原结论与证据快照，当前有效性由服务端重新核对。

`verdict` 为 `pass|fail|unverified|needs_judgment`。`evidence` 输入只接受 `{kind:"engineering"|"browser"|"manual",id}` 的数组；技术结果、摘要、归属及可用性均由服务端读取已有记录，不能由客户端自报。通过要求有可用且通过的证据，不能使用失败、未知或进行中的记录。技术通过不会自动产生业务判断；确认人与判断人均为本机声明。

当前成果为同任务、同范围中最后持久保存的成果，同时间记录也有确定顺序。工程候选仅使用该成果的回归与构建；同动作的新操作、同场景的新浏览器报告取代旧候选。构建候选核验固定产物目录及摘要；任务证据通过 `taskReports()` 和 `taskEvidence()` 核验持久报告、原始用途、数据库归属及截图，并要求关联最新且可核验的构建。`check-proof` 只能经 `proofEvidence()` 按候选、证明和验证侧核验。原件下载保留原始字节与摘要。产物或报告缺失、改变会使相关判断失效。新浏览器报告保存持久顺序，同毫秒生成或重启也不能用旧成功遮住新失败。人工证据要求同范围且 `artifactVersion` 精确匹配当前成果 ID 或完整源码摘要，保留人工来源标识。

任务范围、当前清单、当前成果或证据适用性变化后，旧判断不再支撑当前通过。验收针对固定成果记录，不自动证明未登记的工作目录变化、生产发布许可或实际采用；也不修改任务状态。任务导出包含验收历史与导出时的有效性，证据引用不等于已经把外部附件打包进 JSON。

## 验证失败后的限次返修

入口归于当前任务的验收。服务推导目标、上下文包、可写范围和验证计划，启动输入只能选择已有条目与技术失败证据。新记录独立保存在 SQLite 中，不以浏览器缓存控制预算或执行状态。

| 接口 | 输入或返回 |
| --- | --- |
| `GET /api/tasks/:id/acceptance/repair-options` | `{taskVersion,checklistId,revisionId,bundleId,target,evidence,reasons,activeRepair}`，包含可写范围与阻断原因 |
| `POST /api/tasks/:id/acceptance/repairs` | `{version,requestId,checklistId,itemId,revisionId,evidence:{kind,id},authorizedBy,maxRounds,instruction?}` |
| `GET /api/tasks/:id/acceptance/repairs` | `{repairs}`，按保存顺序回读运行 |
| `GET /api/tasks/:id/acceptance/repairs/:repairId` | `{repair}` |
| `GET /api/tasks/:id/acceptance/repair-requests/:requestId` | `{receipt,repair}`，没有对应记录时为 `null` |
| `POST /api/tasks/:id/acceptance/repairs/:repairId/stop` | `{requestId}`，登记停止意图 |

启动和停止返回 `202` 及 `{repair,reused}`。相同标识与输入回读原运行，异输入复用标识返回冲突。启动前客户端保存原请求与输入；回执未知时核对同次请求，不换标识重发。授权人是本机声明。

`maxRounds` 为 1、2 或 3，启动后不可增加。`evidence.kind` 仅接受 `engineering|browser`；必须是当前成果的可用明确失败。工程失败须有固定命令失败码与非零退出码，浏览器须有完整失败结论并能核对报告与截图。人工证据、过期证据或异常造成的未知结果不能触发自动修复。

运行包含 `id,taskId,runVersion,createdAt,finishedAt,authorization,state,rounds,currentRevisionId,sourceDigest`。授权记录固定清单、条目、初始成果、范围、上下文与目标指纹、可写文件、场景、初始失败及轮次上限。每轮保存输入诊断、代码建议、成果、工程操作和浏览器报告引用；每步先保存执行意图，再调用已有工具，返回后保存真实引用。

`state.kind` 为 `active|stopping|finished`。活动阶段为 `propose|apply|snapshot|verify|build|preview|browser|project-checks`。终态 `outcome` 为 `ready_for_acceptance|exhausted|stopped|blocked|interrupted`，含具体原因及错误码。`rounds.length` 是已消耗预算；生成建议前登记本轮，生成失败也不退还次数。

一轮依次执行建议、受限自动应用、成果捕获、固定回归、构建、预览和两个登记场景；任务绑定项目检查时，再执行完整检查集合，轮次中保存 `projectCheckRunIds`。只有明确的回归、构建或浏览器检查失败允许在预算内开启下一轮。所有技术检查通过后进入 `ready_for_acceptance`，不调用业务判断写入接口。代码和资料变化仍遵循原新鲜度检查，不能绕过过期上下文。

同一服务同时只允许一个活动返修。手动冲突入口拒绝新的执行，原有工程 claim 继续控制实际副作用；不会整轮持有 claim 导致子动作自锁。停止先持久保存 `stopping`，取消本进程拥有的子动作并核对退出。已应用文件保留，未知占用不释放。服务重启将未完成运行置为 `interrupted`，不自动续跑或重发无回执步骤。任务导出包含返修记录，并核对任务和返修版本一致性。

## 缺陷转为项目检查

候选由成功限次返修的原浏览器失败和最后成功轮推导。客户端不传命令、路径、新旧构建或自由断言。首版使用已登记浏览器场景，通过归档构建双向重跑证明有效性。

| 接口 | 输入或返回 |
| --- | --- |
| `POST /api/tasks/:taskId/project-check-candidates` | `{repairId,requestId}`，提出候选 |
| `GET /api/project-setups/:setupId/checks` | `{candidates}`，含来源、证明、拒绝和配置采用记录 |
| `POST /api/project-check-candidates/:candidateId/proofs` | `{requestId}`，开始双向验证 |
| `POST /api/project-check-candidates/:candidateId/proofs/:proofId/stop` | `{requestId}`，停止本次双向验证 |
| `POST /api/project-check-candidates/:candidateId/reject` | `{requestId,reason}`，记录拒绝原因 |
| `GET /api/project-setups/:setupId/check-adoptions/:candidateId` | 核对可采用的候选、证明、原配置和拟启用配置摘要 |
| `GET /api/tasks/:taskId/project-check-runs` | 当前绑定、必跑检查、运行记录与阻断原因 |
| `POST /api/tasks/:taskId/project-check-runs` | `{revisionId,requestId}`，运行当前配置完整检查集合 |
| `POST /api/tasks/:taskId/project-check-runs/:runId/stop` | `{requestId}`，停止本次任务检查 |
| `GET /api/project-check-requests/:requestId` | 回读原项目检查请求，未保存时返回空回执 |

候选固定原任务、返修、清单、条目、原失败断言与新旧构建链。双向验证只读取归档产物，不回滚源码。证明要求同一检查身份、同一浏览器身份、旧版本重现原失败断言且修复版本完整通过；两边均通过、错误断言、超时、异常和空报告均不形成有效证明。

浏览器报告增加用途 `manual-current|check-proof|task-check` 与检查实现身份。旧版报告保持可读，不能补写执行时不存在的实现指纹。`check-proof` 报告只用于检查有效性证明，不进入当前验收证据和自动返修来源。

维护者通过原项目配置启用接口提交 `expectedActiveRevisionId` 和 `checkAdoption:{candidateId,proofId}`，同时提交拟启用配置的 `expectedConfigDigest` 及维护声明。服务在同一事务核对原配置、候选、证明和拒绝记录，再生成新配置与幂等回执。配置中的检查引用是采用事实，不另存一份可变的“已批准”状态。

已采用的候选不能再运行证明或追加拒绝。检查实现更新后，从原成功返修提出新实现版本并重新双向验证。审阅返回 `adoptions`（本次启用的候选与证明）、`replacements`（被替换的检查版本）和 `missingReplacements`（仍缺新证明的来源）。同一配置有多项过期检查时，必须补齐整组证明后一次启用；服务保留未变检查及历史配置，不接受缺项替换。

任务检查绑定具体配置、成果、构建与完整检查集合。任务验收保存 `pass` 前要求当前绑定检查全部通过，读取判断时再次核对适用性。技术通过不生成业务判断。任务检查中的明确失败可以接回限次返修；未知结果停止。没有绑定检查的旧任务继续遵循原验收规则。

所有写请求保留原标识。证明或任务检查中断后保留已有报告，重启不自动重跑。报告与截图通过数据库中的摘要锚点核验；构建或检查实现变化使对应引用失效，不能凭已有成功终态继续放行。活动报告转为终态时先登记旧摘要、目标正文和新摘要，再原子替换文件并确认摘要轮换。若进程在文件写入后、数据库确认前中断，重启可从恢复意图完成；磁盘正文既不是旧摘要也不是新摘要时停止启动并保留原件。

任务和项目治理导出的 `projectChecks` 包含候选、证明、拒绝和检查批次。后续任务导出也包含其绑定及历史批次引用的来源候选，便于追溯到原缺陷；导出期间记录变化返回 `409 export_changed`，不返回混合版本。

## 对象

### 项目接入与任务继承（0.8）

项目配置由服务端统一登记。维护者核对当前有效值和来源后启用不可变修订；普通新任务在只有一个启用项目时自动继承，不接受模型、工具命令、路径或凭据覆盖。

```text
GET  /api/project-setups
GET  /api/project-setups/:id
POST /api/project-setups/:id/check {}
POST /api/project-setups/:id/activate
  {requestId,expectedConfigDigest,maintainer:{name,note?},expectedActiveRevisionId?,checkAdoption?}
POST /api/project-setups/:id/disable
  {requestId,expectedRevisionId,reason}
GET  /api/tasks/:id/effective-config
POST /api/tasks/:id/effective-config/adopt
  {version,revisionId,reason,requestId}
```

列表返回 `{setups}`，详情和检查返回 `{setup}`。`setup` 包含 `id,name,status,revision,check,disabledReason`；状态为 `unconfigured | active | disabled`。`check` 包含当前 `config,configDigest,provenance,checks,ready,status,checkedAt`，其中单项检查状态为 `ready | registered | blocked`。只读检查不运行业务脚本、发布或远端日志查询；`registered` 不等于连接和权限已经通过。

`config` 记录项目身份、统一登记指纹、上下文范围、运行宿主和模型、角色、Skill 版本、工程目标与工具，以及发布和反馈引用。`runtime.sources` 标明模型、宿主与提供方配置来源；提供方仅保留来源名称与指纹，不返回凭据或连接地址。运行身份指纹用于核对实际消费，不能当作能力评测结果。

启用返回 `{setup,revision,reused}`。同一 `requestId` 及相同输入返回原记录；复用该键提交不同输入返回 409。当前配置与 `expectedConfigDigest` 不符、准备期间状态或修订变化，或必要项未通过时，拒绝启用。manager 完成异步核验后签发一次性提交凭据，store 只接受与本次配置值、请求、状态和审阅依据匹配且尚未消费的凭据；回执重放先于凭据消费。维护者字段表示本机操作者声明，不代表组织任命或发布许可。停用采用修订乐观锁，历史配置仍可查询。

`POST /api/tasks` 可指定 `setupId`；省略时自动采用唯一已启用项目。存在多个启用项目时须选择项目；没有启用项目时继续使用旧创建路径。新任务保存 `projectBinding:{setupId,revisionId,revision,configDigest}`；旧任务和旧模板实例不回填。

生效配置返回 `taskId,mode,status,projectBinding,config,provenance,checks,maintainer,issues,updateAvailable,adoption`。`mode` 为 `legacy | project`，`status` 为 `legacy | active | drifted | disabled`。返回的配置是任务绑定值，检查状态来自当前观测。更新项目默认版本不会静默改写旧任务。

`adoption` 为 `{available,revisionId,revision,configDigest,blockedReasons:string[]}`。它只提供同一接入项目当前已启用、晚于任务绑定的新修订。无候选或任务没有绑定时，修订 ID、修订号及指纹为 `null`；候选被阻断时仍返回其版本信息与原因。当前检查未通过、候选与实际配置不符、项目停用、任务归档、活跃执行或未核清的执行占用均会阻止采用。

`adopt` 返回 `200 {task,config,reused}`，其中 `config` 为完整生效配置。`version` 是任务乐观锁，`revisionId` 必须仍是同项目当前启用的新版本，`reason` 必填且最多2000字符。manager 重新核对当前项目配置后签发一次性采用凭据，store 只在任务绑定、状态和回执事务内消费它；直接调用 store 不能提交自报为就绪的配置。成功后递增任务修订并保存包含前后 `projectBinding`、原因及请求标识的 `project.config.adopted` 活动。检查集合变化时同时递增 `scopeVersion`，让原清单、成果和判断重新核对；其他配置更新保持原范围语义。旧运行、旧上下文包或成果不被改写，不自动执行 Agent 或工程动作。同请求 ID、同输入重放不再修改绑定或追加活动，返回当下的任务及配置；异输入复用请求 ID 返回409。该入口不能把未绑定的历史任务迁入项目。

已绑定任务的上下文装配、成果捕获和工程操作可以省略 `targetId`。传入其他项目目标时返回 409。上下文、分析和工程动作在开始与结果写回前重新核对配置；停用、模型、宿主、方法或登记配置漂移会阻止继续。历史读取与停止自有执行保留。发布和反馈入口仍受原预检及审批规则约束；尚未纳入接入绑定的跨项目执行配方返回 `project_execution_unbound`，不能借该入口绕开项目配置。

完整使用方式与边界见 [统一项目接入](project-onboarding.md)。

时间为 ISO 字符串，任务及记录 ID 为 UUID；工程目标、来源和动作使用服务端登记标识。API 返回 JSON；错误为 `{error:{code,message}}`。

Project: `{id,name,rootPath}`。现有 `task.projectId` 继续标识启动时登记的 MarchingOn 工作台。业务项目通过 `task.projectBinding` 关联接入版本；API 不接受新目录。

Task:
`{id,projectId,title,goal,acceptance,owner,source,status,version,scopeVersion,createdAt,updatedAt,contexts,evidence,decisions,events,inspection,projectBinding?}`

- `status` 可取 `draft | active | blocked | completed | archived`。标为「已完成」后仍可补充记录或改回「进行中」，不改变验收结果。「已归档」限制后续写入，恢复时可直接选择「已完成」。
- `version`：每次成功修改递增；写入需提供预期版本，冲突返回 409。
- `scopeVersion`：修改目标、验收或上下文后递增。证据和决定绑定创建时的范围版本；历史记录不删除，返回 `stale`。
- Context：`{id,title,source,notes,createdAt}`，来源引用由人记录，不自动抓取或执行。
- Evidence：`{id,title,source,artifactVersion,result,notes,scopeVersion,stale,createdAt,origin:"manual"}`；`result=pass|fail|unverified`。人工登记必须有来源与成果版本，不能被称为自动测试。
- Decision：`{id,question,context,answer,resolvedBy,resolvedAt,scopeVersion,stale,createdAt}`；未回答为 `answer:null`。已有回答不可覆盖；范围变化后应建立新决定。
- Event：`{id,type,message,createdAt}`，由服务记录，不能直接篡改。
- Inspection：`{status:"ok"|"unavailable",head,branch,dirty,changedFiles,observedAt,message}`；`changedFiles` 是 `{status,path}[]`。没有提交时 `head:null`，失败 `dirty:null`，不能伪报干净。查询不代表环境或 Agent 就绪。

### 上下文包

Source：`{id,title,path,origin,available,sha256,bytes,error}`。仅来自服务端登记目录，列表不返回正文；HTTP 不能提交任意路径或 URL。

Bundle：
`{id,taskId,taskVersion,scopeVersion,createdAt,digest,taskSnapshot:{title,goal,acceptance,contexts},sources:[{id,title,path,origin,sha256,bytes,content}],warnings,stale}`

至少选择一项来源，每份最多 64 KiB，总量最多 192 KiB。缺失、不可读、链接越界或无效文本拒绝打包并说明原因。保存后不可覆写；`digest` 覆盖输入快照与资料正文，范围改变时 `stale` 为真。运行前重新核对来源指纹，磁盘内容变化时要求重新打包。

### 分析运行

Run：
`{id,taskId,bundleId,bundleDigest,scopeVersion,role,requestId,parentRunId,status,createdAt,startedAt,finishedAt,hostId?,hostVersion,runtimeFingerprint?,skillVersion,hostThreadId,error,result,events,usage,stale}`

- `role`：`analyst | reviewer`，分别为任务分析、独立方案检查。
- `status`：`queued | running | succeeded | failed | cancelled | interrupted`，只描述本次运行，不描述业务交付状态。
- `result`：`{summary,findings:[{severity:"info"|"warning"|"critical",detail,sourceIds}],nextSteps,limitations}`。资料引用 ID 必须属于当前输入；结果是建议，不自动成为通过证据或人工决定。
- 检查角色必须引用同任务、同包中成功的分析运行。输入要有目标和验收，归档任务及过期包不能启动。
- `requestId` 在本地数据库中全局唯一；同一任务、修订、包和角色等输入可幂等查询原运行，不同输入不能复用该 ID。每次仅允许一个本地活跃运行。
- 输入与方法版本在启动时固定，后续任务范围变化不改写原输入，返回结果按范围标记 `stale`。
- 本机启用试点后，`GET /api/capabilities?taskId=...` 只为未绑定项目配置或模板的任务返回 `reviewHost`。`POST /api/tasks/:id/runs` 可在 `role: "reviewer"` 时带 `hostId: "claude-code"`，固定执行配置指纹且不向 Codex 回退；缺省仍为 Codex。明确的宿主选择属于幂等输入；关闭试点后，同请求仍可回读已有记录。

### 环境发现与工程目标

`GET /api/codetree` 返回：

```text
{
  version: string | null,
  observedAt,
  status: "ok" | "unavailable",
  features: [{
    name, dirName, branch: string | null, base: string | null,
    mainProject: {name,path,branch,isDirty,error} | null,
    modules: [{name,path,branch,isDirty,error}]
  }],
  error: string | null
}
```

模块的 `branch` 可为空，`isDirty` 为 `boolean | null`；缺字段、查询错误或分支未知时返回未核实状态，不以 `false` 冒充干净。当前连接器仅验证 codetree `0.7.1`，使用服务端固定二进制 `/opt/homebrew/bin/codetree` 与配置 `/path/to/workspace/.codetree.yaml`。实际调用版本查询及 JSON 环境列表，不开放创建、更新、删除或 attach。HTTP 不能提交 codetree 配置、命令或任意环境路径。

ExecutionTarget：
`{id,name,rootPath,expectedBranch,baseHead,origin,actions:[{id,label}],available,error}`

- 来源 `registered-existing-checkout` 表示平台登记的已有代码现场，不表示由 codetree 创建或管理。
- `available` 来自真实 Git 核对：目录是登记仓库根、当前分支符合预期、基线属于当前 HEAD 的历史。它不证明 Node、依赖和所有工程命令已可运行。
- HTTP 只能选择服务端登记的目标与动作。目录、分支、基线、代码指纹范围、命令、环境和产物位置均由服务端配置。
- 当前目标为 `demo-demand`，目录 `/path/to/workspace/demo-demand`，分支 `develop`，基线 `483a5edc160ff146364dac865b9626a8fb201d43`。codetree 发现集合与可执行目标集合分别返回，不能互相替代。

### 代码成果

Revision：
`{id,taskId,targetId,bundleId,scopeVersion,createdAt,baseHead,head,branch,digest,files,changedFiles,implementationRef,stale}`

- `implementationRef` 为最多 500 字的非空实现依据。成果必须引用同任务当前范围的上下文包；保存时递增任务 `version`，不改变 `scopeVersion`。
- `files` 为 `{path,sha256,bytes,deleted?}[]`。包含登记范围中已跟踪及未被忽略的新增文件；已跟踪文件被删除时记录 `sha256:null, bytes:0, deleted:true`。不跟随符号链接，不读取仓库外文件，不返回源文件正文。
- `changedFiles` 为 `{status,path}[]`，保留 Git 状态；完整版本依据为 `digest`，不能用不含未提交修改的 HEAD 替代。
- 当前指纹范围含 `frontend`、`packages`、`patches` 及登记的构建配置、锁文件和设计规范，具体清单见 `server/engineering-targets.mjs`。登记范围以外的文件不受此指纹覆盖。
- 保存后不可覆写；任务范围变化时 `stale:true`。源码新鲜度在工程动作与反馈关闭前重新核对，不由 `stale` 代表持续监测。
- 读取上限为 20,000 个文件，单文件 32 MiB、合计 256 MiB。捕获前后比较路径清单，并在末轮复查文件元数据；发现内容、清单或 Git 版本变化时拒绝捕获，不宣称操作系统级原子快照。

### 工程操作

Operation：
`{id,taskId,targetId,revisionId,scopeVersion,actionId,requestId,status,createdAt,startedAt,finishedAt,exitCode,log,error,result,stale}`

- `status` 为 `queued | running | succeeded | failed | cancelled | interrupted`。先持久登记再执行；后台状态更新不覆盖任务对象。
- `actionId` 仅可为目标登记的动作，当前为 `verify | build | preview | preview.stop`。`verify` 执行固定回归脚本，不等于独立 Agent 审查或业务批准。
- `requestId` 为 8–128 位字母、数字、下划线或连字符，在工程操作表中唯一。同任务、目标、成果和动作重放同 ID 返回原操作，任务修订变化不使原请求重新执行；其他输入复用该 ID 返回 409。首次登记仍核对任务 `version`。
- 当前同一数据库只允许一个活跃工程操作，避免共享现场与产物争用；这是本机实现限制，不是团队任务调度能力。
- 执行前核对目标归属、任务范围和完整代码指纹；检查与构建执行后再次核对。缺少命令、源码漂移、超时、超量输出或非零退出均保留失败。
- `log` 最多保留末尾 50,000 个字符并按凭据模式脱敏；`ownerPid`、请求指纹和凭据不对外返回。工程命令默认 5 分钟超时、1 MiB 输出上限，以服务端登记为准。
- `result` 可为 `null`，或包含 `report:string`、`artifactDigest:string`、`files:number`、`bytes:number`、`previewUrl:string`、`previewAvailable:boolean`。字段按实际动作返回，不能把某个成功动作当作其他能力已通过。
- 取消只终止当前服务持有的自有进程组，不接管其他服务或任意 PID。归档任务禁止新成果、新反馈以及新的检查、构建或预览；仍可停止自有活跃操作和自有预览。

### 产物与预览

`build` 成功要求命令退出 0 且生成非空 `index.html`。服务复制实际产物到 `.local/artifacts/<operationId>/` 后计算 `artifactDigest`；产物只允许普通文件，上限 100 MiB、10,000 个文件。

`preview` 必须引用同任务、同成果的成功构建，启动前核对固定目录与实际加载字节的指纹。预览从内存中的固定产物快照提供内容，后续修改源码或构建目录不能改写历史预览。每个目标仅保留平台当前持有的一份预览，新的预览替换旧实例。

- 地址仅绑定 `127.0.0.1` 的随机端口，与工作台 API 不同源。预览只接受 GET / HEAD，不转发业务请求。
- 页面附带成果与产物说明；响应头包含 `X-MarchingOn-Revision`、`X-MarchingOn-Artifact-Digest`、限制同源资源和连接的 CSP，以及禁止嵌入等约束。
- `GET /__marchingon/health` 返回 `{status:"ok",revisionId,artifactDigest,fixture}`，仅用于预览版本核对。
- `preview` 操作成功表示启动动作结束；当前可访问性由 `result.previewAvailable` 另行给出。停止或服务重启后旧结果仍保留，但可访问性为假，不自动重启。
- `preview.stop` 仅关闭平台持有的目标实例，允许引用旧范围成果、分支或代码已变化的现场，以及已归档任务；仍需匹配任务、目标和成果归属。它不关闭任意地址或进程。

当前 fixture 为 `demo-demand-list`，提供测试用户、菜单和接口列表读取。页面 `/asset/interfaces` 中输入名称“业务错误”“网络错误”“空结果”可检查相应状态，“恢复”可再次查询成功。fixture 不连接业务后端，不验证生产鉴权、数据库、真实业务数据或线上验收；输入未登记的接口返回 404，写请求返回 405。

### 定位反馈

Feedback：
`{id,taskId,revisionId,scopeVersion,location,scenario,expected,actual,status,createdAt,resolutionRevisionId,verificationId,resolvedAt,scopeReview?,stale}`

- `status` 为 `open | resolved`。创建时绑定同任务当前范围成果，`location`、`scenario`、`expected`、`actual` 均为非空文本，每项最多 5000 字。
- 关闭必须引用同任务、同目标和当前范围的返修成果，创建时间晚于原成果且 `digest` 不同，并引用该成果成功的 `verify` 操作。关闭前重新核对磁盘代码指纹。
- 反馈所属范围已变化时，须额外记录当前范围的复查声明；原始 `scopeVersion` 与发现内容不改。返修版本未变化、检查失败或属于其他版本时拒绝关闭。独立验证者的来源和发现需要明确记录，不自动代替业务负责人批准。

### 发布清单与预检

Manifest：
`{id,taskId,scopeVersion,revisionId,buildOperationId,targetId,title,changeSummary,rollbackPlan,checklist,sourceDigest,artifactDigest,digest,createdAt,stale}`

- 当前目标固定 `targetId:"local-demo"`，只引用同任务的 `demo-demand` 成果及该成果成功的 `build`。HTTP 不接受任意路径、命令、目标或产物。
- 清单保存后不可覆写。`digest` 覆盖保存时清单；`stale` 按任务范围计算，当前源码及归档产物是否仍一致由每次预检核实，不能单看 `stale:false`。
- `title` 最多 200 字，`changeSummary` 和 `rollbackPlan` 各最多 10,000 字，均不能为空。
- `checklist` 为 `{key,label,category,state,evidence}[]`，`category` 为 `engineering | business | release`，`state` 为 `pending | not-applicable`。清单文本不自动升级为通过证据；业务负责人、后端联调、云端资格和回退缺口仍保留。

Preflight：
`{id,taskId,manifestId,manifestDigest,observedAt,checks,eligible,limitations}`

- `checks` 为 `{key,label,state,detail}[]`，`state` 为 `pass | fail | unknown`。当前检查任务范围、源码、同成果登记 `verify` / `build`、未关闭反馈、实际产物指纹、演练目标及回退说明。
- 界面预检项“该版本独立回归”检查的是同成果的成功登记脚本，不代表独立 Agent 已审查。独立 Agent 的来源、版本和发现须另行记录，脚本通过不替代业务验收。
- `eligible:true` 只表示观测当时的本机演练资格。确认与激活前都会重新核实，不能凭旧预检时间或成功记录跳过当前检查。
- 创建清单与保存预检分别递增任务 `version`；预检记录不可覆写，失败或未知检查也保留。

### Conduit 关联与执行观测

ReleaseLink：
`{id,taskId,manifestId,requestId,mode:"local-rehearsal",deliveryId,workspaceId,revisionNo,flowSha,createdAt,status,error}`

- `status` 为 `creating | linked | unknown | failed`，只说明外部关联，不是执行状态。尚未确认外部回执时 `deliveryId`、`revisionNo`、`flowSha` 可为 `null`。
- `requestId` 为 8–128 位字母、数字、下划线或连字符，在发布关联表中唯一。相同任务及清单复用原键核对原关联；换清单复用原键返回 `409`，不能通过换键掩盖未知创建结果。
- 工作台只保存关联，Conduit 保存计划修订、负责人、步骤确认、执行尝试及外部引用。服务端内部请求指纹与绑定指纹不对外返回。
- 生成的 v2 流程固定为 `preflight → activate → verify`，目标为 `local-release://demo-demand`；`activate` 等待本地演练身份确认，三步参数均固定为清单 ID 与指纹。文档生成或审阅不等于动作确认。

ReleaseObservation：
`{id,taskId,linkId,observedAt,detail,documents,report,currentAvailability?,error}`

- `detail` 为 Conduit 白名单投影，保留当前修订、步骤状态、负责人、确认、尝试、外部引用及阻塞。无法读取时为 `null`；查询失败保留 `error`，不改写远端执行结果。
- `documents` 保留生成文档的来源版本、指纹、时间、正文及审阅信息；`report` 为 `{markdown,observed_at}` 或 `null`，正文有长度上限。不转发任意 provider payload、令牌或密钥。
- 正常回读中的 `currentAvailability` 为 `{mode:"local-rehearsal",business_release:false,manifestId,observedAt,available,url?,revisionId?,artifactDigest?}`，实际请求当前进程自有实例的 HTTP 健康与版本。早期创建失败或读取异常时该字段可缺失或为未知说明，不能据此推断在线。
- Conduit 历史 `succeeded` 和最新 `currentAvailability.available` 各有观测时间，不能互相替代。工作台重启后不自动恢复旧实例；旧 journal 引用的当前激活状态不可核实时为 `unknown`。
- 回读会追加本机观测，不递增任务 `version`。缺少交付回执时，可沿原创建键核对关联；它不发出新的激活或云端发布动作。

### Shipyard 历史观测

适配器固定登记 `demo-test`、`demo-prod`，使用已验证的 `aliyun 3.5.1` / `aliyun-cli-rdc 0.5.0` Get / List 命令。结果顶层均包含 `status:"ok"|"unavailable"`、`historical:true`、`readOnly:true`、`observedAt` 和 `error`。

- 目标发现返回 `version` 和 `targets`；目标包括 `id,name,appName,workflowSn,stageSn,pipelineId,environment,configuration`。
- 运行列表返回 `target,runs,configuration,complete`；每项运行保留 `executionNumber,nativeStatus,state,startTime,endTime,triggerMode`。分页不完整时不把部分结果报告为完整列表。
- 单次回读返回 `target,configuration,run,deployments,observationDigest,limitations`。`run` 保留运行归属、原生状态、候选提交、阶段及作业，`jobs[].manualGate` 仅标明门槛作业，不表示本次有权人员批准。`sources[].commitId` 为 `null`，`commitCandidates` 只表示历史提交集合。
- `configuration` 保留流水线 YAML 指纹及并发开关；部署的制品记录保留引用、`digest` 与 `immutable`，标签没有 digest 时不能视为不可变制品。适配器丢弃云端 raw、params、result 和人员资料。
- `state` 为 `succeeded | failed | cancelled | unknown`；未映射的原生状态保留为 `unknown`，不能推断成功。指定运行必须是明确正整数编号，归属需要同时核对 app / workflow / stage / pipeline / run / source repo 及部署环境。
- 这是目标系统历史数据，不认定当前任务发布成功。没有 Start / Approve / Rollback API，读取权限也不证明写权限。

### 靶场非生产运行回读

一次试点只为一个指定任务登记一个非生产专用工作流。任务可绑定一条既有终态运行，不能换绑或自动查询最新运行。记录独立于本机工程操作、任务验收、业务发布交接和线上结果。

| 接口 | 行为 |
| --- | --- |
| `GET /api/tasks/:id/quiver-readback` | 只读本机登记和持久观测，返回 `{taskId,taskVersion,target,record,readOnly}`。未配置时 `target:null`；无记录时 `record:null`。 |
| `POST /api/tasks/:id/quiver-readback` | `{version,requestId,targetFingerprint,runId}` → `201 {task,record,reused}`。按固定站点、工作区和工作流查询该运行号，校验响应的运行和工作流归属，随后在同一事务绑定记录、写任务活动并递增 `version`，不改变 `scopeVersion`。 |
| `GET /api/tasks/:id/quiver-readback/requests/:requestId` | `{task,record}`。仅核对该请求的本机回执。不再次查询靶场。 |

配置由工作台服务进程读取。`MARCHINGON_QUIVER_BIN` 是靶场 CLI 的绝对路径。`MARCHINGON_QUIVER_TARGET_FILE` 是服务端维护的 JSON 文件绝对路径。未配置或配置无效时不开放绑定；已有历史仍可读取。登记文件不存凭证。示例字段如下：

```json
{
  "taskId": "替换为既有任务的实际 ID",
  "server": "http://127.0.0.1:8787",
  "workspaceId": 7,
  "workflowId": 19,
  "environment": "non-production"
}
```

站点使用 HTTPS 源地址，本机回环允许 HTTP。登记前由维护者确认工作流及选定运行只用于非生产；靶场运行接口不返回部署环境，不能仅凭工作流名称或配置中的标签作出判断。

凭据用已授权的同站点 CLI 会话。无人值守时，由安全运行环境只向 `node server/index.mjs` 进程注入配对的 `QUIVER_SERVER` 和限期 `QUIVER_PAT`，不要放进开发启动脚本或全局环境。PAT 使用仅获该工作流查看权的账号。工作台不会自动登录或扩大权限。Builder 在「实现 → 检查与预览 → 靶场非生产运行」输入已有运行号。

只收录运行状态、配置版本、时间和作业状态，不保存原始 CLI 输出或日志正文。`failed` 和 `error` 是已读到的运行事实；站点不可读或归属不符不写入运行、也不改任务状态。排队或执行中的运行不绑定。工作流配置修订不是源码 SHA，作业结果也不证明任务版本、发布授权或实际采用。

同键同输入返回原记录，不再外查；同键异输入返回冲突。回执不明时先读原回执，核对原请求标识、任务版本、目标指纹和运行号；未找到时才显式以原输入重试。任务归档、目标撤销或任务范围变化均保留历史观测，不能把旧观测用于新范围验收。

### 业务发布交接

此接口与 Conduit 本机演练独立。只有生效项目配置中的业务工程目标可固定交接，登记演练副本不可用。工作台重新核对当前成果的最新同版回归、实际构建归档、逐项有效的验收判断、必需项目检查及未关闭反馈。旧成功不能覆盖更新的失败或未完成记录。

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/tasks/:id/manual-release` | `{taskId,taskVersion,readOnly,gate,currentHandoffId,handoffs,readbacks,readableHandoffIds}`。`gate` 为 `{kind:"ready",basis,basisDigest}` 或 `{kind:"blocked"|"unknown",reasons}`。不查询 Shipyard。 |
| `POST /api/tasks/:id/manual-release`，`kind:"handoff"` | `{kind,version,requestId,expectedBasisDigest,preparedBy,releaseContact,rollbackPlan}` → `201 {task,record,reused}`。保存已核实的版本与本机声明，不通知联系人。 |
| `POST /api/tasks/:id/manual-release`，`kind:"readback"` | `{kind,version,requestId,handoffId,executionNumber,recordedBy,declaration}` → `201 {task,record,reused}`。`declaration` 可填 `operator`、`executedAt`（注明时区）、`commitRef` 和 `approvalRef`，均为人工声明。 |
| `GET /api/tasks/:id/manual-release/requests/:requestId` | `{task,record}`。`record:null` 表示未见本地提交；不会再次查询或写入。 |

- 交接固定范围、配置版本、源码与归档指纹、检查记录 ID、清单、逐项判断及所引证据。任务活动不改变交接依据；新成果、判断、归档或绑定变化后，旧交接和回读仍可查看。当前性读不到时显示待核实。
- 回读只允许查询指定交接绑定的、仍匹配服务端登记的生产目标。只接受明确运行序号，客户端不能传目标、机器结论或执行指令。`observed` 表示查到运行，保留原生状态、时间、提交候选、历史门槛和部署制品引用；`unavailable` 表示未读到可用结果并记录原因。两者都不证明任务版本已部署或得到生产授权。
- 成功记录、请求回执和任务活动在同一事务提交，递增 `version`，不改变 `scopeVersion`。同任务、同键、同规范化输入返回原记录及 `reused:true`，不同输入返回 `409 request_id_conflict`。回执未知时先用原键读取；如果未提交，再显式以原输入重试。进程在查询后但提交前中断时，重试可能再次发出只读查询。
- 归档任务只读。交接和回读保留在任务导出的 `manualRelease`，不导出请求指纹，不触发外部查询。

### 线上验收与实际采用

交接和 Shipyard 回读只形成发布前后的可追溯材料，不能自动生成业务结果。线上结果使用独立追加记录，绑定一份业务发布交接和可选的历史回读。记录分别保存外部执行、线上版本对应、线上验收、实际采用及后续反馈去向，人工字段表示声明，不能当作组织授权或生产版本对应证明。

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/tasks/:id/delivery-outcomes` | `{taskId,taskVersion,readOnly,currentHandoffId,currentOutcomeId,progress,outcomes}`。只有当前有效交接下最后登记的交付结果标为 `current:true`。这不表示该结果已核实。此接口不查询 Shipyard。 |
| `POST /api/tasks/:id/delivery-outcomes` | `{version,requestId,handoffId,readbackId,recordedBy,execution,versionMatch?,onlineAcceptance,adoption,feedback}` → `201 {task,outcome,reused}`。成功或失败的执行声明必须绑定同一交接、同一运行下最新且状态一致的历史回读。`versionMatch` 只保存人工核对声明，未知时保存原因，缺字段的旧记录按未知读取。 |
| `GET /api/tasks/:id/delivery-outcomes/requests/:requestId` | `{task,outcome}`。`outcome:null` 表示未见本地提交，不会重新写入或查询外部系统。 |

- `execution` 保存 `status`、实际执行人、时间、发布系统记录和说明。`versionMatch` 保存 `status:"matched"|"mismatched"|"unknown"`、来源、对象、线上版本或制品标识、核对时间和依据。`onlineAcceptance` 保存 `status`、验收人、观察时间和依据。`adoption` 保存 `status`、采用责任人、观察时间和依据。四组结果分别登记。
- `progress` 是按当前交接和已保存证据计算的推进状态，包含 `kind` 和非空 `reasons`。`kind` 取 `unavailable`、`handoff-blocked`、`prepare-handoff`、`readback-required`、`results-required`、`results-blocked` 或 `production-unverified`。`readback-required` 另含 `readbackId`，指向应复查的原运行的最近回读，没有登记过回读时为 `null`。进入复查页面不会发起外部查询。
- 已绑定运行出现更新的回读时，按持久登记顺序采用同一交接、同一运行的最新事实。未知事实要求复查，执行状态冲突要求处理，外部事实变化要求补记结果。其他运行不会替换已绑定运行。尝试用已被替换的回读登记成功或失败，返回 `409 delivery_readback_superseded`。
- 历史成功和完整的人工声明最多得到 `production-unverified`。带不可变摘要的部署记录也不能单独证明交接源码就是生产制品的来源。缺少可核实的源码、制品与部署对应关系，以及独立的线上验收与采用来源时，不显示有效交付。
- `feedback.kind:"incident"` 时必须关联当前任务或其关联任务中已有的问题，并说明反馈去向。系统不会因保存交付结果自动创建问题，也不会把“暂不关联”解释为没有线上反馈。
- 同一任务、同一请求标识和相同输入返回原结果，异输入返回 `409 request_id_conflict`。任务范围变化后，旧结果保留在 `outcomes`，`current` 和 `currentOutcomeId` 不再把它显示为当前版本完成。

### 用户接入的只读项目

托管版要求托管平台已验签身份，本机版使用本机操作者。资料与当前项目的成员共享；关联版本还要求当前身份可读来源项目。管理入口不经 MCP 暴露。已接入目标进入上下文目标列表，不能成为任务的运行配置或工程／发布目标。

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/project-imports` | `{projects}`，仅元数据，不含正文、身份标识或原请求键 |
| `POST /api/project-imports` | `{requestId,name,source,shared:true,files:[{path,content}]}` → `201 {project,reused}`；`source` 是接入人填写的版本说明，不由服务访问 |
| `GET /api/project-imports/requests/:requestId` | `{project}`；未观测到当前用户的原记录时 `project:null`，不重发写请求 |
| `POST /api/project-imports/:id/disable` | `{}` → `{project}`；仅接入人可停用，重复操作回读同一停用结果 |

`project` 包括 `id,name,source,paths,bytes,digest,createdAt,disabledAt,canDisable`。每次接入固定一次版本；同一身份同请求标识的相同内容只保存一次，文件顺序不影响结果，异内容返回 409。最多选取 128 个允许的 UTF-8 文本，单文件 256 KiB、合计 1 MiB，请求正文 3 MiB。拒绝越界路径、隐藏与敏感路径、重复、明显凭据和未确认共享的请求；检查不能保证发现全部敏感内容。每个项目最多保持 32 个本项目上传的可用版本；原项目最多 256 条上传记录，新项目最多 224 条上传记录和 32 条关联。停用移除可用于新装配的原始文件，已保存的装配、上下文包和运维备份不覆盖。

未绑定任务显式选择 `project.id`。候选按任务文字排序，保留接入来源与指纹，不计算依赖图或执行文件；沿用上下文候选 24 项、128 KiB 的上限，截断列为缺口。停用后禁止新装配和固定，历史包继续可查但不能用作新执行依据。

## 任务 API

已纳入工作区的项目共用从 100 起自增的只读 `taskNumber`。任务同时返回 `taskCode`（如 `DEMO-100`）和 `taskPath`（如 `/demo/DEMO-100`）。其他项目保留原项目内编号和长链接。业务接口继续使用原 `id`。删除不回收编号，隐藏任务和未完成的跨库写入也可能造成跳号。

- `GET /api/task-link?path=%2Fdemo%2FCOM-100` 不带项目选择器。服务端按完整路径和编号查当前归属，重新校验项目和任务可见性。成功返回 `{projectId,taskId}`。地址无效、无权限或已删除均返回 404。
- `POST /api/tasks/:id/move` 传入 `{targetProjectId,version}`，在同一工作区调整本人普通个人草稿的所属项目。双方项目都须有 `task.create` 权限。版本过期、已有工作记录、关联资料或执行等依赖返回 409。成功返回 `{task}`，修订号加一，任务 ID、编号和短链接保持不变。回执不明时先用原短链接核对归属。

- `GET /api/health` → `{status:"ok",mode:"local",version:"0.8.0"}`
- `GET /api/projects` → [可见项目目录](#项目空间)
- `GET /api/tasks` → `{tasks:Task[]}`
- `POST /api/tasks` 输入 `{projectId,title,goal?,acceptance?,owner?,source?,setupId?,requestId?}` → `201 {task}`。可选 `requestId` 为 8–128 位字母、数字、下划线或连字符；同标识和同草稿输入返回原任务的当前修订，不重新检查项目配置或新建草稿，异输入返回 `409 request_id_conflict`。未传标识时沿用原行为。[外部 Agent MCP](agent-harness.md)使用该回执创建草稿。
- `GET /api/tasks/:id` → `{task}`
- `PATCH /api/tasks/:id` 输入 `{version,title?,goal?,acceptance?,owner?,source?,status?}` → `{task}`
- `DELETE /api/tasks/:id` 输入 `{version}` → `{deleted:true}`。仅创建者可软删除个人任务。历史任务（`legacy` 或旧记录未标记可见性）由本项目负责人（`Owner`）删除。未纳入工作区且未启用组授权时，仅托管版原项目允许已绑定的应用所有者通过签名网页请求删除，`GET /api/projects` 为该项目返回 `canDeleteLegacy: true`。任务负责人字段不授予权限。删除对所有原可见成员生效，保留任务、历史记录和操作者标识，列表、详情和 MCP 不再返回该任务；与仍可搜索的归档不同。版本过期、执行未结束或存在未关闭的关联知识分支时返回 409。
- `POST /api/tasks/:id/contexts` 输入 `{version,title,source,notes}` → `201 {task}`
- `DELETE /api/tasks/:id/contexts/:contextId` 输入 `{version}` → `{task}`
- `POST /api/tasks/:id/evidence` 输入 `{version,title,source,artifactVersion,result,notes}` → `201 {task}`
- `POST /api/tasks/:id/decisions` 输入 `{version,question,context}` → `201 {task}`
- `POST /api/tasks/:id/decisions/:decisionId/resolve` 输入 `{version,answer,resolvedBy}` → `{task}`
- `POST /api/tasks/:id/inspect` 输入 `{version}` → `{task}`；固定参数执行 Git，只读，不运行仓库脚本。
- `GET /api/tasks/:id/export` → 完整 JSON 包 `{schemaVersion:8,exportedAt,project,task,acceptance,acceptanceRepairs,projectChecks,effectiveConfig,bundles,runs,implementations,revisions,operations,feedback,release:{manifests,links,preflights,observations},manualRelease:{handoffs,readbacks},deliveryOutcomes:{outcomes},signals,associations,incidents,investigations,reverifications,plans,attempts,claims,contextAssemblies,stage6:{knowledge,evaluation,reuse}}`，下载文件。保留原对象语义。反馈记录仅包含本任务作为来源或处理任务的关联；计划、尝试与占用按任务归属过滤。stage6 仅包含本任务所用来源的治理记录及其模板实例绑定的能力和评测；非模板任务不会凭相同 Skill 哈希冒认某个能力版本。导出不是全库恢复备份。

## 上下文与运行 API

- `GET /api/context-sources` → `{sources:Source[]}`
- `POST /api/tasks/:id/bundles` 输入 `{version,sourceIds:string[]}` → `201 {task,bundle}`
- `GET /api/tasks/:id/bundles` → `{bundles:Bundle[]}`
- `GET /api/tasks/:id/bundles/:bundleId` → `{bundle}`
- `GET /api/capabilities` → `{host:{id:"codex",installed,version,mode:"analysis-only",executionEnabled,message},roles:[{id,name,skillVersion,description}]}`
- `POST /api/tasks/:id/runs` 输入 `{version,bundleId,role,requestId,parentRunId?}` → `202 {task,run}`
- `GET /api/tasks/:id/runs` → `{runs:Run[]}`
- `GET /api/tasks/:id/runs/:runId` → `{run}`
- `POST /api/tasks/:id/runs/:runId/cancel` 输入 `{}` → `{run}`

## 项目上下文自动装配 API

装配与工程执行分别登记。上下文范围由服务端的项目登记定义；HTTP 不接受根目录、任意路径、检索命令或脚本。流程契约见 [项目上下文自动装配](context-assembly-contract.md)。

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/context-projects` | `{targets}`，已登记的只读项目范围与根目录可读性 `available,error` |
| `GET /api/tasks/:taskId/context-targets` | `{taskId,taskVersion,targets,readiness}`，当前任务可用的继承目标、待选择项或阻断原因 |
| `GET /api/tasks/:taskId/context-assemblies` | `{assemblies}`，当前任务的历史装配 |
| `POST /api/tasks/:taskId/context-assemblies` | `{version,targetId?,requestId}` → `201 {assembly,reused}`；仅已绑定任务可以省略 `targetId` |
| `GET /api/tasks/:taskId/context-assemblies/:id` | `{assembly}`，保留原内容并重新检查当前适用性 |
| `POST /api/tasks/:taskId/context-assemblies/:id/apply` | `{version,requestId}` → `201 {task,bundle,assembly,reused}` |

`readiness` 为 `{kind:"inherited",targetId}`、`{kind:"select",code,message}` 或 `{kind:"blocked",code,message}`。已绑定任务只检查并使用继承目标，停用或漂移不会退回其他项目。对未绑定任务，不按登记项数量自动选择：有可读目标但未传 `targetId` 时返回 `422 context_target_required`，无可读目标时返回 `422 context_targets_unavailable`。指定未登记目标返回 `404 context_target_not_found`；指定目标的根目录不可读时返回 `422 context_target_unavailable`。目录可读不代表与任务匹配，也不证明范围内的所有资料可读。目标列表和错误不返回宿主绝对路径。

任务标题、目标、验收和补充上下文共同生成查询指纹。装配保存查询快照、检索器版本、登记配置指纹、索引指纹、四类覆盖、缺口、静态关系与来源摘录。`sources[].sha256` 是摘录正文指纹，`fileSha256` 是原文件完整指纹；`locator.ranges` 指向原文行号。主题命中表示候选，不能当作真实调用或必须修改的结论。

应用建议会重新核验任务及来源，再在同一事务保存上下文包、装配关联和请求回执。同键同输入读取原结果，异输入返回冲突。冻结包始终保留当时的资料，不根据后续文件变化改写正文。原手选包入口继续可用，模板任务的固定知识绑定继续保留。

分析开始和结果回读时重新核对任务、登记范围与所选资料。来源变化会阻止将旧包用于当前运行；历史成功仍作为历史事实保存，读取时显示当前是否过期。找到测试、构建或发布命令只表示入口存在，装配不会执行这些操作或授予权限。

## 工程 API

### 代码建议与显式应用

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/implementation-targets` | `{targets}`；仅列出明确启用写入的演练副本 |
| `GET /api/tasks/:id/implementations` | `{runs}`，按创建时间从新到旧 |
| `GET /api/tasks/:id/implementations/:runId` | `{run}` |
| `POST /api/tasks/:id/implementations` | `{bundleId,targetId,requestId,instruction?,reviewRunId?}` → `202 {run}` |
| `POST /api/tasks/:id/implementations/:runId/apply` | `{requestId}` → `200 {run}` |

目标包含工程目标公开字段、`files:string[]`、`readFiles:string[]` 及 `mode:"rehearsal-copy"`。只有 `origin:"registered-rehearsal-copy"`、明确启用且限定演练的目标可用；普通 `demo-demand` 代码登记不开放写入。HTTP 不接受路径、命令或文件白名单覆盖。

当前 `builder-tool-demo` 可写白名单只有 `frontend/src/composables/use-table-list.ts`；只读白名单为 `frontend/src/composables/use-table-list.test.ts` 和 `frontend/scripts/verify-list-recovery.mjs`。两组各最多5项，不能重复或重叠，合计最多128 KiB，必须是工程指纹范围内的普通 UTF-8 文件；路径越界、符号链接和内容漂移均拒绝。服务冻结两组正文与指纹，模型仅能对可写文件提出变更；返回只读文件修改会使整份建议失败。

ImplementationRun 主要字段：

```text
{
  id,taskId,bundleId,bundleDigest,targetId,scopeVersion,requestId,instruction,
  reviewedPlan?:{analysisRunId,analysisResultDigest,reviewRunId,reviewResultDigest,decisionIds,decisionsDigest},
  provider:"codex",mode:"rehearsal-copy",sourceDigest,
  status,applyStatus,createdAt,finishedAt,appliedAt,applyRequestId,
  model,hostVersion,skillVersion,hostThreadId?,usage?,
  inputFiles:[{path,sha256,bytes,access:"read"|"write"}],
  summary,limitations,
  files:[{path,beforeSha256,afterSha256,beforeContent,afterContent,rationale}],
  events:[{type,message,createdAt}],error:{code,message}|null,stale
}
```

`inputFiles` 公开本次实际输入的访问级别与指纹，原始输入正文快照不单独返回；可审阅的 `files` 返回实际变更前后正文。`instruction` 最多2000字符。启动要求同任务当前范围的上下文包；准备输入和模型开始前核对上下文来源新鲜度。建议完成及应用前核对任务范围、冻结包引用与摘要、项目配置、登记目标和源码指纹；后续来源变化不改写已生成建议的历史输入。`stale` 仅表示任务范围变化，不代替动作前的源码检查。

指定 `reviewRunId` 时，服务沿该独立检查的 `parentRunId` 读取原分析。两次运行须成功、有结果，且任务、范围修订、包 ID 和包指纹均一致。找不到本任务的检查返回 `404 run_not_found`，检查不符合条件返回 `409 implementation_review_invalid`。同范围待决定事项阻断本次生成，返回 `409 implementation_decisions_pending`。

模型输入分开保存原分析、独立检查和当前范围已记录的人工答复。浏览器不能提供这些正文或改变文件权限。完整输入最多 512 KiB。生成准备、实际调用、结果写回和新应用时核对原依据，来源或决定变化时不替换原输入；同范围已回答决定集合变化返回 `409 implementation_review_changed`。已有请求先按原输入匹配回执，旧记录仍可查看。不传 `reviewRunId` 的手工实现及限次返修沿用原路径。

任务导出的 `implementations` 记录代码建议 ID、包与源码指纹、方案引用和应用回执，不含代码正文或请求指纹。沿 `reviewedPlan` 可在 `runs`、`bundles` 和 `task.decisions` 核对原始记录。两份结果指纹是各自 `RunResult` JSON 的 SHA-256；决定指纹覆盖按 `decisionIds` 顺序排列的 `{id,question,context,answer,resolvedBy,resolvedAt}` 数组。旧建议不补造来源。导出期间建议或应用状态变化时返回 `409 export_changed`。

`status` 为 `queued | running | succeeded | failed | interrupted`，`succeeded` 仅表示建议完成。`applyStatus` 为 `pending | applying | applied | failed | unknown`；只有建议成功、有实际变更且尚未应用时可显式应用。应用前取得执行占用，核对完整源码及每个文件旧指纹，再写入并回读新指纹。`applied` 不代表回归或验收通过，也不会自动生成成果版本。应用中断留下 `unknown` 时不再自动写入；先核对原记录与现场。

建议和应用的 `requestId` 在代码实现记录中共同去重，格式为8–128位字母、数字、下划线或连字符。同动作、同输入重放仅回读原记录；生成仍在准备时，同一请求等待原回执。不同输入或动作复用请求 ID 返回409。建议同时只允许一个活跃运行，重启将未完成建议标记为中断，不自动重跑。记录在独立实现目录持久保存，演练使用 `.local/tool-demo/implementations/`。

### 成果与固定工程操作

- `GET /api/codetree` → codetree 发现对象；查询失败仍返回状态为 `unavailable` 的发现结果。
- `GET /api/execution-targets` → `{targets:ExecutionTarget[]}`
- `GET /api/tasks/:id/engineering` → `{revisions:Revision[],operations:Operation[],feedback:Feedback[]}`，各集合按创建时间从新到旧，可轮询实际操作与预览状态。
- `GET /api/tasks/:id/revisions/:revisionId` → `{revision}`
- `POST /api/tasks/:id/revisions` 输入 `{version,targetId,bundleId,implementationRef}` → `201 {task,revision}`
- `POST /api/tasks/:id/operations` 输入 `{version,targetId,revisionId,actionId,requestId}` → `202 {task,operation,reused}`；`reused` 表示是否读回同一已登记请求。
- `POST /api/tasks/:id/operations/:operationId/cancel` 输入 `{}` → `{operation}`
- `POST /api/tasks/:id/feedback` 输入 `{version,revisionId,location,scenario,expected,actual}` → `201 {task,feedback}`
- `POST /api/tasks/:id/feedback/:feedbackId/resolve` 输入 `{version,resolutionRevisionId,verificationId,scopeReview?}` → `{task,feedback}`。工程定位反馈过期时必须提供 `scopeReview:{actor,reason}`，说明原问题仍适用的理由及在当前范围的新成果上复查的依据。服务端保留原发现范围，追加复查范围及同版回归引用后才技术关闭。这不是业务验收。

人工写入和首次工程操作登记使用任务乐观锁。工程后台终态写入只更新工程记录，不递增任务版本；任务或输入变更不能把旧检查结果当作新版本依据。

前端统一封装 fetch，写请求使用 `Content-Type: application/json` 与 `X-MarchingOn-Client: workbench`。服务校验 Host 和 Origin（同源与显式本机开发源），拒绝任意跨站写入。无凭据、外部数据或真实业务操作写入演示种子。

### 固定浏览器验证

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/tasks/:id/browser-verifications` | `{reports}`，按创建时间从新到旧 |
| `GET /api/tasks/:id/browser-verifications/:reportId` | `{report}`，包含按当前任务范围派生的 `stale` |
| `POST /api/tasks/:id/browser-verifications` | `{revisionId,scenarioId}` → `202 {report,reused}` |
| `GET /api/tasks/:id/browser-verifications/:reportId/artifacts/:fileName` | 登记的 `01.png` 等截图返回 PNG；`report.json` 返回磁盘中经过核对的原始 JSON 字节 |

`scenarioId` 只允许 `demo-list-recovery` 和 `demo-mobile-layout`。前者在 `/asset/interfaces` 验证默认列表、业务失败、恢复后网络失败、再次恢复及空结果；后者在390px视口测量页面实际宽度。两个场景均记录页面异常与截图。请求不能指定 URL、脚本或任意浏览器操作。

启动要求同任务当前成果、源码指纹一致、成功构建及工作台当前持有的预览。工具实际核对健康接口与页面响应中的成果、产物及 fixture 身份；浏览器仅允许访问该预览的同源 GET，执行结束再核对版本和预览归属。工具使用已有 Playwright Chromium，不自动安装；超时、浏览器缺失或版本漂移均保留实际失败或中断。

BrowserVerificationReport：

```text
{
  schemaVersion:1|2,purpose?,id,taskId,scopeVersion,targetId,revisionId,sourceDigest,
  buildOperationId,previewOperationId,artifactDigest,scenarioId,mode:"local-fixture",
  status,outcome,createdAt,startedAt,finishedAt,errorCode,error,
  checks:[{id,label,passed,expected,actual}],
  screenshots:[{fileName,sha256,bytes,label}],limitations,stale,evidenceUse
}
```

schema 2 报告声明 `manual-current`、`task-check` 或 `check-proof` 用途。任务检查和双向证明必须同时存在于项目检查数据库的引用记录中，且用途字段与归属完全一致；仅写进报告正文不能取得任务或证明资格。schema 1 完全缺少 `purpose` 且没有数据库归属时按历史手动验证读取。`evidenceUse` 由服务端派生，业务消费者不能自行解释原始 `purpose`。

`status` 为 `queued | running | succeeded | failed | interrupted`，`outcome` 为 `passed | failed | unknown`。完整执行后有失败断言为 `failed/failed`；执行异常、超时或无法保存完整结果时 `outcome:"unknown"`，不据已有部分通过项推导成功。报告记录在 `.local/browser-verifications/`，演练使用 `.local/tool-demo/browser-verifications/`；重启不重跑未完成报告。

该启动接口没有请求 ID。已有同任务、同成果、同场景的活跃运行时返回原报告和 `reused:true`；其他并行请求返回409，运行结束后再次提交会创建新报告。管理器首次加载已完成的历史报告时登记原始 SHA-256，之后证据读取和 `report.json` 下载都核对磁盘字节、已登记对象及所有截图；已有登记与文件不一致时重启即失败。原始字节可作为证据计算指纹，与带派生 `stale` 和 `evidenceUse` 的 `{report}` 响应不同。

报告可以显式导入下文的问题复现和返修验证。固定 fixture 的通过结果不代替真实后端联调、业务验收或发布批准；直接“带着发现继续返修”只保存本任务的会话草稿并切换实现页，不调用模型或修改代码。

## 发布交付 API

- `GET /api/release-capabilities` → `{mode:"local-rehearsal",configured,identity,conduit:{url,workspaceId,connected},provider:{connected},targets,limitations,realReleaseBlockers,error}`。`identity` 成功时为本地演练替代身份，`targets` 当前仅开放 `local-demo`；工作台健康不代表该模块就绪。
- `GET /api/tasks/:id/releases` → `{manifests:Manifest[],links:ReleaseLink[],preflights:Preflight[],observations:ReleaseObservation[]}`，按记录时间从新到旧返回。
- `POST /api/tasks/:id/release-manifests` 输入 `{version,revisionId,buildOperationId,title,changeSummary,rollbackPlan}` → `201 {task,manifest}`。
- `POST /api/tasks/:id/release-preflights` 输入 `{version,manifestId}` → `201 {task,preflight}`，核查当前真实条件并追加观测。
- `POST /api/tasks/:id/release-links` 输入 `{version,manifestId,requestId}` → `201 {task,link}`。先登记本机请求，再沿固定 Conduit `request_key` 建立关联；响应本身不代表预检或激活成功。
- `POST /api/tasks/:id/release-links/:linkId/readback` 输入 `{}` → `{observation}`。不接受额外字段，返回原交付最新事实和当前实例可用性。
- `POST /api/tasks/:id/release-links/:linkId/confirm` 输入 `{version,expectedRevision,manifestDigest}` → `{task,observation}`。只确认本机演练 `activate`，不接受任意步骤、身份或批准人。预检、清单、计划修订、能力绑定及负责人资格必须当前匹配；旧修订或已有尝试不能重发确认。
- `GET /api/shipyard/targets` → Shipyard 目标发现观测。
- `GET /api/shipyard/targets/:targetId/runs` → 完整历史运行列表观测。
- `GET /api/shipyard/targets/:targetId/runs/:executionNumber` → 指定历史运行及部署观测。

发布写请求沿用工作台 Host / Origin / JSON / 客户端请求头规则及任务乐观锁。首次关联、创建清单、保存预检和请求确认都会递增任务 `version`；外部后台状态及追加回读观测不覆盖任务。实际执行与确认结果以 Conduit 回读为准。

`confirm` 只代理服务端固定替代身份。工作台核对关联的 Conduit 修订号与流程指纹，要求 Conduit 的 `preflight` 步骤成功且 `activate` 步骤的 `can_confirm` 为真。Conduit 预检成功不替代工作台确认前重新核查；工作台检查通过也不替代 Conduit 对当前步骤的锁内资格判断。任务归档、源码漂移、未关闭反馈、产物变化、修订或绑定变化都会阻止继续激活。回执未知时只核对原对象，不换键重建或自动重发。

## 发布运行与恢复

普通工作台的 `server/index.mjs` 与工作台一起启动 `127.0.0.1:4146` 提供方，固定读取 `apps/workbench/.local/conduit-stage4/runtime.json` 及其指定密钥。隔离 Conduit 为 `127.0.0.1:18180`，数据库为 `marchingon_stage4`；既有 18080 实例不接管。准备及前台启动命令：

```sh
cd /path/to/MarchingOn
python3 apps/workbench/scripts/conduit-stage4-runtime.py init
python3 apps/workbench/scripts/conduit-stage4-runtime.py start
```

另一个终端进入 `apps/workbench`，按[工作台 README](../apps/workbench/README.md)执行 `pnpm install`、`pnpm build`、`pnpm start`。工作台默认端口 4140，可通过 `MARCHINGON_PORT` 调整；4146 和 18180 不随它变更。运行配置、密钥及 journal 不是 HTTP 配置项，提供方未启动时禁止新建交付和确认激活。

提供方 `/invoke`、`/status` 属于 Conduit 签名协议，不是前端 API：按原始正文与时间戳 HMAC 验证，固定工作区、目标和参数；先持久登记 `unknown` 再执行，原幂等键只回原引用，异内容冲突。journal 永久绑定工作区，不能跨工作区复用。状态查询不新发动作，重启不自动重放，也不根据历史成功恢复实例。

`MARCHINGON_REHEARSAL=builder-tool-demo` 使用独立的工作台4141、提供方4147、Conduit18181及数据库 `marchingon_builder_demo`。启动必须已有 `.local/tool-demo/profile.json` 和 `.local/tool-demo/conduit/runtime.json`；服务核对 runtime 中的 profile、端口、数据库和配置位置，缺失或不匹配直接失败，不复用普通工作台身份。首次准备须显式运行 `task tools:demo:conduit:init`，然后分别启动演练 Conduit 与工作台；命令与依赖见 [Task 命令](task-commands.md#builder-工具实操)。

本机演练实例使用独立随机回环端口和固定构建内存快照，页面明确显示“本地发布演练（非 Shipyard 发布）”，健康正文增加 `mode:"local-rehearsal"`。激活先核验新实例 HTTP 版本并重新核对清单，再替换旧实例；失败关闭新实例且保留旧实例。演练仍使用本地 fixture，当前 HTTP 健康不能证明真实后端或生产业务验收。

数据库及导出 schema8 保留阶段一至六及上下文装配记录，新增项目接入、固定修订及其幂等请求；知识维护、能力评测、模板和实例关联继续保留。提供方 journal 位于 `.local/conduit-stage4/provider.sqlite`；发布执行事实位于 Conduit 的独立 PostgreSQL。正常关闭停止工作台自有运行和实例，重启只回读原交付。备份前停止相应服务并按数据库方式备份，不能只复制仍活跃的 SQLite 主文件。

真实 Shipyard 发布保持未接通：缺少当前业务负责人及原生批准、精确 Tag / commit、不可变制品、并发保障、真实后端和已验证回退条件。不得从本机 `eligible`、演练替代身份、历史卡点或历史成功推导出当前生产发布许可。协议细节见[本机提供方](local-release-provider.md)，隔离启动见[Conduit 运行](conduit-runtime.md)。

## 反馈、观测与调查 API

本节对应 `server/feedback-store.mjs`、`feedback-manager.mjs`。观测与调查追加保存，不能覆写。Task.projectId仍是协调项目；来自其他业务项目或原任务的版本不会被移动归属。

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/observation-sources` | `{sources}`；仅返回公开登记来源，隐藏内部工程效果采集源 |
| `GET /api/signals` | `{signals,associations}` |
| `POST /api/signals` | 人工反馈输入，返回 `201 {signal,association,reused}` |
| `POST /api/observation-sources/:sourceId/collect` | `{requestId,manifestId?}`，返回 `201 {signal,association,reused}` |
| `POST /api/signals/:signalId/route` | `{requestId,route,taskId,version,newTask?}`，返回 `201 {task,incident,reused}` |
| `GET /api/tasks/:taskId/incidents` | `{incidents,signals,associations,investigations,reverifications}`，包括当前任务作为原始或处理任务的关联 |
| `POST /api/tasks/:taskId/incidents/:incidentId/investigations` | 下述固定报告或效果回读输入，返回 `201 {task,investigation,reused}` |
| `POST /api/tasks/:taskId/incidents/:incidentId/browser-reports` | `{version,requestId,kind:"reproduction"|"repair-validation",reportId,baselineEvidenceId?}`，返回 `201 {task,investigation,reused}` |
| `POST /api/tasks/:taskId/incidents/:incidentId/reverify` | `{version,requestId,actor,reason}`，将仍未关闭的过期问题关联到当前范围，返回 `201 {task,incident,reverification,reused}` |
| `POST /api/tasks/:taskId/incidents/:incidentId/resolve` | `{version,resolutionRevisionId,verificationId,repairValidationId}`，返回 `{task,incident}` |

来源字段为 `{id,name,kind,environment,readOnly,requiresManifest?,limitations}`。人工来源为 `manual-feedback`；自动本机来源为 `workbench-health`、`conduit-health`、`local-release-health`；云端来源为 `k8s-demo-demand-a-ns-a`、`k8s-demo-demand-b-prod`。登记地址、集群、命名空间、运行身份和命令均由服务端固定。采集接口不接受URL、路径、shell或原始返回数据。`engineering-preview-health`只由服务端调查模块调用，不向公共采集开放。

人工输入：

```text
{
  sourceId:"manual-feedback",sourceEventId,requestId,occurredAt,
  title,summary,severity:"info"|"warning"|"error"|"unknown",
  scenario,expected,actual,evidence:[{reference,sha256}],
  versionHint:{taskId,manifestId,manifestDigest,revisionId,sourceDigest,artifactDigest}
}
```

`occurredAt`必须是实际报告发生时间；证据至少一条，`sha256`为64位小写十六进制，`reference`只作为文字保存，不读取其文件或网络。`requestId`为8–128位字母、数字、下划线或连字符。来源事件键与请求键分别持久去重：同事件同内容读原观测，不同内容返回409；返回原观测的请求别名也保留，不能再用于其他内容。重复自动采集请求直接读取原观测，不重新请求来源。

浏览器报告页的“登记为反馈”复用此人工入口：前端读取原始 `report.json`、计算 SHA-256，并把报告、失败事实和匹配清单存入本任务的会话草稿；操作者明确保存后才调用 `POST /api/signals`。匹配条件核对任务、范围、成果、源码、构建及产物；清单的发布目标 `local-demo` 与工程报告目标 `demo-demand` 含义不同，不能直接比较 ID。此动作不自动导入调查，不把本机 fixture 报告描述为线上故障或已发布事实。

Signal返回 `id,sourceId,sourceEventId,requestId,kind,environment,classification,state,origin,title,summary,severity,observedAt,occurredAt,facts,versionHint,evidence,limitations,digest`；人工另有 `scenario,expected,actual`。人工为 `origin:"external-report",state:"reported"`，自动为 `origin:"collector"`。采集失败保留 `unknown/unavailable`，不推断业务故障。云日志只保存有限条数与字节范围内的摘要字段和运行身份，不返回正文，窗口完整性未证明时保持未知。

Association返回 `{id,signalId,createdAt,status,basis,limitations,taskId?,manifestId?,revisionId?,sourceDigest?,artifactDigest?}`，`status=exact|candidate|unresolved`。完整原任务、清单指纹、成果、源码和制品链经服务端一致性核对才可exact；自动本机实例还须 `state:"ok"`、`facts.versionMatches:true`及演练模式匹配。只有期望版本、离线实例或响应失配不能精确关联。云端部署和Pod的镜像digest是运行身份，缺少源码映射时不当作工程成果。exact不代表因果或人工报告真实性。

Route 的 `taskId` 是原关联任务，`route=original-task|new-task`。回原任务要求当前范围仍一致。新增目标提供 `newTask:{projectId,title,goal,acceptance,owner?,source?}`，`projectId` 须保留原协调项目。新任务与问题在同一事务创建，旧任务只追加分流事件。问题保留 `originTaskId,originRevisionId,originManifestId`，`taskId` 是处理任务，`originScopeVersion` 是处理任务首次分流时的范围。补写上下文或改变验收不会自动迁移问题，过期时须重新核实。

重新核实只适用于当前处理任务中仍为 `open` 且 `stale=true` 的问题。服务端在一个事务中核对任务版本，追加 `IncidentReverification:{id,taskId,incidentId,requestId,actor,reason,previousScopeVersion,scopeVersion,createdAt}`。按持久登记顺序取最后一条核实记录，原信号、原任务、原成果和调查历史不变。未关闭的问题即使过期也会阻断交接和本机预检。Builder 须在当前范围重新登记原版复现，再以当前范围的新成果、同版回归和同场景复验完成技术关闭。

`requestId` 的指纹只包含任务、问题、核实人和理由，不依赖重试时的当前数据库范围。相同请求重放返回原重新核实记录，即使之后任务范围再次变化；同一标识用于不同输入时返回 `409 request_id_conflict`。当前范围已一致或问题已关闭时，新的请求返回 `409 incident_not_stale` 或 `409 incident_not_current`，不生成空回执。任务事件与重新核实记录在同一事务提交，归档任务不能新增核实。

外部报告输入：

```text
{
  version,requestId,kind:"reproduction"|"repair-validation",
  revisionId,buildOperationId,recipeId:"demo-mobile-390",baselineEvidenceId?,
  outcome:"reproduced"|"not-reproduced"|"passed"|"failed"|"unknown",
  facts:{viewportWidth,scrollWidth,clientWidth},
  evidence:[{reference,sha256}],limitations:[string]
}
```

非unknown报告必须 `viewportWidth=390,clientWidth=390`。旧版scrollWidth>390才可reproduced，否则只能not-reproduced；修复scrollWidth<=390才可passed，否则failed。报告始终标为external-report，不声称工作台自动驱动浏览器。旧版复现可只读引用originTask的原成果和成功构建；修复必须引用处理任务当前范围、同目标、实际源码不同的新成果及成功构建，并关联本问题同场景的旧版reproduced证据。服务端重算归档指纹，返修还核对当前源码。

本机浏览器报告导入使用 `browser-reports`，不接受自报断言、结果或证据字节：

- `kind:"reproduction"` 的 `reportId` 属于问题的原始任务，必须引用原清单中的原成果和构建，且对应固定场景有真实失败断言；不接受 `baselineEvidenceId`。
- `kind:"repair-validation"` 的 `reportId` 属于处理任务，必须引用当前范围内、时间更晚且源码摘要不同的新成果，并用 `baselineEvidenceId` 引用本问题同场景的原始复现依据。当前源码与归档构建须仍一致；报告允许记录通过或失败，只有通过才满足技术关闭条件。
- 两种导入均重新读取终态原始报告与截图，核对完整场景断言、任务、范围、工程目标、成果、源码、构建和产物链。执行错误、结果未知、字段不完整、缺图、证据被改写或版本不符均拒绝。`demo-list-recovery` 映射同名调查配方，`demo-mobile-layout` 映射 `demo-mobile-390`。
- 成功记录为 `origin:"browser-execution",executorId:"local-playwright"`，额外保存 `browserReportTaskId,browserReportId,browserReportDigest`，证据包含原始报告与截图接口及各自指纹。`version` 使用任务乐观锁；同请求、同输入只回读既有调查，跨问题或异内容复用请求 ID 返回409。

效果输入为 `{version,requestId,kind:"effect-readback",revisionId,buildOperationId,recipeId}`，`recipeId` 允许 `demo-mobile-390` 或 `demo-list-recovery`，不允许自报outcome/facts/evidence/limitations。服务端从工程manager当前自有预览映射取地址，真实HTTP核对版本；调查结果为 `origin:"collector"`。问题关闭后仍允许效果回读。当前本机可访问性不代替原场景复验、业务验收或生产发布。

Investigation为 `{id,incidentId,taskId,scopeVersion,requestId,createdAt,kind,recipeId,baselineEvidenceId,revisionId,sourceDigest,buildOperationId,artifactDigest,executorId,origin,outcome,facts,evidence,limitations}`。解决必须同时满足当前任务未归档且范围一致、新源码确有变化、同版verify成功、同场景repair-validation passed、原reproduction正确、当前源码及归档未漂移。解决只表示技术处理有依据，业务验收与正式发布分别核实。当前处理任务存在open Incident时发布预检阻断；新目标分流到另一任务不会污染原任务的发布资格。

若复现或复验证据来自浏览器工具，技术关闭前再次核对其原始报告、版本身份和截图，不能只依赖导入时的摘要。历史调查记录保持原样，不因后续新报告自动转为通过。

## 跨项目执行 API

接口只接受固定登记配方和其登记交付，事实来自实际固定检查、消费工件及回执。首轮执行端是本机，不代表接通远端机器、移动设备或云端计费。

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/execution-projects` | `{projects}`，登记MarchingOn与Conduit，区别于Task.projectId |
| `GET /api/executors` | `{executors}`，本机执行身份与局限 |
| `GET /api/resources` | `{resources,claims}`，共享串行资源及持久占用 |
| `GET /api/plan-recipes` | `{recipes}`，含步骤与 `registeredDeliveries` |
| `POST /api/tasks/:taskId/execution-plans` | `{version,requestId,recipeId:"conduit-provider-contract",deliveryId}` → `201 {task,plan,reused}` |
| `GET /api/tasks/:taskId/execution-plans` | `{plans}` |
| `GET /api/tasks/:taskId/execution-plans/:planId` | `{plan,attempts,claims}` |
| `POST /api/tasks/:taskId/execution-plans/:planId/run` | `{version,requestId}` → `202 {task,plan,attempt,reused}` |
| `POST /api/tasks/:taskId/execution-plans/:planId/recover` | `{version,requestId}` → `202 {task,plan,attempt,reused}` |
| `POST /api/tasks/:taskId/execution-plans/:planId/cancel` | `{version,requestId}` → `{plan,attempt}`；只停止当前进程持有的计划 |

创建计划固定两端内容快照、能力配置、运行身份、工作区和明确Conduit交付。MarchingOn没有HEAD时使用内容基线且head为null；Conduit保持真实Git版本和dirty。执行计划不侵入旧engineering成果契约，不写Conduit业务源码、旧发布计划、确认或尝试。

计划和尝试分开保存。生产者检查产生不可覆写工件，消费者核对实际收到的digest，最后回读receipt核对同一工件和两端源码指纹。消费者失败保留前一步成功和工件，后续步骤阻断；显式recover先核实旧尝试、输入和成功工件，再恢复未完成部分。未知结果不可换键或新计划绕过。

所有工程与跨项目操作共享持久 `local-execution-global` Claim。占用记录任务、计划/操作、owner实例nonce、PID、子进程组、停止回执及释放依据；运行中断与旧writer停止是不同事实。未获得可信停止依据时claim为unknown并继续阻断，不按TTL或PID失效自动释放，不停止未知进程或删除用户dirty。费用未接时cost为null。源码漂移、能力/工作区变化、旧scope、损坏工件及未知占用不能放行恢复。

## 知识维护、能力评测与项目复用 API

完整 MCP 复用以下接口。工具与权限见[复用中心 MCP](reuse-mcp.md)。维护者、评审人、Builder 姓名和岗位均为登记声明，项目权限由服务端按当前身份校验。

### 知识维护

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/knowledge` | `{sources}`，包含来源元数据、当前修订、观测、维护建议、复核记录和派生状态 |
| `GET /api/knowledge/:sourceId` | `{source,impact}`，传 `?content=1` 时可附带当前项目来源的正文 `content` |
| `POST /api/knowledge` | `{title,content,requestId}` → `201 {observation,reused}` |
| `POST /api/knowledge/:sourceId/revise` | `{title,content,version,requestId}` → `201 {observation,reused}` |
| `POST /api/knowledge/:sourceId/delete` | `{version,requestId,reason}` → `{removed,reused}`，仅限无评审、建议和引用的自建文档 |
| `POST /api/knowledge/:sourceId/capture` | `{version,requestId}` → `201 {source,observation,reused}` |
| `POST /api/knowledge/:sourceId/proposals` | `{version,requestId,observationId,kind,summary,evidence?}` → `201 {source,proposal,reused}` |
| `POST /api/knowledge/:sourceId/reviews` | `{version,requestId,observationId,decision,reason,maintainer?,reviewer,expiresAt?}` → `201 {source,review,reused}` |
| `GET /api/knowledge/:sourceId/impact` | 来源版本与实际引用该来源的上下文包、任务等使用关系 |

来源包括服务端登记的文件、已接入的只读资料和项目自建文档。自建文档单篇上限 64 KiB，保存后自动采集，下一次写入使用 `observation.sourceVersion`。维护接口不接受任意路径，也不改写外部文件。`decision=approved|needs-update|withdrawn`。批准必须提供维护者声明和未来的复核期限，绑定精确观测版本。

来源状态 `unreviewed|current|changed|unavailable|expired|needs-update|withdrawn|conflict` 按当前来源和记录计算。复核到期、来源变化、撤回或出现尚未复核的冲突时，不能再用该评审创建模板实例。已有快照和历史任务仍保留。知识请求 `version` 是来源治理修订，与 Task.version 不同。

维护建议 `kind=missing|conflict|changed|experience` 保留为线索。重新评审后按新结论判断可用性，原建议仍可查。

### 能力与评测

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/capability-versions` | `{capabilities,versions,host}` |
| `POST /api/capability-versions` | `{capabilityId,maintainer,notes?}` → `201 {capabilityVersion,reused}` |
| `GET /api/capability-versions/:id` | `{capabilityVersion,evaluations}` |
| `POST /api/capability-versions/:id/edit` | `{version,maintainer,notes}` → `{capabilityVersion}`，仅更正维护声明 |
| `POST /api/capability-versions/:id/delete` | `{version}` → `{removed}`，仅限未评测、未绑定模板的候选 |
| `POST /api/capability-versions/:id/evaluations` | `{requestId}` → `202 {evaluation,reused}` |
| `GET /api/evaluations/:id` | `{evaluation}`，实际输入、案例结果与评分依据 |
| `POST /api/evaluations/:id/grade` | `{version,grades}` → `{evaluation}` |
| `POST /api/evaluations/:id/cancel` | `{}` → `{evaluation}`，只停止当前进程持有的运行 |
| `POST /api/capability-versions/:id/enable` | `{version,reason,actor}` → `{capabilityVersion}` |
| `POST /api/capability-versions/:id/disable` | `{version,reason,actor}` → `{capabilityVersion}` |
| `GET /api/capability-versions/:id/impact` | `{capabilityVersion,templates,instances,affectedRuns}` |

能力采集固定角色、Skill 字节版本及宿主配置指纹；HTTP 不能提供任意 Skill、宿主参数、路径、模型或命令。当前可执行评测覆盖 analyst 与 reviewer；其他流程 Skill 的登记不表示具备自动执行器。

评测使用固定案例和既有分析输出契约。`202` 只表示登记；结构有效与语义通过分别记录。`grades` 每项包含 `{caseId,criterionId,verdict:"passed"|"failed"|"unknown",evidenceQuote,reason,reviewer,reviewMethod:"local-operator"|"model-assisted"}`，引用实际输出并说明逐项判断依据。模型辅助评分明确标注来源，不升级为组织认证或确定性证明。失败、未评分、版本变化或缺少必需案例时不得启用。

评测与普通分析共享数据库级单活动容量，两个方向均在写入事务中检查。正常退出中断自有评测；重启仅恢复确认失去原 owner 的运行，不接管存活进程，也不自动重跑。停用阻止新模板实例；治理模板任务在新分析创建、实际执行和结果写回前重新核对绑定。已有历史结果不被改写。

### 模板与 Builder 上手

| 接口 | 输入与返回 |
| --- | --- |
| `GET /api/templates` | `{templates,seed}`，模板可用性和当前阻碍 |
| `GET /api/templates?goal=…` | `{relatedTemplates}`，按目标匹配最多三个可用版本，每个标识最多返回一个版本 |
| `GET /api/templates/:id` | `{template,instances}`，仅返回本人可见的实例 |
| `POST /api/templates` | `{requestId,key,name,description?,intendedRole,mode?,sourceIds,capabilityVersionIds,taskDefaults:{title,goal,acceptance}}` → `201 {template,reused}` |
| `POST /api/templates/:id/revise` | 提交当前 `version` 和同一 `key` 的完整草稿字段 → `201 {template,reused}` |
| `POST /api/templates/:id/transition` | `{requestId,version,action:"ready"|"retire"|"delete",reason}` → `{template,reused}`，删除未使用草稿返回 `{removed,reused}` |
| `POST /api/templates/:id/instantiate` | `{requestId,version,builderName,builderRole,title,goal,acceptance}` → `201 {instance,task,bundle,reused}` |
| `GET /api/onboarding` | `{instances}`，默认隐藏归档项，传 `?archived=1` 同时列出归档记录 |
| `GET /api/onboarding/:id` | `{instance,task,progress,blockers,limitations,work}` |
| `POST /api/onboarding/:id` | `{requestId,version,action:"edit"|"archive"|"restore",reason}` → `{instance,reused}`，`edit` 还需提交 `builderName` 和 `builderRole` |
| `GET /api/governance/export` | `{schemaVersion:8,exportedAt,project,knowledge,evaluation,reuse,projectSetups,projectChecks}`，项目治理记录下载 |

模板先保存草稿，转为 `ready` 时绑定具体知识评审。`mode=materials` 要求 `capabilityVersionIds` 为空数组。默认的 `mode=execution` 还需固定已启用的分析和独立检查能力。实例化前重新核对，任务、冻结上下文包和实例关联在同一事务提交。相同请求和输入返回原实例，不重复创建。

纯资料实例的上手进度引用任务范围、上下文和带引用的有效成果记录。执行实例按实际分析、独立检查、工程、交付和反馈记录判断进度。API 不接受手动勾选完成。归档和恢复上手记录均保留原 Issue、上下文及证据。

对模板创建的 Issue，`GET /api/tasks/:id` 附带 `reuse`，包含 `instanceId`、`templateId`、`revision`、`bundleId` 和 `archived`，便于接续时回查原版本。

项目治理导出包含可复核的能力版本、固定案例、实际输出与评分，不含自建文档正文、密钥、宿主原始配置、内部推理、owner PID 或请求指纹。任务导出保留原上下文包中的资料快照。数据库恢复需要完整备份。

新增冲突包括 `knowledge_version_conflict`、来源变更/过期/撤回、评测容量占用、能力未通过/已停用/版本漂移、`template_version_conflict`、`template_not_ready`、`template_bundle_mismatch` 和 `request_id_conflict`。客户端保留原输入与请求标识；可幂等接口以原键重试回读，其他写入先 GET 当前对象核对。不得在响应未知时自动换键建立新实例。

## 宿主边界

默认宿主为 Codex CLI `0.167.1`。可通过服务端 `MARCHINGON_CODEX_BIN` 指定明确路径，HTTP 不能覆盖可执行文件、模型参数、目录或宿主地址。`executionEnabled` 表示发现已适配版本且具备必要配置，不表示凭据有效、额度充足或当前连接已成功。

独立方案检查另有[默认关闭的 Claude Code 试点](cross-host-pilot.md)，仅适配 `2.1.327`，使用明确配置的 API key、具体模型 ID 和服务端路由。试点评测 ID 为 `plan-review-claude`，套件与 `plan-review` 相同，但分别保存配置指纹和评分；试点能力不能启用为模板能力。

分析配置 `codex-analysis-v2` 同时隔离临时 `HOME`、`CODEX_HOME` 和工作目录，使用环境白名单，不继承桌面 IPC、线程或权限注入。回环实测排除了用户全局 `AGENTS.md` 和 HOME 下的 Skill；CLI 自带系统 Skill 目录仍存在。认证仅复用已有 API key 与路由，不读取或复制登录认证文件；只有登录态时暂不支持。模型选择仅继承受支持字段，凭据不返回页面。

每次运行的 `host.profile` 事件记录配置版本。固定配置关闭 shell、外部连接器和浏览器，但协议仍有四个工具槽；无害回环调用证明 `functions.exec` 在执行层被 `code-mode host is disabled` 拒绝。此结论不等同于零工具注册或通用操作系统沙箱；具体请求核验见[验证记录](../apps/workbench/STAGE12-VERIFICATION.md)。

输入正文只作为数据。宿主使用 stdin 与参数数组调用，无 shell 拼接；结果按 schema、引用 ID 和大小校验。运行记录只保留必要事件事实，不保存推理文本或任意原始输出。

## 工程配置与运行边界

工作台运行时使用 Node.js 24 / pnpm 10；当前 `demo-demand` 工程目标使用其仓库声明的 Node.js `24.19.0` / pnpm `11.22.0`。默认二进制为：

```text
apps/workbench/.local/toolchains/demo/node_modules/.bin/node
apps/workbench/.local/toolchains/demo/node_modules/.bin/pnpm
```

可在工作台目录执行 `npm install --prefix .local/toolchains/demo --save-exact --no-audit --no-fund node@24.19.0 pnpm@11.22.0` 获取工具链。业务依赖需按其仓库约定提前安装；平台不自动安装或改写锁文件。

服务端环境变量 `MARCHINGON_ENGINEERING_NODE`、`MARCHINGON_ENGINEERING_PNPM` 可指定绝对可执行路径。工程进程使用本地工具链目录优先的 `PATH`；覆盖二进制时还要保证其子进程使用兼容 Node。配置入口在 `server/engineering-targets.mjs`，不通过 HTTP 接收命令、路径或环境变量。启动与依赖准备的完整命令见[工作台说明](../apps/workbench/README.md)。

工程进程以参数数组调用，`shell:false`；环境仅继承必要系统字段及固定动作登记项，剔除桌面 IPC 与业务凭据。业务脚本本身在本机运行，可产生构建产物，不构成通用沙箱。当前构建固定覆盖 `VITE_ASSET_BASE_URL=/`、`VITE_API_BASE_URL=/api`，以便产物只从预览本机来源加载资源与 fixture。

## 失败与验证

浏览器在回执丢失、重新打开任务和切换视图时如何保留输入与原请求，见[客户端接续与回执核对](workbench-recovery.md)。

必填字段缺失/类型错误/字段过长返回 400；任务不存在返回 404；版本冲突返回 409；已有决定再次解决返回 409；数据错误不回显内部堆栈或 SQL。

来源不可用、资料变化、包过期、活跃运行冲突和重复请求输入不一致返回明确冲突。宿主非零退出、超时、输出过大、协议错误或缺少合法结果均不能标为成功。停止只有在自有运行结束后记录终态；其他进程持有的运行不能由当前服务终止。

工程首次启动前的目标、成果或输入错误返回对应 4xx；登记后发生的命令失败、超时、取消、来源变化和产物错误写入操作终态，原始启动响应 `202` 不代表执行成功。二进制或依赖缺失不能标为就绪；退出码 0 但无有效产物也不能成为成功构建。客户端丢失响应时保留原 `requestId`，先核对同一次请求，不自动创建新操作。

数据库迁移与变更保留阶段一至六记录，schema8 在原上下文装配与应用关联上增加项目接入修订。正常关闭停止自有运行并释放预览及演练实例；服务重启不自动重跑，失去宿主的工程操作标为中断，但未核清原子进程组时占用保持unknown，禁止冲突动作。发布未知结果保持未知，不能按工程中断规则猜测远端失败。只读 Git 查询失败仍记录在任务中，不将 HEAD 当作含未提交修改的完整版本。

行为测试、真实宿主运行、工程闭环、本机交付、预览试用和业务负责人验收分别留存依据。阶段四事实见[验证报告](../apps/workbench/STAGE4-VERIFICATION.md)；历史分析配置验证见[前两阶段记录](../apps/workbench/STAGE12-VERIFICATION.md)，工程及交付语义见[阶段三契约](stage-3-contract.md)、[阶段四契约](stage-4-contract.md)。阶段状态以本地事项为准；本文不承载最终测试数量或阶段完成结论。
