# 本机观测适配器

第五阶段通过固定入口采集本机健康与版本事实。`apps/workbench/server/telemetry-adapter.mjs` 不接收自由 URL、路径、请求方法或正文，也不启动、恢复、停止实例。它的结果用于信号与效果回读；业务场景的独立复验仍单独记录。

## 组合与固定来源

```js
const telemetry = createTelemetryAdapter({
  conduit,
  store,
  getReleaseProvider: () => releaseProvider,
  engineeringManager,
  workbenchBaseUrl: `http://127.0.0.1:${port}`,
});
```

`workbenchBaseUrl` 是服务端启动配置，默认 `http://127.0.0.1:4140`。构造时只允许带明确端口、没有用户名、密码、额外路径、查询及片段的 `http://127.0.0.1` 根地址。Conduit 地址通过已有限定的 `conduit.config()` 取得并再次检查；浏览器不能覆盖它们。

| sourceId | 固定路径 | 输入 | 范围 |
| --- | --- | --- | --- |
| `workbench-health` | `/api/health` | `{}` | 当前工作台 JSON 健康及服务版本 |
| `conduit-health` | `/healthz` | `{}` | 隔离 Conduit JSON 健康 |
| `local-release-health` | `/__marchingon/health` | `{manifestId}` | 当前自有本机演练、固定清单及产物版本 |
| `engineering-preview-health` | `/__marchingon/health` | `{taskId,revisionId,buildOperationId}` | 效果回读内部使用的当前自有工程预览 |

`sources()` 返回登记来源数组。`engineering-preview-health` 标记 `internalOnly:true`，由反馈调查服务用于效果回读；公共 collect 请求仍遵守阶段五契约，不接受这组三个工程参数。未知来源、额外字段、无效或缺失标识直接返回明确输入错误。

## 地址与版本归属

发布提供方新增 `observationTarget(manifestId)`，只从当前进程持有的实例 Map 返回 `{url,manifestId,revisionId,artifactDigest,mode,externalRef}`。实例关闭、目标替换、清单不符或服务重启后返回 `null`。它不读取持久历史 URL，也不主动探测或恢复实例。

工程管理器新增 `observationTarget(taskId,revisionId,buildOperationId)`，核对当前进程持有的预览及其真实构建归属。返回 `{url,taskId,revisionId,buildOperationId,artifactDigest,mode,operationId}`；同一成果另一构建不能冒充这份预览。

采集器按已有存储重新核对任务、demo-demand 成果、成功构建及产物，发布观测再核对清单指纹、源码与产物身份。然后使用自有实例入口实际请求健康：

- HTTP 必须为 200，Content-Type 为 JSON，正文为对象且 `status:"ok"`。
- 正文成果与产物必须分别匹配登记版本。
- `X-MarchingOn-Revision` 和 `X-MarchingOn-Artifact-Digest` 必须同时匹配。
- 演练实例必须有 `mode:"local-rehearsal"`；工程预览沿用既有默认健康结构，不能伪装成演练。
- fixture 必须为登记的 `demo-demand-list`，结果明确写出它不连接真实业务后端。
- HTTP 返回后再次核对当前自有映射，防止读取期间实例替换而报告旧实例为当前在线。

信号可以保留已核实的预期 `versionHint`，即使实例当前不可用或响应版本不符。自动精确关联必须同时满足 `state:"ok"`、`facts.versionMatches:true` 及对应 mode；不能仅因失败信号携带清单 ID 就认为实际响应已匹配。历史范围会另加限制，不能成为当前任务范围依据。

## 结果与读取边界

`collect(sourceId,params)` 返回：

```text
{
  sourceId,kind:"health",environment:"local-rehearsal",
  classification:"real-observation",title,summary,severity,state,
  observedAt,occurredAt,facts,versionHint,evidence,limitations
}
```

`state` 为 `ok | mismatch | unknown | unavailable`。`facts` 只保留 HTTP 状态、读取字节数、固定原因代码，以及适用时的服务版本、版本匹配布尔、mode、fixture 和可用性。`evidence` 为固定 `local-observation://` 引用及安全投影 SHA-256，不包含真实地址、响应正文、headers、cookies、请求参数或错误堆栈。

版本不符记 `mismatch`；非 JSON、畸形 JSON、超限、重定向和超时记 `unknown`；未配置、当前进程没有实例或执行环境无法读取记 `unavailable`。这些状态描述采集结果，不能直接断言业务服务故障或生产不可用。

默认读取上限为 16 KiB，总读取超时 3 秒，超时包含等待响应头和流式正文。同时核对 Content-Length 与实际读取字节；不采用部分正文，不跟随任何重定向。读取错误只返回固定安全原因，不转发上游异常文本。

当前配置限额为：超时 1–30,000 毫秒，响应上限 1–65,536 字节。配置只由服务端传入。整个采集过程无业务写操作，不触发 Conduit 确认、不自动激活，也不执行外部脚本。

本轮真实核查表明 Conduit `/api/health` 返回 HTTP 200 HTML，而 `/healthz` 才是健康入口。行为测试保留这个反例，防止把页面回退当作健康。

## 验证

```sh
cd apps/workbench
node --test tests/telemetry.test.mjs tests/release-provider.test.mjs tests/engineering.test.mjs
```

测试使用实际本机 HTTP 服务和真实 `createPreview` 固定产物。覆盖来源与参数边界、HTML 200、错误 JSON / 结构、重定向不跟随、声明及流式超限、响应头前及正文读取超时、清单与构建归属、正文及响应头版本不符、自有映射变化、重启后无实例及工程预览效果回读。

这些检查证明技术观测链路，不证明独立 Agent 已执行业务场景、390px 问题已修复、真实后端已验收或本任务已发布到生产。对应结论由固定场景证据、当前源码、发布事实及业务验收分别支撑。
