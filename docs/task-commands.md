# Task 命令

根目录 `Taskfile.yml` 复用现有脚本，已用 Task 3.54.0 核对。工作台使用 Node.js 24 或更新版本、pnpm 10，Python 命令使用 `python3`。先用现有版本管理器准备工具；Task 不自动安装全局工具或业务外仓依赖。

在仓库根或任意子目录运行 `task` 都只显示命令列表。各任务的工作目录以 `Taskfile.yml` 所在目录为基准，不随调用位置或 `ROOT_DIR` 变量改变；本文中的源码路径相对仓库根。`task --summary 命令` 查看完整行为，`task --dry 命令` 检查展开结果。

## 日常开发

```sh
task setup
task dev
```

| 命令 | 行为与产物 | 联网、服务及持久状态 |
| --- | --- | --- |
| `task` / `task help` | 只列任务 | 无 |
| `task setup` | 在 `apps/workbench` 执行 `pnpm install --frozen-lockfile` | 可能访问包源，写依赖目录与包缓存；不构建或启动服务 |
| `task dev` | 前台运行 API watch 与 Vite，默认4140/5173 | 打开、迁移本地 SQLite 并恢复运行记录；配置就绪时启动4146提供方 |
| `task start` / `task run` | 前台运行现有 `dist` 和 API，缺产物即失败 | 与开发模式使用相同本地状态及提供方；不自动构建 |
| `task stop` | 核实并停止当前仓库的工作台；无实例时成功退出 | 沿用服务清理流程，保留本地数据；不要求 pnpm、依赖或 dist |
| `task build` | TypeScript 检查及 Vite 构建，生成工作台 `dist` 和类型构建缓存 | 不运行测试、不启停服务、不上传；覆盖已有工作台构建输出 |
| `task test` | 顺序运行下方两组测试，前项失败即停止 | 临时 Git、SQLite、HTTP 与自有子进程；不调用真实云服务或业务发布 |
| `task test:tools` | Python 清单工具及 Task 调度行为测试 | 临时目录；调度测试需要已安装的 Task |
| `task test:workbench` | 先运行工作台 `pnpm test`，再运行导航与使用手册的 Chromium 套件 | 浏览器套件使用临时构建、临时 SQLite 和随机回环端口；不使用日常服务或数据库 |
| `task lint` | 服务端与脚本 ESLint、浏览器和服务端依赖边界检查 | 只读源码；不启动应用 |
| `task verification:map` | 审计功能、验收条件、实现与验证用例引用 | 不执行场景；人工和未接通项保持明确缺口 |
| `task verification:loop` | 隔离运行验收、返修、双向证明及后续任务项目检查闭环 | 临时 Git、SQLite、随机端口 HTTP 与 Chromium；固定模型替身；保留报告并清理自有服务 |
| `task verification:codex-skill` | 用真实 Codex 验证自然语言触发 Skill，并由 Codex 查进度、更新状态、跟进变化；可用 `-- --install-dir <绝对目录>` 验证解压后的安装包 | 调用模型；仅在临时 Codex 配置批准 `update_task`，使用临时 SQLite 和随机回环端口；分发版会另用 `npx skills` 安装到临时 HOME；不纳入 `task check` |
| `task check` | 顺序执行 `lint → verification:map → test（含导航与使用手册浏览器测试）→ build` | 任一前置检查失败即停止；不包含其他独立浏览器套件、Sites 构建或业务验收 |

只有 `setup` 安装依赖。`dev`、`build` 缺少依赖时给出提示，不隐式安装。开发和运行任务先有界检查本机端口；已知冲突时，在原启动入口打开数据库之前拒绝，不关闭任何已有进程。检查与实际启动之间仍有竞争窗口，这不是多实例锁。

新增检查依赖由锁文件固定；更新工作区后先运行 `task setup`。`task test:workbench`、`task test` 和 `task check` 需要已安装的 Playwright Chromium，缺失时失败，不自动下载。具体规则与反例见[工程检查](engineering-checks.md)，功能覆盖与未覆盖项见[功能验证映射](feature-verification.md)。工作台目录的 `pnpm check` 只执行工作台静态检查、映射审计、`pnpm test` 和构建；仓库级的 `task check` 再纳入 Python 工具、Task 调度及导航与使用手册浏览器套件。

`dev` 与 `start` 不能同时运行。即使更改 API 端口，提供方仍固定4146，Vite仍固定5173；不能据此运行共享状态的第二实例。`Ctrl+C` 交由原脚本关闭本次服务及其自有预览，任务历史保留。需要重新启动时，先停止当前仓库实例：

```sh
task stop
task start
```

`stop` 支持 macOS（需要 `ps`、`lsof`）和 Linux（需要 `ps`、`/proc`）。它核对当前用户、真实工作目录和确切 Node 启动入口，在发送 `SIGTERM` 前复核 PID、启动时间和命令。开发模式优先通知 `scripts/dev.mjs`，由它关闭 API watch 与 Vite；运行模式通知 `server/index.mjs`。已有 `pnpm dev` / `pnpm start` 启动的实例也适用；使用自定义 API 端口时，无需再次传入端口。

`stop` 等待退出约12秒，未退出时返回失败，不追加强杀。既有开发入口自身的超时处理仍生效。不按端口选择进程，不停止其他仓库、独立 Conduit 或 Sites 服务；无法匹配上述入口的自定义启动方式需要在原终端处理。**普通工作台与 Builder 工具演练都使用本仓库入口，因此 `task stop` 可能同时停止两者；它不是演练实例的单独停止命令。**只关闭某次前台演练时，在其原终端使用 `Ctrl+C`。若执行后端口仍被占用，请核实占用来源。

### 环境与参数

工作台配置直接继承 **shell 环境**，Taskfile 不重写 `HOME`、认证、模型、工程工具链或业务路径。示例：

```sh
MARCHINGON_CODEX_BIN=/实际安装路径/codex task dev
MARCHINGON_PORT=4141 task start
```

这两个变量不是 Task 模板参数，不能改写为 `task start MARCHINGON_PORT=4141`。`MARCHINGON_DB` 的相对路径由工作台在 `apps/workbench` 下解析；使用绝对路径可避免混淆。分析宿主版本与认证限制仍遵循[工作台说明](../apps/workbench/README.md)。

只有 `context:inventory`、`preview:verify`、`verification:loop`、`conduit:init` 和 `tools:demo:conduit:init` 转发 `--` 后的参数，其余任务不转发参数。`site:preview` 的 `SITE_PORT` 优先级为 Task 命令行变量、同名环境变量、默认4177；端口传给 Python 服务器解析，不插入额外 Shell 命令。`tools:demo:*` 明确固定 `MARCHINGON_REHEARSAL=builder-tool-demo`，`tools:demo:start` 同时固定工作台4141，不受宿主同名变量覆盖。

完整隔离闭环可执行 `task verification:loop -- --output /tmp/marchingon-engineering-loop`。相对 `--output` 和 `--node` 路径按 `apps/workbench` 解析。该命令要求 Git 和已安装的 Playwright Chromium；缺少工具直接失败，不自动下载。输出目录须不存在或为空，运行报告与阶段证据保留。它通过真实 HTTP 调用现有领域能力，固定模型替身只提供确定的修复建议；范围和限制见[契约与闭环验证](feature-contracts.md)。

`task verification:codex-skill` 按[自然语言演练](agent-harness.md#自然语言演练)检查模型通道和单工具审批，再提交一条不点名 Skill 或工具的自然语言请求。成功必须观测到 Skill 正文被读取、同一任务从 `draft` 修订 `1` 更新到 `active` 修订 `2`、按原观测标识回读到变化，且隔离服务只收到一次状态写入。命令实时输出分阶段耗时，失败返回非零并清理，不启动日常服务。

## 上下文与固定预览

```sh
task context:inventory -- --root . --max-depth 2
task context:inventory -- --root 'docs' > /tmp/marchingon-context.json
task preview:verify -- --url http://127.0.0.1:端口/ --revision 成果ID --artifact-digest SHA256
```

`context:inventory` 的 stdout 只包含 JSON，便于重定向。相对 `--root` 按仓库根解释，支持重复；省略时扫描 workspace、codetree、Conduit 三处既有目录。它只读取元数据、选定文档指纹与 Git 版本；发现警告仍可能退出0，需要查看 `warnings`。扫描范围和限制见[清单工具](context-inventory.md)。

`preview:verify` 复用已有验证脚本，核对指定 `127.0.0.1` HTTP 预览的页面、成果头、产物指纹、CSP 和健康正文。两次请求各有5秒超时，不启动或重建预览。成果与产物参数必须来自真实工作台记录，不能把 HTTP 可达当作业务验收。

## Sites 本地构建与预览

```sh
task site:build
task site:preview
task site:preview SITE_PORT=4178
```

- `site:build` 复用原 `build.py`，创建 `dist`、生成六个包装页，并原样复制 `src/builder-map.html`；要求原项目源文件和脑图存在。不运行测试，不联网、不提交、不上传。
- `site:preview` 要求已有生成页，只在 `127.0.0.1` 提供 `sites/marchingon-builder-map/dist`，不自动构建，不暴露工作台数据库。前台运行，`Ctrl+C` 停止本次静态服务。
- `task build` 只构建工作台。Sites 使用显式构建任务，生成页保存在被忽略的 `dist`，新检出可直接从源码重建。

正式发布继续沿用 Sites 的身份核对、原项目复用、官方打包及部署流程。此次没有增加无人值守 `publish` 命令，也没有发布网站更新。

## 隔离 Conduit

```sh
task conduit:init
task conduit:start
task conduit:status
```

这些命令封装[既有隔离运行脚本](conduit-runtime.md)，固定使用 `stage4` 配置及其 Conduit 路径、PostgreSQL 容器、数据库和端口，不受宿主 `MARCHINGON_REHEARSAL` 影响。Builder 工具演练使用独立的 `tools:demo:conduit:*` 命令。

- `conduit:init` **有持久写入**：先校验 Shipyard 目标是否登记，再创建或迁移隔离数据库、登记本机身份、写运行配置和随机密钥、校验并同步能力绑定。目标未登记时不创建本地状态，不访问数据库。需要既有二进制和运行中的 PostgreSQL 容器；不构建 Conduit，不启动容器或服务。普通 `setup / dev / test / build / check` 均不调用它。
- 默认不替换有差异的既有绑定。确需调整时，先按原流程停止隔离实例并审阅计划，再显式执行 `task conduit:init -- --replace-bindings`；参数权限和后果由原脚本处理。
- `conduit:start` 前台启动18180，复用已有状态；scheduler 可能继续轮询或推进已有合格步骤，不新建交付。不能将启动称为无业务状态影响的静态预览。
- `conduit:status` 只读查询健康、身份和绑定，不初始化或发布；健康成功不代表当前业务版本已获批或上线。

不提供按端口杀进程、清空数据库、恢复未知占用或业务云端发布的快捷任务。遇到冲突或未知状态，沿原任务与运行引用核对。

## Builder 工具实操

这组命令复用已开发的工作台、代码变更工具、固定浏览器验证和 Conduit 演练。它与普通工作台使用独立数据；只准备服务，不自动创建需求、运行模型、应用代码或启动发布。

维护者须先通过既有代码管理流程创建独立 worktree，再登记 `apps/workbench/.local/tool-demo/profile.json`。该文件包含实际 `rootPath`、固定 `expectedBranch: "codex/builder-tool-demo"` 与40位 `baseHead`；路径不能指向原 `/path/to/workspace/demo-demand`。运行时会核对登记配置和现场归属。Task 不创建 worktree、不生成 profile、不安装业务依赖，也不改写原业务现场。工作台 `dist`、工程工具链、业务依赖和 Playwright Chromium 均需事先准备。

| 命令 | 前提与行为 | 地址及状态范围 |
| --- | --- | --- |
| `task tools:demo:start` | 要求现有 profile、独立 Conduit `runtime.json` 与工作台构建；检查端口后前台启动，恢复本演练的运行记录 | 工作台4141、提供方4147；状态在 `.local/tool-demo/` |
| `task tools:demo:conduit:init` | **显式持久写入**：初始化演练专用数据库、身份、配置、密钥和能力绑定；不启动 Conduit | 数据库 `marchingon_builder_demo`，配置在 `.local/tool-demo/conduit/` |
| `task tools:demo:conduit:start` | 要求现有 profile 和 Conduit runtime；前台启动既有 scheduler，可能推进已有合格步骤 | Conduit18181；不接管原18180 |
| `task tools:demo:conduit:status` | 只读核对演练 Conduit 健康、身份与能力绑定；缺配置即失败 | 不初始化、创建交付或发布 |

演练工作台启动必须已有 `apps/workbench/.local/tool-demo/conduit/runtime.json`。首次使用时先显式执行 `task tools:demo:conduit:init`；缺少配置时 `tools:demo:start` 直接失败，不会自动初始化或退回普通工作台配置。已有有效配置时跳过 init，随后在两个终端分别启动已有服务：

```sh
# 终端一：复用已经初始化的演练 Conduit
task tools:demo:conduit:start

# 终端二：复用已有构建、profile、独立 Conduit 配置与工具链
MARCHINGON_CODEX_BIN=/实际安装路径/codex task tools:demo:start
```

已有服务时直接打开 `http://127.0.0.1:4141`，不要重复启动。演练 profile 固定独立的 SQLite、工程产物、代码建议、浏览器报告、Conduit runtime 与提供方 journal；`MARCHINGON_DB` 不会把它重定向到普通工作台数据库。需要调整绑定时，先核实并停止对应演练实例，审阅变更后再显式运行 `task tools:demo:conduit:init -- --replace-bindings`。

实际工作路径为：准备上下文 → 代码实现页生成真实模型建议 → 审阅差异并显式应用 → 记录成果 → 固定回归、构建与预览 → 浏览器验证 → Conduit 本机交付与回读。回归失败可点击“带着回归结果返修”；浏览器断言失败可点击“带着发现继续返修”。两者只携带真实证据到代码实现页，均不自动启动模型。详细能力边界见[工作台使用说明](../apps/workbench/README.md#真实代码建议与浏览器验证)。
