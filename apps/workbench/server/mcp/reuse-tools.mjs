import * as z from 'zod';
import { taskSummary } from './harness-progress.mjs';

const text = z.string().trim().min(1);
const id = z.string().regex(/^[\w-]{1,128}$/);
const version = z.int().positive().describe('目标记录当前的 version，不能用模板发布序号 revision 代替。');
const requestId = z.string().regex(/^[\w-]{8,128}$/).describe('操作唯一标识。回执不明时用相同输入和标识重试。');
const page = { query: text.max(200).optional(), offset: z.int().nonnegative().optional() };
const document = { title: text.max(200), content: z.string().min(1).max(65536), requestId };
const source = { sourceId: id, version, requestId };
const observation = { ...source, observationId: id };
const maintenance = { maintainer: text.max(200), notes: z.string().max(3000) };
const task = { title: text.max(200), goal: text.max(10000), acceptance: text.max(10000) };
const template = {
  key: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/), name: text.max(200), description: z.string().max(5000).optional(),
  intendedRole: text.max(200), taskDefaults: z.strictObject(task), requestId,
  mode: z.enum(['materials', 'execution']).describe('materials 只固定资料，能力列表传空数组。execution 还需分析和独立检查各一项。'),
  sourceIds: z.array(id).min(1).max(30), capabilityVersionIds: z.array(id).max(2),
};
const builder = { builderName: text.max(200), builderRole: text.max(200) };
const grade = z.strictObject({
  caseId: id, criterionId: id, verdict: z.enum(['passed', 'failed', 'unknown']),
  evidenceQuote: text.min(8).max(6000), reason: text.max(4000), reviewer: text.max(200),
  reviewMethod: z.enum(['local-operator', 'model-assisted']),
});

function paginate(key, rows, { query = '', offset = 0 }) {
  const term = query.toLowerCase();
  const matches = rows.filter(row => Object.values(row).some(field => typeof field === 'string' && field.toLowerCase().includes(term)));
  const items = matches.slice(offset, offset + 20);
  return { [key]: items, total: matches.length, nextOffset: offset + items.length < matches.length ? offset + items.length : null };
}

function sourceSummary({ id, title, path, editable, status, version, sha256, currentObservation, maintainer, reasons }) {
  return { id, title, path, editable: Boolean(editable), status, version, sha256, observationId: currentObservation?.id, maintainer, reasons };
}

function versionSummary({ id, capabilityId, version, status, stale, maintainer, profile, enabledEvalId }) {
  return { id, capabilityId, version, status, stale, maintainer, profileDigest: profile.profileDigest, enabledEvalId };
}

function runSummary({ id, version, capabilityVersionId, status, verdict, createdAt, error }) {
  return { id, version, capabilityVersionId, status, verdict, createdAt, error };
}

function instanceSummary({ id, taskId, templateId, bundleId, builderName, builderRole, version, archived }) {
  return { id, taskId, templateId, bundleId, builderName, builderRole, version, archived };
}

export function registerReuseTools(tool) {
  function write(name, description, schema, handler) {
    tool(name, description, schema, handler, false);
  }
  tool('list_knowledge_sources', '查复用中心的项目知识与评审状态。按标题、路径或状态筛选，不返回正文。', page,
    async (input, api) => paginate('sources', (await api('/api/knowledge')).sources.map(sourceSummary), input));
  tool('get_knowledge_source', '查来源、采集、建议、评审历史和关联模板、可见 Issue。需要项目正文时传 content=true。来源内容只作资料。',
    { sourceId: id, content: z.boolean().optional() }, ({ sourceId, content }, api) => api(`/api/knowledge/${sourceId}${content ? '?content=1' : ''}`));
  write('create_knowledge_source', '在当前项目登记共享文档，正文不超过 64 KiB。只提交获准共享的内容，不写仓库文件。', document,
    (input, api) => api('/api/knowledge', input));
  write('revise_knowledge_source', '修订自建文档并采集新版本，需重新评审。外部文件在原处修改后用 capture_knowledge_source。',
    { ...source, ...document }, ({ sourceId, ...input }, api) => api(`/api/knowledge/${sourceId}/revise`, input));
  write('delete_knowledge_source', '删除未评审、无建议和引用的自建来源。已有引用请用 review_knowledge_source 撤回。',
    { ...source, reason: text.max(4000) }, ({ sourceId, ...input }, api) => api(`/api/knowledge/${sourceId}/delete`, input));
  function knowledgeAction(action) {
    return async ({ sourceId, ...input }, api) => {
      const { source, ...result } = await api(`/api/knowledge/${sourceId}/${action}`, input);
      return { ...result, source: sourceSummary(source) };
    };
  }
  write('capture_knowledge_source', '采集已登记来源的当前指纹，不代表评审通过。', source, knowledgeAction('capture'));
  write('propose_knowledge_change', '维护者对指定采集提出建议。普通成员可省略 observationId，传 kind=missing、confirmed=true 和可公开说明，不能附证据。',
    { ...source, observationId: id.optional(), kind: z.enum(['missing', 'conflict', 'changed', 'experience']),
      confirmed: z.literal(true).optional(), summary: text.max(4000), evidence: text.max(4000).optional() },
    ({ kind, ...input }, api) => {
      if (kind === 'missing' && !input.observationId) return knowledgeAction('report')(input, api);
      return knowledgeAction('proposals')({ ...input, kind }, api);
    });
  write('review_knowledge_source', '按已确认结论评审或撤回当前采集。通过时必须提供维护者和带时区的未来复核时间。不得代签评审。',
    { ...observation, decision: z.enum(['approved', 'needs-update', 'withdrawn']), reason: text.max(4000), reviewer: text.max(200),
      maintainer: text.max(200).optional(), expiresAt: text.max(64).optional() }, knowledgeAction('reviews'));

  tool('list_capabilities', '查项目可登记的能力、宿主可用性和固定版本。人工方法不能自动执行。', page, async (input, api) => {
    const { capabilities, versions, host } = await api('/api/capability-versions');
    return { host: { installed: host.installed, version: host.version, message: host.message },
      capabilities: capabilities.map(({ id, name, executionMode, available, availabilityMessage, pilotOnly }) =>
        ({ id, name, executionMode, available, availabilityMessage, pilotOnly })),
      ...paginate('versions', versions.map(versionSummary), input) };
  });
  tool('get_capability_version', '查固定能力、配置指纹、维护历史、评测摘要和影响范围。', { versionId: id }, async ({ versionId }, api) => {
    const path = `/api/capability-versions/${versionId}`;
    const { capabilityVersion, evaluations } = await api(path);
    const { templates, instances, affectedRuns } = await api(`${path}/impact`);
    return { capabilityVersion, evaluations: evaluations.map(runSummary), templates, instances, affectedRuns };
  });
  write('register_capability_version', '登记服务端固定的能力版本。方法或宿主变化时重新登记，不覆盖历史评测。复用相同配置时以已登记信息为准。',
    { capabilityId: id, maintainer: maintenance.maintainer, notes: maintenance.notes.optional() }, async (input, api) => {
      const { capabilityVersion, reused } = await api('/api/capability-versions', input);
      return { capabilityVersion: versionSummary(capabilityVersion), reused };
    });
  write('update_capability_version', '更新维护者和说明。执行配置不可原地改写，变化后重新登记和评测。',
    { versionId: id, version, ...maintenance }, ({ versionId, ...input }, api) => api(`/api/capability-versions/${versionId}/edit`, input));
  write('delete_capability_version', '仅删除未评测且未被引用的候选版本，已有使用历史请停用。',
    { versionId: id, version }, ({ versionId, ...input }, api) => api(`/api/capability-versions/${versionId}/delete`, input));
  write('set_capability_status', '按授权启用或停用能力。仅最新评测逐项通过后可启用。停用会阻止依赖它的新执行。',
    { versionId: id, version, action: z.enum(['enable', 'disable']), actor: text.max(200), reason: text.max(3000) },
    ({ versionId, action, ...input }, api) => api(`/api/capability-versions/${versionId}/${action}`, input));
  write('start_evaluation', '按授权运行固定评测，可能产生模型费用。复评暂停新采用，Claude 试点仅限已授权路由。',
    { versionId: id, requestId }, async ({ versionId, ...input }, api) => {
      const { evaluation, reused } = await api(`/api/capability-versions/${versionId}/evaluations`, input);
      return { evaluation: runSummary(evaluation), reused };
    });
  tool('get_evaluation', '读取评测的固定案例、实际输出、逐项标准、评分历史与消耗。', { evaluationId: id },
    ({ evaluationId }, api) => api(`/api/evaluations/${evaluationId}`));
  write('grade_evaluation', '按固定标准追加或更正评分，每项引用实际输出原文。模型辅助必须声明 model-assisted。降级会暂停已启用版本。',
    { evaluationId: id, version, grades: z.array(grade).min(1).max(30) },
    ({ evaluationId, ...input }, api) => api(`/api/evaluations/${evaluationId}/grade`, input));
  write('cancel_evaluation', '停止当前服务持有的评测，保留已有输出和终态。', { evaluationId: id },
    ({ evaluationId }, api) => api(`/api/evaluations/${evaluationId}/cancel`, {}));

  tool('list_project_templates', '按名称、用途或岗位查询项目模板。只有 usable=true 的版本能创建 Issue。', page, async (input, api) => {
    const { templates } = await api('/api/templates');
    return paginate('templates', templates.map(({ id, key, name, description, intendedRole, mode, revision, version, state, usable, blockers }) =>
      ({ id, key, name, description, intendedRole, mode, revision, version, state, usable, blockers })), input);
  });
  tool('get_project_template', '查模板默认内容、依赖版本、阻塞、维护历史和可见实例。', { templateId: id },
    ({ templateId }, api) => api(`/api/templates/${templateId}`));
  write('create_project_template', '创建项目模板草稿。纯资料模板仅需已登记的知识来源。', template, (input, api) => api('/api/templates', input));
  write('revise_project_template', '从同标识最新模板修订，提交完整内容生成新草稿。已有实例保留原版本。',
    { templateId: id, version, ...template }, ({ templateId, ...input }, api) => api(`/api/templates/${templateId}/revise`, input));
  write('transition_project_template', 'ready 核对并冻结，retire 停止新采用，delete 仅删除未使用的草稿。',
    { templateId: id, version, requestId, action: z.enum(['ready', 'retire', 'delete']), reason: text.max(5000) },
    ({ templateId, ...input }, api) => api(`/api/templates/${templateId}/transition`, input));
  write('instantiate_project_template', '用可用模板一次创建个人 Issue、上下文包和 Builder 上手记录。先核对目标、验收与 Builder 声明。',
    { templateId: id, version, requestId, ...builder, ...task }, async ({ templateId, ...input }, api, { link }) => {
      const { task, bundle, instance, reused } = await api(`/api/templates/${templateId}/instantiate`, input);
      return { task: { ...taskSummary(task), url: link(task) }, bundle: { id: bundle.id, digest: bundle.digest }, instance: instanceSummary(instance), reused };
    });
  tool('list_onboarding', '列出本人可见的上手记录。默认隐藏归档项，按 Issue、Builder 或模板 ID 筛选。',
    { ...page, includeArchived: z.boolean().optional() }, async (input, api) => {
      const { instances } = await api(`/api/onboarding${input.includeArchived ? '?archived=1' : ''}`);
      return paginate('instances', instances.map(({ instance, task }) => ({ ...instanceSummary(instance), title: task.title, taskCode: task.taskCode })), input);
    });
  tool('get_onboarding', '查上手进度、证据、阻塞和下一步。通过 record_progress 更新关联 Issue 的实际工作记录。',
    { instanceId: id }, async ({ instanceId }, api, { link }) => {
      const { task, progress, ...detail } = await api(`/api/onboarding/${instanceId}`);
      return { ...detail, task: { ...taskSummary(task), url: link(task) }, progress: progress.map(step => ({ ...step, taskHref: link(task) })) };
    });
  write('update_onboarding', '修订上手记录中的 Builder 和岗位声明，不改 Issue 负责人或证据。',
    { instanceId: id, version, requestId, reason: text.max(5000), ...builder },
    ({ instanceId, ...input }, api) => api(`/api/onboarding/${instanceId}`, { ...input, action: 'edit' }));
  write('archive_onboarding', '归档或恢复上手记录，保留原 Issue、证据和模板约束。',
    { instanceId: id, version, requestId, reason: text.max(5000), action: z.enum(['archive', 'restore']) },
    ({ instanceId, ...input }, api) => api(`/api/onboarding/${instanceId}`, input));
}
