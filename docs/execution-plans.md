# 跨项目固定执行计划

第五阶段新增两项目的受控工程执行：MarchingOn 运行既有提供方检查，生成固定契约工件；Conduit 运行离线领域与签名检查，其原交付的 `validate/diff` 接口验证工件中的 `flow`；MarchingOn 适配层据此生成交接回执，再回读归档字节并核对双方版本及工件摘要。执行计划和每次尝试持久保存，失败后的显式恢复复用经核对的成功工件。

这是一条本机固定配方。它不修改 Conduit 发布计划、确认或发布尝试，不接通远端执行端、云端业务写入或计费。具体真实运行结论以 `.scratch/stage5-verification/` 中的本轮证据为准，不能只因模块存在就认定已经执行成功。

## 登记目标和内容基线

服务端登记位于 `apps/workbench/server/execution-targets.mjs`。HTTP 只能选择目标配方及已登记的原交付，不能传入自由命令、路径、URL、工作区、身份或环境变量。

| 目标 | 内容版本 | 固定检查 |
| --- | --- | --- |
| MarchingOn | `content-snapshot`；实际无 Git HEAD 时保留 `head:null`，计算登记文件的完整内容摘要 | 固定 Node `24.11.0` 执行提供方契约测试 |
| Conduit | `git-ancestor`；核实固定分支、真实 HEAD 与登记基线祖先，计算登记源码内容摘要 | 固定 Cargo/Rust `1.99.1`，离线运行领域与签名检查 |

快照不假定工作区干净。它保留纳入范围的未提交事实、文件内容摘要、删除事实、分支和真实基线。捕获期间代码、文件集合或分支变化时拒绝；链接、越界路径及过量文件不会进入快照。与配方无关的文档、Sites、临时证据和本机缓存不进入执行内容摘要。

命令配置在 manager 创建时复制并冻结；能力指纹包含命令、参数、允许环境、工作目录、超时、文件范围、项目、分支及基线。既有计划不能因外部调用者修改原配置对象而执行另一条命令。动作前后再次核对源码；配置、源码、任务范围或原 Conduit 修订变化时不能把旧结果作为当前通过依据。

Conduit 编译目录固定在 MarchingOn `apps/workbench/.local/execution/cache/conduit-target`，使用 `--offline --locked` 和 `CARGO_NET_OFFLINE=true`。缺少已缓存依赖时报告检查失败，不自动下载或安装，不写外仓业务源码。测试自建的临时目录和 loopback 服务属于已登记检查范围。

## 固定配方与交接

配方 ID 为 `conduit-provider-contract`，包含三个依赖步骤：

| 步骤 | 输入与动作 | 完成依据 |
| --- | --- | --- |
| `produce-contract` | MarchingOn 固定检查；生成 `provider-contract` 工件 | 子进程检查通过，记录双方内容摘要、原计划、HMAC 字节口径与独立固定向量 |
| `consume-conduit` | MarchingOn 适配层读取归档字节并重算摘要；运行 Conduit 固定离线检查；把工件中的 `flow` 提交给原交付的 `validate/diff` | Conduit 返回的候选流程摘要、原修订、范围和能力绑定一致，无计划变化及阻塞；适配层生成消费回执 |
| `read-receipt` | MarchingOn 适配层重读生产工件及自身生成的消费回执，核对完整工件摘要、双方版本和原交付 | 归档字节与原摘要一致，原 Conduit 修订未变化 |

回执分为两层依据。**Conduit 原生接口只验证收到的 `flow`，并返回 `candidate_sha256`、原修订及差异结果**；接口没有收到完整契约工件，也没有签署完整工件摘要或双方源码摘要。`consumedDigest`、`sources` 和归档回执由 MarchingOn 适配层生成并重算，表示适配层读取了哪份固定工件，以及该工件中的流程获得了什么 Conduit 原生验证结果。它们构成本轮适配层交接依据，不能表述为 Conduit 原生对完整工件或源码版本的签署。

第一条配方只消费服务端登记的历史 `shipyard.observe` v2 计划。能力、目标、级别和运行序号严格白名单化；不将业务正文、变量或任意 provider payload 写入工件。原历史步骤的成功不参与本次工程通过判定：本次必须取得新的固定检查及消费回执。

工件使用服务端 UUID 文件名、独占创建和只读文件权限，存于 `.local/execution/artifacts`。消费和恢复时重新核对字节数、SHA-256、路径边界及普通文件属性。文件权限不是唯一依据，发生内容篡改后仍会因摘要不匹配拒绝。`produced` 与 `consumed` 保存 `{artifactId,kind,digest,bytes}`，不保存客户端可替换路径。

## API

所有写请求沿用工作台 Host、Origin、JSON 和任务乐观锁规则。

```text
GET  /api/execution-projects                 => {projects}
GET  /api/executors                          => {executors}
GET  /api/resources                          => {resources,claims}
GET  /api/plan-recipes                       => {recipes}
GET  /api/tasks/:taskId/execution-plans       => {plans}
GET  /api/tasks/:taskId/execution-plans/:id    => {plan,attempts,claims}

POST /api/tasks/:taskId/execution-plans
  {version,requestId,recipeId,deliveryId}
  => {task,plan,reused}

POST /api/tasks/:taskId/execution-plans/:id/run
POST /api/tasks/:taskId/execution-plans/:id/recover
  {version,requestId}
  => {task,plan,attempt,reused}

POST /api/tasks/:taskId/execution-plans/:id/cancel
  {version,requestId}
  => {plan,attempt}
```

`recipes[].registeredDeliveries` 返回该配方已登记的历史交付选择。创建计划时服务端读取当前固定 runtime，核对 `/api/me` 的本地身份与工作区，并核对原交付归属、v2 结构和修订。创建只冻结输入，不等于开始执行。

Plan 保存 task/scope、双方 snapshots、步骤、原交付及修订、身份/工作区、能力指纹与计划 digest。对外投影另提供 `status`、`stale`、`blockers`、`canRun`、`canRecover`、`canCancel`。这些许可用于界面展示；发出动作前服务端仍重新核对。

Attempt 保存原 requestId、恢复来源、三步骤状态、消费和产出引用、回执 ID、脱敏日志、停止事实及耗时。状态为 `queued/running/succeeded/failed/cancelled/unknown`，未满足前置的步骤为 `blocked`。费用 `cost:null`，表示未接通计费来源。

相同创建、运行或恢复 requestId 与同输入返回原对象；同键异内容拒绝。停止请求也持久绑定原 attempt：即使后续已有新的显式恢复，重放旧停止请求仍只指向原尝试，不能误停新的执行。

## 与原工程操作共享占用

`execution-claims.mjs` 为工程动作和跨项目计划提供同一个持久串行占用。数据库唯一约束确保资源 `local-execution-global` 同时最多有一个 `held/unknown` claim。占用在副作用前保存，记录任务、计划或操作、执行实例 nonce、owner PID、子进程组与关闭回执。

- 有 `held` 或 `unknown` 占用时，新的冲突工程动作和跨项目动作均拒绝。
- 原实例消失只能说明无法继续核实，不能证明子进程已停止；恢复检查将占用保留为 `unknown`，不按 TTL 或 PID 不存在自动释放。
- 子进程关闭后还需核对原进程组；父进程正常退出但孙进程仍存在时保持 `unknown`。
- 本机停止仅终止当前执行端持有的自有进程组。收到可信关闭回执后才释放本次占用；不按端口清理其他进程，不删除业务修改。
- 交接回执未知时记录原尝试并阻断，不换键重发；当前没有对未知 owner 的人工强制解锁入口。

原 engineering API 和成果版本契约保持兼容。正常完成或已确认停止的旧工程动作可释放新 claim；服务中断的工程记录仍可显示 `interrupted`，其 claim 保持 `unknown`，因此不能借旧终态绕过未知占用。

schema4 遗留活跃工程记录没有 claim 身份时，初始化为 `legacy-unverified` 的 unknown 占用。缺少原执行实例及进程组回执，不能因旧 owner PID 消失就解除冲突保护；迁移不补写成功或停止事实。

## 显式恢复

恢复只接受最近一次已确认停止的 `failed/cancelled` 尝试；未知尝试不开放恢复。新恢复尝试引用 `resumeOfAttemptId`，保留原失败记录。

成功步骤不会直接重跑。恢复先重算其所有输入及输出工件摘要，核对当前源码、能力配置、任务范围和 Conduit 修订；通过后记录 `reusedFromAttemptId`。失败或阻断步骤按原计划继续，最终回执检查始终重新执行。任一成功工件被修改或缺失时恢复失败，下游不运行。

进程重新启动只恢复可查询状态，不启动计划或重新发动作。可靠回收证据不足时保持阻断，不能将“服务已重启”描述为“执行已恢复”。

## 验证依据

`tests/execution.test.mjs` 使用真实独立子进程、临时 SQLite 和 HTTP 消费端，覆盖：

- 固定检查、归档字节、实际 HTTP 提交的 `flow` 以及适配层消费回执的一致性；
- 消费失败后下游阻断，显式恢复复用成功工件；
- 成功工件篡改、源码或 Conduit 修订漂移；
- 冻结配置与 HTTP 自由参数拒绝；
- 交接未知保持共享占用；
- 自有进程取消、旧取消请求不误停恢复尝试；
- 宿主退出后未知占用持续存在；
- 父进程关闭、孙进程仍在运行时不释放。
- schema4 遗留活跃工程记录迁移后，死 PID 回收仍不能放行新执行。

2026-11-14，本轮工作台全部 180 项检查通过，包含原工程 16 项及新增跨项目 11 项；日志位于 `/tmp/marchingon-stage5-execution-final-tests.log`。真实目标检查与交接验收由主任务统一运行并另存证据；本模块测试不替代真实业务采纳、生产发布或远端资源验收。

使用 Skill：`stc`。本次未修改该 Skill 的通用规则。
