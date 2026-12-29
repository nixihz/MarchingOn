# Kubernetes 只读观测适配器

适配器位于 `apps/workbench/server/observability-cloud.mjs`。它读取已经登记的两个 Demand 生产实例，生成只含白名单字段的 Signal。调用方不能提供命令、URL、集群、命名空间、选择器、Pod 或日志关键词。

## 接口

```js
const cloud = createCloudObservabilityAdapter({
  executable: '/usr/local/bin/kubectl',
  targets: defaultCloudObservationTargets(),
});
cloud.sources();
await cloud.collect('k8s-demo-demand-a-ns-a', {});
```

登记来源：

| sourceId | 固定范围 |
| --- | --- |
| `k8s-demo-demand-a-ns-a` | `prod-demo-a / ns-a / demo-demand-http` |
| `k8s-demo-demand-b-prod` | `prod-demo-b / prod / demo-demand-http` |

服务端登记包括集群 UID、Deployment UID、容器名、标签选择器和镜像仓库。`targets` 是启动配置；HTTP 输入不能覆盖。工厂拒绝重复来源和结构不合法的配置。支持 `manifestId` 仅为统一采集接口兼容，不将该值当作版本证据，也不回显它。

输出采用统一观测形状：

```text
sourceId / kind=kubernetes-runtime / environment=production
classification=machine-observation / title / summary
severity / state / observedAt / occurredAt
facts / versionHint / evidence / limitations
```

`versionHint` 固定为空。运行镜像 digest 在 `facts.runtimeIdentity.pods[].imageDigest`，不能填入任务的 `artifactDigest`。`facts.runtimeIdentity.clusterIdentityBasis` 说明集群身份来自既有登记与本次固定 Deployment UID 核验，适配器不声称每次都调用 CCE API。

## 读取与限制

只执行已核实的 `kubectl v1.33.9`：版本读取、Deployment/ReplicaSet/Pod `get` 与限定 `logs`。所有命令使用参数数组，禁止 shell；子进程只继承必要系统变量和既有 `KUBECONFIG` 引用，不接收应用令牌。默认每条命令 12 秒，输出含 stderr 合计上限 2 MiB；超时或超限终止平台自有进程组。

一次采集按以下顺序执行：

1. 核对 CLI 版本和固定 Deployment UID、选择器、容器与镜像仓库。
2. 读取 ReplicaSet、Pod，沿控制器 ownerReferences 核对 Deployment → ReplicaSet → Pod；保留实时 Pod UID、containerID、imageID 和重启次数。
3. 每来源最多 5 个 Pod；对当前容器读取最近 5 分钟日志，分配的总行数上限为 5，每 Pod 最多 16 KiB。不会读取 previous 容器或历史 Pod。
4. 只提取运行时戳、固定级别计数与限定上下文的请求 ID 哈希。正文只在内存解析，生成内容 SHA-256 后丢弃；不保留路径、消息、用户数据、原始请求 ID 或任意 JSON 字段。
5. 再读 Deployment、ReplicaSet、Pod。部署代次、镜像、Pod/容器身份或重启次数变化时，丢弃混合结果。

列表超过上限、出现分页继续标记、重复 UID、目标归属不符或结构异常时拒绝采用部分列表。非整数的代次和副本数量也会被拒绝。副本事实分别使用期望数量 `spec.replicas`、当前数量 `status.replicas` 和就绪数量 `status.readyReplicas`。

达到日志行数或字节上限时，结果标为 `unknown`，说明可能截断；超出预期行数或时间窗则拒绝日志。即使未达到采样上限，也保留 `completeWindow=null`、`totalErrorsInWindow=null`。样本未覆盖退出的历史容器，0 条记录和样本内 0 个错误都不能证明整个窗口没有异常。

## 状态含义

| state | 含义 |
| --- | --- |
| `ok` | 固定目标的本次读取与身份核验完成，取得有界摘要 |
| `unknown` | 超时、输出上限、身份漂移、列表不完整或日志可能截断，结论不充分 |
| `unavailable` | 工具、权限、版本、结构或目标归属校验失败，未形成可采用的观测 |

状态描述采集是否完成，不是业务健康等级。`businessHealthVerified` 始终为 `false`；异常读取不自动创建事故。stderr 只用于固定错误分类，原始错误和响应正文不会进入 Signal。

## 验证

行为测试使用真实可执行临时 CLI 和子进程，覆盖参数覆盖拒绝、目标与 owner 漂移、错误镜像、分页/重复/数量上限、容器重启、日志敏感哨兵、截断、空日志、时间窗、畸形字段、期望与当前副本差异、权限与输出错误及进程超时终止。运行：

```sh
node --test apps/workbench/tests/observability-cloud.test.mjs
```

本次两处实际云端只读采集均完成。独立审查由另一 Agent 完成。没有生产写入、故障注入或外部通知。
