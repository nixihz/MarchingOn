import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync, realpathSync, existsSync, chmodSync } from 'node:fs';
import { resolve, relative, isAbsolute, dirname, join } from 'node:path';
import { AppError, badRequest } from './errors.mjs';
import { snapshotEngineeringTarget, publicEngineeringTarget } from './engineering-targets.mjs';
import { createImplementationAdapter, validateImplementationResult } from './implementation-adapter.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const within = (root, file) => { const part = relative(root, file); return part === '' || (!part.startsWith('..') && !isAbsolute(part)); };
const active = new Set(['queued', 'running']);
const requestId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(value);
function shape(payload, fields) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => !fields.includes(key))) throw badRequest('代码建议请求包含未知字段。');
}
function safeError(error) {
  return error instanceof AppError || error?.name === 'RunFailure'
    ? { code: error.code, message: error.message }
    : { code: 'implementation_failed', message: '代码建议或应用未完成，已保存当前状态。' };
}
function enabled(target) {
  const reads = target.implementation?.readFiles ?? [];
  return target.origin === 'registered-rehearsal-copy' && target.implementation?.enabled === true
    && target.implementation?.rehearsalOnly === true && Array.isArray(target.implementation.files)
    && target.implementation.files.length > 0 && target.implementation.files.length <= 5
    && Array.isArray(reads) && reads.length <= 5
    && new Set([...target.implementation.files, ...reads]).size === target.implementation.files.length + reads.length;
}
const targetFingerprint = target => hash(JSON.stringify({
  root: realpathSync(target.rootPath), origin: target.origin, expectedBranch: target.expectedBranch,
  baseHead: target.baseHead, includePaths: target.includePaths, implementation: target.implementation,
}));
function fileAt(target, path, access = 'write') {
  const allowed = access === 'read' ? target.implementation.readFiles ?? [] : target.implementation.files;
  if (typeof path !== 'string' || !path || path.includes('\0') || path.includes('\\')
    || isAbsolute(path) || path.split('/').some(part => !part || part === '.' || part === '..')
    || !allowed.includes(path)) throw new AppError(409, 'implementation_path', '文件路径不属于该访问级别的登记范围。');
  const root = realpathSync(target.rootPath);
  const absolute = resolve(root, path);
  if (!within(root, absolute)) throw new AppError(409, 'implementation_path', '变更路径越出登记副本。');
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    const info = lstatSync(current);
    if (info.isSymbolicLink() || !within(root, realpathSync(current))) throw new AppError(409, 'implementation_path', '变更路径包含符号链接。');
  }
  const info = lstatSync(absolute);
  if (!info.isFile() || info.size > 131072) throw new AppError(409, 'implementation_file', '登记文件不是普通文件或超过读取上限。');
  return { absolute, mode: info.mode & 0o777 };
}
function sourceFiles(target) {
  let bytes = 0;
  const read = (path, access) => {
    const { absolute } = fileAt(target, path, access);
    const buffer = readFileSync(absolute);
    bytes += buffer.length;
    const content = buffer.toString('utf8');
    if (bytes > 131072 || content.includes('\0') || !Buffer.from(content).equals(buffer)) throw new AppError(409, 'implementation_file', '登记源码与只读资料不是有效 UTF-8，或合计超过 128 KiB。');
    return { path, sha256: hash(buffer), content };
  };
  const files = target.implementation.files.map(path => read(path, 'write'));
  const readFiles = (target.implementation.readFiles ?? []).map(path => read(path, 'read'));
  return { files, readFiles };
}

export function createImplementationManager({ store, targets = [], recordRoot, adapter = createImplementationAdapter(), beforeAction = null, beforePropose = null, renameFile = renameSync, snapshotTarget = snapshotEngineeringTarget, inspectTarget } = {}) {
  if (!recordRoot) throw new TypeError('需要代码建议记录目录。');
  const root = resolve(recordRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (lstatSync(root).isSymbolicLink()) throw new TypeError('代码建议目录不能是符号链接。');
  const registered = new Map(targets.filter(enabled).map(target => [target.id, target]));
  const records = new Map(); const jobs = new Map(); const applying = new Map();
  let preparation = null; let closing = false;
  const claims = store.engineering.claims;
  const save = run => {
    const pending = join(root, `${run.id}.pending.json`);
    writeFileSync(pending, JSON.stringify(run, null, 2) + '\n', { mode: 0o600 });
    renameSync(pending, join(root, `${run.id}.json`));
    records.set(run.id, run);
  };
  for (const name of readdirSync(root).filter(name => /^[a-f0-9-]{36}\.json$/.test(name))) {
    const path = join(root, name);
    if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) throw new TypeError('代码建议记录类型无效。');
    const run = JSON.parse(readFileSync(path, 'utf8'));
    if (name !== `${run.id}.json`) throw new TypeError('代码建议记录身份不一致。');
    if (active.has(run.status)) {
      run.status = 'interrupted'; run.finishedAt = now();
      run.error = { code: 'host_interrupted', message: '原运行已中断，请核对记录后显式发起新建议。' };
    }
    if (run.applyStatus === 'applying') {
      run.applyStatus = 'unknown';
      run.error = { code: 'apply_interrupted', message: '应用期间宿主中断，需核实文件与恢复记录，不能自动重试写入。' };
      if (run.claimId) claims.markUnknown(run.claimId, '代码应用中断，文件替换结果待核实。');
    }
    save(run);
  }
  function raw(taskId, id) {
    store.getTask(taskId);
    const run = records.get(id);
    if (!run || run.taskId !== taskId) throw new AppError(404, 'implementation_not_found', '找不到本任务的代码建议。');
    return run;
  }
  function present(run) {
    const { sourceFiles: _sourceFiles, readOnlyFiles: _readOnlyFiles, requestFingerprint: _requestFingerprint, ...value } = run;
    return { ...structuredClone(value), stale: store.getTask(run.taskId).scopeVersion !== run.scopeVersion };
  }
  function taskRuns(taskId) {
    store.getTask(taskId);
    return [...records.values()].filter(run => run.taskId === taskId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  function targetFor(id) {
    const target = registered.get(id);
    if (!target) throw new AppError(409, 'implementation_target', '目标没有登记为可写演练副本。');
    return target;
  }
  function current(run) {
    const task = store.getTask(run.taskId);
    const bundle = store.getBundle(run.taskId, run.bundleId);
    if (task.status === 'archived' || task.scopeVersion !== run.scopeVersion || bundle.stale || bundle.digest !== run.bundleDigest)
      throw new AppError(409, 'implementation_stale', '任务或上下文已经变化，请重新生成代码建议。');
    if (targetFingerprint(targetFor(run.targetId)) !== run.targetFingerprint)
      throw new AppError(409, 'implementation_target_changed', '登记副本或可写范围已变化，旧建议不能应用。');
    const plan = run.reviewedPlan && store.resolveReviewedPlan(task, bundle, run.reviewedPlan.reviewRunId);
    if (plan && JSON.stringify(plan.reference) !== JSON.stringify(run.reviewedPlan))
      throw new AppError(409, 'implementation_review_changed', '本次方案的决定或依据已变化，请核对后重新生成代码建议。');
    return { bundle, reviewedPlan: plan?.input };
  }
  function event(run, item) {
    run.events.push({ type: item.type, message: item.message, createdAt: item.createdAt || now() });
    save(run);
  }
  async function perform(run, controller, assertAuthorized) {
    try {
      const { bundle } = current(run);
      const assertActive = () => {
        if (controller.signal.aborted) throw new AppError(409, 'cancelled', '代码建议已停止，没有继续生成。');
        assertAuthorized?.();
      };
      assertActive();
      if (beforeAction) await beforeAction({ taskId: run.taskId, targetId: run.targetId, kind: 'implementation', actionId: 'propose' });
      assertActive();
      if (beforePropose) await beforePropose(bundle);
      assertActive();
      const { reviewedPlan } = current(run);
      const assertInputCurrent = async () => {
        assertActive();
        if (beforePropose) await beforePropose(bundle);
        assertActive();
        current(run);
      };
      run.status = 'running'; event(run, { type: 'run.started', message: '正在生成可审阅的代码变更；尚未写入文件。' });
      const outcome = await adapter.run({
        bundle, files: run.sourceFiles, readFiles: run.readOnlyFiles ?? [], instruction: run.instruction, signal: controller.signal,
        ...(reviewedPlan ? { reviewedPlan, assertInputCurrent } : {}),
        onEvent: item => event(run, item),
      });
      assertActive();
      current(run);
      const snapshot = await snapshotTarget(targetFor(run.targetId));
      assertActive();
      if (snapshot.digest !== run.sourceDigest) throw new AppError(409, 'source_changed', '生成建议期间代码已变化，请基于新现场重试。');
      if (beforeAction) await beforeAction({ taskId: run.taskId, targetId: run.targetId, kind: 'implementation', actionId: 'propose' });
      assertActive();
      if (reviewedPlan) await assertInputCurrent();
      const result = validateImplementationResult({
        ...outcome.result,
        files: outcome.result.files.map(({ path, beforeSha256, afterContent, rationale }) => ({ path, beforeSha256, afterContent, rationale })),
      }, run.sourceFiles);
      Object.assign(run, result, {
        status: 'succeeded', finishedAt: now(), hostVersion: outcome.hostVersion ?? null, model: outcome.model ?? null,
        skillVersion: outcome.skillVersion ?? null, usage: outcome.usage ?? null, hostThreadId: outcome.hostThreadId ?? null,
      });
      event(run, { type: 'run.completed', message: result.files.length ? `代码建议完成，共 ${result.files.length} 个文件待审阅应用。` : '代码建议完成，没有需要应用的文件变更。' });
    } catch (error) {
      run.status = controller.signal.aborted ? 'interrupted' : 'failed';
      run.finishedAt = now(); run.error = safeError(error);
      event(run, { type: 'run.failed', message: run.error.message });
    }
    return present(run);
  }
  const manager = {
    activity(taskId) {
      return preparation || [...records.values()].some(run => run.taskId === taskId
        && (active.has(run.status) || applying.has(run.id) || ['applying', 'unknown'].includes(run.applyStatus)))
        ? ['代码建议正在准备、执行或应用，或应用结果尚未核清。'] : [];
    },
    async targets() {
      return { targets: await Promise.all([...registered.values()].map(async target => {
        const description = await publicEngineeringTarget(target, inspectTarget);
        return { ...description, files: [...target.implementation.files], readFiles: [...(target.implementation.readFiles ?? [])], mode: 'rehearsal-copy' };
      })) };
    },
    list(taskId, { progress = false } = {}) {
      const runs = taskRuns(taskId);
      if (!progress) return { runs: runs.map(present) };
      const scope = store.getTask(taskId).scopeVersion;
      return { runs: runs.map(({ id, targetId, scopeVersion, status, applyStatus, createdAt, finishedAt, appliedAt, files }) => ({
        id, targetId, scopeVersion, status, applyStatus, createdAt, finishedAt, appliedAt,
        fileCount: files.length, stale: scope !== scopeVersion,
      })) };
    },
    exportData(taskId) {
      return taskRuns(taskId).map(({ id, bundleId, bundleDigest, targetId, scopeVersion, sourceDigest, reviewedPlan,
        status, applyStatus, createdAt, finishedAt, appliedAt, applyRequestId, appliedFiles }) => ({
        id, bundleId, bundleDigest, targetId, scopeVersion, sourceDigest,
        ...(reviewedPlan ? { reviewedPlan: structuredClone(reviewedPlan) } : {}),
        status, applyStatus, createdAt, finishedAt, appliedAt, applyRequestId, appliedFiles: structuredClone(appliedFiles ?? []),
      }));
    },
    get(taskId, id) { return { run: present(raw(taskId, id)) }; },
    async start(taskId, payload, { assertAuthorized = null } = {}) {
      shape(payload, ['bundleId', 'targetId', 'requestId', 'instruction', 'reviewRunId']);
      if (!requestId(payload.requestId) || typeof payload.bundleId !== 'string' || typeof payload.targetId !== 'string'
        || (payload.instruction !== undefined && (typeof payload.instruction !== 'string' || payload.instruction.length > 2000 || payload.instruction.includes('\0'))))
        throw badRequest('代码建议需要上下文包、目标和有效请求标识；补充要求最多 2000 字。');
      if (payload.reviewRunId !== undefined && !requestId(payload.reviewRunId)) throw badRequest('独立检查标识无效。');
      const fingerprint = hash(JSON.stringify({ taskId, bundleId: payload.bundleId, targetId: payload.targetId, instruction: payload.instruction || '',
        ...(payload.reviewRunId ? { reviewRunId: payload.reviewRunId } : {}) }));
      const existing = [...records.values()].find(run => run.requestId === payload.requestId || run.applyRequestId === payload.requestId);
      if (existing) {
        if (existing.requestId !== payload.requestId || existing.requestFingerprint !== fingerprint) throw new AppError(409, 'request_conflict', '该请求标识已用于其他代码动作。');
        return { run: present(existing) };
      }
      if (preparation?.requestId === payload.requestId) {
        if (preparation.fingerprint !== fingerprint) throw new AppError(409, 'request_conflict', '该请求标识已用于其他代码动作。');
        const receipt = await preparation.receipt;
        if ('error' in receipt) throw receipt.error;
        return { run: present(receipt.run) };
      }
      if ([...applying.values()].some(application => application.requestId === payload.requestId))
        throw new AppError(409, 'request_conflict', '该请求标识已用于其他代码动作。');
      if (closing || preparation || [...records.values()].some(run => active.has(run.status))) throw new AppError(409, 'implementation_busy', '已有代码建议运行，或服务正在停止。');
      const pending = Promise.withResolvers();
      preparation = { requestId: payload.requestId, fingerprint, receipt: pending.promise };
      try {
        const task = store.getTask(taskId); const bundle = store.getBundle(taskId, payload.bundleId);
        if (task.status === 'archived' || bundle.stale) throw new AppError(409, 'implementation_stale', '请先准备当前任务范围的上下文包。');
        const plan = payload.reviewRunId && store.resolveReviewedPlan(task, bundle, payload.reviewRunId);
        const target = targetFor(payload.targetId);
        assertAuthorized?.();
        if (beforeAction) await beforeAction({ taskId, targetId: target.id, kind: 'implementation', actionId: 'propose' });
        assertAuthorized?.();
        if (beforePropose) await beforePropose(bundle);
        assertAuthorized?.();
        const snapshot = await snapshotTarget(target);
        assertAuthorized?.();
        const { files, readFiles } = sourceFiles(target);
        for (const file of [...files, ...readFiles]) if (snapshot.files.find(item => item.path === file.path)?.sha256 !== file.sha256)
          throw new AppError(409, 'source_changed', '登记文件不在工程指纹范围内，或读取期间已变化。');
        if (closing) throw new AppError(409, 'implementation_closed', '工作台正在停止，没有启动代码建议。');
        const run = {
          id: randomUUID(), taskId, bundleId: bundle.id, bundleDigest: bundle.digest, targetId: target.id,
          scopeVersion: task.scopeVersion, requestId: payload.requestId, requestFingerprint: fingerprint,
          instruction: payload.instruction || '', status: 'queued', applyStatus: 'pending', provider: 'codex',
          ...(plan ? { reviewedPlan: plan.reference } : {}),
          mode: 'rehearsal-copy', sourceDigest: snapshot.digest, sourceFiles: files, readOnlyFiles: readFiles,
          inputFiles: [
            ...files.map(file => ({ path: file.path, sha256: file.sha256, bytes: Buffer.byteLength(file.content), access: 'write' })),
            ...readFiles.map(file => ({ path: file.path, sha256: file.sha256, bytes: Buffer.byteLength(file.content), access: 'read' })),
          ],
          targetFingerprint: targetFingerprint(target),
          summary: '', limitations: [], files: [], events: [], error: null,
          createdAt: now(), finishedAt: null, appliedAt: null, applyRequestId: null, claimId: null,
          model: null, hostVersion: null, skillVersion: null,
        };
        current(run);
        save(run);
        const controller = new AbortController();
        const promise = new Promise(done => setImmediate(done)).then(() => perform(run, controller, assertAuthorized)).finally(() => jobs.delete(run.id));
        jobs.set(run.id, { controller, promise });
        pending.resolve({ run });
        return { run: present(run) };
      } catch (error) {
        pending.resolve({ error });
        throw error;
      } finally { preparation = null; }
    },
    async wait(taskId, id) { await jobs.get(id)?.promise; return manager.get(taskId, id); },
    async apply(taskId, id, payload, { assertAuthorized = null } = {}) {
      shape(payload, ['requestId']);
      if (!requestId(payload.requestId)) throw badRequest('应用变更需要有效请求标识。');
      const run = raw(taskId, id);
      if (preparation?.requestId === payload.requestId || [...applying.entries()].some(([runId, application]) =>
        runId !== id && application.requestId === payload.requestId))
        throw new AppError(409, 'request_conflict', '该请求标识已用于其他代码动作。');
      const duplicate = [...records.values()].find(item => item.requestId === payload.requestId || item.applyRequestId === payload.requestId);
      if (duplicate) {
        if (duplicate.id !== run.id || duplicate.applyRequestId !== payload.requestId) throw new AppError(409, 'request_conflict', '该请求标识已用于其他代码动作。');
        return { run: present(run) };
      }
      if (closing || applying.has(id) || run.status !== 'succeeded' || run.applyStatus !== 'pending' || !run.files.length)
        throw new AppError(409, 'implementation_not_applicable', '当前代码建议不能应用；未知或已应用记录只可回读。');
      const { bundle } = current(run); const target = targetFor(run.targetId);
      let finishApply;
      const applyController = new AbortController();
      const applyPromise = new Promise(done => { finishApply = done; });
      applying.set(id, { controller: applyController, promise: applyPromise, requestId: payload.requestId });
      const assertApplyActive = () => {
        if (applyController.signal.aborted) throw new AppError(409, 'cancelled', '应用准备已停止，没有写入文件。');
        assertAuthorized?.();
      };
      let claim = null;
      let safeToRelease = true;
      try {
        claim = claims.acquire({ taskId, operationId: run.id, kind: 'implementation-apply' });
        if (beforeAction) await beforeAction({ taskId, targetId: target.id, kind: 'implementation', actionId: 'apply' });
        assertApplyActive();
        if (run.reviewedPlan && beforePropose) await beforePropose(bundle);
        assertApplyActive();
        const snapshot = await snapshotTarget(target);
        assertApplyActive();
        if (snapshot.digest !== run.sourceDigest) throw new AppError(409, 'source_changed', '现场代码已偏离建议基线，没有应用变更。');
        current(run);
        if (closing) throw new AppError(409, 'implementation_closed', '工作台正在停止，没有写入文件。');
        const prepared = run.files.map(file => {
          const targetFile = fileAt(target, file.path);
          if (hash(readFileSync(targetFile.absolute)) !== file.beforeSha256) throw new AppError(409, 'source_changed', '源文件已变化，没有应用变更。');
          return { ...file, ...targetFile, pending: join(dirname(targetFile.absolute), `.marchingon-${run.id}-${hash(file.path).slice(0, 8)}.pending`) };
        });
        assertApplyActive();
        run.applyStatus = 'applying'; run.applyRequestId = payload.requestId; run.claimId = claim.id;
        event(run, { type: 'apply.started', message: '已核对全部源码指纹，正在应用已审阅变更。' });
        const changed = [];
        try {
          safeToRelease = false;
          // 同一事件循环内完成校验和替换，避免工作台内部并发在文件间穿插。
          for (const file of prepared) {
            writeFileSync(file.pending, file.afterContent, { mode: file.mode, flag: 'wx' });
            chmodSync(file.pending, file.mode);
          }
          for (const file of prepared) {
            if (hash(readFileSync(file.absolute)) !== file.beforeSha256) throw new AppError(409, 'source_changed', '替换前文件发生变化，撤回本次已写入变更。');
            renameFile(file.pending, file.absolute); changed.push(file);
          }
          for (const file of prepared) if (hash(readFileSync(file.absolute)) !== file.afterSha256) throw new AppError(409, 'apply_verification', '应用后文件指纹不匹配。');
          run.applyStatus = 'applied'; run.appliedAt = now(); run.error = null;
          run.appliedFiles = prepared.map(({ path, beforeSha256, afterSha256 }) => ({ path, beforeSha256, afterSha256 }));
          event(run, { type: 'apply.completed', message: `已将 ${prepared.length} 个文件写入演练副本；需继续捕获成果并独立验证。` });
          safeToRelease = true;
        } catch (error) {
          let restored = true;
          for (const file of changed.reverse()) {
            try {
              if (hash(readFileSync(file.absolute)) !== file.afterSha256) { restored = false; continue; }
              writeFileSync(file.pending, file.beforeContent, { mode: file.mode });
              renameSync(file.pending, file.absolute);
            } catch { restored = false; }
          }
          run.applyStatus = restored ? 'failed' : 'unknown'; run.error = safeError(error);
          if (!restored) claims.markUnknown(claim.id, '代码应用失败且恢复未全部核实。');
          safeToRelease = restored;
          event(run, { type: 'apply.failed', message: restored ? '应用失败，已恢复本次写入；原记录保留。' : '应用结果未核实，文件现场与恢复记录保留，禁止自动重试。' });
          throw error;
        } finally {
          for (const file of prepared) if (existsSync(file.pending)) unlinkSync(file.pending);
        }
        return { run: present(run) };
      } finally {
        applying.delete(id);
        try {
          if (claim && claims.get(claim.id).state === 'held') {
            if (safeToRelease) claims.release(claim.id, '本进程已完成同步文件替换或恢复，所有文件操作已返回。');
            else claims.markUnknown(claim.id, '文件操作或恢复结果尚未核实，禁止继续冲突写入。');
          }
        } finally { finishApply(); }
      }
    },
    async cancel(taskId, id) {
      const run = raw(taskId, id);
      const job = jobs.get(id);
      if (job) { job.controller.abort(); await job.promise; }
      else if (active.has(run.status)) throw new AppError(409, 'implementation_not_owned', '当前进程不持有这次代码建议，不能取消未知动作。');
      const application = applying.get(id);
      application?.controller.abort();
      await application?.promise;
      return manager.get(taskId, id);
    },
    async close() {
      closing = true;
      await preparation?.receipt;
      for (const job of jobs.values()) job.controller.abort();
      await Promise.allSettled([...jobs.values()].map(job => job.promise));
      for (const application of applying.values()) application.controller.abort();
      await Promise.allSettled([...applying.values()].map(application => application.promise));
    },
  };
  return manager;
}
