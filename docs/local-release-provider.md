# 本机发布演练提供方

阶段四复用 Conduit 的计划、步骤确认和执行尝试。工作台提供本机能力端点，负责固定清单核查、构建产物服务及状态回读。本模块不保存批准事实，也不提供 Shipyard 的启动、批准或回退接口。

## 启动与数据

实现位于 `apps/workbench/server/release-provider.mjs`，由工作台 `server/index.mjs` 组合启动。默认地址为 `http://127.0.0.1:4146`；它只绑定回环地址，不对浏览器页面开放跨源调用。测试使用随机回环端口。

```js
const provider = createReleaseProvider({
  secret,
  expectedWorkspaceId: runtime.workspaceId,
  shipyard,
  resolveManifest: manager.resolveManifest,
  journalPath,
});
await provider.listen(4146);
```

`secret` 从本机 Conduit 运行配置指定的密钥文件读取，至少 32 字节。`expectedWorkspaceId` 必须匹配独立的阶段四 Conduit 工作区。请求不能替换工作区、目录、命令、远端 URL 或批准人。提供方不跟随回调 URL，也不启动继承云端凭据的发布子进程。

`resolveManifest(id,digest)` 由工作台发布模块提供。它返回 `{manifest,directory,checks,limitations,eligible}`，每次重新核对任务范围、成果版本、源码指纹、该版回归与构建、未关闭反馈及产物指纹。`directory` 来自服务端工程归档，不能从 HTTP 输入取得。`eligible` 仅表示本机演练资格，业务负责人、真实后端、发布权限及业务回退条件仍作为限制保留。

独立 SQLite journal 记录调用引用、幂等键、请求指纹及白名单结果，并永久绑定固定 Conduit 工作区。更换工作区时复用该 journal 会拒绝启动；已有记录但缺少工作区绑定的旧 journal 也不能隐式迁移。数据库文件权限为 `0600`；目录创建权限为 `0700`。journal 不是 Conduit 执行状态的替代来源。它不保存云端原始参数、原始结果或凭据。

## 能力与真实动作

| 能力 | 固定目标 | 输入 | 发生的动作 |
| --- | --- | --- | --- |
| `release.preflight` | `local-release://demo-demand` | `manifest_id`、`manifest_digest` | 读取服务端清单并重新核查当前资格，返回实际检查与限制 |
| `release.activate` | `local-release://demo-demand` | 同上 | Conduit 的演练负责人确认后，读取固定构建快照，建立独立回环实例，再核对清单及实例 HTTP 版本 |
| `release.verify` | `local-release://demo-demand` | 同上 | 通过实际 HTTP 请求核对当前自有实例的健康正文、成果版本、产物指纹及版本头 |
| `shipyard.observe` | `shipyard://demo-demand/test` 或 `shipyard://demo-demand/prod` | 正整数串 `execution_number` | 委托固定 Shipyard 只读适配器查询指定历史运行 |

本机三个能力的清单参数必须恰好包含两个固定字段；Shipyard 参数必须恰好包含历史运行编号。未知能力、目标或额外字段均被拒绝。

演练实例复用第三阶段 `createPreview`，使用 `displayMode:'rehearsal'`。页面横条明确显示“本地发布演练（非 Shipyard 发布）”，健康正文包含 `mode:'local-rehearsal'`，继续使用固定测试接口，不连接业务后端。原有开发预览的默认行为保持不变。

激活读取实际文件形成内存快照，并重新计算产物指纹。归档后被修改、含符号链接或超出资源上限的构建不能作为原版本激活。同一目标的动作按登记顺序执行；替换时先创建新实例并核实 HTTP 版本，再切换自有实例并关闭旧实例。核查失败时关闭新实例，保留原实例。

Shipyard 历史回读保留统一状态、原生状态、读取时间、阶段及人工门槛事实、配置指纹和制品是否不可变。提交候选集合不升级为实际 checkout，人工门槛历史成功不升级为本次批准，可变镜像 tag 不升级为不可变制品。输出丢弃 raw、params、云端任意 URL 和镜像引用正文。

## Conduit 协议与恢复

`POST /invoke` 按实际 Conduit 协议验证 HMAC-SHA256：签名内容为请求原始正文紧接时间戳，使用 `x-conduit-timestamp` 与 `x-conduit-signature`，时间窗口为前后 300 秒。

调用接受后先持久登记 `unknown` 占位及 `external_ref`，再异步执行，HTTP 立即返回 `202`。同一幂等键和相同内容只返回原引用，不再次执行；同键异内容返回 `409`。这是保守的单次动作约束：回执不明时，通过原引用核对，不能换键重发未知操作。

`GET /status?capability=...&external_ref=...` 对空正文和时间戳验签。它只读取已登记引用及当前进程的自有实例状态，不重新核查清单、不启动实例、不调用新的云端查询。结果使用 Conduit 的 `{status,native_status,occurred_at,payload}` 结构。

进程在动作前后中断时，尚未保存的结果保持 `unknown`。重启仅加载 journal，不自动重放动作；相同幂等键仍返回原引用。旧激活即使曾记录成功，只要当前进程没有相应实例，状态回读也返回 `unknown` 和 `available:false`。

Conduit 已终结的成功步骤可能不再轮询提供方，其成功表示当时已经完成核验。界面应显示该次历史核验的时间，并另行读取 `await provider.availability(manifestId)` 获取当前实例的真实 HTTP 可用性。这个接口只检查本进程的自有实例，不发现外部端口，也不执行恢复。

停止时调用 `await provider.close()`，先等待已登记任务完成，再关闭自有实例及 journal。服务不会操作 Shipyard 线上发布。

## 验证依据

```sh
cd apps/workbench
node --test tests/release-provider.test.mjs tests/preview.test.mjs
```

测试覆盖签名、固定工作区、参数白名单、幂等冲突、状态查询无动作、预检阻断、真实构建快照及 HTTP 版本、实例替换失败保留旧实例、产物被篡改、Shipyard 只读投影和重启回读。其中一项实际启动子进程，在副作用已开始后发送 `SIGKILL`，再用同一 journal 重启，核实未知结果不会被重发。

本机工程验证证明固定产物能够经过清单、Conduit 确认和技术回读完成演练。真实 Shipyard 发布资格、批准主体及生产执行仍未接通，不能由该演练结果推定。
