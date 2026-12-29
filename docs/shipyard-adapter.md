# Shipyard 只读回读适配器

`apps/workbench/server/shipyard-adapter.mjs` 将已核实的 Shipyard 查询转换为 Conduit 可读的历史证据。它提供目标发现、运行清单和单次运行回读；不启动流水线、不通过云端门槛、不修改云端资源。

该适配器是发布交付模块的数据源。历史运行成功只能说明那次运行的原生状态，不能作为当前任务已发布、当前版本已批准或线上业务已验收的结论。

## 服务端配置与接口

```js
import { createShipyardAdapter } from './shipyard-adapter.mjs';

const shipyard = createShipyardAdapter();
const targets = await shipyard.discover();
const runs = await shipyard.listRuns('demo-prod');
const observation = await shipyard.inspectRun('demo-prod', '14');
```

`createShipyardAdapter` 支持服务端配置 `executable`、`targets`、`env`、`timeoutMs`、`maxOutputBytes` 和 `maxPages`，用于部署与独立子进程测试。HTTP 请求只能传已登记的 `targetId` 和十进制正整数形式的运行序号；CLI 路径、组织、仓库、流水线和命令参数均由服务端确定。

默认超时为每条命令 30 秒；stdout 与 stderr 合计上限为每条命令 8 MiB；分页上限为 50 页。超过任一边界时不返回部分证据。执行文件必须为绝对路径。

已登记目标：

| targetId | 应用 | 阶段 | Flow | 部署环境 |
| --- | --- | --- | --- | --- |
| `demo-test` | `demo-demand` | `40696323a83060f8b35a0e00e5d8f5f6` | `9000001` | `test-1` |
| `demo-prod` | `demo-demand` | `0e2ea588afbed56f8cd571ec5452703c` | `9000002` | `prod` |

两者使用工作流 `1f4dc0cd693891a8d73c5b795d55af52`、组织 `6ebb90c2a93c8ee9896af5d3`，并限定源码仓库为 `https://codeup.example.com/acme/org/demo/demo-demand.git`。

本适配器核验的工具版本为 `/opt/homebrew/bin/aliyun` `3.5.1`、`aliyun-cli-rdc` `0.5.0`。版本检查未通过时不会继续查询云端。后续工具升级需要重新核实协议并更新适配器。

## 返回内容

三个方法均返回 `status`、`observedAt`、`historical: true`、`readOnly: true` 和 `error`。成功的 `status` 为 `ok`；失败为 `unavailable`。不能将 `unavailable` 转成云端发布失败或成功。

| 方法 | 成功时的主要字段 | 失败时的结果 |
| --- | --- | --- |
| `discover()` | `version`、`targets[]`；每个目标含阶段配置摘要 | `version: null`、`targets: []` |
| `listRuns(targetId)` | `version`、`target`、`configuration`、`runs[]`、`complete: true` | `target: null`、`runs: []`、`complete: false` |
| `inspectRun(targetId, executionNumber)` | `version`、`target`、`configuration`、`run`、`deployments[]`、`observationDigest`、`limitations[]` | `target: null`、`run: null`、`deployments: []`、`observationDigest: null` |

`configuration` 只包含阶段名称、Flow ID、流水线 YAML 的 SHA-256、`noParallel` 和 `concurrencyEnabled`。缺失的配置值为 `null`。不返回流水线原文、变量、脚本或完整 settings。

`run` 明确绑定目标、应用、工作流、阶段、Flow 和运行序号，保留原生状态 `nativeStatus` 及归一化状态 `state`。`sources[]` 只保留来源类型、标识、固定仓库、分支与提交 SHA 集合；`stages[].jobs[]` 只保留标识、名称、状态、时间和 `manualGate`。所有来源、阶段、任务和部署证据均保留 `historical: true` 与 `readOnly: true`。

云端 `source.data.commit` 当前返回提交记录集合。适配器将 SHA 放入 `commitCandidates`，将实际 checkout 的 `commitId` 保持为 `null`。列表中的第一条、唯一一条或包含目标 SHA，都不足以单独认定实际 checkout。

`deployments[]` 仅包含可确定关联到该运行与登记环境的部署单。`artifacts[]` 只保留制品键、引用和不可变摘要判断：`@sha256:<64 位十六进制>` 才产生 `digest` 与 `immutable: true`；镜像 tag 的 `digest` 为 `null`、`immutable` 为 `false`。

`observationDigest` 是 `{ configuration, run, deployments }` 的 SHA-256，用于标识这组白名单证据。它不覆盖原始云端响应，也不构成人员批准。

原生状态仅按已声明值归一化：

| 原生状态 | `state` |
| --- | --- |
| `SUCCESS` | `succeeded` |
| `FAILED` | `failed` |
| `CANCELED` | `cancelled` |
| 其他值，包括本轮未核实的 `RUNNING`、`WAITING`、`INIT`、`PENDING`、`CANCELLED`、`PAUSED` | `unknown` |

## 归属、分页与执行边界

每次查询先读取阶段，核对返回的应用、工作流、阶段及 `pipeline.engineSn`，再读取运行。运行响应中的 `pipelineId`、`pipelineRunId` 和源码仓库必须与登记目标、请求序号一致。不能仅根据请求参数认定返回对象归属。

运行清单使用固定键集分页：`keyset`、`order-by id`、`sort asc`、`per-page 100`。只有明确读到 `nextToken: null` 才返回完整清单。缺少结束标识、重复 token、重复运行序号、空页继续或超过页数上限均拒绝。

部署清单使用 `current`、`page-size 30` 遍历。页号、总页数与总记录数必须一致且完整，部署单 ID 不得重复。归属关联同时要求 `source.type=workflow`、工作流、阶段、运行序号和部署环境匹配。没有来源的历史部署单以及其他运行的部署单不用于本次观测。

子进程以参数数组和 `shell: false` 执行。只允许以下固定 Get/List 命令：

- `app-stack-get-release-workflow-stage`
- `app-stack-get-release-stage-pipeline-run`
- `app-stack-list-app-release-stage-runs`
- `app-stack-list-change-orders`

适配器仅继承运行 CLI 必需的基础环境变量和既有 `ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN`。不会继承修改云端地址、组织、调试日志或代理的环境变量，不接收用户提供的凭据或任意 CLI 参数。错误使用固定中文说明，不回传原始 stderr、凭据、操作者、提交消息、job 的 `params`、`result`、`actions` 或原始响应。

超时与输出超限会终止本次创建的进程组。终止只影响本机查询，不意味着云端运行已停止。

## 真实只读核实

2026 年 11 月 14 日，通过本适配器核实了两个登记目标的阶段、完整运行清单和各一条历史运行，未执行云端写操作。

| 目标 | 完整历史运行数 | 回读运行 | 原生状态 | 关联环境 | 制品情况 |
| --- | ---: | --- | --- | --- | --- |
| `demo-test` | 71 | `71` | `SUCCESS` | `test-1` | 镜像 tag `test-1`，无 digest |
| `demo-prod` | 14 | `14` | `SUCCESS` | `prod` | 镜像 tag `v0.0.5-5ef75727`，无 digest |

prod `14` 的历史门槛任务 `release_gate-manual_validate` 和 `production_gate-manual_validate` 均为 `SUCCESS`。响应未提供当前版本由有权人员批准的事实，因此不能替代 Conduit 的当前版本审批。

两个阶段的实时配置摘要均为 `noParallel: false`、`concurrencyEnabled: false`。这与“生产串行发布”的文档期望存在差距，当前读数不能证明生产串行互斥。在补齐真实互斥保障、版本对应关系与权限边界前，Conduit 应保持真实写执行阻断。

核实到的流水线 YAML 摘要为：

- 测试阶段：`e338cdf347d095064946f9d0158fcd5088cbe467d2b44e2c3558886ce08ad186`
- 生产阶段：`6796795ff5e73fbc63ea5e2ff0b9135d381cc739cc1e3c5498d2328ffa39f63f`

这些摘要用于后续识别配置变化；它们不证明运行时实际 checkout、制品不可变或线上业务健康。

## 验证

`apps/workbench/tests/shipyard.test.mjs` 使用独立的临时 CLI 子进程核实：固定命令与环境隔离、输入拒绝、返回对象归属、字段脱敏、完整分页、关联筛选、未知状态、版本不匹配、无效 JSON、非零退出、stderr 输出上限与超时后的实际进程终止。测试不依赖真实云端写操作。

```bash
cd apps/workbench
node --test tests/shipyard.test.mjs
```

使用 Skill：`stc`。本次未发现需要修改 Skill 的通用规则。
