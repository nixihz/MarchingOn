import { registerWorkTools } from './work-tools.mjs';
import { registerBranchTools } from './branch-tools.mjs';
import { registerMonoTools } from '../mono-tools.mjs';
import { McpServer } from '@modelcontextprotocol/server';
import * as zod from 'zod';
import { analysisSummary, pendingDecisions, readProgress, taskSummary, waitForProgress } from './harness-progress.mjs';

const id = zod.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const version = zod.int().positive().describe('使用工作台回执中的任务 version，不是 scopeVersion。');
const requestId = zod.string().regex(/^[A-Za-z0-9_-]{8,128}$/).describe('为本次操作生成唯一标识；回执不明时保持原标识和原输入。');
const text = limit => zod.string().trim().max(limit);
const taskPath = taskId => `/api/tasks/${taskId}`;
const taskStatus = zod.enum(['draft', 'active', 'blocked', 'archived']);
const projectHint = '仓库 AGENTS.md 中「MarchingOn 项目：」声明的正式项目 ID 或精确名称。不要传入资料 ID、工程配置或路径。';
const projectInstructions = '同一连接可用于多个项目。由宿主读取当前仓库 AGENTS.md 的「MarchingOn 项目：<ID 或名称>」声明，每次调用传 project。'
  + '取得正式项目 ID 后沿用该 ID。缺少声明且用户未指定项目、声明冲突或项目无权访问时先核对，不猜测目录或沿用上次项目。';

export class HarnessError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.data = { code, message, ...details };
  }
}

// 两个传输入口只在目录请求中传入可能含中文的名称。业务请求另带固定 ID，
// 使服务端也能核对 Mono 查询参数中的项目与本次调用的项目是否一致。
export function scopedRequest(path, project) {
  const headers = {};
  if (project && path === '/api/projects') path += '?' + new URLSearchParams({ project });
  else if (project) headers['x-marchingon-project'] = project;
  return { path, headers };
}

const bundleSummary = ({ id, digest, scopeVersion, taskVersion, createdAt, stale, staleReasons, sources }) =>
  ({ id, digest, scopeVersion, taskVersion, createdAt, stale, staleReasons, sourceCount: sources.length });
const sourceSummary = ({ id, title, path, kind, sha256, bytes, locator }) => ({ id, title, path, kind, sha256, bytes, locator });
const revisionSummary = ({ id, targetId, bundleId, digest, head, implementationRef, scopeVersion, createdAt, stale }) =>
  ({ id, targetId, bundleId, digest, head, implementationRef, scopeVersion, createdAt, stale });
const operationSummary = ({ id, revisionId, actionId, requestId, status, stale, startedAt, finishedAt, error, errorCode, result }) =>
  ({ id, revisionId, actionId, requestId, status, stale, startedAt, finishedAt, error, errorCode, result });

async function optionalCatalog(api, path, field, unavailable) {
  try { return (await api(path))[field]; }
  catch (error) { if (error.data?.code === unavailable) return []; throw error; }
}

async function resolveEngineeringTarget(api, taskId, targetId) {
  if (targetId) return targetId;
  const { task } = await api(taskPath(taskId));
  if (task.projectBinding) return undefined;
  const { targets } = await api('/api/execution-targets');
  if (targets.length === 1) return targets[0].id;
  throw new HarnessError('target_required', '未绑定生效项目，且没有唯一登记目标。请用 project_options 核对，不要猜测路径。');
}

// 只在单次工具调用内固定项目。目录查询不代替后续每个业务请求的鉴权。
async function resolveProject(requestTo, origin, signal, { project, taskId }) {
  const catalog = await requestTo(origin, signal, project)('/api/projects');
  const multiple = catalog.multiple || catalog.projects.length > 1;
  let selector = project;
  if (!selector && multiple) {
    if (!taskId) throw new HarnessError('project_required', '请按仓库声明或用户指定的正式项目传入 project。', { status: 409 });
    // 兼容只携带旧任务 ID 的接续。服务端先验证该身份能读取任务，之后再固定其所属项目。
    const { task } = await requestTo(origin, signal)(taskPath(taskId));
    selector = id.parse(task.projectId);
  }
  const matches = catalog.projects.filter(item => !selector || item.id === selector || item.name === selector);
  if (!matches.length) throw new HarnessError('project_not_found', '项目不存在或当前身份无权访问。', { status: 404 });
  if (matches.length !== 1) throw new HarnessError('project_ambiguous', '项目名称不唯一，请指定正式项目 ID。', { status: 409 });
  const [selected] = matches;
  const projectId = id.parse(selected.id);
  const api = bounded => requestTo(origin, bounded, projectId);
  const link = ({ id: taskId, taskPath }) => taskPath ? origin + taskPath : `${origin}/${multiple ? '?project=' + encodeURIComponent(projectId) : ''}#task=${encodeURIComponent(taskId)}`;
  const progress = (taskId, bounded = signal) => readProgress(taskPath(taskId), link, api(bounded), bounded, selected.managed);
  return { projectId, link, api: api(signal), signal, progress };
}

export function createHarnessServer(origin, requestTo, monoOnly = false) {
  const server = new McpServer({ name: 'marchingon', version: '0.3.0' }, {
    instructions: projectInstructions + (monoOnly ? '从项目和目标开始，先调用 discover_workflows，再用流程版本读取 get_workflow，按 manualVersion 调用 get_mono_entry。遇到歧义、缺失或冲突时交给用户确认。' : '用户指定 MarchingOn 或项目声明接入时，先用 get_context 获取工作依据。继续已有工作用 resume_work，查看待办用 list_my_work。'
      + '开发分支上由宿主核对仓库和 Git 分支，用 get_context 的 git 参数匹配知识分支；也可指定 knowledgeBranchId。多匹配先确认。分支内容不作为正式 basis。合并知识必须先核对代码合并依据和用户授权。'
      + '简单查询只读。产生持续目标、明确决定、成果、阻塞或待办时先查重，在各节点主动调用 record_progress，沿用任务 ID、scopeVersion 和 basis。'
      + '有歧义先确认。只存接续所需事实与引用，遵守用户只读要求。工具不可用时说明未同步的内容。'
      + '工程进度可读 get_task_progress；跟进一次变化用 wait_task_progress，不要开启无限等待。'
      + '只有用户明确提出时才改任务状态；状态不代表阶段已完成。'
      + '对任务草稿不要猜测负责人、来源或业务验收条件。只按用户授权准备资料和执行登记检查。'
      + '不从技术证据推导业务通过、生产上线或实际采用；必要决定交回 Builder。遇到未知回执，按原输入核对。'),
    // 允许完整的百步流程和逐项冲突裁决；HTTP 入口仍限制请求体为 256 KiB。
    maxToolInputElements: 65536,
  });
  function tool(name, description, schema, handler, readOnly = true) {
    const project = (schema.project ?? text(200).min(1).optional()).describe(projectHint);
    server.registerTool(name, { description, inputSchema: zod.strictObject({ ...schema, project }),
      annotations: { readOnlyHint: readOnly, openWorldHint: false } }, async (input, context) => {
      try {
        const scope = await resolveProject(requestTo, origin, context.mcpReq.signal, input);
        // 新增的 project 只用于路由。原先就需要它的工具仍保留原值，避免改变工作记录的重放指纹。
        const { project: _project, ...fields } = input;
        const value = await handler(schema.project ? input : fields, scope.api, scope);
        return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
      } catch (error) {
        const value = error instanceof HarnessError ? error.data : context.mcpReq.signal.aborted
          ? { code: 'cancelled', message: '已取消本次等待或读取。取消不会停止已启动的工作台操作。' }
          : { code: 'invalid_workbench_response',
          message: '工作台返回无法使用的记录。请回读任务状态，不要换标识重发写入。' };
        if (name === 'record_progress' && value.code === 'workbench_unavailable' && !value.requestId) {
          value.requestId = input.requestId;
          value.message += '本次工作记录未同步，请保留原请求。';
        }
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
      }
    });
  }

  registerMonoTools(tool);
  if (monoOnly) return server;
  registerBranchTools(tool);
  registerWorkTools(tool);
  tool('list_tasks', '按标题、负责人或目标查找工作任务。先找已有任务，不从聊天创建重复任务。',
    { query: text(200).optional(), status: taskStatus.optional(),
      offset: zod.int().nonnegative().optional() }, async ({ query = '', status, offset = 0 }, api, { link }) => {
      const { tasks } = await api('/api/tasks');
      const term = query.toLowerCase();
      const matches = tasks.filter(task => (!status || task.status === status)
        && [task.title, task.owner, task.goal, task.taskCode ?? ''].some(value => value.toLowerCase().includes(term)));
      const page = matches.slice(offset, offset + 20).map(task => ({ ...taskSummary(task), url: link(task) }));
      return { tasks: page, total: matches.length, nextOffset: offset + page.length < matches.length ? offset + page.length : null };
    });

  tool('get_task', '读取已有目标、验收、待决事项和上下文包版本。不返回资料文件正文。',
    { taskId: id }, async ({ taskId }, api, { link }) => {
      const [{ task }, { bundles }] = await Promise.all([api(taskPath(taskId)), api(`${taskPath(taskId)}/bundles`)]);
      return { task: { ...taskSummary(task), goal: task.goal, acceptance: task.acceptance, source: task.source,
        projectBinding: task.projectBinding ?? null, contexts: task.contexts,
        pendingDecisions: pendingDecisions(task), url: link(task) },
      bundles: bundles.slice(0, 20).map(bundleSummary) };
    });

  tool('get_task_progress', '读取与网页一致的推进阶段、建议下一步、负责人、待决事项和证据引用。返回供跟进使用的 observation。',
    { taskId: id }, async ({ taskId }, _api, scope) => {
      const progress = await scope.progress(taskId);
      if (progress.versionChanged)
        throw new HarnessError('version_conflict', '回读期间任务发生变化，请重新获取进度。');
      return progress;
    });

  tool('wait_task_progress', '只读跟进一次任务状态、执行结果或阶段变化。超时仅表示本次未观测到变化，不会开启后台跟踪。',
    { taskId: id, since: zod.string().regex(/^[a-f0-9]{64}$/).describe('同一任务上次进度的 observation。'),
      timeoutMs: zod.int().min(100).max(20000).optional() }, async ({ taskId, since, timeoutMs = 10000 }, _api, scope) =>
      waitForProgress({ since, timeoutMs }, bounded => scope.progress(taskId, bounded), scope.signal));

  tool('project_options', '核对当前实例登记的项目、上下文目录可读性与工程目标可用性。未绑定任务须明确选择匹配的上下文目标，不能把唯一登记项当成默认项目。',
    {}, async (_input, api, { projectId }) => {
      const [setups, contextTargets, engineeringTargets] = await Promise.all([
        optionalCatalog(api, '/api/project-setups', 'setups', 'project_setup_unavailable'),
        optionalCatalog(api, '/api/context-projects', 'targets', 'assembly_unavailable'),
        optionalCatalog(api, '/api/execution-targets', 'targets', 'engineering_unavailable'),
      ]);
      return { project: projectId, setups: setups.map(({ id, name, status }) => ({ id, name, status })),
        contextTargets: contextTargets.map(({ id, name, scope, available, error }) => ({ id, name, scope, available: available ?? null, error: error ?? null })),
        engineeringTargets: engineeringTargets.map(({ id, name, available, actions, error }) => ({
          id, name, available, error, actions: actions.filter(action => ['verify', 'build'].includes(action.id)),
        })) };
    });

  tool('create_task_draft', '从用户给出的意图保存草稿。不要自行声明验收、负责人或来源；其余项目配置由工作台继承。',
    { title: text(200).min(1), goal: text(10000).min(1), acceptance: text(10000).optional(), owner: text(200).optional(),
      source: text(2000).optional(), setupId: id.optional(), requestId }, async (input, api, { projectId, link }) => {
      const { task } = await api('/api/tasks', { projectId, ...input });
      return { task: { ...taskSummary(task), goal: task.goal, acceptance: task.acceptance,
        projectBinding: task.projectBinding ?? null, url: link(task) } };
    }, false);

  tool('update_task', '保存用户明确提供的任务信息或明确要求的状态。不代答决定、不确认验收或发布；修改目标或验收会使旧范围依据过期。',
    { taskId: id, version, title: text(200).min(1).optional(), goal: text(10000).optional(),
      acceptance: text(10000).optional(), owner: text(200).optional(), source: text(2000).optional(), status: taskStatus.optional() },
    async ({ taskId, version: expectedVersion, ...changes }, api, { link }) => {
      const path = taskPath(taskId);
      const fields = Object.entries(changes);
      if (!fields.length) throw new HarnessError('no_changes', '请提供要更新的任务信息或状态。');
      const { task: current } = await api(path);
      if (current.version !== expectedVersion)
        throw new HarnessError('version_conflict', '任务已更新。请回读并核对用户要修改的字段。');
      const unchanged = fields.every(([field, value]) => current[field] === value);
      const task = unchanged ? current : (await api(path, { version: expectedVersion, ...changes }, 'PATCH')).task;
      return { task: { ...taskSummary(task), goal: task.goal, acceptance: task.acceptance, source: task.source,
        url: link(task) }, unchanged };
    }, false);

  tool('assemble_context', '从目标与验收生成资料候选，不固定包或发送正文。已绑定时继承项目；未绑定时先用 project_options 核对，再传入匹配的 targetId。没有匹配目标时停止。',
    { taskId: id, version, targetId: id.optional(), requestId }, async ({ taskId, ...input }, api) => {
      const { assembly, reused } = await api(`${taskPath(taskId)}/context-assemblies`, input);
      return { assembly: { id: assembly.id, targetId: assembly.targetId, taskVersion: assembly.taskVersion,
        scopeVersion: assembly.scopeVersion, bundleId: assembly.bundleId, stale: assembly.stale, staleReasons: assembly.staleReasons,
        canApply: assembly.canApply, coverage: assembly.coverage, gaps: assembly.gaps, sources: assembly.sources.map(sourceSummary) }, reused };
    }, false);

  tool('freeze_context', '固定已核对的资料候选。返回包 ID、摘要和新的任务修订；不会启动模型。',
    { taskId: id, assemblyId: id, version, requestId }, async ({ taskId, assemblyId, ...input }, api) => {
      const { task, bundle, reused } = await api(`${taskPath(taskId)}/context-assemblies/${assemblyId}/apply`, input);
      return { task: taskSummary(task), bundle: bundleSummary(bundle), reused };
    }, false);

  tool('read_context', '读取指定上下文包快照及来源列表；只有显式给出一个 sourceId 才返回它的正文。过期包只作历史。',
    { taskId: id, bundleId: id, sourceId: zod.string().min(1).max(4096).optional() }, async ({ taskId, bundleId, sourceId }, api) => {
      const { bundle } = await api(`${taskPath(taskId)}/bundles/${bundleId}`);
      const sources = bundle.sources.map(sourceSummary);
      const source = sourceId === undefined ? null : bundle.sources.find(item => item.id === sourceId);
      if (sourceId !== undefined && !source) throw new HarnessError('source_not_in_bundle', '这个来源不属于指定上下文包。');
      return { bundle: { ...bundleSummary(bundle), taskSnapshot: bundle.taskSnapshot, warnings: bundle.warnings, sources },
        ...(source ? { source: { ...sourceSummary(source), content: source.content } } : {}) };
    });

  tool('start_analysis', '在用户授权后，用同一任务的当前上下文包启动工作台登记的分析或独立方案检查。检查须指定成功的分析运行。',
    { taskId: id, version, bundleId: id, role: zod.enum(['analyst', 'reviewer']), parentRunId: id.optional(), requestId },
    async ({ taskId, ...input }, api, { link }) => {
      const { task, run } = await api(`${taskPath(taskId)}/runs`, input);
      return { task: { ...taskSummary(task), url: link(task) }, run: analysisSummary(run) };
    }, false);

  tool('get_analysis_run', '回读同一任务指定分析或独立方案检查的原结果，不把旧范围结果当作当前建议。',
    { taskId: id, runId: id }, async ({ taskId, runId }, api) => {
      const { run } = await api(`${taskPath(taskId)}/runs/${runId}`);
      return { run: { ...analysisSummary(run), result: run.result, scopeVersion: run.scopeVersion } };
    });

  tool('capture_revision', '为实际已修改的代码登记成果。只使用当前上下文包和已登记的工程目标；不会写代码。',
    { taskId: id, bundleId: id, version, targetId: id.optional(),
      implementationRef: text(500).min(1).describe('实际实现的会话引用、提交或其他可回查的来源。') },
    async ({ taskId, targetId, ...input }, api) => {
      const path = taskPath(taskId);
      const { bundle } = await api(`${path}/bundles/${input.bundleId}`);
      if (bundle.stale) throw new HarnessError('bundle_stale', '上下文包已过期，不能登记当前成果。', { reasons: bundle.staleReasons ?? [] });
      const selected = await resolveEngineeringTarget(api, taskId, targetId);
      const { task, revision } = await api(`${path}/revisions`, { ...input, targetId: selected });
      return { task: taskSummary(task), revision: revisionSummary(revision) };
    }, false);

  tool('run_engineering', '对指定成果启动固定回归或构建。目标取自成果，不接受命令；操作终态通过 get_task_evidence 回读。',
    { taskId: id, revisionId: id, version, actionId: zod.enum(['verify', 'build']), requestId }, async ({ taskId, ...input }, api) => {
      const path = taskPath(taskId);
      const { revision } = await api(`${path}/revisions/${input.revisionId}`);
      const { task, operation, reused } = await api(`${path}/operations`, { ...input, targetId: revision.targetId });
      return { task: taskSummary(task), operation: operationSummary(operation), reused };
    }, false);

  tool('get_task_evidence', '回读真实工程操作、逐项业务验收与交付缺口。指定 operationId 可查看某次操作和日志。',
    { taskId: id, operationId: id.optional() }, async ({ taskId, operationId }, api, { link }) => {
      const path = taskPath(taskId);
      const [acceptance, engineering, delivery] = await Promise.all([
        api(`${path}/acceptance`), api(`${path}/engineering`), api(`${path}/delivery-outcomes`),
      ]);
      const { task } = await api(path);
      if (task.version !== acceptance.taskVersion || task.version !== delivery.taskVersion)
        throw new HarnessError('version_conflict', '回读期间任务发生变化，请重新获取证据。');
      const currentRevision = acceptance.currentRevision;
      const checks = acceptance.projectChecks;
      const operation = operationId === undefined ? null : engineering.operations.find(item => item.id === operationId);
      if (operationId !== undefined && !operation) throw new HarnessError('operation_not_found', '这个任务没有对应的工程操作。');
      return { task: { ...taskSummary(task), url: link(task) },
        currentRevision: currentRevision ? revisionSummary(currentRevision) : null,
        revisions: engineering.revisions.slice(0, 10).map(revisionSummary),
        operations: engineering.operations.filter(item => item.revisionId === currentRevision?.id).slice(0, 20).map(operationSummary),
        ...(operation ? { operation: { ...operationSummary(operation), logTail: operation.log.slice(-4000) } } : {}),
        acceptance: { summary: acceptance.summary, checklistStale: acceptance.checklistStale,
          items: acceptance.items.map(({ id, text, status, invalidReasons }) => ({ id, text, status, invalidReasons })),
          evidence: acceptance.evidence.slice(0, 30), projectChecks: checks ? {
            required: checks.required, currentRunId: checks.current?.id ?? null, digest: checks.digest, blockedReasons: checks.blockedReasons,
          } : null },
        delivery: { currentHandoffId: delivery.currentHandoffId, currentOutcomeId: delivery.currentOutcomeId, progress: delivery.progress } };
    });

  return server;
}
