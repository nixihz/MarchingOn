import { access, readFile, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';
import { setupDigest } from './project-setup-store.mjs';
import { authorizeProjectSetupCommit } from './project-setup-commit.mjs';
import { describeRegisteredProject, listRegisteredProjects, resolveRegisteredEngineeringTools } from './project-registry.mjs';
import { inspectEngineeringTarget } from './engineering-targets.mjs';
import { normalizedActivateProjectSetupInputSchema } from '../contracts/workbench.ts';
import { parseContractInput } from './contract-validation.mjs';
import { workflowMethods } from './evaluation-catalog.mjs';

const roles = [
  { role: 'analyst', name: '任务分析', capabilityId: 'task-analysis' },
  { role: 'reviewer', name: '独立方案检查', capabilityId: 'plan-review' },
];
const hash = data => createHash('sha256').update(data).digest('hex');
function object(payload, fields) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || Object.keys(payload).some(key => !fields.includes(key))) throw badRequest('请求包含不支持的项目接入字段。');
}
function text(value, label, limit = 500) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0'))
    throw badRequest(`${label} 必须是有效的文字。`);
  return value.trim();
}
function requestId(value) {
  const result = text(value, 'requestId', 200);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(result)) throw badRequest('requestId 格式无效。');
  return result;
}
const item = (id, label, status, message) => ({ id, label, status, message });

export function createProjectSetupManager({ store, adapter,
  registry = { list: listRegisteredProjects, describe: describeRegisteredProject, tools: resolveRegisteredEngineeringTools },
  methods = workflowMethods(),
  activity = () => [], projectChecks = () => null,
  inspectTarget = inspectEngineeringTarget,
} = {}) {
  const records = store.projectSetups;
  async function inspect(id, proposedChecks = null) {
    const base = records.get(id);
    const inheritedChecks = proposedChecks ?? (base?.activeRevisionId ? records.revision(base.activeRevisionId).config.engineering.projectChecks ?? [] : []);
    const descriptor = registry.describe(id);
    const checks = [];
    let rootRealPath = null;
    try {
      rootRealPath = await realpath(descriptor.rootPath);
      if (!(await stat(rootRealPath)).isDirectory()) throw new Error();
      await access(rootRealPath, constants.R_OK);
      checks.push(item('repository', '业务代码目录', 'ready', '已登记目录可读取；未运行代码或修改工作区。'));
    } catch {
      checks.push(item('repository', '业务代码目录', 'blocked', '当前服务无法读取已登记目录，请维护者核对部署目录、挂载及读取权限。'));
    }
    let runtime = null;
    try {
      const profile = await adapter.profile();
      const { available, message, ...identity } = profile;
      runtime = identity;
      checks.push(item('runtime', '分析宿主与模型', available && identity.model ? 'ready' : 'blocked',
        !identity.model ? '尚未固定分析模型，请维护者在平台选择模型后重新检查。'
          : message || (available ? '当前分析宿主与固定模型可用。' : '当前分析宿主或模型不可用。')));
    } catch {
      checks.push(item('runtime', '分析宿主与模型', 'blocked', '无法核实当前宿主和模型配置，请维护者检查本机分析入口。'));
    }
    const agents = roles.map(role => {
      const skillVersion = runtime?.roles?.find(entry => entry.id === role.role)?.skillVersion ?? null;
      checks.push(item(`agent:${role.role}`, role.name, skillVersion ? 'ready' : 'blocked',
        skillVersion ? '已读取角色方法的当前指纹。' : '缺少角色方法指纹，不能启用项目。'));
      return { ...role, hostId: runtime?.host?.id ?? null, model: runtime?.model ?? null, skillVersion };
    });
    const skills = agents.map(role => ({ id: role.capabilityId, name: role.name, version: role.skillVersion, mode: 'analysis-only' }));
    for (const method of methods) {
      try {
        const content = await readFile(method.path);
        skills.push({ id: method.id, name: method.name, version: `${method.id}@sha256:${hash(content)}`, mode: 'manual-only' });
        checks.push(item(`skill:${method.id}`, method.name, 'registered', '方法已登记；由现有研发、交付或反馈模块组织操作，不授予 Agent 自动执行权限。'));
      } catch {
        skills.push({ id: method.id, name: method.name, version: null, mode: 'manual-only' });
        checks.push(item(`skill:${method.id}`, method.name, 'blocked', '已登记工作方法不可读取，请维护者修复后启用。'));
      }
    }
    const tools = [];
    for (const tool of registry.tools(id)) {
      let identity = null;
      try {
        const path = await realpath(tool.executable);
        const info = await stat(path);
        if (!info.isFile()) throw new Error();
        await access(path, constants.X_OK);
        identity = { realPath: path, size: info.size, modifiedAt: info.mtimeMs };
        checks.push(item(`tool:${tool.id}`, tool.id, 'ready', '已登记可执行文件存在；本次只读检查没有启动业务脚本。'));
      } catch {
        checks.push(item(`tool:${tool.id}`, tool.id, 'blocked', '已登记工程工具不可执行，请维护者核对平台工具链。'));
      }
      tools.push({ ...tool, identity });
    }
    try {
      const observed = await inspectTarget({ id: descriptor.engineering.targetId, rootPath: descriptor.rootPath,
        expectedBranch: descriptor.engineering.expectedBranch, baseHead: descriptor.engineering.baseHead });
      checks.push({ ...item('engineering-target', '工程代码现场', 'ready',
        '已核实登记目录是仓库根目录、当前分支一致且包含登记基线；没有执行工程动作。'), observed });
    } catch (error) {
      checks.push({ ...item('engineering-target', '工程代码现场', 'blocked',
        error instanceof AppError ? error.message : '无法核实当前工程现场，请维护者检查目录、分支和基线。'),
      code: error instanceof AppError ? error.code : 'target_unavailable' });
    }
    checks.push(item('context', '上下文读取范围', 'ready', '自动装配使用项目登记的代码、规范、测试和发布资料范围。'));
    checks.push(item('release', '发布与交付入口', 'registered', '仅继承 Conduit 演练和 Shipyard 历史读取目标；仍需原模块预检、审批和权限。'));
    checks.push(item('feedback', '线上反馈入口', 'registered', '仅继承已登记观测目标；本次未查询远端日志，也未验证生产访问权限。'));
    const config = {
      project: { id: descriptor.id, name: descriptor.name, rootPath: descriptor.rootPath,
        rootRealPath, repository: descriptor.repository },
      registry: { version: descriptor.registryVersion, fingerprint: descriptor.fingerprint },
      context: descriptor.context, runtime, agents, skills,
      engineering: { ...descriptor.engineering, tools, ...(inheritedChecks.length ? { projectChecks: inheritedChecks } : {}) },
      release: descriptor.release, feedback: descriptor.observation,
    };
    if (inheritedChecks.length) {
      try {
        if (!projectChecks()) throw new AppError(409, 'project_checks_unavailable', '项目检查执行模块不可用。');
        await projectChecks().validateRefs(inheritedChecks);
        checks.push(item('project-checks', '继承项目检查', 'ready', `已核对 ${inheritedChecks.length} 项固定检查与双向证明。`));
      } catch (error) { checks.push(item('project-checks', '继承项目检查', 'blocked', error instanceof AppError ? error.message : '固定项目检查证据无法核对。')); }
    }
    const provenance = [
      ...descriptor.provenance.map(entry => ({ ...entry, field: ['id', 'name', 'rootPath', 'repository'].includes(entry.field)
        ? `project.${entry.field}` : entry.field.replace(/^observation\./, 'feedback.') })),
      { field: 'runtime.host', source: runtime?.sources?.executable ?? 'host-runtime', reference: 'codex:profile',
        description: '本机已配置分析宿主的有效版本与执行文件指纹；任务不能替换。' },
      { field: 'runtime.model', source: runtime?.sources?.model ?? 'host-runtime', reference: 'codex:model',
        description: '由平台继承已有模型选择；接入时固定，变化后重新核对。' },
      { field: 'runtime.providerFingerprint', source: runtime?.sources?.provider ?? 'host-runtime', reference: 'codex:provider-fingerprint',
        description: '只记录已有提供方路由的指纹与来源；不显示地址或凭据。' },
      { field: 'agents', source: 'platform-default', reference: 'codex:roles',
        description: '项目继承任务分析与独立方案检查两个角色。' },
      { field: 'skills', source: 'platform-default', reference: 'marchingon:methods',
        description: '分析角色方法和闭环工作方法分别记录指纹与执行方式。' },
      ...tools.map(tool => ({ field: `engineering.tools.${tool.id}`, source: tool.source,
        reference: tool.executable, description: '实际解析的工程工具入口；不接受任务覆盖。' })),
    ];
    return { config, configDigest: setupDigest(config), provenance, checks,
      ready: !checks.some(check => check.status === 'blocked'),
      status: checks.some(check => check.status === 'blocked') ? 'blocked' : 'ready', checkedAt: new Date().toISOString() };
  }
  async function check(id) {
    try { return await inspect(id); }
    catch (error) {
      if (!records.get(id)) throw error;
      return { config: null, configDigest: null, provenance: [], checks: [
        item('registration', '项目登记', 'blocked', '当前服务不再提供此项目登记，历史配置保留。'),
      ], ready: false, status: 'blocked', checkedAt: new Date().toISOString() };
    }
  }
  function bound(taskId) {
    const task = store.getTask(taskId);
    if (!task.projectBinding) return null;
    const revision = records.revision(task.projectBinding.revisionId);
    if (revision.setupId !== task.projectBinding.setupId || revision.number !== task.projectBinding.revision
      || revision.configDigest !== task.projectBinding.configDigest)
      throw new AppError(409, 'setup_binding_invalid', '任务的项目接入引用不一致，请维护者核对记录。');
    return { task, revision, setup: records.get(revision.setupId) };
  }
  function activityReasons(taskId) {
    return [...store.projectConfigActivity(taskId), ...activity(taskId)];
  }
  function adoption(binding, current) {
    const empty = { available: false, revisionId: null, revision: null, configDigest: null };
    if (!binding) return { ...empty, blockedReasons: ['此任务没有项目接入绑定，不能通过更新配置迁入项目。'] };
    const setup = records.get(binding.revision.setupId);
    const candidate = setup?.activeRevisionId && setup.activeRevisionId !== binding.revision.id
      ? records.revision(setup.activeRevisionId) : null;
    const blockedReasons = [];
    if (!candidate) blockedReasons.push('没有可采用的已启用新版本。');
    if (setup?.status !== 'active') blockedReasons.push('项目接入已停用。');
    if (candidate && candidate.number <= binding.revision.number) blockedReasons.push('候选版本不是当前绑定之后的新版本。');
    if (!current.ready) blockedReasons.push('项目当前检查未通过。');
    if (candidate && current.configDigest !== candidate.configDigest)
      blockedReasons.push('当前配置与已启用的新版本不同，请维护者先检查并启用当前配置。');
    if (binding.task.status === 'archived') blockedReasons.push('归档任务不能更新项目配置。');
    blockedReasons.push(...activityReasons(binding.task.id));
    return { available: Boolean(candidate) && !blockedReasons.length,
      revisionId: candidate?.id ?? null, revision: candidate?.number ?? null,
      configDigest: candidate?.configDigest ?? null, blockedReasons };
  }
  async function get(id) {
    const saved = records.get(id);
    const current = await check(id);
    const revision = saved?.activeRevisionId ? records.revision(saved.activeRevisionId) : null;
    return { id, name: current.config?.project.name ?? revision?.config.project.name ?? id,
      status: saved?.status ?? 'unconfigured', revision, check: current, disabledReason: saved?.disabledReason ?? null };
  }
  async function assertTaskCurrent(taskId, { kind, role, targetId, actionId } = {}) {
    const binding = bound(taskId);
    if (!binding) return null;
    if (binding.setup?.status !== 'active')
      throw new AppError(409, 'project_setup_disabled', '此任务继承的项目接入已停用；历史结果保留，请维护者核对后再启动。');
    const current = await check(binding.revision.setupId);
    const latest = bound(taskId);
    if (latest.setup?.status !== 'active')
      throw new AppError(409, 'project_setup_disabled', '核对期间项目接入已停用，本次操作未继续。');
    if (latest.setup?.activeRevisionId && records.revision(latest.setup.activeRevisionId).configDigest !== binding.revision.configDigest)
      throw new AppError(409, 'project_config_drift', '核对期间生效配置已变化，旧任务保留原版本。');
    if (latest.revision.id !== binding.revision.id)
      throw new AppError(409, 'setup_binding_changed', '核对期间任务继承配置已更新，请重新发起本次操作。');
    if (!current.ready) throw new AppError(409, 'project_setup_unavailable',
      current.checks.filter(entry => entry.status === 'blocked').map(entry => entry.message).join(' '));
    if (current.configDigest !== binding.revision.configDigest)
      throw new AppError(409, 'project_config_drift', '当前项目配置与任务继承版本不同，请维护者核对生效配置；旧任务不会静默换用新配置。');
    const config = binding.revision.config;
    if (kind === 'analysis' && role && !config.agents.some(agent => agent.role === role))
      throw new AppError(409, 'project_role_mismatch', '此任务没有继承这个分析角色。');
    if (kind === 'context' && targetId && targetId !== config.context.targetId)
      throw new AppError(409, 'project_target_mismatch', '上下文目标不属于此任务继承的项目。');
    if (kind === 'engineering' && ((targetId && targetId !== config.engineering.targetId)
      || (actionId && !config.engineering.actions.some(action => action.id === actionId))))
      throw new AppError(409, 'project_target_mismatch', '工程目标或动作不属于此任务继承的项目。');
    if (kind === 'release' && targetId && ![config.release.local?.targetId,
      config.release.local?.providerTargetId, ...config.release.shipyard.map(target => target.id)].includes(targetId))
      throw new AppError(409, 'project_target_mismatch', '发布目标不属于此任务继承的项目。');
    if (kind === 'feedback' && targetId && !config.feedback.kubernetes.some(target => target.id === targetId))
      throw new AppError(409, 'project_target_mismatch', '线上观测目标不属于此任务继承的项目。');
    return config;
  }
  return {
    async list() {
      const ids = new Set([...registry.list().map(project => project.id), ...records.list().map(setup => setup.id)]);
      return { setups: await Promise.all([...ids].map(get)) };
    },
    async get(id) { return { setup: await get(id) }; },
    async check(id, payload = {}) { object(payload, []); return { setup: await get(id) }; },
    async activate(id, payload) {
      payload = parseContractInput(normalizedActivateProjectSetupInputSchema, payload);
      const key = payload.requestId;
      const expectedConfigDigest = payload.expectedConfigDigest;
      const maintainer = { ...payload.maintainer, declaration: 'local-operator' };
      const expectedState = records.state(id);
      const expectedActiveRevisionId = payload.expectedActiveRevisionId === undefined ? expectedState.activeRevisionId : payload.expectedActiveRevisionId;
      const checkAdoption = payload.checkAdoption ?? null;
      const fingerprint = setupDigest({ action: 'activate', id, expectedConfigDigest, maintainer, ...(payload.expectedActiveRevisionId !== undefined ? { expectedActiveRevisionId } : {}), checkAdoption });
      const prior = records.findRequest(key, fingerprint);
      if (prior) return { setup: await get(id), revision: records.revision(prior.revisionId), reused: true };
      let review = null; let proposed = null;
      if (checkAdoption) {
        if (!projectChecks()) throw new AppError(409, 'project_checks_unavailable', '项目检查模块不可用。');
        review = await projectChecks().adoption(id, checkAdoption.candidateId);
        if (review.proofId !== checkAdoption.proofId || review.baseRevisionId !== expectedActiveRevisionId)
          throw new AppError(409, 'check_review_changed', '证明或生效配置已变化，请重新审阅。');
        if (review.missingReplacements.length) throw new AppError(409, 'check_replacement_required', '部分已启用检查缺少新实现的双向证明，请先补齐整组续证。');
        proposed = review.checkRefs;
      }
      const current = proposed ? await inspect(id, proposed) : await check(id);
      if (!current.ready) throw new AppError(409, 'project_setup_unavailable', '项目存在未通过的必要检查，请维护者修复后再启用。');
      if (current.configDigest !== expectedConfigDigest)
        throw new AppError(409, 'project_config_drift', '配置在查看后发生变化，请刷新生效配置后再启用。');
      const values = { config: current.config, configDigest: current.configDigest,
        provenance: current.provenance, maintainer, checks: current.checks,
        ...(review ? { checkAdoption: { candidateId: review.candidateId, proofId: review.proofId, proofDigest: review.checkRef.proofDigest, adoptions: review.adoptions, replacements: review.replacements } } : {}) };
      const options = { expectedState, expectedActiveRevisionId, review };
      const commit = authorizeProjectSetupCommit({ id, values, requestId: key, fingerprint, ...options });
      const result = records.activate(id, values, key, fingerprint, { ...options, commit });
      return { setup: await get(id), revision: records.revision(result.revisionId), reused: result.reused };
    },
    async checkAdoption(id, candidateId) {
      const review = await projectChecks().adoption(id, candidateId);
      const current = await inspect(id, review.checkRefs);
      projectChecks().assertAdoption(review);
      if ((records.get(id)?.activeRevisionId ?? null) !== review.baseRevisionId) throw new AppError(409, 'setup_version_conflict', '核对期间生效配置已变化。');
      return { ...review, config: current.config, configDigest: current.configDigest, checks: current.checks, ready: current.ready && !review.missingReplacements.length };
    },
    async disable(id, payload) {
      object(payload, ['requestId', 'expectedRevisionId', 'reason']);
      const values = { expectedRevisionId: text(payload.expectedRevisionId, 'expectedRevisionId', 200), reason: text(payload.reason, '停用原因', 2000) };
      const key = requestId(payload.requestId);
      const result = records.disable(id, values, key, setupDigest({ action: 'disable', id, ...values }), records.state(id));
      return { setup: await get(id), reused: result.reused };
    },
    async createTask(payload, saveTask = store.createTask) {
      object(payload, ['projectId', 'setupId', 'title', 'goal', 'acceptance', 'owner', 'source', 'requestId']);
      const { setupId, ...fields } = payload;
      const requestedSetupId = setupId === undefined ? undefined : text(setupId, 'setupId', 200);
      const prior = store.findCreatedTask(fields, requestedSetupId);
      if (prior) return prior;
      const active = records.list().filter(setup => setup.status === 'active');
      if (setupId === undefined && active.length > 1)
        throw new AppError(409, 'project_setup_required', '已有多个启用项目，请为新任务选择业务项目。');
      const selected = requestedSetupId ?? active[0]?.id;
      if (!selected) {
        if (records.list().length) throw new AppError(409, 'project_setup_inactive', '已接入项目当前全部停用，请维护者核对后再创建任务。');
        return saveTask(fields);
      }
      const setup = records.get(selected);
      if (!setup || setup.status !== 'active') throw new AppError(409, 'project_setup_inactive', '所选项目尚未启用接入。');
      const expectedState = records.state(selected);
      const revision = records.revision(setup.activeRevisionId);
      const current = await check(selected);
      if (!current.ready || current.configDigest !== revision.configDigest)
        throw new AppError(409, 'project_config_drift', '当前配置与已启用版本不同，请维护者核对项目接入后再创建任务。');
      return saveTask(fields, { projectBinding: {
        setupId: selected, revisionId: revision.id, revision: revision.number, configDigest: revision.configDigest,
      }, expectedState, requestedSetupId });
    },
    async adopt(taskId, payload) {
      object(payload, ['version', 'revisionId', 'reason', 'requestId']);
      if (!Number.isSafeInteger(payload.version) || payload.version < 1)
        throw badRequest('version 必须是有效的任务修订号。');
      const input = { version: payload.version, revisionId: text(payload.revisionId, 'revisionId', 200),
        reason: text(payload.reason, '更新原因', 2000), requestId: requestId(payload.requestId) };
      const fingerprint = setupDigest({ action: 'adopt-task-config', taskId, ...input });
      const prior = records.findRequest(input.requestId, fingerprint);
      if (prior) return { task: store.getTask(taskId), config: await this.effective(taskId), reused: true };
      const binding = bound(taskId);
      if (!binding) throw new AppError(409, 'setup_binding_required', '此任务没有项目接入绑定，不能采用项目配置。');
      if (binding.task.version !== input.version)
        throw new AppError(409, 'version_conflict', '任务已被更新，请刷新后再更新配置。');
      const expectedState = records.state(binding.revision.setupId);
      const current = await check(binding.revision.setupId);
      const preparation = { expectedState, current, blockedReasons: activity(taskId) };
      const commit = authorizeProjectSetupCommit({ action: 'adopt-task-config', taskId, input,
        previousBinding: binding.task.projectBinding, ...preparation, fingerprint });
      const result = store.adoptProjectBinding(taskId, input, binding.task.projectBinding, { ...preparation, commit });
      return { task: store.getTask(taskId), config: await this.effective(taskId), reused: result.reused };
    },
    assertTaskCurrent,
    async contextTarget(taskId, targetId) {
      const config = await assertTaskCurrent(taskId, { kind: 'context', targetId });
      return config?.context.targetId ?? targetId;
    },
    async engineeringTarget(taskId, targetId) {
      const config = await assertTaskCurrent(taskId, { kind: 'engineering', targetId });
      return config?.engineering.targetId ?? text(targetId, 'targetId', 200);
    },
    async effective(taskId) {
      const binding = bound(taskId);
      if (!binding) return { taskId, mode: 'legacy', status: 'legacy', projectBinding: null,
        config: null, provenance: [], checks: [], maintainer: null, issues: [
          store.reuse.instanceForTask(taskId) ? '此任务继续使用原模板的知识与能力版本，未自动改写为项目接入。'
            : '此任务未绑定项目接入，继续使用原登记入口；历史配置未被回填。',
        ], updateAvailable: false, adoption: adoption(null, null) };
      const current = await check(binding.revision.setupId);
      const latest = bound(taskId);
      if (latest.revision.id !== binding.revision.id) return this.effective(taskId);
      const disabled = records.get(binding.revision.setupId)?.status !== 'active';
      const drifted = !current.ready || current.configDigest !== binding.revision.configDigest;
      const issues = [];
      if (disabled) issues.push('项目接入已停用，历史记录仍可查看。');
      if (current.configDigest !== binding.revision.configDigest) {
        issues.push('当前配置与任务继承版本不同；任务保留原版本，不自动覆盖。');
        const before = binding.revision.config; const after = current.config;
        if (after && before.runtime?.model !== after.runtime?.model)
          issues.push(`分析模型已由 ${before.runtime?.model ?? '未设置'} 改为 ${after.runtime?.model ?? '未设置'}。`);
        if (after && before.runtime?.fingerprint !== after.runtime?.fingerprint)
          issues.push('分析宿主、方法或提供方的运行指纹已变化。');
        if (after && setupDigest(before.skills) !== setupDigest(after.skills)) issues.push('项目方法的内容指纹已变化。');
        if (after && setupDigest(before.engineering.tools) !== setupDigest(after.engineering.tools)) issues.push('工程工具的实际入口或文件身份已变化。');
        if (after && before.registry.fingerprint !== after.registry.fingerprint) issues.push('项目登记的范围或连接已变化。');
      }
      issues.push(...current.checks.filter(entry => entry.status === 'blocked').map(entry => entry.message));
      return { taskId, mode: 'project', status: disabled ? 'disabled' : drifted ? 'drifted' : 'active',
        projectBinding: binding.task.projectBinding, config: binding.revision.config, provenance: binding.revision.provenance,
        checks: current.checks, maintainer: binding.revision.maintainer, issues,
        updateAvailable: records.get(binding.revision.setupId)?.activeRevisionId !== binding.revision.id,
        adoption: adoption(latest, current) };
    },
  };
}
