# 从 Codex 或 Claude Code 接续工作任务

只需配置 MarchingOn MCP。用户显式说明项目或通过项目声明接入。操作指引由 MCP 提供。

## 同一连接切换项目

托管、stdio 和 `--mono` 只读模式都按**每次工具调用**选择正式项目，不需要为各仓库重复登记 MCP。由能读取仓库的 Agent 从受信任的 `AGENTS.md` 读取独立一行，例如：

```text
MarchingOn 项目：platform-admin
```

冒号后填写正式项目 ID 或精确名称。优先用稳定 ID。上例仅在已创建同名正式项目后可用，不能填写 `import-…` 资料目标、`setupId` 或本地路径。远端 MCP 不读取客户机文件，也不根据服务进程目录、上一次调用、浏览器当前项目或唯一可见项目猜测归属。宿主未加载仓库声明时，请用户明确项目；声明冲突时先确认。

1. Agent 将声明值传给 `get_context({project, goal})`。只读模式改用 `discover_workflows`。两者的 `project` 回执都是正式项目 ID。
2. 查手册、按关键词接续、列待办、建单、查询运行目标及跟进进度等调用均传相同 `project`。首次提交工作记录时即使用该 ID，遇到未知回执时保留原输入，包括原先填写的名称或 ID。
3. 每次调用按当前身份查找项目，子请求只使用本次解析结果。项目不存在、无权访问或匹配不唯一时停止，不转到其他项目。多项目实例的任务链接使用 `/?project=<ID>#task=<任务ID>`。

旧单项目客户端可继续省略原先可选的 `project`。多项目实例省略项目时，列表、搜索、创建草稿和目标查询返回 `project_required`。只有旧任务 ID 时，服务端先核对身份可见的任务归属再接续；同时提供项目时必须相符。原先必填项目的工具仍须传入，个人任务仍只对创建身份可见。

## 在当前客户端核对连接

在「Agent 接入」复制核对指令，粘贴到要工作的会话。对照客户端工具清单与 `discover_workflows` 的 `connection`，核实实例、正式项目 ID、角色和权限。未启用角色的项目返回 `roles: null`。宿主没有提供的信息记为未知。只有当前连接实际提供 `record_progress` 且 `canRecordProgress` 为真，才具备记录工作的条件。自检不试写。工具清单、网页试读、复制配置都不能单独证明写权限。

只读模式用 `get_workflow` 和 `get_mono_entry` 核对版本、来源和缺口。初始化提示标为 `unmaintained`，由维护者补充。令牌失效请核对原配置，服务离线请核对地址和端口，项目不可读请先核对声明与当前身份，再联系负责人。排障只报告状态，不粘贴正文、凭据或请求头。

## 按工作日接续

`resume_work.query` 和 `get_context.goal` 支持今天、昨天、YYYY-MM-DD 或年月日。可传 `timeZone`，默认 Asia/Shanghai。响应 `dateRange` 标明本地日期范围，从 start 当天零点到 endExclusive 零点前。按当前范围有效记录和关闭记录的时间筛选，仅无记录时用任务更新时间。时间不清或编号冲突时核对 `clarification`，不要放宽日期重试。明确的 taskId 直接读取。

状态和待办分别核对。手动标为已完成后，未结事项仍在「待处理」、`list_my_work` 和 `resume_work` 的 `unresolved` 中。未通过或未确认的关闭记录须按原 ID 复验，独立事项通过不能替代复验。归档仍按原规则处理。

## 在代码合并前维护知识

先核对当前连接是否开放保存和合并操作。只能查看差异时，保留分支并说明尚未同步的内容。以下步骤适用于提供相应工具的连接。

1. 宿主先核对仓库标识与当前 Git 分支。用 `get_context({project, goal, git: {repository, branch}})` 精确匹配开放的[知识分支](knowledge-branches.md)。多匹配时请用户选择 `knowledgeBranchId`，无匹配时确认是否新建。只传 `knowledgeBranchId` 也可直接读取；两者都不传才读主干。
2. 用 `list_knowledge_branches({project})` 核对 `mainRevision`。调用 `create_knowledge_branch` 时提供该版本、`name`、`links: [{repository, branch}]` 和可选的 `taskId`。这不会操作 Git。独立维护知识时可传空数组。
3. 分支上下文不返回正式 `basis`。用 `get_mono_entry`、`get_workflow` 读取分支时，每次传 `branch`（知识分支 ID）和 `version`（`branchVersion`）。只读 `--mono` 也可显式传 `branch` 给三个查询工具。遇到版本变化先重新核对，不将分支版本当成工作记录的正式依据。
4. 用 `save_branch_item` 提交 `id`、`version`、`existing` 和 `item: {kind, value}`，其中 `kind` 为 `entry` 或 `workflow`。只保存一份完整定义；`delete_branch_item` 使用 `kind` 和 `itemId`。每次沿用回执中的 `branch.version`。放弃需用户明确要求，再调用 `discard_knowledge_branch`。
5. 用 `get_knowledge_branch({project, id})` 读取差异。逐仓库核对代码已合并的依据，请用户明确授权合入主干和冲突取舍。调用 `merge_knowledge_branch` 时传 `project`、`id`、`version`、`mainRevision`、`evidence`、`confirmed: true` 和 `resolutions: [{kind, id, choice}]`（`main` 或 `branch`，无冲突传空数组）。工具不查询远端 Git，也不代替授权。任何写入回执不明时先回读，不自动重试。

## 个人工作接续

- 查资料用 `get_context`，提供项目和自然语言目标。它返回候选、流程指令、手册目录、可用性与相关任务。按需读取原文。简单咨询只读。
- 确认决定、产生成果、遇到阻塞时用 `record_progress`。首次传项目、标题、目标和唯一请求标识。接续时传项目、任务 ID、原 scopeVersion 和新的请求标识。保留 get_context 返回的 basis。同一次写入回执未知时以原输入与原标识核对。
- 用 `resume_work` 按任务 ID 或关键词接续。明确编号优先于相似标题。多个同名任务仍需选择。核对 changes、conflicts、当前范围与工作历史。相同问题的相反决定需核对后用 correction 引用原记录修正。已处理的阻塞或下一步可用 correction 和 resolved 关闭。
- `get_task` 的 `work` 显示实际工作分组和有效记录。任务状态为 `draft` 时也可能有阻塞。`get_context` 只有一个相关任务时提供 `suggestedRead`，请核对目标后再接续。
- `resume_work` 返回的 `recordScope` 可用于追加记录。若依据有变化，先核对 `changes`。标题和最近成果各有一个明确版本号且两者不一致时，`titleWarning` 给出核对线索。只有用户明确要求时才更新标题。
- 记录障碍用 `blocker`。需要人决定或验收时另记 `next_step`，分别传 `attention: decision` 或 `attention: acceptance`。记录成果需给出 `reference`，已确认决定需提供 `topic` 与 `reason`。
- `list_my_work` 与 Web 采用同样的待决定、待验收、阻塞和进展顺序。个人任务仅对创建身份可见，历史任务沿用原工作台范围。接续标为 `legacy` 的任务时，用 `source` 引用原任务链接，将个人进展保存到新任务。只读 `--mono` 只提供手册与流程查询。
- 如果接入失败或当前宿主禁止写入，说明哪些内容尚未同步。选择流程和记录进展均不会授予工程执行、验收或发布权限。

### Issue 状态

`record_progress` 只追加记录。`resume_work` 和新记录回执返回 `statusAdvice`，`get_task` 和 `get_task_progress` 在 `work` 中提供同一建议。执行已授权的工作时，核对建议与实际情况，再用 `update_task` 和最新 `task.version` 更新。只读、仅记事和重放不改状态。

| 工作节点 | 状态处理 |
| --- | --- |
| 只记录目标或计划 | 保留 `draft`。 |
| 实际开始或恢复工作 | 更新为 `active`。关闭阻塞后先确认已恢复执行。 |
| 问题阻止继续推进 | 记录 `blocker`，更新为 `blocked`。 |
| 等待人工决定或验收 | 记录 `next_step` 和相应的 `attention`，保留待确认事项。 |
| 目标达成，必要验证和所需人工验收已通过 | 核对成果后更新为 `completed`。单条成果不会自动完成 Issue。 |
| 用户明确要求归档 | 更新为 `archived`。重新推进已完成或已归档事项也须明确要求。 |

`statusAdvice.update` 提供建议的更新参数。存在未解决的阻塞、待决定、决定冲突或待验收记录时，MCP 拒绝完成请求。个人 Issue 有验收条件时，在当前范围记录待验收事项，取得负责人确认后用 `correction` 关闭待办，按实际结论传 `acceptanceResult`。只有 `passed` 表示通过，`failed` 或缺少结论时不能标记完成。多项验收分别核对。复验时新建待验收的 `next_step`，用 `recheckOf` 引用同一范围内未通过或未确认的关闭记录 ID。复验只更新该项结论。工程任务有验收条件或清单时还需核对当前成果的验收结果。不能在同一次更新中改动目标或验收条件并标记完成。

没有源码时，从 MarchingOn 主站的[安装指南](https://marching-on.example.com/install/)下载 Codex 安装包。安装页需要平台访问权限；安装包不包含工作台。下文的仓库内接入步骤适用于开发者，主站的构建与发布见[托管部署说明](hosted.md)。

## 普通用户：在对话里接续任务

维护者完成接入后，直接用自然语言描述任务。提供任务链接最准确，只有名称也可以。遇到重名时只需确认是哪一项。

在同一条对话里可以这样说，每步都针对原任务：

1. **查进度**：「MarchingOn 里，列表失败后重试这项任务到哪了？告诉我当前阶段、建议下一步和待我决定的事项。」
2. **记录阻塞**：「在这项任务里记录阻塞原因，测试环境还没准备好。」用 `record_progress` 追加阻塞记录。仅要求记录时保持原状态。
3. **跟进变化**：「重新读取这项任务，确认刚才的阻塞记录和下一步。」用 `resume_work` 回读同一任务，核对原记录和新增内容。

补充验收条件或启动分析前，先核对当前连接是否提供对应工具。验证、业务验收和发布分别核对各自的证据。未接入时，仍可在网页打开同一条任务。

只想补充知识时，可以直接说「把这条经验补进项目知识」。先用 `list_knowledge_sources` 查重。外部文件在原处修改后重新采集，自建文档可通过 MCP 登记或修订。核对影响后再评审，无需建单。详见[复用中心 MCP](reuse-mcp.md)。

## 接入

以下步骤由维护者执行。日常使用连接已有工作台。验证 MCP 时可直接运行[自然语言演练](#自然语言演练)，无需启动日常服务或改动用户级配置。

### 登记 MCP 并核对连接

日常连接需要工作台 API 已运行。已有实例时继续使用，不要再启动一份；首次准备环境见[工作台运行说明](../apps/workbench/README.md)。MCP 使用本机 stdio，默认连接 `127.0.0.1:4140`。如果目标实例使用其他端口，在命令末尾明确传入 `--port` 和实际端口。

在仓库根目录执行对应宿主的命令，确保 `node` 指向 Node.js 24 或更新版本：

```sh
codex mcp add marchingon -- "$(command -v node)" "$PWD/apps/workbench/scripts/harness-mcp.mjs"
claude mcp add --scope local --transport stdio marchingon -- "$(command -v node)" "$PWD/apps/workbench/scripts/harness-mcp.mjs"
```

新开宿主会话，用 `codex mcp list` 或 `claude mcp list` 核对登记。然后用上面的查进度示例查询一项已知任务。能回读原任务才说明宿主连到了工作台；工具列得出来，不代表 API 可达。登记方法见 [Codex MCP 文档](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)和 [Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)。

### 连接托管工作台（推荐）

登录 [MarchingOn 工作台](https://marching-on.example.com/)，在右上角打开「MCP 接入」。为设备或客户端填写名称，选择有效期并生成 Token，再复制对应的 Codex 或 Claude Code 配置。托管 MCP 使用 Streamable HTTP，不需要 Node.js、仓库或本机工作台。完整配置含个人凭据，只在签发后可复制；不要提交到仓库或贴到对话里。

替换原同名配置后，新开宿主会话并回读一条云端任务。找不到 Token、设备丢失或不再使用时，从「我的 Token」撤销旧凭据，再按需生成新的。撤销一枚不会改变其他设备的配置。

### 原 macOS 终端会话（兼容）

在 macOS 上，仓库版 MCP 可以用 `--cloud` 连接托管平台，不需要启动本机工作台。它从 macOS 钥匙串读取托管平台签发的独立终端会话，只发送至 `https://marching-on.example.com`，不读取浏览器 Cookie。先把会话写入钥匙串（账户 `marchingon`，服务 `com.marchingon.mcp`），再登记 MCP：

```sh
security add-generic-password -U -a marchingon -s com.marchingon.mcp -w 'marchingon_session=v1.<会话值>'
codex mcp add marchingon -- "$(node -p 'process.execPath')" "$PWD/apps/workbench/scripts/harness-mcp.mjs" --cloud
```

第二条命令替换同名的用户级登记。先核对原登记；若需同时保留，请另取名称。新开会话并回读已知的云端任务，不用本机任务验证云端连接。会话过期后重新执行第一条命令。云端未配置的本机连接器仍不可用。

### 接入排查

| 现象 | 先核对 |
| --- | --- |
| 工具不可见，或查不到已知任务 | 托管版先核对 Token 是否过期或撤销、配置地址是否为托管工作台；本地版核对脚本、Node.js、端口及所连实例，不启动第二份日常服务。 |
| 能查询但不能更新 | 核对用户授权和当前连接提供的写入工具。追加工作记录用 `record_progress`。如返回版本冲突或写入结果不明，先回读原任务。 |

## 工具与回读

下表列出仓库版 MCP 的工具。托管连接或宿主可能只开放部分操作，以当前连接的工具清单为准。

| 目的 | 工具 | 行为 |
| --- | --- | --- |
| 获取依据 | `get_context`、`get_mono_entry` | 核对项目与目标，按需读取指定版本的原文。 |
| 复用中心 | `list_knowledge_sources`、`list_capabilities`、`list_project_templates`、`list_onboarding` | 先查阅项目资产与可见实例，再按[操作清单](reuse-mcp.md)维护、评测或创建 Issue。 |
| 知识分支 | `list_knowledge_branches`、`get_knowledge_branch`、`create_knowledge_branch`、`save_branch_item`、`delete_branch_item`、`discard_knowledge_branch`、`merge_knowledge_branch` | 在分支保存文档和流程。核对差异、代码合并依据及用户授权后才合入知识主干。 |
| 接续与待办 | `resume_work`、`list_my_work` | 核对现有任务、有效决定、成果、阻塞、剩余工作与依据变化。 |
| 保存工作 | `record_progress` | 新任务提供标题和目标，已有个人任务使用 `taskId` 和 `scopeVersion`。记录时保留 `basis`。 |
| 找任务与更新 | `list_tasks`、`get_task`、`create_task_draft`、`update_task` | 找到原任务再操作。更新只保存用户明确提供的内容。按工作节点和授权范围同步状态。修改目标或验收条件会使旧范围依据过期。 |
| 查进度与跟进 | `get_task_progress`、`wait_task_progress` | 返回当前任务的推进阶段、建议下一步、待决事项和证据引用。核对一次更新时，用同一任务更新前查到的 `observation` 跟进变化；默认等待 10 秒，最多 20 秒。 |
| 准备资料 | `project_options`、`assemble_context`、`freeze_context`、`read_context` | 已绑定任务继承项目配置；未绑定任务先核对 `contextTargets`，仅在确认匹配且 `available=true` 时显式传入 `targetId`。唯一登记项不是默认项目。先看候选和缺口，再固定；指定来源才读取正文。 |
| 分析与方案检查 | `start_analysis`、`get_analysis_run` | 在用户授权后使用工作台登记的分析宿主。独立检查引用同包成功的分析，不重复启动已有请求。 |
| 记录与验证 | `capture_revision`、`run_engineering`、`get_task_evidence` | 登记实际代码现场，执行已登记的 `verify` 或 `build`，读取同版操作、验收依据及当前交付缺口。不能写入验收和交付结果。 |

追加工作记录时校验任务范围 `scopeVersion`，其他需要指定任务修订号的操作使用工作台返回的 `version`。带 `requestId` 的操作由 Agent 生成唯一标识；连接中断后用**原标识和原输入**核对，不新建请求。`update_task` 和 `capture_revision` 沿用原有乐观锁，没有请求回执；结果不明时先回读原任务或成果，核对是否已写入，不刷新版本后直接重试。实现修改了上下文包所引用的文件时，先重新装配并固定资料，再登记成果。

上下文目标未登记或登记目录不可读时，下一步说明阻断，不提示直接装配。`project_options` 分开报告上下文目录与工程目标的可用性；旧实例未报告目录可读性时，`contextTargets[].available` 为 `null`，不视为可用。没有匹配目标时请维护者核对项目登记、部署目录及权限，不借用其他项目。

等待只读取记录，不启动后台监听，不承诺超时后提醒。若来源变为不可读，结果会明确标出 `readErrors`；这不是对应业务状态已变化的证据。网页可额外核对保存在当前浏览器中的未确认回执；MCP 看不到未送达工作台的浏览器请求。

## 边界

MCP 是操作入口，不是新任务服务，不直接启动模型或写业务代码。宿主在自身授权范围内实施修改，工作台管理持久记录、项目范围、登记的分析宿主及固定工具。接入不改变工作台托管 Codex 与 Claude Code 试点的版本或许可。

本机 stdio 默认只连接 `127.0.0.1` 的已有工作台，旧 `--cloud` 只连接托管平台上的 MarchingOn；stdio 不创建监听端口。托管版个人 Token 只用于 `/api/mcp`，不用于网页登录。仅在受信任的宿主登记；读取上下文会将返回资料交给该宿主，请先核对资料范围和宿主的数据处理权限。业务验收、外部发布和实际采用仍按原流程确认。

## 是否需要独立 CLI

当前不需要。Builder 在对话中通过 MCP 推进任务，网页用于查看记录和处理需要人工确认的环节；`task` 继续负责开发、检查和本机运维。只有出现不经 Agent 宿主的脚本或 CI 需求，再把所需操作封装为复用同一 API 的薄 CLI，不另建任务库或阶段规则。

## 自然语言演练

默认路径在工作台目录运行 `pnpm verify:native-mcp`。需要可用的 Codex 与 Claude Code 模型通道。脚本在临时项目登记合成资料和随机验收编号，检查 Codex 记录的决定，再由 Claude Code 只读接续。默认仅使用客户端登录状态。使用已配置的 Codex 模型通道时可运行 `MARCHINGON_NATIVE_USE_PROFILE=1 pnpm verify:native-mcp`，脚本对当前演练停用其他已登记服务。结束后清理临时项目。

### Codex MCP 演练

在仓库根目录运行 `task verification:codex-mcp`。需要 Node.js 24、pnpm 10、已安装的工作台依赖，以及支持 `exec --json` 与 `config/read` 的 Codex。命令优先使用 `MARCHINGON_CODEX_BIN`，其次使用当前桌面会话的 `CODEX_APP_RUNTIME_CLI_PATH`，最后查找 `codex`。

命令使用当前环境的 `OPENAI_BASE_URL` 和 `OPENAI_API_KEY`。通道须支持 `/models` 和 Responses API；可用 `MARCHINGON_CODEX_MODEL` 指定模型，默认 `group/gpt-6.2-astra`。预检核对通道列出该模型，并读取临时 Codex 的生效配置，确认只为 `record_progress` 单独批准写入。模型调用有时限，不自动切换通道或重跑演练；凭据不写入日志或临时配置。

Codex 只接收合成任务。演练禁用宿主技能发现和终端工具。脚本核对 Codex 通过 MCP 接续原任务、追加进展和回读记录的顺序，再从临时 SQLite 确认只追加一次。成功或失败均清理临时实例和配置。演练不启动日常服务，也不纳入 `task check`。

## 本轮验收

Remotion 的 V4 实录显示，工作台虽已保存上下文、检查与交付依据，Builder 仍需逐页找记录、转述依据并重填已有信息。接入按以下行为验收：

- Agent 能在对话中创建任务草稿，也能按标题找到已有任务；工作台和另一宿主打开的是同一条记录。创建回执丢失后，同请求只回读已有草稿。
- Agent 可按明确指令补充目标、验收条件等资料，按工作节点同步状态。旧任务修订不能覆盖他人变更，任务状态不代表任何阶段已完成。
- 对话和工作台共用阶段与下一步规则。Agent 可在当前会话等待一次变化，回报真实运行或状态；来源不可用时提示待核实，不当作空记录。
- Agent 依据任务目标与验收装配资料，查看缺口并固定上下文。上下文正文按来源读取；资料或范围变化后，旧包不能作为当前执行依据。
- 用户授权后，Agent 可用当前资料包启动已登记的分析或同包独立检查，并回读原运行。
- 有实际代码变更时，Agent 可登记成果并调用同版的固定回归或构建。结果、证据和交付缺口从工作台回读，不接受 Agent 自述替代。旧版本、跨任务引用及未登记动作不能执行。
- MCP 不提供代答决定、代签业务验收、登记上线和采用、发布或回退代码的入口；不接收任意命令或文件路径。合并知识不操作 Git，也不部署代码。

## 验证记录

2026-12-28，Codex CLI `0.169.0` 与 Claude Code `2.1.358` 在临时实例完成跨客户端演练。Codex 读取合成手册、记录决定和依据版本，Claude Code 在独立会话只读恢复同一任务、决定及随机验收编号。演练通过 `MARCHINGON_NATIVE_USE_PROFILE=1 pnpm verify:native-mcp` 运行。

2026-11-20：隔离配置中，Codex CLI `0.170.0` 的 app-server 列出了 MCP 工具，Claude Code `2.1.329` 报告 stdio 连接成功。两次发现均未登录或调用模型。工作台的 MCP 集成测试另用两个独立客户端，实际执行同任务的草稿回执、资料接续、回归、构建与证据回读；没有写入真实业务或发布结果。
