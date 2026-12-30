# 发布项目手册与流程

代码还没合并时，请先[建立知识分支](knowledge-branches.md)，在分支保存文档和流程。主干的「发布版本」仍会直接生效。

从任务首页进入「项目手册」或「工作流程」，即可搜索、编辑、发布和查看历史版本。在「Agent 接入」中输入工作目标，核对匹配结果和原文可读性。点击「返回任务」接续原任务。

手册和流程在各自项目中独立发布，同名条目和相同版本号可以并存。使用 `GET /api/projects` 核对可见项目，用 `GET /api/context-sources?project=<ID>` 查询该项目的资料来源。仅限登记为 `project` 的来源。外部 Agent 按[仓库项目声明](agent-harness.md#同一连接切换项目)传入项目。

新项目的 v1 提供可编辑的「功能开发」流程。创建时关联快照会引用其中至多 20 份单文件不超过 64 KiB 的 Markdown；没有可引用文档则以「项目说明」开始。后续关联的资料可以在新建或编辑文档时选作来源，不覆盖既有发布。快照不会变成工程运行配置。

「项目说明」仍是初始化提示时，原文状态为 `unmaintained`。先在「项目手册」点「补充项目规则」，写明仓库职责和业务规则，或选用已核对的资料来源。可展开「核对快照文件与手册引用」查看已纳入文件及其他文件未纳入的原因。发布后到「工作流程」点「使用分析流程草稿」，检查引用、适用范围、待决定项，确认后发布。若另建了多份文档，分别核对分析和开发步骤的手册引用。既有流程不会被自动改写。

在「Agent 接入」分别试读「分析订单列表增加渠道筛选的影响」和「实现渠道筛选」，核对来源与版本。进入实际客户端后，按[只读核对步骤](agent-harness.md#在当前客户端核对连接)确认工具与权限。

## 发布样例

在本机工作台根页面的开发者控制台执行下列示例。先确认当前项目包含 `project-product`。已有版本时，示例会因基线过期而被拒绝。

```js
const { projects } = await (await fetch('/api/projects')).json();
const id = new URL(location.href).searchParams.get('project');
const project = projects.find(item => item.id === id || (!id && item.name === 'MarchingOn'));
if (!project) throw new Error('请先核对示例项目及其来源');
const endpoint = '/api/mono/' + project.id;
const draft = {
  base: 0,
  manual: [{ id: 'product', scope: '产品范围', summary: '目标与完成体验', sourceId: 'project-product' }],
  workflows: [{
    id: 'impact', title: '影响分析', appliesTo: '分析产品变更影响',
    keywords: ['分析', '影响'], inputs: ['工作目标'],
    steps: [
      { id: 'read', entries: ['product'], instruction: '核对目标和边界', outputs: ['依据'],
        branches: [{ when: '范围不清', next: 'ask' }] },
      { id: 'ask', dependsOn: ['read'], instruction: '确认范围', decisions: ['是否调整产品目标？'],
        capabilities: ['业务沟通'], outputs: ['确认结果或待确认项'] }
    ],
    completion: '列出影响范围、依据和待确认项'
  }]
};
const response = await fetch(endpoint, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
  body: JSON.stringify(draft)
});
console.log(response.status, await response.json());
```

用 `GET /api/mono/{项目ID}` 核对当前发布。将 `revision` 作为下次的 `base`，可单独提交完整的 `manual` 或 `workflows` 列表。沿用原草稿编辑，服务返回的条目指纹、路径和流程版本由服务生成。依赖步骤须在当前步骤之前。HTTP 400 表示定义有误，409 表示需要重新核对已发布内容。回执丢失时先回读。发布后目录和定义保存在工作台数据库，原文由登记来源维护。

## 动态工作方法

流程可以另填工作指令 instructions、产出格式 outputFormat 和经验 notes，单项最多 2000 字。旧流程继续使用步骤、能力、产出和完成条件。完整 MCP 通过 get_context 取得流程和引用版本，resume_work 按已保存依据核对变化。只读模式可逐项读取。

## 外部读取

1. `discover_workflows` 接收项目名称或 ID 和目标。回顾既有成果、暂缓实施或探索价值时优先查找分析类流程。分阶段目标先匹配第一步，未明确先后的多个意图返回候选和原因。其他目标优先匹配开头的关键词，再按不同关键词的命中数量选择候选，忽略大小写。并列返回 `ambiguous`，零命中返回 `no_match`。建议选用能区别意图的短语。
2. `get_workflow` 用项目 ID、流程 ID 和流程版本读取步骤。用 `get_mono_entry` 按手册版本读取步骤引用的条目。两种版本独立更新，交接时同时记录。
3. 原文地址或摘要变化、资料撤回、读取失败时，查看条目状态并向维护者核实。恢复原文件或确认新版本后再继续。历史引用保留当时的摘要，原文由来源方保存。

具体参数和接续方式见 [MCP 使用指南](agent-harness.md)。
