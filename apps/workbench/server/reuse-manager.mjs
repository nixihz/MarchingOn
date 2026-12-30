import { AppError, badRequest } from './errors.mjs';
import { reuseDigest } from './reuse-store.mjs';
import { summarizeWork } from '../contracts/work-records.ts';

function object(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key)))
    throw badRequest('模板请求包含不支持的字段。');
}
function text(value, field, max = 5000, optional = false) {
  const item = value[field];
  if (optional && item === undefined) return '';
  if (typeof item !== 'string' || item.length > max || item.includes('\0') || (!optional && !item.trim()))
    throw badRequest(`${field} 无效。`);
  return item.trim();
}
function request(value) {
  const id = text(value, 'requestId', 128);
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) throw badRequest('requestId 必须是 8–128 位标识。');
  return id;
}
function ids(value, field, max) {
  const result = value[field];
  if (!Array.isArray(result) || !result.length || result.length > max || new Set(result).size !== result.length
    || result.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)))
    throw badRequest(`${field} 必须包含不重复的登记标识。`);
  return [...result].sort();
}
function version(value) {
  if (!Number.isSafeInteger(value.version) || value.version < 1) throw badRequest('version 必须是有效的模板修订号。');
}
function reason(error) { return { code: error.code || 'reuse_unavailable', message: error instanceof AppError ? error.message : '复用条件暂时无法核实。' }; }
const publicLimitations = [
  '姓名和岗位由使用者填写，不能授予项目权限。',
  '上手进度只反映此实例的实际记录，不代表已完成业务验收或被真实用户采用。',
  '工程、发布和反馈沿用已登记目标及现有权限；模板不会自动创建远程执行环境。',
];
const seed = {
  key: 'evidence-driven-delivery', name: '证据驱动的需求分析与交付', description: '先形成明确目标和验收，基于已评审资料进行分析及独立检查，再沿任务入口推进工程交付。',
  intendedRole: '产品、设计、研发或运营 Builder',
  sourceIds: ['project-product', 'project-glossary'], capabilityVersionIds: [],
  taskDefaults: { title: '明确一个可验证的产品改进', goal: '描述当前问题、受影响用户和预期改善。', acceptance: '用同一场景的前后结果验证改善，并由真实使用者确认采用。' },
};

export function createReuseManager({ store, contextSources, knowledgeManager, evaluationManager }) {
  const reuse = store.reuse;

  function requireManagers(mode) {
    if (!knowledgeManager || (!evaluationManager && mode !== 'materials') || !contextSources)
      throw new AppError(503, 'reuse_unavailable', '知识、能力评测或上下文连接尚未配置。');
  }
  function assertRoles(bindings) {
    const roles = bindings.map(item => item.role);
    if (bindings.length !== 2 || !roles.includes('analyst') || !roles.includes('reviewer') || new Set(roles).size !== 2)
      throw new AppError(409, 'template_roles_required', '此交付模板需要各一份任务分析和独立方案检查的可执行能力版本。');
  }
  function assertCapabilityState(bindings) {
    for (const binding of bindings) {
      const capability = store.evaluation.getVersion(binding.id);
      const evaluation = store.evaluation.getRun(binding.evalId);
      if (capability.status !== 'enabled' || capability.enabledEvalId !== binding.evalId
        || capability.profile.profileDigest !== binding.profileDigest || evaluation.verdict !== 'passed' || evaluation.status !== 'succeeded')
        throw new AppError(409, 'template_capability_changed', '能力状态或评测结论已变化，尚未创建新的复用记录。');
    }
  }
  async function checkBindings(template) {
    requireManagers(template.mode);
    if (template.mode === 'materials') {
      if (template.capabilityBindings.length || template.capabilityVersionIds.length) throw badRequest('纯资料模板不能绑定执行能力。');
      await knowledgeManager.assertPinned(template.knowledgeBindings);
      return [];
    }
    const current = await evaluationManager.assertReusable(template.capabilityVersionIds);
    assertRoles(current);
    const sort = values => [...values].sort((left, right) => left.id.localeCompare(right.id));
    if (reuseDigest(sort(current)) !== reuseDigest(sort(template.capabilityBindings)))
      throw new AppError(409, 'template_capability_changed', '模板所绑定的能力评测或版本已经变化，请重新冻结新模板版本。');
    await knowledgeManager.assertPinned(template.knowledgeBindings);
    assertCapabilityState(template.capabilityBindings);
    knowledgeManager.assertPinnedState(template.knowledgeBindings);
    return current;
  }
  async function presentTemplate(template) {
    const blockers = [];
    if (template.state === 'draft') blockers.push({ code: 'template_draft', message: '草稿尚未冻结知识和能力版本。' });
    if (template.state === 'retired') blockers.push({ code: 'template_retired', message: '此模板版本已停用，不能创建新实例。' });
    if (template.state === 'ready') {
      try { await checkBindings(template); } catch (error) { blockers.push(reason(error)); }
    }
    return { ...template, mode: template.mode ?? 'execution', usable: template.state === 'ready' && blockers.length === 0, blockers };
  }
  function instanceResult(instance, reused) {
    return { instance, task: store.getTask(instance.taskId), bundle: store.getBundle(instance.taskId, instance.bundleId), reused };
  }
  async function checkInstance(instance, bundle = null, role = null) {
    const template = reuse.getTemplate(instance.templateId);
    // 停用模板阻止新实例，但不删除已有任务；能力或知识失效仍会阻止新的执行。
    const pinned = { ...template, knowledgeBindings: instance.knowledgeBindings, capabilityBindings: instance.capabilityBindings,
      capabilityVersionIds: instance.capabilityBindings.map(item => item.id) };
    await checkBindings(pinned);
    if (role && !instance.capabilityBindings.some(item => item.role === role))
      throw new AppError(409, 'template_role_unbound', '模板没有绑定这个执行角色。');
    if (bundle && instance.knowledgeBindings.some(binding => !bundle.sources.some(source => source.id === binding.sourceId
      && source.path === binding.path && source.sha256 === binding.sha256)))
      throw new AppError(409, 'template_bundle_mismatch', '执行上下文缺少模板绑定的精确知识版本，请重建匹配的上下文包。');
  }
  const step = (key, title, status, evidenceIds, description, action, taskId) => ({
    key, title, status, evidenceIds, description, action, taskHref: `#task=${taskId}`,
  });

  function executionSteps(instance, task, bundle) {
    const bindings = new Map(instance.capabilityBindings.map(item => [item.role, item]));
    const currentRuns = store.listRuns(task.id).filter(item => item.status === 'succeeded' && item.bundleId === bundle.id && !item.stale
      && item.skillVersion === bindings.get(item.role)?.skillVersion && item.hostVersion === bindings.get(item.role)?.hostVersion);
    const analysis = currentRuns.filter(item => item.role === 'analyst');
    const analysisIds = new Set(analysis.map(item => item.id));
    const reviews = currentRuns.filter(item => item.role === 'reviewer' && analysisIds.has(item.parentRunId));
    const engineering = store.engineering?.list(task.id) || { revisions: [], operations: [], feedback: [] };
    const revisions = engineering.revisions.filter(item => !item.stale && item.bundleId === bundle.id).slice(0, 1);
    const revisionIds = new Set(revisions.map(item => item.id));
    const operations = engineering.operations.filter(item => !item.stale && item.status === 'succeeded' && revisionIds.has(item.revisionId));
    const builds = operations.filter(item => item.actionId === 'build');
    const verifies = operations.filter(item => item.actionId === 'verify' && builds.some(build => build.revisionId === item.revisionId));
    const release = store.release?.list(task.id) || { manifests: [], links: [], observations: [] };
    const manifests = release.manifests.filter(item => !item.stale && verifies.some(verify => verify.revisionId === item.revisionId));
    const links = release.links.filter(link => manifests.some(manifest => manifest.id === link.manifestId));
    const latestRelease = links.map(link => release.observations.find(item => item.linkId === link.id && !item.confirmationRequested)).filter(Boolean);
    const releaseEvidence = latestRelease.filter(item => {
      const link = links.find(entry => entry.id === item.linkId);
      return !item.error && item.currentAvailability?.available === true && item.detail?.id === link.deliveryId
      && item.detail?.revision?.no === link.revisionNo && item.detail?.revision?.flow_sha256 === link.flowSha
      && ['preflight', 'activate', 'verify'].every(key => item.detail?.revision?.steps?.some(entry => entry.key === key && entry.effective_state === 'succeeded'));
    });
    const feedback = store.feedback?.list(task.id) || { incidents: [], investigations: [] };
    const independent = feedback.investigations.filter(item => item.scopeVersion === task.scopeVersion && revisionIds.has(item.revisionId)
      && item.kind === 'repair-validation' && item.origin === 'external-report' && item.outcome === 'passed' && item.evidence?.length);
    const incidents = feedback.incidents.filter(item => !item.stale && item.status === 'resolved' && item.taskId === task.id
      && revisionIds.has(item.resolutionRevisionId));
    const latestEffects = incidents.map(incident => feedback.investigations.find(item => item.incidentId === incident.id
      && item.kind === 'effect-readback' && item.scopeVersion === task.scopeVersion)).filter(Boolean);
    const effects = latestEffects.filter(item => item.outcome === 'passed' && revisionIds.has(item.revisionId));
    return [
      step('analysis', '运行任务分析', analysis.length ? 'done' : 'pending', analysis.map(item => item.id), '只有本实例上下文和绑定 Skill 的成功运行计入。', '打开任务的分析页，选择本次上下文包并运行任务分析。', task.id),
      step('review', '完成独立方案检查', reviews.length ? 'done' : 'pending', reviews.map(item => item.id), '独立检查必须引用同一包中的成功分析。', '选择成功分析，启动独立方案检查并处理发现。', task.id),
      step('engineering', '记录成果并通过固定检查与构建', verifies.length ? 'done' : 'pending', verifies.map(item => item.id), '最新当前成果版本须同时具备构建与固定检查记录；固定检查不等于独立审查。', '进入研发页，按已登记目标保存成果、构建、预览和执行固定检查。', task.id),
      step('independent', '核实独立场景验证', independent.length ? 'done' : 'unknown', independent.map(item => item.id), '目前只识别绑定最新成果的外部返修场景报告；报告结论限定于其观测场景。', '组织独立验证，保留场景、版本和可定位报告；缺少依据时保持待核实。', task.id),
      step('release', '回读 Conduit 本机演练', releaseEvidence.length ? 'done' : 'pending', releaseEvidence.map(item => item.id), '固定清单的最近一次 Conduit 回读须显示三步成功且演练实例可用；这不代表业务上线。', '查看 Conduit 本机演练与执行回读。', task.id),
      step('feedback', '复验反馈效果', effects.length ? 'done' : 'pending', effects.map(item => item.id), '已关闭问题还需有同版本效果回读；技术关闭不等于业务采用。', '进入反馈页，关联实际来源、复现、返修、复验与结果回读。', task.id),
      step('adoption', '确认真实用户采用', 'unknown', [], '本机工程记录和人工声明不能证明非研发 Builder 独立交付或真实用户采用。', '打开业务交接，核对验收与采用记录。', task.id),
    ];
  }

  return {
    async relatedTemplates(goal) {
      if (!goal.trim() || goal.length > 1000) throw badRequest('请提供不超过 1000 字的工作目标。');
      const term = goal.trim().toLowerCase();
      const candidates = reuse.listTemplates().filter(item => item.state === 'ready'
        && [item.key, item.name, item.taskDefaults.title, item.taskDefaults.goal, item.description].some(value => {
          const phrase = value?.trim().toLowerCase();
          return phrase && (phrase.includes(term) || (phrase.length >= 2 && term.includes(phrase)));
        }));
      // 先按用途筛选，避免每次查询工作目标都检查所有模板的文件与执行宿主。
      const relatedTemplates = [];
      for (const item of candidates) {
        if (relatedTemplates.some(match => match.key === item.key)) continue;
        const { usable, id, key, name, intendedRole, mode, revision } = await presentTemplate(item);
        if (usable) relatedTemplates.push({ id, key, name, intendedRole, mode, revision });
        if (relatedTemplates.length === 3) break;
      }
      return { relatedTemplates };
    },
    async listTemplates() {
      return { templates: await Promise.all(reuse.listTemplates().map(presentTemplate)),
        seed: store.project?.managed ? { ...seed, mode: 'materials', sourceIds: [], name: '项目资料与验收', key: 'project-materials',
          description: '使用已评审的项目资料创建 Issue，在外部 Agent 中推进并记录成果。' } : seed };
    },
    async getTemplate(id) {
      return { template: await presentTemplate(reuse.getTemplate(id)),
        instances: reuse.listInstances().filter(item => item.templateId === id).map(({ id, taskId, archived }) => ({ id, taskId, archived: Boolean(archived) })) };
    },
    async createTemplate(payload, baseId) {
      object(payload, ['requestId', 'key', 'name', 'description', 'intendedRole', 'sourceIds', 'capabilityVersionIds', 'taskDefaults', 'mode', ...(baseId ? ['version'] : [])]);
      if (baseId) version(payload);
      const requestId = request(payload);
      const key = text(payload, 'key', 80);
      if (!/^[a-z][a-z0-9-]{0,79}$/.test(key)) throw badRequest('key 必须以小写字母开头，只包含小写字母、数字和连字符。');
      const mode = payload.mode === undefined ? 'execution' : payload.mode;
      if (!['execution', 'materials'].includes(mode)) throw badRequest('请选择纯资料或执行模板。');
      if (mode === 'materials' && (!Array.isArray(payload.capabilityVersionIds) || payload.capabilityVersionIds.length))
        throw badRequest('纯资料模板的能力列表必须为空。');
      const values = {
        key, name: text(payload, 'name', 200), description: text(payload, 'description', 5000, true),
        intendedRole: text(payload, 'intendedRole', 200), sourceIds: ids(payload, 'sourceIds', 30),
        capabilityVersionIds: mode === 'materials' ? [] : ids(payload, 'capabilityVersionIds', 2),
        ...(mode === 'materials' ? { mode } : {}),
      };
      object(payload.taskDefaults, ['title', 'goal', 'acceptance']);
      values.taskDefaults = { title: text(payload.taskDefaults, 'title', 200), goal: text(payload.taskDefaults, 'goal', 10000), acceptance: text(payload.taskDefaults, 'acceptance', 10000) };
      const base = baseId ? { id: baseId, version: payload.version } : undefined;
      const fingerprint = reuseDigest({ operation: 'create', values, base });
      const prior = reuse.findRequest(requestId, fingerprint);
      if (prior) return { template: await presentTemplate(reuse.getTemplate(prior.templateId)), reused: true };
      requireManagers(mode);
      const sources = await contextSources.list();
      if (values.sourceIds.some(id => !sources.some(source => source.id === id))) throw badRequest('模板只能引用已登记知识来源。');
      for (const id of values.capabilityVersionIds) store.evaluation.getVersion(id);
      const result = reuse.createTemplate(values, requestId, fingerprint, base);
      return { ...result, template: await presentTemplate(result.template) };
    },
    async transitionTemplate(id, payload) {
      object(payload, ['requestId', 'version', 'action', 'reason']);
      request(payload); version(payload);
      if (!['ready', 'retire', 'delete'].includes(payload.action)) throw badRequest('请选择冻结、停用或删除草稿。');
      const clean = { ...payload, reason: text(payload, 'reason', 5000) };
      const fingerprint = reuseDigest({ operation: 'transition', id, ...clean, requestId: undefined });
      const prior = reuse.findRequest(clean.requestId, fingerprint);
      if (prior?.removed) return { ...prior, reused: true };
      if (prior) return { template: await presentTemplate(reuse.getTemplate(prior.templateId)), reused: true };
      const template = reuse.getTemplate(id);
      reuse.assertVersion(template, clean.version);
      const values = {};
      if (clean.action === 'ready') {
        requireManagers(template.mode);
        values.knowledgeBindings = await knowledgeManager.assertReusable(template.sourceIds);
        values.capabilityBindings = template.mode === 'materials' ? [] : await evaluationManager.assertReusable(template.capabilityVersionIds);
        if (template.mode !== 'materials') assertRoles(values.capabilityBindings);
        await knowledgeManager.assertPinned(values.knowledgeBindings);
      }
      const result = reuse.atomic(() => {
        if (clean.action === 'ready') {
          assertCapabilityState(values.capabilityBindings);
          knowledgeManager.assertPinnedState(values.knowledgeBindings);
        }
        return reuse.transition(id, clean, values, fingerprint);
      });
      return result.removed ? result : { ...result, template: await presentTemplate(result.template) };
    },
    async instantiate(id, payload) {
      object(payload, ['requestId', 'version', 'builderName', 'builderRole', 'title', 'goal', 'acceptance']);
      request(payload); version(payload);
      const clean = {
        ...payload, builderName: text(payload, 'builderName', 200), builderRole: text(payload, 'builderRole', 200),
        title: text(payload, 'title', 200), goal: text(payload, 'goal', 10000), acceptance: text(payload, 'acceptance', 10000),
      };
      const fingerprint = reuseDigest({ operation: 'instantiate', templateId: id, ...clean, requestId: undefined });
      const prior = reuse.findRequest(clean.requestId, fingerprint);
      if (prior) return instanceResult(reuse.getInstance(prior.instanceId), true);
      const template = reuse.getTemplate(id);
      reuse.assertVersion(template, clean.version);
      if (template.state !== 'ready') throw new AppError(409, 'template_not_ready', '此模板尚未可用或已经停用，不能创建实例。');
      await checkBindings(template);
      const sources = await contextSources.snapshot(template.sourceIds);
      if (template.knowledgeBindings.some(binding => !sources.some(source => source.id === binding.sourceId
        && source.path === binding.path && source.sha256 === binding.sha256)))
        throw new AppError(409, 'template_source_changed', '实例创建前资料发生变化，尚未创建任务。');
      await checkBindings(template);
      return reuse.atomic(() => {
        const retry = reuse.findRequest(clean.requestId, fingerprint);
        if (retry) return instanceResult(reuse.getInstance(retry.instanceId), true);
        const latest = reuse.getTemplate(id);
        reuse.assertVersion(latest, clean.version);
        if (latest.state !== 'ready' || latest.digest !== template.digest) throw new AppError(409, 'template_not_ready', '模板已经变化，尚未创建任务。');
        assertCapabilityState(template.capabilityBindings);
        knowledgeManager.assertPinnedState(template.knowledgeBindings);
        const task = store.createTask({
          projectId: store.project.id, title: clean.title, goal: clean.goal, acceptance: clean.acceptance,
          owner: clean.builderName, source: `项目模板 ${template.name} · v${template.revision} · ${template.id}`,
        }, { workOnly: template.mode === 'materials' });
        const result = store.createBundle(task.id, { version: task.version, sourceIds: template.sourceIds }, sources);
        const instance = reuse.addInstance(template, clean, result.task, result.bundle, fingerprint);
        return { instance, task: result.task, bundle: result.bundle, reused: false };
      });
    },
    async assertTaskRunnable(taskId, { bundle = null, role = null } = {}) {
      const instance = reuse.instanceForTask(taskId);
      if (instance) await checkInstance(instance, bundle, role);
    },
    assertTaskPinnedState(taskId, { bundle = null } = {}) {
      const instance = reuse.instanceForTask(taskId);
      if (!instance) return;
      assertCapabilityState(instance.capabilityBindings);
      knowledgeManager.assertPinnedState(instance.knowledgeBindings);
      if (bundle && instance.knowledgeBindings.some(binding => !bundle.sources.some(source =>
        source.id === binding.sourceId && source.path === binding.path && source.sha256 === binding.sha256)))
        throw new AppError(409, 'template_bundle_mismatch', '执行上下文缺少模板绑定的精确知识版本。');
    },
    updateOnboarding(id, payload) {
      const editing = payload?.action === 'edit';
      object(payload, ['requestId', 'version', 'action', 'reason', ...(editing ? ['builderName', 'builderRole'] : [])]);
      request(payload); version(payload);
      if (!['edit', 'archive', 'restore'].includes(payload.action)) throw badRequest('请选择修订、归档或恢复上手记录。');
      const changes = { action: payload.action, version: payload.version, reason: text(payload, 'reason'),
        ...(editing ? { builderName: text(payload, 'builderName', 200), builderRole: text(payload, 'builderRole', 200) } : {}) };
      return reuse.updateInstance(id, { ...changes, requestId: payload.requestId }, reuseDigest({ operation: 'onboarding', id, changes }));
    },
    async getOnboarding(id) {
      const instance = { version: 1, archived: false, ...reuse.getInstance(id) };
      const task = store.getTask(instance.taskId);
      const bundle = store.getBundle(task.id, instance.bundleId);
      const blockers = [];
      try { await checkInstance(instance, bundle); } catch (error) { blockers.push(reason(error)); }
      if (bundle.stale) blockers.push({ code: 'onboarding_scope_changed', message: '任务范围已变化，请重新核对原资料快照和证据。' });
      const work = summarizeWork(task);
      const artifacts = work.records.filter(record => record.kind === 'artifact' && record.reference);
      const progress = [
        step('goal', '明确目标与验收', task.goal.trim() && task.acceptance.trim() ? 'done' : 'pending', [task.id], '模板已创建独立任务；继续由主责人完善问题与验收。', '打开任务，核实目标与验收条件。', task.id),
        step('context', '核实冻结知识', blockers.length ? 'blocked' : 'done', [bundle.id], '评审绑定到精确知识指纹；资料或能力变化会阻止新的执行。', '在复用中心核实来源和能力版本，再重建必要记录。', task.id),
        ...(instance.capabilityBindings.length ? executionSteps(instance, task, bundle) : [
          step('artifact', '登记本次成果', artifacts.length ? 'done' : 'pending', artifacts.map(record => record.id),
            '只统计当前范围内有引用的有效成果记录，验收与采用需另行核实。', '打开 Issue 查看工作记录。', task.id),
        ]),
      ];
      if (blockers.length) {
        for (const item of progress) {
          if (['goal', 'context', 'adoption'].includes(item.key)) continue;
          item.status = 'blocked';
          item.description += ' 当前复用条件已失效；已关联记录仅保留为历史事实。';
        }
      }
      return { instance, task, progress, blockers, limitations: publicLimitations,
        work: { group: work.group, latest: work.latest, next: work.next, blockers: work.blockers } };
    },
    async listOnboarding(includeArchived = false) {
      return { instances: await Promise.all(reuse.listInstances().filter(item => includeArchived || !item.archived)
        .map(instance => this.getOnboarding(instance.id))) };
    },
  };
}
