import { randomUUID } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';
import { checkDigest as hash } from './project-check-store.mjs';
import { scenarioDefinition, completeScenario } from './browser-scenarios.mjs';
import { snapshotEngineeringTarget } from './engineering-targets.mjs';
import { createLaunchTracker } from './owned-run.mjs';
import { projectCheckRequestIdInputSchema, proposeProjectCheckInputSchema, rejectProjectCheckInputSchema,
  runTaskProjectChecksInputSchema } from '../contracts/workbench.ts';
import { parseContractInput } from './contract-validation.mjs';
const now = () => new Date().toISOString();
const same = (a, b) => hash(a) === hash(b);
export function createProjectCheckManager({ store, engineeringManager, browserVerificationManager, projectSetupManager = null,
  targets = [], beforeAction = null, snapshotTarget = snapshotEngineeringTarget } = {}) {
  const records = store.projectChecks; records.interruptActive();
  const pendingOperations = new Set(); const preparing = new Set(); let closing = false;
  const launches = createLaunchTracker({ onError(error, record) {
    finish(record.id, 'unknown', error instanceof AppError ? error.message : '检查结果未能核实。');
  } });
  const candidate = id => { const value = records.get(id); if (!value.definition || !value.source) throw new AppError(404, 'candidate_not_found', '找不到检查候选。'); return value; };
  function retainChildReports(run) {
    const taskId = run.taskId ?? candidate(run.candidateId).source.taskId;
    const reports = browserVerificationManager.list(taskId).reports.filter(report => run.candidateId
      ? report.evidenceUse.kind === 'proof' && report.evidenceUse.proofId === run.id
      : report.evidenceUse.kind === 'task' && report.evidenceUse.runId === run.id).reverse();
    for (const report of reports) if (!run.reportIds.includes(report.id)) {
      run.reportIds.push(report.id);
      if (report.evidenceUse.side === 'broken') run.brokenReportId = report.id;
      if (report.evidenceUse.side === 'fixed') run.fixedReportId = report.id;
    }
  }
  for (const kind of ['proof', 'task-run']) for (const run of records.list(kind)) {
    const restored = structuredClone(run); retainChildReports(restored);
    if (!same(run.reportIds, restored.reportIds)) records.update(run.id, value => { retainChildReports(value); });
  }
  function receipt(requestId, fingerprint) {
    const old = records.request(requestId, fingerprint);
    if (!old) return null;
    const result = records.get(old.subjectId);
    const source = result.candidateId ? candidate(result.candidateId) : result;
    store.getTask(source.taskId ?? source.source.taskId);
    return { ...old, result };
  }
  function remember(action, requestId, fingerprint, subject) { records.remember(requestId, fingerprint, { action, subjectId: subject.id }); }
  function buildFrom(report) {
    return { taskId: report.taskId, targetId: report.targetId, revisionId: report.revisionId,
      buildOperationId: report.buildOperationId, sourceDigest: report.sourceDigest, artifactDigest: report.artifactDigest };
  }
  async function validateBuild(build) {
    const revision = store.engineering.getRevision(build.taskId, build.revisionId);
    const verified = await engineeringManager.evidence(build.taskId, build.buildOperationId);
    if (revision.targetId !== build.targetId || revision.digest !== build.sourceDigest || verified.operation.revisionId !== build.revisionId
      || verified.operation.targetId !== build.targetId || verified.sha256 !== build.artifactDigest)
      throw new AppError(409, 'check_build_changed', '检查引用的成果或固定构建身份不一致。');
  }
  async function validateSource(value, requireCurrentDefinition = true) {
    const source = value.source;
    if (requireCurrentDefinition && !same(scenarioDefinition(value.definition.scenarioId), value.definition)) throw new AppError(409, 'check_implementation_changed', '候选检查与当前加载实现不同。');
    const repair = store.acceptanceRepairs.get(source.taskId, source.repairId);
    if (hash(repair) !== source.repairDigest) throw new AppError(409, 'check_source_changed', '原返修记录已经变化。');
    const old = await browserVerificationManager.taskEvidence(source.taskId, source.failedReportId);
    if (old.sha256 !== source.failedReportDigest) throw new AppError(409, 'check_source_changed', '原失败报告摘要已经变化。');
    const fixed = await browserVerificationManager.taskEvidence(source.taskId, source.fixedReportId);
    if (fixed.sha256 !== source.fixedReportDigest) throw new AppError(409, 'check_source_changed', '原修复报告摘要已经变化。');
    await validateBuild(source.broken); await validateBuild(source.fixed);
  }
  function validProofSync(value, proof, requireLatest = true) {
    const current = candidate(value.id); const latest = records.list('proof', value.id).at(-1);
    if (!same(current, value) || (requireLatest && (!latest || latest.id !== proof.id)) || !same(records.get(proof.id), proof)
      || proof.outcome !== 'proved' || proof.status !== 'finished' || records.list('rejection', value.id).length)
      throw new AppError(409, 'check_review_changed', '候选、最新证明或拒绝记录已变化，请重新审阅。');
  }
  async function validateProof(value, proof, requireLatest = true, requireCurrentDefinition = true) {
    validProofSync(value, proof, requireLatest); await validateSource(value, requireCurrentDefinition);
    for (const id of proof.reportIds) {
      const evidence = await browserVerificationManager.proofEvidence(value.source.taskId, id, { candidateId: value.id, proofId: proof.id, side: id === proof.brokenReportId ? 'broken' : 'fixed' });
      if (evidence.sha256 !== proof.reportDigests[id]) throw new AppError(409, 'check_proof_changed', '双向证明报告已变化。');
    }
    validProofSync(value, proof, requireLatest);
  }
  function assertUnadopted(value) {
    if (store.projectSetups.revisions(value.setupId).some(revision => revision.config.engineering.projectChecks?.some(ref => ref.candidateId === value.id)))
      throw new AppError(409, 'check_already_adopted', '此候选已被配置采用；更新检查须从原返修提出新实现版本，已采用证明保持不变。');
  }
  const refFor = (value, proof) => ({ checkVersionId: hash({ candidate: value.id, definition: value.definition, proof: proof.digest }),
    candidateId: value.id, proofId: proof.id, proofDigest: proof.digest, definition: value.definition });
  function assertRunning(id, extra = null) {
    const run = records.get(id);
    if (closing || run.status !== 'running') throw new AppError(409, 'project_check_stopped', '项目检查已停止或服务正在关闭。');
    extra?.(); return run;
  }
  function finish(id, outcome, reason) {
    return records.update(id, run => {
      if (run.status === 'finished') return;
      retainChildReports(run);
      if (run.status === 'stopping' || closing) { outcome = 'unknown'; reason = '检查已停止，已有报告保留。'; }
      Object.assign(run, { status: 'finished', outcome, reason, finishedAt: now() });
      if (outcome === 'proved') run.digest = hash({ candidateId: run.candidateId, reportDigests: run.reportDigests, brokenReportId: run.brokenReportId, fixedReportId: run.fixedReportId });
    });
  }
  async function child(id, build, definition, purpose, authorize = null) {
    const assertAuthorized = ({ pendingId = null } = {}) => { assertRunning(id); authorize?.({ pendingId }); };
    assertAuthorized();
    const response = await browserVerificationManager.startArchivedCheck({ build, definition, purpose }, { assertAuthorized });
    records.update(id, run => { run.reportIds.push(response.report.id); if (purpose.side === 'broken') run.brokenReportId = response.report.id; if (purpose.side === 'fixed') run.fixedReportId = response.report.id; });
    try { assertAuthorized(); } catch (error) { await browserVerificationManager.cancel(build.taskId, response.report.id); throw error; }
    const report = await browserVerificationManager.wait(response.report.id);
    const evidence = await (purpose.kind === 'check-proof'
      ? browserVerificationManager.proofEvidence(build.taskId, report.id, purpose)
      : browserVerificationManager.taskEvidence(build.taskId, report.id, { source: 'task-check', runId: purpose.runId, configRevisionId: purpose.configRevisionId, checkVersionId: purpose.checkVersionId }));
    records.update(id, run => { run.reportDigests[report.id] = evidence.sha256; });
    assertAuthorized(); return report;
  }
  async function currentBuild(taskId, revisionId) {
    const task = store.getTask(taskId); const data = engineeringManager.list(taskId);
    const revision = data.revisions.find(item => item.scopeVersion === task.scopeVersion);
    if (task.status === 'archived' || !revision || revision.id !== revisionId || revision.stale) throw new AppError(409, 'check_revision_stale', '项目检查只能执行当前范围的最新成果。');
    const target = targets.find(item => item.id === revision.targetId);
    if (!target) throw new AppError(409, 'check_target_unavailable', '当前成果没有登记的检查目标。');
    if (beforeAction) await beforeAction({ taskId, targetId: revision.targetId, kind: 'engineering' });
    else if (projectSetupManager) await projectSetupManager.assertTaskCurrent(taskId, { kind: 'engineering', targetId: revision.targetId });
    const snapshot = await snapshotTarget(target);
    if (snapshot.digest !== revision.digest) throw new AppError(409, 'source_changed', '源码已偏离当前成果。');
    const build = data.operations.find(item => item.actionId === 'build' && item.revisionId === revision.id);
    if (!build || build.status !== 'succeeded' || build.exitCode !== 0 || !build.result?.artifactDigest) throw new AppError(409, 'check_build_required', '请先完成当前成果的最新构建。');
    const value = { taskId, targetId: revision.targetId, revisionId, buildOperationId: build.id, sourceDigest: revision.digest, artifactDigest: build.result.artifactDigest };
    await validateBuild(value);
    if (store.getTask(taskId).version !== task.version) throw new AppError(409, 'check_task_changed', '准备检查期间任务已变化。');
    return value;
  }
  function taskBinding(taskId) {
    const task = store.getTask(taskId);
    const revision = task.projectBinding ? store.projectSetups.revision(task.projectBinding.revisionId) : null;
    return { task, binding: task.projectBinding ?? null, checks: revision?.config.engineering.projectChecks ?? [] };
  }
  function taskRunSync(run, pendingId = null, authorize = null) {
    const bound = taskBinding(run.taskId);
    const setup = run.binding ? store.projectSetups.get(run.binding.setupId) : null;
    if (run.binding && (setup?.status !== 'active' || !setup.activeRevisionId
      || store.projectSetups.revision(setup.activeRevisionId).configDigest !== run.binding.configDigest))
      throw new AppError(409, 'project_check_config_changed', '项目检查期间生效配置已停用或变化。');
    if (bound.task.status === 'archived' || bound.task.scopeVersion !== run.scopeVersion || !same(bound.binding, run.binding) || !same(bound.checks, run.checks)
      || store.engineering.list(run.taskId).revisions.find(item => item.scopeVersion === run.scopeVersion)?.id !== run.build.revisionId
      || store.engineering.list(run.taskId).operations.find(item => item.actionId === 'build' && item.revisionId === run.build.revisionId)?.id !== run.build.buildOperationId)
      throw new AppError(409, 'project_check_binding_changed', '项目检查期间任务范围、配置或成果已变化。');
    for (const ref of run.checks) validProofSync(candidate(ref.candidateId), records.get(ref.proofId), false);
    authorize?.({ pendingId, ownedIds: run.reportIds });
  }
  const manager = {
    guardToken(taskId) {
      const bound = taskBinding(taskId);
      return hash({ binding: bound.binding, scopeVersion: bound.task.scopeVersion,
        setup: bound.binding ? store.projectSetups.get(bound.binding.setupId) : null,
        runs: records.list('task-run', taskId), refs: bound.checks.map(ref => ({ ref, proof: records.get(ref.proofId),
          latest: records.list('proof', ref.candidateId).at(-1), rejections: records.list('rejection', ref.candidateId) })) });
    },
    exportData(taskId = null) {
      const referenced = new Set();
      if (taskId) {
        for (const ref of taskBinding(taskId).checks) referenced.add(ref.candidateId);
        for (const run of records.list('task-run', taskId)) for (const ref of run.checks) referenced.add(ref.candidateId);
        for (const event of store.getTask(taskId).events) for (const binding of [event.previousBinding, event.nextBinding]) if (binding?.revisionId)
          for (const ref of store.projectSetups.revision(binding.revisionId).config.engineering.projectChecks ?? []) referenced.add(ref.candidateId);
      }
      const candidates = records.list('candidate').filter(value => store.canReadTask(value.source.taskId)
        && (!taskId || value.source.taskId === taskId || referenced.has(value.id)));
      const ids = new Set(candidates.map(value => value.id));
      return { candidates, proofs: records.list('proof').filter(value => ids.has(value.candidateId)), rejections: records.list('rejection').filter(value => ids.has(value.candidateId)), runs: taskId ? records.list('task-run', taskId) : records.list('task-run').filter(run => store.canReadTask(run.taskId)) };
    },
    activity(taskId) { return preparing.size || records.list('task-run', taskId).some(run => run.status !== 'finished')
      || records.list('proof').some(run => run.status !== 'finished' && candidate(run.candidateId).source.taskId === taskId) ? ['项目检查正在准备、证明或执行。'] : []; },
    receipt(requestId) { return { receipt: receipt(requestId) }; },
    async propose(taskId, payload) {
      const value = parseContractInput(proposeProjectCheckInputSchema, payload); const fingerprint = hash({ action: 'propose', taskId, ...value });
      const duplicate = receipt(value.requestId, fingerprint); if (duplicate) return { candidate: duplicate.result, reused: true };
      const task = store.getTask(taskId);
      if (task.status === 'archived') throw new AppError(409, 'task_archived', '归档任务不能提出项目检查。');
      const repair = store.acceptanceRepairs.get(taskId, value.repairId); const token = hash(repair);
      if (!task.projectBinding) throw new AppError(409, 'check_setup_required', '只有已绑定项目配置的任务可以提出项目检查。');
      if (repair.state.kind !== 'finished' || repair.state.outcome !== 'ready_for_acceptance' || repair.authorization.failure.kind !== 'browser')
        throw new AppError(409, 'check_adapter_unavailable', '首版只支持技术返修成功后的登记浏览器缺陷。');
      const failure = repair.authorization.failure;
      const brokenEvidence = await browserVerificationManager.taskEvidence(taskId, failure.id); const broken = brokenEvidence.report;
      if (broken.status !== 'failed' || broken.outcome !== 'failed' || !broken.checks.some(check => check.passed === false)) throw new AppError(409, 'check_source_invalid', '来源必须是明确断言失败的原浏览器报告。');
      const definition = scenarioDefinition(broken.scenarioId);
      const target = targets.find(item => item.id === broken.targetId);
      if ((target?.fixture ?? (target?.id === 'demo-demand' ? 'demo-demand-list' : null)) !== definition.fixtureId)
        throw new AppError(409, 'check_adapter_unavailable', '来源工程目标尚无此固定检查适配。');
      const last = repair.rounds.at(-1);
      const fixedReport = browserVerificationManager.taskReports(taskId).reports.filter(report => last.browserReportIds.includes(report.id)).find(report => report.scenarioId === broken.scenarioId && report.revisionId === last.revisionId && report.outcome === 'passed');
      if (!fixedReport) throw new AppError(409, 'check_source_invalid', '成功返修链中缺少同场景修复报告。');
      const fixedEvidence = await browserVerificationManager.taskEvidence(taskId, fixedReport.id); const fixed = fixedEvidence.report;
      if (fixed.targetId !== broken.targetId || fixed.revisionId === broken.revisionId || fixed.sourceDigest === broken.sourceDigest || fixed.artifactDigest === broken.artifactDigest) throw new AppError(409, 'check_source_invalid', '错误版与修复版必须是同目标的不同成果、源码和制品。');
      const source = { taskId, repairId: repair.id, repairDigest: token, checklistId: repair.authorization.checklistId,
        itemId: repair.authorization.itemId, itemText: repair.authorization.itemText, failedReportId: broken.id,
        failedReportDigest: brokenEvidence.sha256, fixedReportId: fixed.id, fixedReportDigest: fixedEvidence.sha256,
        failedAssertionIds: broken.checks.filter(check => check.passed === false && check.id !== 'page-errors' && definition.assertionIds.includes(check.id)).map(check => check.id), broken: buildFrom(broken), fixed: buildFrom(fixed) };
      if (!source.failedAssertionIds.length) throw new AppError(409, 'check_source_invalid', '原失败未对应登记断言。');
      await validateBuild(source.broken); await validateBuild(source.fixed);
      return records.atomic(() => {
        if (closing || store.getTask(taskId).status === 'archived' || hash(store.acceptanceRepairs.get(taskId, value.repairId)) !== token || !same(store.getTask(taskId).projectBinding, task.projectBinding)) throw new AppError(409, 'check_source_changed', '准备候选期间来源或配置已变化。');
        const prior = receipt(value.requestId, fingerprint); if (prior) return { candidate: prior.result, reused: true };
        const sourceKey = hash({ repairId: repair.id, definition });
        const existing = records.source(sourceKey);
        const result = existing ?? records.create('candidate', task.projectBinding.setupId, { setupId: task.projectBinding.setupId, version: 1, definition, source, createdAt: now(), requestId: value.requestId }, sourceKey);
        remember('propose', value.requestId, fingerprint, result); return { candidate: result, reused: Boolean(existing) };
      });
    },
    async prove(candidateId, payload) {
      const value = parseContractInput(projectCheckRequestIdInputSchema, payload); const fingerprint = hash({ action: 'prove', candidateId, ...value });
      const old = receipt(value.requestId, fingerprint); if (old) return { proof: old.result, reused: true };
      const source = candidate(candidateId); assertUnadopted(source);
      if (store.getTask(source.source.taskId).status === 'archived') throw new AppError(409, 'task_archived', '归档任务不能开始新证明。');
      if (records.list('proof', candidateId).some(run => run.status !== 'finished') || closing) throw new AppError(409, 'project_check_busy', '已有双向证明运行或服务正在关闭。');
      const stored = records.createProof({ candidateId, requestId: value.requestId, fingerprint, assertReady() {
        if (records.list('proof', candidateId).some(run => run.status !== 'finished') || closing) throw new AppError(409, 'project_check_busy', '已有双向证明运行。');
      }, data: { candidateId, requestId: value.requestId, version: 1, status: 'running', outcome: 'unknown',
        stage: 'broken', reportIds: [], reportDigests: {}, brokenReportId: null, fixedReportId: null, digest: null, reason: null, createdAt: now(), finishedAt: null } });
      if (stored.kind === 'reused') return { proof: stored.record, reused: true };
      const proof = stored.record;
      launches.dispatch(launches.created(proof), async run => {
        await validateSource(source); assertRunning(run.id);
        const authorize = () => { if (store.getTask(source.source.taskId).status === 'archived') throw new AppError(409, 'task_archived', '原任务已归档，双向证明停止。'); };
        authorize();
        const broken = await child(run.id, source.source.broken, source.definition, { kind: 'check-proof', candidateId, proofId: run.id, side: 'broken' }, authorize);
        if (broken.outcome === 'unknown') return finish(run.id, 'unknown', '错误版本运行结果未知，不能证明缺陷。');
        if (!source.source.failedAssertionIds.some(id => broken.checks.some(check => check.id === id && check.passed === false))) return finish(run.id, 'not-proved', '错误版本没有重现原失败断言。');
        records.update(run.id, current => { current.stage = 'fixed'; }); assertRunning(run.id);
        const fixed = await child(run.id, source.source.fixed, source.definition, { kind: 'check-proof', candidateId, proofId: run.id, side: 'fixed' }, authorize);
        if (fixed.outcome === 'unknown') return finish(run.id, 'unknown', '修复版本运行结果未知。');
        if (!same(broken.browserIdentity, fixed.browserIdentity)) return finish(run.id, 'unknown', '两次浏览器运行环境不同。');
        await validateSource(source); assertRunning(run.id); authorize();
        return finish(run.id, completeScenario(fixed, source.definition) ? 'proved' : 'not-proved', completeScenario(fixed, source.definition) ? '同一检查已重现原缺陷，修复版本全部通过。' : '修复版本未完整通过固定场景。');
      }, { canStart: () => !closing && records.get(proof.id).status === 'running' });
      return { proof: records.get(proof.id), reused: false };
    },
    async stopProof(candidateId, proofId, payload) {
      store.getTask(candidate(candidateId).source.taskId);
      const proof = records.get(proofId);
      if (proof.candidateId !== candidateId) throw badRequest('证明不属于此候选。');
      const stopped = await stop(proof, payload, 'stop-proof');
      return { proof: stopped.record, reused: stopped.reused };
    },
    async reject(candidateId, payload) {
      const value = parseContractInput(rejectProjectCheckInputSchema, payload); const fingerprint = hash({ action: 'reject', candidateId, ...value });
      const prior = receipt(value.requestId, fingerprint); if (prior) return { rejection: prior.result, reused: true };
      if (closing) throw new AppError(503, 'closing', '工作台正在停止。');
      const source = candidate(candidateId); assertUnadopted(source); if (store.getTask(source.source.taskId).status === 'archived') throw new AppError(409, 'task_archived', '归档任务不能追加拒绝记录。');
      return records.atomic(() => { const old = receipt(value.requestId, fingerprint); if (old) return { rejection: old.result, reused: true };
        const rejection = records.create('rejection', candidateId, { candidateId, reason: value.reason, createdAt: now() }); remember('reject', value.requestId, fingerprint, rejection); return { rejection, reused: false }; });
    },
    async list(setupId) {
      return { candidates: records.list('candidate', setupId).filter(value => store.canReadTask(value.source.taskId)).map(value => ({ ...value, proofs: records.list('proof', value.id), rejections: records.list('rejection', value.id),
        adoptedRevisions: store.projectSetups.revisions(setupId).filter(revision => revision.config.engineering.projectChecks?.some(ref => ref.candidateId === value.id)).map(revision => ({ id: revision.id, number: revision.number })) })) };
    },
    async adoption(setupId, candidateId) {
      const value = candidate(candidateId);
      store.getTask(value.source.taskId);
      if (value.setupId !== setupId) throw badRequest('候选不属于此项目。');
      const setup = store.projectSetups.get(setupId); const baseRevisionId = setup?.activeRevisionId ?? null;
      const inherited = baseRevisionId ? store.projectSetups.revision(baseRevisionId).config.engineering.projectChecks ?? [] : [];
      async function reviewFor(source) {
        const proof = records.list('proof', source.id).at(-1);
        if (!proof) throw new AppError(409, 'check_proof_required', '请先完成双向证明。');
        await validateProof(source, proof);
        return { setupId, candidateId: source.id, proofId: proof.id, checkRef: refFor(source, proof), proofVersion: proof.version,
          reviewToken: hash({ value: source, proof, rejections: records.list('rejection', source.id) }) };
      }
      const primary = await reviewFor(value); const reviews = [primary]; const replacements = []; const missingReplacements = [];
      const proposed = [];
      const originMatches = (left, right) => left.source.repairId === right.source.repairId
        && left.definition.scenarioId === right.definition.scenarioId && left.definition.fixtureId === right.definition.fixtureId;
      for (const ref of inherited) {
        const old = candidate(ref.candidateId);
        if (originMatches(old, value)) { await validateProof(old, records.get(ref.proofId), false, false); replacements.push({ previousCheckVersionId: ref.checkVersionId, candidateId: value.id }); continue; }
        if (same(scenarioDefinition(ref.definition.scenarioId), ref.definition)) { proposed.push(ref); continue; }
        await validateProof(old, records.get(ref.proofId), false, false);
        const replacement = records.list('candidate', setupId).findLast(entry => originMatches(entry, old)
          && same(entry.definition, scenarioDefinition(entry.definition.scenarioId)));
        const latest = replacement ? records.list('proof', replacement.id).at(-1) : null;
        if (!replacement || latest?.status !== 'finished' || latest.outcome !== 'proved' || records.list('rejection', replacement.id).length) {
          missingReplacements.push({ candidateId: old.id, taskId: old.source.taskId, repairId: old.source.repairId,
            scenarioId: old.definition.scenarioId, itemText: old.source.itemText,
            reason: store.getTask(old.source.taskId).status === 'archived'
              ? '原来源任务已归档，请先恢复原任务，再从成功返修提出当前实现版本并完成双向证明。'
              : '请从原成功返修提出当前实现版本，并完成双向证明后一次启用整组新检查。' });
          proposed.push(ref); continue;
        }
        const review = await reviewFor(replacement);
        if (!reviews.some(entry => entry.candidateId === review.candidateId)) reviews.push(review);
        replacements.push({ previousCheckVersionId: ref.checkVersionId, candidateId: replacement.id });
      }
      for (const review of reviews) proposed.push(review.checkRef);
      const checkRefs = [...new Map(proposed.map(ref => [ref.checkVersionId, ref])).values()].sort((a, b) => a.checkVersionId.localeCompare(b.checkVersionId));
      for (const review of reviews) manager.assertAdoption(review);
      if ((store.projectSetups.get(setupId)?.activeRevisionId ?? null) !== baseRevisionId)
        throw new AppError(409, 'setup_version_conflict', '核对期间生效配置已变化。');
      return { ...primary, baseRevisionId, checkRefs, reviews, replacements, missingReplacements,
        adoptions: reviews.map(review => { const source = candidate(review.candidateId); return {
          candidateId: source.id, proofId: review.proofId, proofDigest: review.checkRef.proofDigest,
          scenarioId: source.definition.scenarioId, itemText: source.source.itemText,
          taskId: source.source.taskId, repairId: source.source.repairId,
          replaces: replacements.filter(entry => entry.candidateId === source.id).map(entry => entry.previousCheckVersionId),
        }; }) };
    },
    assertAdoption(preview) {
      for (const review of preview.reviews ?? [preview]) {
        const value = candidate(review.candidateId); const proof = records.get(review.proofId); validProofSync(value, proof);
        if (hash({ value, proof, rejections: records.list('rejection', value.id) }) !== review.reviewToken)
          throw new AppError(409, 'check_review_changed', '整组检查的审阅依据已变化。');
      }
      return preview.checkRef;
    },
    async validateRefs(refs) {
      for (const ref of refs) { const value = candidate(ref.candidateId); const proof = records.get(ref.proofId); await validateProof(value, proof, false);
        if (!same(ref, refFor(value, proof))) throw new AppError(409, 'project_check_ref_changed', '配置引用的固定检查身份不一致。'); }
    },
    async runTaskChecks(taskId, payload, { assertAuthorized = null } = {}) {
      const value = parseContractInput(runTaskProjectChecksInputSchema, payload); const fingerprint = hash({ action: 'run', taskId, ...value });
      const old = receipt(value.requestId, fingerprint); if (old) return { run: old.result, reused: true };
      if (closing || records.list('task-run', taskId).some(run => run.status !== 'finished')) throw new AppError(409, 'project_check_busy', '已有任务项目检查运行。');
      preparing.add(value.requestId);
      try {
        assertAuthorized?.(); const bound = taskBinding(taskId);
        if (!bound.checks.length) throw new AppError(409, 'project_checks_not_required', '该任务绑定配置没有项目检查。');
        await manager.validateRefs(bound.checks); assertAuthorized?.();
        const build = await currentBuild(taskId, value.revisionId); assertAuthorized?.();
        const pending = { taskId, binding: bound.binding, scopeVersion: bound.task.scopeVersion, checks: bound.checks, build };
        taskRunSync(pending, null, assertAuthorized);
        if (closing) throw new AppError(409, 'host_interrupted', '服务正在停止。');
        const stored = records.createTaskRun({ taskId, requestId: value.requestId, fingerprint, assertReady() {
          if (records.list('task-run', taskId).some(item => item.status !== 'finished')) throw new AppError(409, 'project_check_busy', '已有任务项目检查运行。');
          taskRunSync(pending, null, assertAuthorized);
        }, data: { ...pending, requestId: value.requestId, version: 1, status: 'running', outcome: 'unknown', reportIds: [], reportDigests: {}, reason: null, createdAt: now(), finishedAt: null } });
        if (stored.kind === 'reused') return { run: stored.record, reused: true };
        const run = stored.record;
        const authorize = ({ pendingId = null } = {}) => taskRunSync(records.get(run.id), pendingId, assertAuthorized);
        launches.dispatch(launches.created(run), async current => {
          let failed = false;
          for (const ref of current.checks) {
            assertRunning(current.id); await currentBuild(taskId, current.build.revisionId); assertRunning(current.id); authorize();
            const report = await child(current.id, current.build, ref.definition, { kind: 'task-check', runId: current.id, configRevisionId: current.binding.revisionId, checkVersionId: ref.checkVersionId }, authorize);
            if (report.outcome === 'unknown') return finish(current.id, 'unknown', '项目检查执行结果未知，已停止剩余检查。');
            failed ||= !completeScenario(report, ref.definition);
          }
          await manager.validateRefs(current.checks); await currentBuild(taskId, current.build.revisionId); assertRunning(current.id); authorize();
          return finish(current.id, failed ? 'failed' : 'passed', failed ? '项目检查存在明确失败。' : '任务绑定的全部项目检查已通过，等待 Builder 验收。');
        }, { canStart: () => !closing && records.get(run.id).status === 'running' });
        return { run: records.get(run.id), reused: false };
      } finally { preparing.delete(value.requestId); }
    },
    async waitTaskRun(taskId, runId) { await launches.wait(runId); const run = records.get(runId); if (run.taskId !== taskId) throw badRequest('检查批次不属于该任务。'); return run; },
    async waitProof(proofId) { await launches.wait(proofId); return records.get(proofId); },
    async stopTaskRun(taskId, runId, payload) { const run = records.get(runId); if (run.taskId !== taskId) throw badRequest('检查批次不属于该任务。'); const stopped = await stop(run, payload, 'stop-run'); return { run: stopped.record, reused: stopped.reused }; },
    async taskView(taskId) {
      const bound = taskBinding(taskId); const runs = records.list('task-run', taskId).reverse(); const reasons = [];
      const current = runs.find(run => run.build.revisionId === store.engineering.list(taskId).revisions.find(item => item.scopeVersion === bound.task.scopeVersion)?.id && same(run.binding, bound.binding)) ?? null;
      let digest = null;
      if (bound.checks.length) {
        try { digest = await manager.assertTaskPassed(taskId); } catch (error) { reasons.push(error instanceof AppError ? error.message : '项目检查证据无法核对。'); }
      }
      return { required: bound.checks.length > 0, checks: bound.checks, binding: bound.binding, runs, current, blockedReasons: reasons, digest };
    },
    async assertTaskPassed(taskId, revisionId = null) {
      const bound = taskBinding(taskId); if (!bound.checks.length) return null;
      const revision = store.engineering.list(taskId).revisions.find(item => item.scopeVersion === bound.task.scopeVersion);
      const run = records.list('task-run', taskId).filter(item => item.build.revisionId === (revisionId ?? revision?.id) && same(item.binding, bound.binding)).at(-1);
      if (!run || run.status !== 'finished' || run.outcome !== 'passed' || !same(run.checks, bound.checks) || run.reportIds.length !== bound.checks.length)
        throw new AppError(409, 'project_checks_required', '任务绑定的完整项目检查尚未当前全部通过。');
      const token = hash(run); taskRunSync(run); await manager.validateRefs(bound.checks); await currentBuild(taskId, run.build.revisionId);
      for (let i = 0; i < run.checks.length; i++) {
        const ref = run.checks[i]; const evidence = await browserVerificationManager.taskEvidence(taskId, run.reportIds[i], { source: 'task-check', runId: run.id, configRevisionId: run.binding.revisionId, checkVersionId: ref.checkVersionId }); const report = evidence.report;
        if (evidence.sha256 !== run.reportDigests[report.id] || !same(report.definition, ref.definition)
          || report.buildOperationId !== run.build.buildOperationId || !completeScenario(report, ref.definition)) throw new AppError(409, 'project_checks_invalid', '项目检查报告缺失、身份不一致或不完整。');
      }
      taskRunSync(run);
      if (records.list('task-run', taskId).filter(item => item.build.revisionId === run.build.revisionId && same(item.binding, run.binding)).at(-1)?.id !== run.id || hash(records.get(run.id)) !== token) throw new AppError(409, 'project_checks_changed', '核对期间项目检查批次已变化。');
      return hash({ runId: run.id, token, reportDigests: run.reportDigests });
    },
    beginClose() { closing = true; launches.beginClose(); },
    async close() { closing = true; launches.beginClose(); if (launches.size()) for (const kind of ['proof', 'task-run']) for (const run of records.list(kind)) if (run.status !== 'finished') await stop(run, { requestId: `shutdown-${randomUUID()}` }, 'shutdown'); await launches.drain(); await Promise.allSettled([...pendingOperations]); },
  };
  async function stop(run, payload, action) {
    const value = parseContractInput(projectCheckRequestIdInputSchema, payload); const fingerprint = hash({ action, id: run.id, ...value });
    const prior = receipt(value.requestId, fingerprint); if (prior) return { record: prior.result, reused: true };
    records.atomic(() => { if (records.get(run.id).status !== 'finished') records.update(run.id, current => { current.status = 'stopping'; }); remember(action, value.requestId, fingerprint, run); });
    const current = records.get(run.id); const taskId = current.taskId ?? candidate(current.candidateId).source.taskId;
    for (const id of current.reportIds) await browserVerificationManager.cancel(taskId, id);
    if (launches.has(run.id)) await launches.wait(run.id); else if (current.status !== 'finished') finish(run.id, 'unknown', '运行停止。');
    return { record: records.get(run.id), reused: false };
  }
  for (const [name, method] of Object.entries(manager)) if (name !== 'close' && method.constructor.name === 'AsyncFunction') {
    manager[name] = async (...args) => {
      const promise = method(...args); pendingOperations.add(promise);
      try { return await promise; } finally { pendingOperations.delete(promise); }
    };
  }
  return manager;
}
