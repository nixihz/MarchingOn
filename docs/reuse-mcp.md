# 复用中心 MCP

## 验收条件

1. 同一用户通过本机 stdio 或托管 HTTP 连接访问指定项目，能查询知识、能力、模板和上手记录。只读 `--mono` 仍只提供手册和流程查询。只读成员无法写入，其他人的个人 Issue 和使用记录不可见。
2. 新建项目可以直接登记项目知识、修订正文、查阅历史和影响范围、提交建议与评审。未使用的自建来源可删除。登记冲突、撤回或修订来源后，旧模板不能再创建 Issue，历史快照不变。外部原件不由工作台改写。
3. 能力版本可以登记、修改维护信息、查询、删除未使用候选。具备宿主的项目可启动和取消评测、读取结果、逐项评分和更正、启停版本。未通过评测的版本不能启用，新项目不能借用其他项目的宿主。
4. 模板支持保存草稿、修订、冻结、按版本实例化、查询使用记录、删除草稿与停用。纯资料模板无需执行器，执行模板仍须绑定两项通过评测的能力。`get_context` 只提示按目标匹配的可用模板。失效、越权、重放、并发更新不能导致重复建单或留下孤立上下文包。
5. 从模板创建 Issue 后，可用 `resume_work` 找回原上手记录。支持更正 Builder 声明、归档和恢复记录。工作记录和实际证据决定进度，不能手填通过。归档上手记录不删除 Issue 或解除模板约束。

## 在网页中维护

在项目侧栏打开「复用中心」。网页和完整 MCP 共用项目权限、版本和使用记录。网页按当前权限提供操作入口，保存时服务端会再次核对。若其他人已修改记录，先刷新并核对新修订，再决定是否继续。

| 页面 | 操作入口 |
| --- | --- |
| 知识维护 | 选择「新建项目文档」，或在自建文档详情选择「修订文档」。未评审、无建议和引用的自建文档可删除。已使用的资料可在评审中选择「撤回使用」。 |
| 能力评测 | 选择已登记版本，使用「编辑维护信息」更正维护者和说明。未评测、未引用的候选可删除，有使用记录的执行版本可停用。 |
| 项目模板 | 从同一标识的最新版本创建新版本。可删除未使用草稿，冻结后可停用。展开「可见使用记录」核对实例。 |
| Builder 上手 | 选择「从模板开始上手」创建 Issue，或编辑已有记录的姓名和岗位。归档后勾选「包含已归档记录」，可继续原 Issue 或恢复上手记录。 |

## 在 Agent 中使用

完整 MCP 适用于本机 stdio、云端 stdio 和托管 HTTP。每次传当前 `project`，由工作台校验身份。升级工作台服务后重新连接 MCP。以 stdio 运行的客户端还需要更新本机 MCP 脚本或安装包。只读模式 `--mono` 仍只查询手册和流程。

同类工作再次出现时，`get_context` 会按模板名称、默认任务目标等字段提示最多三个可用版本。也可以直接让 Agent「查一下本项目的发布检查模板，列出适用条件和缺口，先不建单」。用 `list_project_templates` 查询，再通过 `get_project_template` 核对具体版本。用户授权建单后，用 `instantiate_project_template` 提交标题、目标、验收和 Builder 声明。一次创建个人 Issue、上下文包和上手记录。

继续已有 Issue 时，`resume_work` 会给出原模板版本、上下文包 ID 及 `get_onboarding` 的查询参数。即使上手记录已经归档，仍可从原 Issue 找回。内容变化时，原 Issue 仍可查快照，新 Issue 使用重新评审并冻结的版本。

列表支持 `query` 和 `offset`，每页最多 20 条，沿用返回的 `nextOffset`。能力目录同时返回可登记的预设能力，分页和筛选作用于已登记版本。修改使用目标记录的 `version`，模板的 `revision` 表示同一标识下的内容版本。带 `requestId` 的写入用唯一标识，回执不明时用原输入重试。没有请求标识的操作先查当前版本、历史和状态。

## 操作清单

| 模块 | 查询 | 新增与修改 | 删除或停用 |
| --- | --- | --- | --- |
| 知识维护 | `list_knowledge_sources`、`get_knowledge_source` | `create_knowledge_source`、`revise_knowledge_source`、`capture_knowledge_source`、`propose_knowledge_change`、`review_knowledge_source` | `delete_knowledge_source` 删除无引用、无建议和评审的自建文档，其他来源用评审的 `withdrawn` 撤回 |
| 能力评测 | `list_capabilities`、`get_capability_version`、`get_evaluation` | `register_capability_version`、`update_capability_version`、`start_evaluation`、`grade_evaluation`、`set_capability_status` | `delete_capability_version` 删除未评测且未绑定模板的候选，`cancel_evaluation` 停止运行，`set_capability_status` 传 `disable` 停用 |
| 项目模板 | `list_project_templates`、`get_project_template` | `create_project_template` 新建草稿，`revise_project_template` 从同标识最新版本修订，`transition_project_template` 传 `ready` 冻结 | `transition_project_template` 传 `delete` 删除未使用的草稿，传 `retire` 停止新建实例 |
| Builder 上手 | `list_onboarding`、`get_onboarding` | `instantiate_project_template` 创建实例，`update_onboarding` 更正姓名和岗位声明，`record_progress` 记录实际工作 | `archive_onboarding` 传 `archive` 归档或 `restore` 恢复，列表传 `includeArchived=true` 可查归档项 |

## 权限和版本

- 查询需 `project.read`，个人实例及引用沿用 Issue 可见范围。知识维护需 `mono.edit`，模板维护和能力操作需 `workflow.manage`，实例化与上手维护需 `task.create`。
- `create_knowledge_source` 和 `revise_knowledge_source` 接收标题和正文，单篇上限 64 KiB。正文对本项目成员共享，不接收本机路径。回执中 `observation.sourceId`、`observation.sourceVersion`、`observation.id` 分别对应下一步的 `sourceId`、`version` 和 `observationId`。详情显式传 `content=true` 才读取当前项目原文。撤回或有未复核冲突时保留历史元数据，暂停正文读取和新复用。评审通过需维护者、评审人、依据和带时区的未来复核时间。重新评审后旧模板须修订并再次冻结。
- 能力的维护者和说明可更正。Skill、宿主、模型和评分标准由服务端固定，变化后重新登记版本。启动评测可能产生费用。评分要引用对应案例的实际输出，模型辅助评审使用 `model-assisted`，更正保留原评分。启用要求最近一次完整评测逐项通过。没有评测宿主的新项目可登记人工方法，不能启动自动评测。
- `mode=materials` 的模板传空 `capabilityVersionIds`，至少绑定一项已评审知识。`mode=execution` 还需绑定任务分析和独立方案检查各一个已启用版本。实例化时再次核对绑定。纯资料 Issue 保留模板快照和工作记录，成果需包含可回查的 `reference`，完成仍需负责人验收。
