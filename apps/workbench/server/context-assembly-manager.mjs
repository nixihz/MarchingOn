import { AppError, badRequest } from './errors.mjs';
import { assemblyDigest, contextQuery, contextQueryDigest } from './context-assembly-store.mjs';

const issue = error => ({ code: error instanceof AppError ? error.code : 'assembly_unavailable',
  message: error instanceof AppError ? error.message : '目前无法核实装配来源，请刷新后重试。' });
function input(payload, fields) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => !fields.includes(key)))
    throw badRequest('装配请求只接受任务修订、登记目标和请求标识。');
  if (!Number.isSafeInteger(payload.version) || payload.version < 1) throw badRequest('version 必须是有效的任务修订号。');
  if (typeof payload.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(payload.requestId))
    throw badRequest('requestId 必须是 8–128 位的唯一请求标识。');
}
function assertVersion(task, version) {
  if (task.version !== version) throw new AppError(409, 'version_conflict', '任务已更新，请刷新后再装配。');
  if (task.status === 'archived') throw new AppError(409, 'task_archived', '请先恢复归档任务，再装配上下文。');
}
function unboundReadiness(targets, canImport, materialsOnly) {
  if (materialsOnly) return targets.some(target => target.available)
    ? { kind: 'select', code: 'context_target_required', message: '请从当前项目的只读资料中选择与任务匹配的版本。' }
    : { kind: 'blocked', code: 'context_targets_unavailable', message: '当前项目还没有可用的只读资料。请在「项目接入」添加资料，或请负责人从来源项目关联。' };
  const next = canImport ? '没有匹配项目时，可在「项目接入」添加只读资料。' : '找不到时请联系维护者，不要选用其他项目。';
  if (targets.some(target => target.available)) return { kind: 'select', code: 'context_target_required',
    message: `此任务未绑定项目配置。请选择与任务匹配的登记目标。${next}` };
  return { kind: 'blocked', code: 'context_targets_unavailable', message:
    `此任务未绑定项目配置，${targets.length ? '当前实例没有可读取的上下文目标。' : '当前实例尚未登记上下文目标。'}${next}` };
}
function warningsFor(record) {
  const summaries = [];
  for (const [kind, value] of Object.entries(record.coverage || {}))
    summaries.push(`装配覆盖 ${kind}：${JSON.stringify(value).slice(0, 1000)}`);
  for (const gap of (Array.isArray(record.gaps) ? record.gaps : []).slice(0, 20))
    summaries.push(`装配缺口：${typeof gap === 'string' ? gap.slice(0, 1000) : JSON.stringify(gap).slice(0, 1000)}`);
  return [...(record.warnings || []), ...summaries,
    '资料与关系来自有界静态检索；候选相关性、规范有效性及遗漏仍需核实。找到测试和发布入口不表示已执行测试、获得发布授权或完成上线。'];
}

export function createContextAssemblyManager({ store, retrieval, contextSources, reuseManager = null, projectSetupManager = null }) {
  const records = store.contextAssembly;
  async function setupTarget(task, targetId) {
    if (projectSetupManager) return projectSetupManager.contextTarget(task.id, targetId);
    if (task.projectBinding) throw new AppError(503, 'project_setup_unavailable', '无法核对任务继承的项目配置，请联系维护者。');
    return targetId;
  }
  function assertQuery(record) {
    const task = store.getTask(record.taskId);
    if (task.scopeVersion !== record.scopeVersion || contextQueryDigest(task) !== record.taskQueryDigest)
      throw new AppError(409, 'assembly_task_changed', '需求标题、目标、验收或补充上下文已变化，请重新装配。');
    return task;
  }
  async function present(record) {
    const staleReasons = [];
    try {
      if (projectSetupManager) await projectSetupManager.assertTaskCurrent(record.taskId, { kind: 'context', targetId: record.targetId });
      assertQuery(record);
      await retrieval.assertFresh(record, { checkIndex: !record.bundleId });
      assertQuery(record);
      if (projectSetupManager) await projectSetupManager.assertTaskCurrent(record.taskId, { kind: 'context', targetId: record.targetId });
    } catch (error) { staleReasons.push(issue(error)); }
    return { ...record, stale: staleReasons.length > 0, staleReasons,
      coverageFreshness: record.bundleId ? 'frozen-at-application' : 'rechecked',
      canApply: !record.bundleId && !staleReasons.length && record.sources.length > 0 };
  }
  async function existingApplication(taskId, prior) {
    const assembly = records.get(taskId, prior.assemblyId);
    return { task: store.getTask(taskId), bundle: await manager.presentBundle(store.getBundle(taskId, prior.bundleId)),
      assembly: await present(assembly), reused: true };
  }
  const manager = {
    supportsImports: retrieval.supportsImports === true,
    async targets() { return { targets: await retrieval.listTargets() }; },
    async options(taskId) {
      const task = store.getTask(taskId);
      const options = { taskId, taskVersion: task.version };
      if (!task.projectBinding) {
        const targets = await retrieval.listTargets();
        return { ...options, targets, readiness: unboundReadiness(targets, manager.supportsImports, store.project.managed) };
      }
      try {
        const target = await retrieval.describeTarget(await setupTarget(task));
        const readiness = target.available ? { kind: 'inherited', targetId: target.id }
          : { kind: 'blocked', code: 'context_target_unavailable', message: target.error };
        return { ...options, targets: [target], readiness };
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return { ...options, targets: [], readiness: { kind: 'blocked', ...issue(error) } };
      }
    },
    async list(taskId) {
      store.getTask(taskId);
      return { assemblies: await Promise.all(records.list(taskId).map(present)) };
    },
    async get(taskId, id) { return { assembly: await present(records.get(taskId, id)) }; },
    async create(taskId, payload) {
      input(payload, ['version', 'targetId', 'requestId']);
      if (payload.targetId !== undefined && (typeof payload.targetId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(payload.targetId)))
        throw badRequest('请选择已登记的上下文目标。');
      const targetId = await setupTarget(store.getTask(taskId), payload.targetId);
      const task = store.getTask(taskId);
      if (targetId === undefined) {
        assertVersion(task, payload.version);
        const { code, message } = unboundReadiness(await retrieval.listTargets(), manager.supportsImports, store.project.managed);
        throw new AppError(422, code, message);
      }
      const fingerprint = assemblyDigest({ operation: 'create', taskId, version: payload.version, targetId });
      const prior = records.findRequest(payload.requestId, fingerprint);
      if (prior) return { assembly: await present(records.get(taskId, prior.assemblyId)), reused: true };
      assertVersion(task, payload.version);
      if (!task.goal.trim() || !task.acceptance.trim()) throw badRequest('请先填写需求目标和验收条件。');
      const querySnapshot = contextQuery(task);
      const output = await retrieval.assemble({ targetId, task: querySnapshot });
      if (!output || output.targetId !== targetId || output.queryDigest !== contextQueryDigest(task) || !Array.isArray(output.sources))
        throw new AppError(409, 'assembly_invalid', '检索结果未绑定到所选项目，没有保存建议。');
      const values = { ...output, taskId, taskVersion: task.version, scopeVersion: task.scopeVersion,
        taskQueryDigest: contextQueryDigest(task), querySnapshot };
      values.digest = assemblyDigest(values);
      if (projectSetupManager) await projectSetupManager.assertTaskCurrent(taskId, { kind: 'context', targetId });
      const result = records.atomic(() => {
        const retry = records.findRequest(payload.requestId, fingerprint);
        if (retry) return { assembly: records.get(taskId, retry.assemblyId), reused: true };
        assertVersion(store.getTask(taskId), payload.version);
        assertQuery(values);
        retrieval.assertTargetActive?.(targetId);
        return { assembly: records.create(values, payload.requestId, fingerprint), reused: false };
      });
      return { ...result, assembly: await present(result.assembly) };
    },
    async apply(taskId, id, payload) {
      input(payload, ['version', 'requestId']);
      const fingerprint = assemblyDigest({ operation: 'apply', taskId, assemblyId: id, version: payload.version });
      const prior = records.findRequest(payload.requestId, fingerprint);
      if (prior) return existingApplication(taskId, prior);
      const record = records.get(taskId, id);
      if (projectSetupManager) await projectSetupManager.assertTaskCurrent(taskId, { kind: 'context', targetId: record.targetId });
      if (record.bundleId) throw new AppError(409, 'assembly_applied', '这份建议已经生成上下文包，请读取已有包或重新装配。');
      assertVersion(assertQuery(record), payload.version);
      if (!record.sources.length) throw new AppError(409, 'assembly_empty', '没有可打包的相关资料，请完善需求或登记范围后重新装配。');
      await retrieval.assertFresh(record);
      const instance = store.reuse.instanceForTask(taskId);
      const pinned = instance ? await contextSources.snapshot(instance.knowledgeBindings.map(binding => binding.sourceId)) : [];
      const sources = [...record.sources, ...pinned.filter(source => !record.sources.some(item => item.id === source.id))];
      if (new Set(sources.map(source => source.id)).size !== sources.length
        || sources.some(source => typeof source.content !== 'string' || source.bytes !== Buffer.byteLength(source.content)))
        throw new AppError(409, 'assembly_sources_invalid', '装配来源标识重复或正文长度不一致，没有生成上下文包。');
      if (sources.reduce((sum, source) => sum + source.bytes, 0) > 196608)
        throw new AppError(409, 'bundle_too_large', '自动资料和模板必需资料合计超过 192 KiB，请缩小装配范围。');
      const assembly = { id: record.id, targetId: record.targetId, taskQueryDigest: record.taskQueryDigest, digest: record.digest };
      const candidate = { taskId, scopeVersion: record.scopeVersion, sources, assembly };
      if (reuseManager) await reuseManager.assertTaskRunnable(taskId, { bundle: candidate });
      if (projectSetupManager) await projectSetupManager.assertTaskCurrent(taskId, { kind: 'context', targetId: record.targetId });
      const result = records.atomic(() => {
        const retry = records.findRequest(payload.requestId, fingerprint);
        if (retry) return { prior: retry };
        assertVersion(assertQuery(record), payload.version);
        if (records.get(taskId, id).bundleId) throw new AppError(409, 'assembly_applied', '这份建议已被应用，请读取已有包。');
        if (reuseManager) reuseManager.assertTaskPinnedState(taskId, { bundle: candidate });
        retrieval.assertTargetActive?.(record.targetId);
        const created = store.createBundle(taskId, { version: payload.version, sourceIds: sources.map(source => source.id) }, sources,
          { assembly, warnings: warningsFor(record) });
        const applied = records.apply(taskId, id, created.bundle, payload.requestId, fingerprint);
        return { ...created, assembly: applied, reused: false };
      });
      if (result.prior) return existingApplication(taskId, result.prior);
      return { ...result, bundle: await manager.presentBundle(result.bundle), assembly: await present(result.assembly) };
    },
    async assertBundleFresh(bundle) {
      const task = store.getTask(bundle.taskId);
      if (projectSetupManager) await projectSetupManager.assertTaskCurrent(bundle.taskId, {
        kind: 'context', targetId: bundle.assembly?.targetId,
      });
      if (bundle.scopeVersion !== task.scopeVersion) throw new AppError(409, 'bundle_stale', '任务范围已经变化，请重建上下文包。');
      if (!bundle.assembly) {
        await contextSources.assertFresh(bundle);
      } else {
        const record = records.get(bundle.taskId, bundle.assembly.id);
        if (record.bundleId !== bundle.id || record.digest !== bundle.assembly.digest
          || record.appliedSourcesDigest !== assemblyDigest(bundle.sources))
          throw new AppError(409, 'assembly_bundle_mismatch', '上下文包与装配记录不匹配，请重新装配。');
        assertQuery(record);
        await retrieval.assertFresh(record, { checkIndex: false });
        const selectedIds = new Set(record.sources.map(source => source.id));
        const extras = bundle.sources.filter(source => !selectedIds.has(source.id));
        if (extras.length) await contextSources.assertFresh({ sources: extras });
        assertQuery(record);
      }
      if (store.getTask(bundle.taskId).scopeVersion !== bundle.scopeVersion)
        throw new AppError(409, 'bundle_stale', '任务范围在检查期间变化，请重建上下文包。');
      if (projectSetupManager) await projectSetupManager.assertTaskCurrent(bundle.taskId, {
        kind: 'context', targetId: bundle.assembly?.targetId,
      });
      reuseManager?.assertTaskPinnedState(bundle.taskId, { bundle });
      return true;
    },
    async presentBundle(bundle) {
      const staleReasons = [];
      try { await manager.assertBundleFresh(bundle); } catch (error) { staleReasons.push(issue(error)); }
      return { ...bundle, stale: bundle.stale || staleReasons.length > 0,
        freshnessStale: staleReasons.length > 0, staleReasons };
    },
    async presentRun(run) {
      const bundle = await manager.presentBundle(store.getBundle(run.taskId, run.bundleId));
      return { ...run, stale: run.stale || bundle.stale, freshnessStale: bundle.freshnessStale, staleReasons: bundle.staleReasons };
    },
  };
  return manager;
}
