import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, lstat, realpath, writeFile, rm } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { AppError } from './errors.mjs';
import { snapshotEngineeringTarget, publicEngineeringTarget, engineeringEnvironment, defaultEngineeringTargets } from './engineering-targets.mjs';
import { createPreview } from './preview.mjs';
import { createCodetreeAdapter } from './codetree-adapter.mjs';

const active = new Set(['queued', 'running']);
const hash = value => createHash('sha256').update(value).digest('hex');
// eslint-disable-next-line no-control-regex -- 归档日志需移除终端控制序列，避免界面展示被转义码干扰。
const safeLog = value => String(value).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  .replace(/(authorization\s*[:=]\s*)([^\r\n]+)/gi, '$1[已移除]')
  .replace(/((?:token|secret|password|api[_-]?key)\s*[:=]\s*)["']?[^\s"']+/gi, '$1[已移除]')
  .replace(/\b(?:sk|art_v2)_[A-Za-z0-9_-]{12,}\b/g, '[已移除]')
  .replace(/https?:\/\/[^\s/]+:[^\s@]+@/g, 'https://[已移除]@');
const within = (root, file) => { const part = relative(root, file); return part === '' || (!part.startsWith('..') && !isAbsolute(part)); };

export function executeEngineeringCommand({ executable, args, cwd, env, signal, timeoutMs = 300000, maxBytes = 1024 * 1024, onSpawn, onClose }) {
  if (signal?.aborted) return Promise.reject(new AppError(409, 'cancelled', '工程操作已停止。'));
  return new Promise((done, fail) => {
    const child = spawn(executable, args, { cwd, env, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let bytes = 0; let failure = null; let killTimer;
    const kill = name => {
      if (!child.pid) return;
      try { if (process.platform !== 'win32') process.kill(-child.pid, name); else child.kill(name); } catch {}
    };
    const stop = (code, message) => {
      failure ??= new AppError(409, code, message); kill('SIGTERM');
      killTimer ??= setTimeout(() => kill('SIGKILL'), 1000);
    };
    const aborted = () => stop('cancelled', '工程操作已停止。');
    signal?.addEventListener('abort', aborted, { once: true });
    const timer = setTimeout(() => stop('operation_timeout', '工程操作超时，已停止自有进程。'), timeoutMs);
    if (child.pid) {
      try { onSpawn?.({ pid: child.pid, pgid: child.pid }); }
      catch { stop('claim_tracking_failed', '无法持久登记自有进程，已停止操作。'); }
    }
    const receive = chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) return stop('output_limit', '工程输出超过上限，已停止操作。');
      output += chunk.toString('utf8');
    };
    child.stdout.on('data', receive); child.stderr.on('data', receive);
    child.on('error', () => { failure ??= new AppError(409, 'command_unavailable', '已登记工程命令无法启动。'); });
    child.on('close', exitCode => {
      clearTimeout(timer); signal?.removeEventListener('abort', aborted);
      if (failure) kill('SIGKILL');
      clearTimeout(killTimer);
      try { if (child.pid) onClose?.({ pid: child.pid, exitCode }); }
      catch { failure ??= new AppError(409, 'claim_tracking_failed', '自有进程关闭回执未能保存，占用保持未知。'); }
      if (failure) { failure.log = safeLog(output).slice(-50000); failure.exitCode = exitCode; fail(failure); }
      else done({ exitCode, log: safeLog(output).slice(-50000) });
    });
  });
}

async function freezeArtifact(source, destination, sourceRoot) {
  const sourceInfo = await lstat(source);
  const root = await realpath(source);
  if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink() || !within(await realpath(sourceRoot), root))
    throw new AppError(409, 'artifact_boundary', '构建产物目录包含链接或实际路径越界，未发布预览。');
  const files = []; let bytes = 0;
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new AppError(409, 'artifact_boundary', '构建产物包含符号链接，未发布预览。');
      if (info.isDirectory()) await walk(path);
      else if (info.isFile()) {
        bytes += info.size;
        if (bytes > 100 * 1024 * 1024 || files.length >= 10000) throw new AppError(409, 'artifact_limit', '构建产物超过预览上限。');
        files.push({ path: relative(root, path), data: await readFile(path) });
      } else throw new AppError(409, 'artifact_boundary', '构建产物包含非普通文件。');
    }
  }
  await walk(root);
  if (!files.some(file => file.path === 'index.html' && file.data.length > 0)) throw new AppError(409, 'artifact_missing', '构建没有生成有效的 index.html，未登记为成功。');
  const artifactDigest = hash(JSON.stringify(files.map(file => [file.path, hash(file.data)]).sort((a, b) => a[0].localeCompare(b[0]))));
  await mkdir(destination, { recursive: true, mode: 0o700 });
  try {
    for (const file of files) {
      const output = resolve(destination, file.path);
      if (!within(destination, output)) throw new AppError(409, 'artifact_boundary', '构建产物路径越界。');
      await mkdir(resolve(output, '..'), { recursive: true }); await writeFile(output, file.data, { mode: 0o600 });
    }
  } catch (error) { await rm(destination, { force: true, recursive: true }); throw error; }
  return { artifactDigest, files: files.length, bytes };
}

async function artifactDigest(source) {
  const root = await realpath(source);
  const entries = [];
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const info = await lstat(path);
      if (info.isSymbolicLink()) throw new AppError(409, 'artifact_boundary', '构建产物包含符号链接，未启动预览。');
      if (info.isDirectory()) await walk(path);
      else if (info.isFile()) entries.push([relative(root, path), hash(await readFile(path))]);
      else throw new AppError(409, 'artifact_boundary', '构建产物包含非普通文件。');
    }
  }
  await walk(root);
  return hash(JSON.stringify(entries.sort((a, b) => a[0].localeCompare(b[0]))));
}

export function createEngineeringManager({
  store, targets = defaultEngineeringTargets(), artifactRoot, previewFactory = createPreview,
  codetree = createCodetreeAdapter(), execute = executeEngineeringCommand, beforeAction = null, resolveTarget = null,
  snapshotTarget = snapshotEngineeringTarget,
} = {}) {
  const engineering = store.engineering;
  const registered = new Map(targets.map(target => [target.id, target]));
  const jobs = new Map(); const previews = new Map(); let closing = false;
  engineering.replaceTargets(targets.map(({ commands, includePaths, artifactPath, timeoutMs, ...target }) => target));
  const targetFor = id => {
    const target = registered.get(id);
    if (!target) throw new AppError(404, 'target_not_found', '工程目标未登记。');
    return target;
  };
  const currentRevision = (taskId, id) => {
    const revision = engineering.getRevision(taskId, id);
    if (revision.stale) throw new AppError(409, 'revision_stale', '任务范围已变化，请重新捕获成果。');
    return revision;
  };
  async function fresh(revision) {
    const current = await snapshotTarget(targetFor(revision.targetId));
    if (current.digest !== revision.digest) throw new AppError(409, 'source_changed', '代码已偏离所选成果版本，请重新捕获后操作。');
    if (store.getTask(revision.taskId).scopeVersion !== revision.scopeVersion) throw new AppError(409, 'revision_stale', '任务范围已变化，本次结果不作为当前依据。');
    return current;
  }
  function presentOperation(operation) {
    const preview = previews.get(operation.targetId);
    if (operation.actionId === 'preview' && operation.result) {
      return { ...operation, result: { ...operation.result, previewAvailable: Boolean(preview && preview.operationId === operation.id && preview.instance.health().running) } };
    }
    return operation;
  }
  async function perform(operation, job) {
    const target = targetFor(operation.targetId);
    const assertActive = () => {
      if (job.controller.signal.aborted) throw new AppError(409, 'cancelled', '工程操作已停止。');
      job.assertAuthorized?.({ pendingId: operation.id });
    };
    assertActive();
    if (operation.actionId === 'preview.stop') {
      const preview = previews.get(target.id);
      if (preview) { await preview.instance.close(); previews.delete(target.id); }
      return { exitCode: 0, log: '', result: { previewAvailable: false, report: '平台自有预览已停止。' } };
    }
    if (beforeAction) await beforeAction({ ...operation, kind: 'engineering' });
    assertActive();
    const revision = currentRevision(operation.taskId, operation.revisionId);
    await fresh(revision);
    assertActive();
    if (operation.actionId === 'preview') {
      const built = engineering.list(operation.taskId).operations.find(item => item.actionId === 'build' && item.revisionId === revision.id && item.status === 'succeeded' && item.result?.artifactDigest);
      if (!built) throw new AppError(409, 'build_required', '先为当前成果版本完成构建，再启动预览。');
      const directory = join(artifactRoot, built.id);
      if (await artifactDigest(directory) !== built.result.artifactDigest) throw new AppError(409, 'artifact_changed', '固定构建产物已经变化，请重新构建后启动预览。');
      assertActive();
      const existing = previews.get(target.id);
      if (existing) { await existing.instance.close(); previews.delete(target.id); }
      assertActive();
      const instance = await previewFactory({ directory, revisionId: revision.id, artifactDigest: built.result.artifactDigest, fixture: target.fixture ?? (target.id === 'demo-demand' ? 'demo-demand-list' : null) });
      try { assertActive(); } catch (error) { await instance.close(); throw error; }
      previews.set(target.id, { operationId: operation.id, taskId: operation.taskId, revisionId: revision.id,
        buildOperationId: built.id, artifactDigest: built.result.artifactDigest, instance });
      return { exitCode: 0, log: '', result: { artifactDigest: built.result.artifactDigest, previewUrl: instance.url, previewAvailable: true, report: '预览基于固定构建产物；本地 fixture 不代表真实后端验收。' } };
    }
    const commands = target.commands[operation.actionId];
    if (!commands?.length) throw new AppError(409, 'action_unavailable', '该工程动作尚未配置实际入口。');
    let log = '';
    for (const command of commands) {
      if (beforeAction) await beforeAction({ ...operation, kind: 'engineering' });
      assertActive();
      const cwd = resolve(target.rootPath, command.cwd || '.');
      if (!within(target.rootPath, cwd)) throw new AppError(409, 'command_boundary', '登记工程目录越界。');
      const result = await execute({
        ...command, cwd, env: engineeringEnvironment(command.env || {}), signal: job.controller.signal,
        timeoutMs: target.timeoutMs || 300000,
        onSpawn: info => engineering.claims.processStarted(operation.claimId, { ...info, commandId: operation.actionId }),
        onClose: info => engineering.claims.processStopped(operation.claimId, info.pid, info.exitCode),
      });
      assertActive();
      log = `${log}${result.log}\n`.slice(-50000);
      if (result.exitCode !== 0) { const error = new AppError(409, 'command_failed', '工程命令未通过，请查看已脱敏的检查输出。'); error.log = log; error.exitCode = result.exitCode; throw error; }
      if (beforeAction) await beforeAction({ ...operation, kind: 'engineering' });
      assertActive();
    }
    await fresh(revision);
    assertActive();
    if (operation.actionId === 'build') {
      const output = resolve(target.rootPath, target.artifactPath);
      if (!within(target.rootPath, output)) throw new AppError(409, 'artifact_boundary', '登记产物目录越界。');
      let artifact;
      try { artifact = await freezeArtifact(output, join(artifactRoot, operation.id), target.rootPath); }
      catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(409, 'artifact_missing', '构建没有生成可用产物。');
      }
      assertActive();
      await fresh(revision);
      assertActive();
      return { exitCode: 0, log, result: { ...artifact, report: '构建通过，已保存固定版本产物。' } };
    }
    return { exitCode: 0, log, result: { report: '已登记回归检查通过；不替代业务验收。' } };
  }
  return {
    async evidence(taskId, operationId) {
      const operation = engineering.getOperation(taskId, operationId);
      if (!['verify', 'build'].includes(operation.actionId) || operation.status !== 'succeeded'
        || operation.exitCode !== 0 || operation.error)
        throw new AppError(409, 'engineering_evidence_invalid', '工程检查尚未形成成功的最终回执。');
      if (operation.actionId === 'verify') return { operation };
      try {
        const directory = join(artifactRoot, operation.id);
        const info = await lstat(directory);
        if (!info.isDirectory() || info.isSymbolicLink() || !within(await realpath(artifactRoot), await realpath(directory)))
          throw new AppError(409, 'artifact_changed', '固定构建产物路径已经变化。');
        const sha256 = await artifactDigest(directory);
        if (sha256 !== operation.result?.artifactDigest)
          throw new AppError(409, 'artifact_changed', '固定构建产物已经变化。');
        return { operation, sha256 };
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(409, 'artifact_missing', '固定构建产物缺失或无法核对。');
      }
    },
    async withArchivedPreview(build, signal, inspect, assertAuthorized = null) {
      const { operation, sha256 } = await this.evidence(build.taskId, build.buildOperationId);
      const revision = engineering.getRevision(build.taskId, build.revisionId);
      const target = targetFor(build.targetId);
      if (closing || signal.aborted || operation.revisionId !== revision.id || operation.targetId !== build.targetId
        || revision.digest !== build.sourceDigest || sha256 !== build.artifactDigest)
        throw new AppError(409, 'archived_build_invalid', '历史构建身份不一致或运行已停止。');
      assertAuthorized?.();
      const instance = await previewFactory({ directory: join(artifactRoot, operation.id), revisionId: revision.id,
        assertAuthorized: () => {
          if (closing || signal.aborted) throw new AppError(409, 'verification_interrupted', '归档验证已停止。');
          assertAuthorized?.();
        }, artifactDigest: sha256, fixture: target.fixture ?? (target.id === 'demo-demand' ? 'demo-demand-list' : null) });
      try {
        if (closing || signal.aborted) throw new AppError(409, 'verification_interrupted', '归档验证已停止。');
        return await inspect({ url: instance.url, taskId: build.taskId, revisionId: revision.id,
          artifactDigest: sha256, buildOperationId: operation.id, operationId: null, mode: 'archived-preview' });
      } finally { await instance.close(); }
    },
    observationTarget(taskId, revisionId, buildOperationId) {
      const revision = engineering.getRevision(taskId, revisionId);
      const preview = previews.get(revision.targetId);
      if (closing || !preview || preview.taskId !== taskId || preview.revisionId !== revisionId
        || preview.buildOperationId !== buildOperationId || !preview.instance.health().running) return null;
      return {
        url: preview.instance.url, revisionId, buildOperationId, artifactDigest: preview.artifactDigest,
        taskId, mode: 'local-preview', operationId: preview.operationId,
      };
    },
    async targets() { return { targets: await Promise.all(targets.map(target => publicEngineeringTarget(target))) }; },
    codetree() { return codetree.discover(); },
    list(taskId) { const data = engineering.list(taskId); return { ...data, operations: data.operations.map(presentOperation) }; },
    async revision(taskId, payload, { assertAuthorized = null } = {}) {
      if (resolveTarget) payload = { ...payload, targetId: await resolveTarget(taskId, payload.targetId) };
      if (beforeAction) await beforeAction({ taskId, targetId: payload.targetId, actionId: null, kind: 'engineering' });
      assertAuthorized?.();
      const target = targetFor(payload.targetId);
      const snapshot = await snapshotTarget(target);
      assertAuthorized?.();
      if (beforeAction) await beforeAction({ taskId, targetId: payload.targetId, actionId: null, kind: 'engineering' });
      assertAuthorized?.();
      return engineering.createRevision(taskId, payload, snapshot);
    },
    async start(taskId, payload, { assertAuthorized = null } = {}) {
      if (closing) throw new AppError(503, 'closing', '工作台正在停止，请稍后核对。');
      if (resolveTarget && payload.actionId !== 'preview.stop') payload = { ...payload, targetId: await resolveTarget(taskId, payload.targetId) };
      if (resolveTarget && payload.actionId === 'preview.stop' && !payload.targetId)
        payload = { ...payload, targetId: engineering.getRevision(taskId, payload.revisionId).targetId };
      const existing = engineering.list(taskId).operations.find(item => item.requestId === payload.requestId);
      if (!existing && payload.actionId !== 'preview.stop' && beforeAction)
        await beforeAction({ taskId, targetId: payload.targetId, actionId: payload.actionId, kind: 'engineering' });
      if (!existing && payload.actionId !== 'preview.stop') await fresh(currentRevision(taskId, payload.revisionId));
      assertAuthorized?.();
      const result = engineering.createOperation(taskId, payload);
      if (result.reused) return { ...result, operation: presentOperation(result.operation) };
      const operation = result.operation;
      const job = { controller: new AbortController(), promise: null, stopStatus: 'cancelled', assertAuthorized };
      jobs.set(operation.id, job);
      job.promise = (async () => {
        try {
          engineering.updateOperation(operation.id, { status: 'running', startedAt: new Date().toISOString() });
          const outcome = await perform(operation, job);
          if (job.controller.signal.aborted) throw new AppError(409, 'cancelled', '工程操作已停止。');
          if (operation.actionId !== 'preview.stop' && beforeAction)
            await beforeAction({ ...operation, kind: 'engineering' });
          if (job.controller.signal.aborted) throw new AppError(409, 'cancelled', '工程操作已停止。');
          job.assertAuthorized?.({ pendingId: operation.id });
          engineering.updateOperation(operation.id, { ...outcome, status: 'succeeded', finishedAt: new Date().toISOString(), error: null, errorCode: null });
        } catch (error) {
          const preview = previews.get(operation.targetId);
          if (operation.actionId === 'preview' && preview?.operationId === operation.id) {
            try { await preview.instance.close(); } catch {}
            previews.delete(operation.targetId);
          }
          engineering.updateOperation(operation.id, {
            status: job.controller.signal.aborted ? job.stopStatus : 'failed',
            finishedAt: new Date().toISOString(), exitCode: error.exitCode ?? null, log: safeLog(error.log || ''),
            errorCode: job.controller.signal.aborted ? job.stopStatus : error.code || 'engineering_failed',
            error: job.controller.signal.aborted ? job.stopStatus === 'interrupted' ? '服务停止，工程操作未自动重跑。' : '用户停止了工程操作。'
              : error instanceof AppError ? error.message : '工程操作未完成，请核对登记环境；已有记录保留。',
          });
        } finally {
          try { engineering.claims.release(operation.claimId); }
          catch { engineering.claims.markUnknown(operation.claimId); }
          jobs.delete(operation.id);
        }
      })();
      job.promise.catch(() => {});
      return result;
    },
    async cancel(taskId, operationId) {
      const operation = engineering.getOperation(taskId, operationId);
      if (!active.has(operation.status)) return { operation: presentOperation(operation) };
      const job = jobs.get(operationId);
      if (!job) throw new AppError(409, 'operation_not_owned', '当前进程不持有这次工程操作，不能终止未知进程。');
      job.controller.abort(); await job.promise;
      return { operation: presentOperation(engineering.getOperation(taskId, operationId)) };
    },
    async resolveFeedback(taskId, feedbackId, payload) {
      const revision = currentRevision(taskId, payload.resolutionRevisionId);
      if (beforeAction) await beforeAction({ taskId, targetId: revision.targetId, actionId: null, kind: 'engineering' });
      await fresh(revision);
      if (beforeAction) await beforeAction({ taskId, targetId: revision.targetId, actionId: null, kind: 'engineering' });
      return engineering.resolveFeedback(taskId, feedbackId, payload);
    },
    async wait(operationId) { await jobs.get(operationId)?.promise; return engineering.getOperationById(operationId); },
    async close() {
      closing = true;
      const pending = [...jobs.values()];
      for (const job of pending) { job.stopStatus = 'interrupted'; job.controller.abort(); }
      await Promise.allSettled(pending.map(job => job.promise));
      await Promise.allSettled([...previews.values()].map(item => item.instance.close())); previews.clear();
    },
  };
}
