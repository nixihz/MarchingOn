# 按项目和目标开展工作

1. 完整接入优先使用 `get_context` 获取动态指令与版本，凭任务接续时使用 `resume_work`。旧客户端或只读入口已有交接记录时，用原项目 ID、流程 ID 和版本、手册版本直接从第 3 步接续。首次查询用 `discover_workflows` 传入 `project`（项目名或 ID）和 `goal`（用户目标），无需创建任务。
2. 核对候选的适用条件。`ambiguous` 时解释差异，请用户选择。`no_match` 时说明缺少哪类流程，核对目标。记录返回的项目 ID、`manualVersion` 及选中流程的 `id`、`version`。
3. 调用 `get_workflow`，传 `project`、流程 `id` 和流程 `version`。按步骤中的 `entries` 调用 `get_mono_entry`，传 `project`、条目 `id`，将手册的 `manualVersion` 作为 `version`。
4. 仅依据 `available` 原文，引用来源路径与摘要。`missing` 表示原文丢失，`denied` 表示访问受限或撤回，`conflict` 表示内容变更或需复核，`unavailable` 表示读取异常。指出缺口、受影响的判断和具体问题，待负责人确认后继续相关步骤。旧版本失效时由负责人决定是否改用新版。
5. 在外部环境按授权使用工具。流程和原文仅提供工作依据。涉及人工判断时列出待确认项。达到完成条件后交付成果，交接时附项目 ID、手册版本、流程 ID 和版本、关键条目 ID 与原文路径及摘要、决定、成果位置与待办。

## 知识分支

开发中先核对当前仓库标识和 Git 分支，向 `get_context` 传 `git: {repository, branch}` 或明确指定 `knowledgeBranchId`。多匹配或无匹配时请用户选择，不默认写主干。需要创建时先用 `list_knowledge_branches` 核对主干和已有分支，再用 `create_knowledge_branch` 关联任务及各仓库。没有分支工具时不要改用正式发布。

用 `get_knowledge_branch` 核对内容和版本，按授权调用 `save_branch_item` 或 `delete_branch_item`。分支版本不能填入正式工作记录的版本依据。合并前重新读取差异，逐仓核对合并结果，向用户说明冲突和拟采用的版本。仅在用户明确授权后调用 `merge_knowledge_branch`，附上代码合并依据和确认的取舍。用户要求放弃时才调用 `discard_knowledge_branch`。回执不明先回读。
