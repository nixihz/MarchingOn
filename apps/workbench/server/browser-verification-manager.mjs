import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile, lstat, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { AppError, badRequest } from './errors.mjs';
import { defaultEngineeringTargets, snapshotEngineeringTarget } from './engineering-targets.mjs';

import { scenarioIds, scenarioDefinition, runBrowserScenario, verifyHealth, ownedUrl } from './browser-scenarios.mjs';
export { runBrowserScenario } from './browser-scenarios.mjs';
const scenarios = new Set(scenarioIds);
const playwrightVersion = () => JSON.parse(readFileSync(createRequire(import.meta.url).resolve('playwright/package.json'), 'utf8')).version;
const active = new Set(['queued', 'running']);
const digest = value => createHash('sha256').update(value).digest('hex');
const clone = value => structuredClone(value);
const now = () => new Date().toISOString();
const inside = (root, file) => {
  const part = relative(root, file);
  return part === '' || (!part.startsWith('..') && !isAbsolute(part));
};
const limitations = [
  '在固定前端构建与本地测试数据中执行，不连接真实业务后端。',
  '固定浏览器场景通过不替代业务负责人验收、代码审查或发布批准。',
];

const purposeFields = new Map([
  ['manual-current', ['kind']],
  ['task-check', ['kind', 'runId', 'configRevisionId', 'checkVersionId']],
  ['check-proof', ['kind', 'candidateId', 'proofId', 'side']],
]);
function parsePurpose(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const fields = purposeFields.get(value.kind);
  if (!fields || Object.keys(value).length !== fields.length
    || fields.some(field => typeof value[field] !== 'string' || !value[field].trim() || value[field].length > 256)
    || (value.kind === 'check-proof' && !['broken', 'fixed'].includes(value.side))) return null;
  return Object.fromEntries(fields.map(field => [field, value[field]]));
}
function evidenceUse(report, ownership) {
  const unusable = { kind: 'unusable', reason: '报告用途缺失、未知或与登记归属不一致。' };
  const explicit = Object.hasOwn(report, 'purpose');
  const declared = explicit ? parsePurpose(report.purpose) : null;
  const registered = parsePurpose(ownership);
  if (ownership != null && !registered) return unusable;
  const purpose = explicit ? declared : report.schemaVersion === 1 ? registered ?? parsePurpose({ kind: 'manual-current' }) : null;
  if (!purpose || (registered && JSON.stringify(purpose) !== JSON.stringify(registered))) return unusable;
  if (purpose.kind !== 'manual-current' && !registered) return unusable;
  if (purpose.kind === 'check-proof') return { kind: 'proof', candidateId: purpose.candidateId, proofId: purpose.proofId, side: purpose.side };
  if (purpose.kind === 'task-check') return { kind: 'task', source: 'task-check', runId: purpose.runId,
    configRevisionId: purpose.configRevisionId, checkVersionId: purpose.checkVersionId };
  return { kind: 'task', source: 'manual-current' };
}

export async function createBrowserVerificationManager({
  store, engineeringManager, targets = defaultEngineeringTargets(), reportRoot, chromium = null, beforeAction = null,
  snapshotTarget = snapshotEngineeringTarget,
} = {}) {
  if (!store || !engineeringManager || !isAbsolute(reportRoot || '')) throw new TypeError('浏览器验证需要持久目录与工程管理器。');
  await mkdir(reportRoot, { recursive: true, mode: 0o700 });
  const root = await realpath(reportRoot);
  const registered = new Map(targets.map(target => [target.id, target]));
  const reports = new Map();
  let job = null; let closing = false; let starting = false;
  let preparationDone = Promise.resolve();
  const serialize = report => JSON.stringify(report, null, 2) + '\n';
  async function writeReportBytes(id, data) {
    const directory = resolve(root, id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const pending = resolve(directory, 'report.pending.json');
    await writeFile(pending, data, { mode: 0o600 });
    await rename(pending, resolve(directory, 'report.json'));
  }
  async function currentReportBytes(id) {
    const file = resolve(root, id, 'report.json');
    try {
      const info = await lstat(file);
      if (!inside(root, await realpath(file)) || !info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024)
        throw new AppError(409, 'verification_report_changed', '浏览器报告路径或内容已变化。');
      return await readFile(file);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(409, 'verification_report_changed', '浏览器报告无法读取或已变化。');
    }
  }
  async function recoverReport(id) {
    const pending = store.projectChecks.recovery(id);
    if (!pending) return;
    const bytes = await currentReportBytes(id);
    const currentSha256 = digest(bytes);
    if (currentSha256 === pending.previousSha256) await writeReportBytes(id, pending.data);
    else if (currentSha256 !== pending.nextSha256)
      throw new AppError(409, 'verification_report_changed', '报告恢复期间出现旧摘要和新摘要之外的正文，未覆盖原件。');
    store.projectChecks.completeRecovery(id, pending.previousSha256, pending.nextSha256);
  }
  async function persist(report, previousSha256 = null) {
    const data = serialize(report);
    if (active.has(report.status)) {
      await writeReportBytes(report.id, data);
      return;
    }
    await recoverReport(report.id);
    const bytes = await currentReportBytes(report.id);
    const currentSha256 = digest(bytes);
    if (previousSha256 && previousSha256 !== currentSha256)
      throw new AppError(409, 'verification_report_changed', '报告恢复前摘要已变化。');
    store.projectChecks.anchor(report.id, currentSha256);
    const nextSha256 = digest(data);
    if (currentSha256 === nextSha256) return;
    store.projectChecks.beginRecovery(report.id, currentSha256, nextSha256, data);
    await writeReportBytes(report.id, data);
    store.projectChecks.completeRecovery(report.id, currentSha256, nextSha256);
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name)) continue;
    const file = resolve(root, entry.name, 'report.json');
    await recoverReport(entry.name);
    let report; let bytes;
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024) continue;
      bytes = await readFile(file);
      report = JSON.parse(bytes.toString('utf8'));
    } catch { continue; }
    if (report.id !== entry.name || ![1, 2].includes(report.schemaVersion) || !scenarios.has(report.scenarioId)) continue;
    const sha256 = digest(bytes);
    store.projectChecks.assertAnchor(report.id, sha256, false);
    const interrupted = active.has(report.status);
    if (interrupted) {
      store.projectChecks.anchor(report.id, sha256);
      Object.assign(report, { status: 'interrupted', outcome: 'unknown', finishedAt: now(),
        errorCode: 'host_interrupted', error: '宿主已中断，未自动重跑浏览器验证。' });
      await persist(report, sha256);
    }
    reports.set(report.id, report);
    if (!interrupted) store.projectChecks.anchor(report.id, sha256);
  }
  const useOf = report => evidenceUse(report, store.projectChecks?.reportPurpose(report.id));
  const present = report => ({ ...clone(report), evidenceUse: useOf(report), stale: store.getTask(report.taskId).scopeVersion !== report.scopeVersion });
  function find(taskId, id) {
    store.getTask(taskId);
    const report = reports.get(id);
    if (!report || report.taskId !== taskId) throw new AppError(404, 'verification_not_found', '找不到该任务的浏览器验证。');
    return report;
  }
  async function binding(taskId, revisionId) {
    const task = store.getTask(taskId);
    if (task.status === 'archived') throw new AppError(409, 'task_archived', '已归档任务不能启动浏览器验证。');
    const data = engineeringManager.list(taskId);
    const revision = data.revisions.find(item => item.id === revisionId);
    if (!revision) throw new AppError(404, 'revision_not_found', '当前任务没有这份成果。');
    if (revision.stale || revision.scopeVersion !== task.scopeVersion) throw new AppError(409, 'revision_stale', '成果范围已变化。');
    const target = registered.get(revision.targetId);
    if (!target || (target.fixture ?? (target.id === 'demo-demand' ? 'demo-demand-list' : null)) !== 'demo-demand-list') {
      throw new AppError(409, 'scenario_unavailable', '登记目标不支持此固定浏览器场景。');
    }
    if (beforeAction) await beforeAction({ taskId, targetId: revision.targetId, kind: 'engineering', actionId: 'browser.verify' });
    const snapshot = await snapshotTarget(target);
    if (snapshot.digest !== revision.digest) throw new AppError(409, 'source_changed', '源码已偏离当前成果，尚未运行浏览器验证。');
    const builds = data.operations.filter(item => item.actionId === 'build' && item.revisionId === revision.id
      && item.status === 'succeeded' && !item.stale && item.result?.artifactDigest);
    const observation = builds.map(build => engineeringManager.observationTarget(taskId, revisionId, build.id)).find(Boolean);
    if (!observation) throw new AppError(409, 'preview_required', '请先启动该成果的自有预览，再运行浏览器验证。');
    const preview = data.operations.find(item => item.id === observation.operationId);
    if (!preview || preview.actionId !== 'preview' || preview.status !== 'succeeded' || !preview.result?.previewAvailable
      || preview.revisionId !== revision.id || observation.artifactDigest !== preview.result.artifactDigest) {
      throw new AppError(409, 'preview_identity_mismatch', '当前预览与工程操作记录不一致。');
    }
    ownedUrl(observation.url);
    if (beforeAction) await beforeAction({ taskId, targetId: revision.targetId, kind: 'engineering', actionId: 'browser.verify' });
    const currentTask = store.getTask(taskId);
    if (currentTask.status === 'archived' || currentTask.scopeVersion !== revision.scopeVersion) {
      throw new AppError(409, 'revision_stale', '核对期间任务范围已变化。');
    }
    return { task: currentTask, revision, observation };
  }
  async function verifiedEvidence(taskId, id) {
    const report = find(taskId, id);
    if (active.has(report.status)) throw new AppError(409, 'verification_not_finished', '浏览器验证仍在执行，不能作为调查依据。');
    const path = resolve(root, id, 'report.json');
    const info = await lstat(path);
    if (!inside(root, await realpath(path)) || !info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024) {
      throw new AppError(409, 'verification_report_changed', '浏览器报告路径或内容已变化。');
    }
    const bytes = await readFile(path);
    let saved;
    try { saved = JSON.parse(bytes.toString('utf8')); } catch {
      throw new AppError(409, 'verification_report_changed', '浏览器报告内容无法核对。');
    }
    store.projectChecks.assertAnchor(report.id, digest(bytes));
    if (JSON.stringify(saved) !== JSON.stringify(report)) {
      throw new AppError(409, 'verification_report_changed', '浏览器报告与已登记执行记录不一致。');
    }
    for (const image of report.screenshots) await manager.artifact(taskId, id, image.fileName);
    return { report: present(report), sha256: digest(bytes), bytes };
  }
  const manager = {
    activity(taskId) {
      return starting || (job && job.report.taskId === taskId)
        ? ['浏览器验证正在准备或执行。'] : [];
    },
    list(taskId) {
      store.getTask(taskId);
      return { reports: [...reports.values()].filter(report => report.taskId === taskId).map(present)
        .sort((a, b) => (b.sequence ?? 0) - (a.sequence ?? 0) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)) };
    },
    get(taskId, id) { return { report: present(find(taskId, id)) }; },
    taskReports(taskId) {
      return { reports: this.list(taskId).reports.filter(report => report.evidenceUse.kind === 'task') };
    },
    async taskEvidence(taskId, id, expected = null) {
      const use = useOf(find(taskId, id));
      if (use.kind !== 'task' || (expected && Object.entries(expected).some(([field, value]) => use[field] !== value)))
        throw new AppError(409, 'verification_evidence_use_invalid', '此报告不能作为所选任务检查的证据。');
      const verified = await verifiedEvidence(taskId, id);
      if (JSON.stringify(useOf(find(taskId, id))) !== JSON.stringify(use))
        throw new AppError(409, 'verification_evidence_use_invalid', '核验期间报告用途归属已变化。');
      return verified;
    },
    async proofEvidence(taskId, id, expected) {
      const use = useOf(find(taskId, id));
      if (use.kind !== 'proof' || !expected || !['candidateId', 'proofId', 'side'].every(field => use[field] === expected[field]))
        throw new AppError(409, 'verification_evidence_use_invalid', '此报告不属于所选候选、证明与验证侧。');
      const verified = await verifiedEvidence(taskId, id);
      if (JSON.stringify(useOf(find(taskId, id))) !== JSON.stringify(use))
        throw new AppError(409, 'verification_evidence_use_invalid', '核验期间报告用途归属已变化。');
      return verified;
    },
    async start(taskId, input, { assertAuthorized = null } = {}) {
      if (closing) throw new AppError(503, 'closing', '工作台正在停止。');
      if (!input || Object.keys(input).some(key => !['revisionId', 'scenarioId'].includes(key))
        || typeof input.revisionId !== 'string' || input.revisionId.length > 256 || !scenarios.has(input.scenarioId)) {
        throw badRequest('只接受成果 ID 和已登记的浏览器场景。');
      }
      if (job) {
        const existing = job.report;
        if (existing.taskId === taskId && existing.revisionId === input.revisionId && existing.scenarioId === input.scenarioId) {
          return { report: present(existing), reused: true };
        }
        throw new AppError(409, 'verification_busy', '已有浏览器验证正在执行。');
      }
      if (starting) throw new AppError(409, 'verification_busy', '正在核对另一项浏览器验证。');
      starting = true;
      let finishPreparation;
      preparationDone = new Promise(done => { finishPreparation = done; });
      try {
        assertAuthorized?.();
        const { task, revision, observation } = await binding(taskId, input.revisionId);
        assertAuthorized?.();
        const controller = new AbortController();
        await verifyHealth(observation, controller.signal);
        assertAuthorized?.();
        if (closing) throw new AppError(503, 'closing', '工作台正在停止。');
        const report = {
          schemaVersion: 2, purpose: { kind: 'manual-current' }, definition: scenarioDefinition(input.scenarioId), id: randomUUID(), sequence: Math.max(0, ...[...reports.values()].map(item => item.sequence ?? 0)) + 1,
          taskId, scopeVersion: task.scopeVersion, targetId: revision.targetId,
          revisionId: revision.id, sourceDigest: revision.digest, artifactDigest: observation.artifactDigest,
          buildOperationId: observation.buildOperationId, previewOperationId: observation.operationId,
          scenarioId: input.scenarioId, status: 'queued', outcome: 'unknown', mode: 'local-fixture',
          createdAt: now(), startedAt: null, finishedAt: null, errorCode: null, error: null,
          checks: [], screenshots: [], limitations: [...limitations],
        };
        await persist(report);
        reports.set(report.id, report);
        try { assertAuthorized?.({ pendingId: report.id }); } catch (error) {
          report.status = 'interrupted'; report.finishedAt = now(); report.errorCode = error.code || 'authorization_changed'; report.error = error.message;
          await persist(report); throw error;
        }
        const current = { report, controller, browser: null, promise: null };
        job = current;
        current.promise = (async () => {
          const timer = setTimeout(() => controller.abort('timeout'), 90000);
          try {
            report.status = 'running'; report.startedAt = now(); await persist(report);
            if (controller.signal.aborted) throw new AppError(409, 'verification_interrupted', '浏览器验证已中断。');
            assertAuthorized?.({ pendingId: report.id });
            const driver = chromium || (await import('playwright')).chromium;
            if (controller.signal.aborted) throw new AppError(409, 'verification_interrupted', '浏览器验证已中断。');
            assertAuthorized?.({ pendingId: report.id });
            await runBrowserScenario({
              chromium: driver, observation, scenarioId: report.scenarioId, directory: resolve(root, report.id),
              report, save: () => persist(report), signal: controller.signal, assertAuthorized: () => assertAuthorized?.({ pendingId: report.id }), onBrowser: browser => { current.browser = browser; report.browserIdentity = { version: browser.version(), driver: 'playwright', driverVersion: playwrightVersion() }; },
            });
            if (controller.signal.aborted) throw new AppError(409, 'verification_interrupted', '浏览器验证已中断。');
            const fresh = await binding(taskId, revision.id);
            if (fresh.observation.operationId !== report.previewOperationId || fresh.observation.artifactDigest !== report.artifactDigest) {
              throw new AppError(409, 'preview_changed', '验证期间自有预览发生变化。');
            }
            const passed = report.checks.length > 0 && report.checks.every(check => check.passed);
            report.status = passed ? 'succeeded' : 'failed';
            report.outcome = passed ? 'passed' : 'failed';
          } catch (error) {
            report.status = controller.signal.aborted ? 'interrupted' : 'failed';
            report.outcome = 'unknown';
            report.errorCode = controller.signal.aborted ? 'verification_interrupted' : error.code || 'browser_execution_failed';
            report.error = error instanceof AppError ? error.message : '浏览器执行未完成；已有检查和截图已保留，不记为通过。';
          } finally {
            clearTimeout(timer);
            report.finishedAt = now();
            try { await persist(report); } catch {
              report.status = 'failed'; report.outcome = 'unknown';
              report.errorCode = 'report_persistence_failed';
              report.error = '最终报告未能持久保存，不能作为通过依据。';
            }
            if (job === current) job = null;
          }
          return present(report);
        })();
        return { report: present(report), reused: false };
      } finally { starting = false; finishPreparation(); }
    },
    async startArchivedCheck({ build, definition, purpose }, { assertAuthorized = null } = {}) {
      if (closing || job || starting) throw new AppError(409, 'verification_busy', '已有浏览器验证正在准备或执行。');
      if (!['check-proof', 'task-check'].includes(purpose?.kind)
        || JSON.stringify(scenarioDefinition(definition?.scenarioId)) !== JSON.stringify(definition))
        throw new AppError(409, 'check_implementation_changed', '固定检查定义与当前加载的实现不一致。');
      assertAuthorized?.();
      const task = store.getTask(build.taskId);
      const report = { schemaVersion: 2, purpose: clone(purpose), definition: clone(definition), id: randomUUID(),
        sequence: Math.max(0, ...[...reports.values()].map(item => item.sequence ?? 0)) + 1,
        taskId: build.taskId, scopeVersion: task.scopeVersion, targetId: build.targetId,
        revisionId: build.revisionId, sourceDigest: build.sourceDigest, artifactDigest: build.artifactDigest,
        buildOperationId: build.buildOperationId, previewOperationId: null, scenarioId: definition.scenarioId,
        status: 'queued', outcome: 'unknown', mode: 'local-fixture', createdAt: now(), startedAt: null,
        finishedAt: null, errorCode: null, error: null, checks: [], screenshots: [], limitations: [...limitations] };
      starting = true;
      let finishPreparation;
      preparationDone = new Promise(done => { finishPreparation = done; });
      try {
        await persist(report); reports.set(report.id, report);
        assertAuthorized?.({ pendingId: report.id });
        if (closing) throw new AppError(409, 'host_interrupted', '服务正在停止。');
        const current = { report, controller: new AbortController(), browser: null, promise: null }; job = current;
        current.promise = (async () => {
          const timer = setTimeout(() => current.controller.abort('timeout'), 90000);
          try {
            report.status = 'running'; report.startedAt = now(); await persist(report);
            const driver = chromium || (await import('playwright')).chromium;
            assertAuthorized?.({ pendingId: report.id });
            await engineeringManager.withArchivedPreview(build, current.controller.signal, async observation => {
              assertAuthorized?.({ pendingId: report.id });
              scenarioDefinition(definition.scenarioId);
              if (current.controller.signal.aborted) throw new AppError(409, 'verification_interrupted', '检查已停止。');
              await runBrowserScenario({ chromium: driver, observation, scenarioId: definition.scenarioId,
                directory: resolve(root, report.id), report, save: () => persist(report), signal: current.controller.signal, assertAuthorized: () => assertAuthorized?.({ pendingId: report.id }),
                onBrowser: browser => { current.browser = browser; report.browserIdentity = { version: browser.version(), driver: 'playwright', driverVersion: playwrightVersion() }; } });
              assertAuthorized?.({ pendingId: report.id });
            }, () => assertAuthorized?.({ pendingId: report.id }));
            assertAuthorized?.({ pendingId: report.id });
            if (current.controller.signal.aborted) throw new AppError(409, 'verification_interrupted', '检查已停止。');
            scenarioDefinition(definition.scenarioId);
            const full = report.checks.length === definition.assertionIds.length
              && definition.assertionIds.every(id => report.checks.filter(item => item.id === id).length === 1);
            if (!full) throw new AppError(409, 'check_incomplete', '固定场景未生成完整断言。');
            const passed = report.checks.every(item => item.passed === true);
            report.status = passed ? 'succeeded' : 'failed'; report.outcome = passed ? 'passed' : 'failed';
          } catch (error) {
            report.status = current.controller.signal.aborted ? 'interrupted' : 'failed'; report.outcome = 'unknown';
            report.errorCode = error.code || 'browser_execution_failed';
            report.error = error instanceof AppError ? error.message : '固定检查执行结果未知。';
          } finally {
            clearTimeout(timer); report.finishedAt = now();
            try { await persist(report); } catch {
              report.status = 'failed'; report.outcome = 'unknown'; report.errorCode = 'report_persistence_failed';
            }
            if (job === current) job = null;
          }
          return present(report);
        })();
        return { report: present(report), reused: false };
      } catch (error) {
        if (!job || job.report.id !== report.id) { report.status = 'interrupted'; report.finishedAt = now(); report.error = error.message; await persist(report); }
        throw error;
      } finally { starting = false; finishPreparation(); }
    },
    async wait(id) {
      if (job?.report.id === id) await job.promise;
      const report = reports.get(id);
      if (!report) throw new AppError(404, 'verification_not_found', '找不到浏览器验证。');
      return present(report);
    },
    async artifact(taskId, id, fileName) {
      if (fileName === 'report.json') {
        const verified = await verifiedEvidence(taskId, id);
        return { bytes: verified.bytes, contentType: 'application/json; charset=utf-8', sha256: verified.sha256 };
      }
      const report = find(taskId, id);
      const item = report.screenshots.find(image => image.fileName === fileName);
      if (!item || !/^\d{2}\.png$/.test(fileName)) throw new AppError(404, 'artifact_not_found', '找不到该验证截图。');
      const path = resolve(root, id, fileName);
      const info = await lstat(path);
      if (!inside(root, await realpath(path)) || info.isSymbolicLink() || !info.isFile() || info.size > 20 * 1024 * 1024) {
        throw new AppError(409, 'artifact_changed', '验证截图路径或内容已变化。');
      }
      const bytes = await readFile(path);
      if (digest(bytes) !== item.sha256 || bytes.length !== item.bytes) throw new AppError(409, 'artifact_changed', '验证截图指纹已变化。');
      return { bytes, contentType: 'image/png', sha256: item.sha256 };
    },
    async cancel(taskId, id) {
      const report = find(taskId, id);
      if (job?.report.id === id) {
        const current = job;
        current.controller.abort('user');
        await current.browser?.close().catch(() => {});
        await current.promise;
      } else if (active.has(report.status)) throw new AppError(409, 'verification_not_owned', '当前进程不持有这次浏览器验证，不能取消未知动作。');
      return { report: present(report) };
    },
    async close() {
      closing = true;
      await preparationDone;
      if (job) {
        const current = job;
        current.controller.abort('shutdown');
        await current.browser?.close().catch(() => {});
        await current.promise;
      }
    },
  };
  return manager;
}
