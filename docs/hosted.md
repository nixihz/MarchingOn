# MarchingOn 托管部署

托管版把工作台放进容器，由网关对外提供 `/`（任务工作台）、`/api`（Node.js 后端）、`/about/`（产品介绍）和 `/install/`（Codex 安装指南）。两个静态页面保存在 `apps/workbench/public/`，随工作台一起构建和部署。产品介绍和安装页不探测本机端口，也不核验 MCP 是否已连接。下载包仅包含本机 MCP 和第三方许可声明。

升级工作台时，研发、发布和反馈的方法能力 ID 保持不变，但说明文件的内容指纹会更新。已有项目接入若提示配置漂移，由维护者复核并启用新修订，再根据需要让任务显式采用。历史配置和记录不会被覆盖。只更新 Codex 安装包不需要更新项目接入。

## 当前用户与请求验签

托管版按请求验签读取登录用户的姓名和平台托管的头像。普通请求头和客户端提交的数据不能替代签名。`GET /api/me` 仅返回姓名与可用头像，资料不写入 SQLite，不改变任务归属、管理员权限或个人访问范围。本地版不请求或展示平台用户信息。

验签约定由本仓库定义，身份提供方按同一约定签发逐请求令牌：

- 令牌放在请求头 `x-marchingon-identity`，格式为 JWS 紧凑序列化；令牌头必须写 `typ: JWT`、`alg` 和 `kid`。
- `alg` 只接受 `EdDSA`（Ed25519）、`RS256` 和 `ES256`。公钥来自 `MARCHINGON_IDENTITY_JWKS_URL` 返回的 JWKS，`use` 必须是 `sig`，公钥类型和曲线必须与 `alg` 一致。
- 载荷必须包含 `ver: 1`、`iss`、`aud: marching-on`、`sub`、`htm`（请求方法）、`target`（完整请求目标，含查询串）、`iat`、`exp` 和 `jti`。`groups` 可省略，出现时必须是字符串数组。
- 签名覆盖 `令牌头.载荷`。`htm` 与 `target` 必须与本次请求一致，同一枚令牌不能复用到其他方法或路径；`exp` 必须晚于当前时间，`iat` 允许 5 秒时钟偏差。
- 无效或缺失签名返回 401 `invalid_hosted_identity`；公钥不可用返回 503 `identity_verification_unavailable`。容器内的 `GET /api/health` 不要求签名，但公钥未就绪时返回 503。

启动托管版需要设置 `MARCHINGON_HOSTED=1`，以及 `MARCHINGON_IDENTITY_ISSUER`、`MARCHINGON_IDENTITY_AUDIENCE`（固定 `marching-on`）、`MARCHINGON_IDENTITY_JWKS_URL`、`MARCHINGON_IDENTITY_VERSION`（固定 `1`）。缺少任一项时启动失败。验签只用 Node 内置加密库，不需要额外依赖。

## 项目用户组授权

[成员与权限配置](project-access.md)说明目录、首次启用与交接要求。托管版 Web 只使用已验签的组值，个人 MCP Token 需另配按主体更新的可信分组文件。两者都不接受普通用户提交的分组。启用前核对真实身份提供方配置，不能把示例值当作生产授权。

## 个人 MCP Token

- 网页使用原有签名身份管理 Token。`GET /api/mcp-tokens` 只返回当前用户的元数据；`POST /api/mcp-tokens` 接收 `{name,days}`（`days` 为 `"1"`、`"7"`、`"30"`，最多 10 枚有效凭据），仅签发回执返回明文；`DELETE /api/mcp-tokens/{id}` 接收空 JSON 对象并撤销本人的 Token。SQLite 按身份提供方的稳定用户标识保存归属与 Token 摘要，不存明文。浏览器只在当前对话框内保留明文以展示和复制配置，不写入浏览器持久或会话存储。
- 远程客户端使用 `https://marching-on.example.com/api/mcp` 和 `Authorization: Bearer <token>`。网关需要对这一条路径跳过会话校验并透传 Bearer；工作台逐请求验证 Token。不能用它进入网页 API 或再签发 Token。发布前以隔离实例验证，不能把应用切成公开访问来代替。
- 托管 MCP 和 Web 按已验证的身份读取同一任务库。新个人任务仅创建身份可见，旧任务沿用原访问范围。业务负责人字段只用于展示，不授权管理员、业务验收或发布操作。撤销和过期阻止新调用，不会停止已启动的工作；访问资格变更不会自动撤销已签发的个人 Token。成员离开前或发现设备丢失后，应从工作台撤销相关 Token。

## 构建与隔离验收

在仓库根目录执行。维护者需要 Node.js 24、`task setup` 已准备的工作台依赖和 `tar`。发布目录必须是尚不存在的目录。

```sh
stage="$(mktemp -d)"
node apps/workbench/scripts/build-hosted.mjs "$stage/publish"
mkdir "$stage/downloaded"
tar -xzf "$stage/publish/dist/install/downloads/marchingon-codex.tar.gz" -C "$stage/downloaded"
task verification:codex-mcp -- --install-dir "$stage/downloaded"
```

演练在临时 HOME 执行 `codex mcp add`，使用随机回环端口和临时 SQLite。需要可用的模型通道，不连接日常工作台，不修改日常 Codex 配置，不进入 `task check`。

安装页浏览器用例单独运行，需要 Playwright Chromium：

```sh
(cd apps/workbench && pnpm exec node --test tests/browser/install-site.test.mjs)
```

## 发布

### 上线流程（go-live）

只要求预检时，使用「发布检查」（`release`）核对已有证据，不上传。明确要求上线时按以下四步执行，前一步未通过就停止。

1. **代码审查**：对照线上版本和关联任务，确认候选提交、未提交改动与发布范围。排除无关改动，审查权限和回退兼容性，确认是否涉及数据库迁移或存储卷变更。
2. **测试构建**：执行 `task check` 和受影响的独立浏览器测试，按上文构建独立发布目录。完成隔离演练、安全检查和离线打包，保存 ZIP 摘要并冻结输入。仅当涉及数据库迁移或存储卷变更时，才需核实生产备份和恢复能力。
3. **发布上线**：核对目标、授权、验收依据和观察标准。按下文部署一次，核对容器版本、命名卷与制品摘要。发布结果未知时先核对容器状态与健康检查，不重复发布、不回滚。
4. **验证结果**：经授权从网关入口验证版本、关键路径和本次变更，记录观察结果。部署成功、线上验证和业务验收分别记录。异常时先诊断，仅按明确授权回退到兼容版本并复验。

### 部署方式

`apps/workbench/compose.yaml` 与 `Dockerfile` 定义单服务 `api`：以非 root 用户运行，SQLite（含 WAL）及工件写入 `workbench-data` 命名卷，健康检查为 `GET /api/health`。`build-hosted.mjs` 生成的发布目录中，`runtime/` 是镜像内容，`dist/` 是前端与下载包。首次发布创建独立任务库，不迁移开发机数据。应用按个人访问运行，不提供多租户隔离；不要直接开放市场或扩大访问范围。本机仓库、浏览器、模型和发布连接器不随容器部署。

发布前在隔离环境演练：为独立 Compose 注入隔离 issuer、audience、版本与可达的测试 JWKS，再以测试签名创建任务并在重建容器后回读；禁止用真实身份提供方凭据做演练。

### 升级与恢复注意事项

1.2.2 为任务补齐项目内编号。托管启动在首次建立 `task_number` 索引前，逐库校验并保存 `upgrade-backups/before-task-numbers.sqlite` 和 `before-task-numbers-<项目ID>.sqlite`。备份失败时停止启动。仍使用原任务 UUID 和命名卷。

1.2.1 在个人任务 JSON 内记录软删除时间，不清空历史，也不改变卷或表结构。回退时须保留软删除过滤逻辑；直接运行不识别该标记的旧版本会让已删除任务重新可见。

1.2.0 同步交付托管 HTTP 和下载包 stdio MCP Server 0.3.0，包含[知识分支](knowledge-branches.md)。已连接的客户端重新连接以刷新工具列表；使用旧下载包的用户需更新本机文件。托管启动在新增 `mono_branches` 表前，分别在主库和各子库同级的 `upgrade-backups/` 生成 `before-knowledge-branches.sqlite` 和 `before-knowledge-branches-<项目ID>.sqlite`。保留原有 schema 10 和命名卷，逐库副本不替代整卷备份。

命名卷不等于备份，当前未配置定期异地备份。托管版升级已有库时，在打开业务库写入前按缺失的新表做 SQLite 在线备份并核对完整性。个人 MCP、自助项目接入和个人工作记录的快照保存在同一卷的 `.local/upgrade-backups/`，文件名依次为 `before-personal-mcp.sqlite`、`before-project-imports.sqlite` 和 `before-work-records.sqlite`。备份失败时停止启动。项目权限升级另存 `before-project-access.sqlite`，适用于本地和托管版。对应表已存在时，重启不覆盖原快照。快照不包含工件，也不能防止丢卷。涉及数据库迁移或存储卷变更时，发布前核实生产整卷备份，或核实各库同一时间点的 SQLite 一致性备份及配套工件，并确认可恢复。备份时应停止写入。两类变更均不涉及的更新，记录生产备份检查为「不适用」。回退只使用兼容当前数据库结构的版本；不要删除卷或直接覆盖数据库。

受团队访问范围限制时，登录后用浏览器下载安装包。解压后登记本机 MCP，无需向 Codex 提供浏览器凭据。

### 隔离恢复演练与开放门槛

本仓库清单声明签名身份，仅将 `/api/mcp` 交给应用校验个人 Token。它不列出实际平台准入名单，也不能证明生产卷已有异地备份。工作区和项目授权须单独核对。实际受控账号名单、原项目历史范围、备份责任人、备份位置及频率，由部署负责人在扩大试用前确认。

确认服务已停写并正常退出后，在隔离目录执行如下命令。源目录需包含根库、子库、工件和获准纳入备份的部署配置。位于卷外的配置应由部署负责人另行安全保存，恢复时核对同一版本。工具遇到 SQLite 运行文件、缺子库或文件指纹不符会拒绝继续，目标必须是新目录。

```sh
node apps/workbench/scripts/recover-workspace.mjs backup /path/to/stopped-volume /path/to/new-backup
node apps/workbench/scripts/recover-workspace.mjs verify /path/to/new-backup
node apps/workbench/scripts/recover-workspace.mjs restore /path/to/new-backup /path/to/new-restore
```

用兼容版本在恢复目录启动隔离实例，按负责人和成员身份回读项目、短链接、手册、工作记录与工件。用新的测试签名和隔离配置，避免把备份中的任务和凭据暴露给未授权身份。备份清单用于比较文件完整性，须放在受控存储，不能替代独立访问控制和异地副本。工具不修改生产卷、不迁移数据库，也不配置定时备份。涉及数据库迁移或卷变更时，仍按上线流程核对生产备份及恢复条件。
