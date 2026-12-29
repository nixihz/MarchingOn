import { readdir, readFile, lstat, realpath } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';
import { feedbackDigest, feedbackObject, feedbackRequest, feedbackText } from './feedback-store.mjs';
import { defaultEngineeringTargets, snapshotEngineeringTarget } from './engineering-targets.mjs';

const manualSource = { id: 'manual-feedback', name: '有明确来源的人工反馈', kind: 'manual-feedback',
  environment: 'local-rehearsal', readOnly: true, limitations: ['报告由外部提交，身份关联不证明发布导致问题。'] };
const versionFields = ['taskId', 'manifestId', 'manifestDigest', 'revisionId', 'sourceDigest', 'artifactDigest',
  'buildOperationId', 'deliveryId', 'workspaceId', 'executionRef', 'providerRun'];
const outcomes = new Set(['reproduced', 'not-reproduced', 'passed', 'failed', 'unknown']);
const stamp = () => new Date().toISOString();
const hash = value => createHash('sha256').update(value).digest('hex');
const inside = (root, path) => { const part = relative(root, path); return part === '' || (!part.startsWith('..') && !isAbsolute(part)); };

function evidence(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) throw badRequest('至少提供一条可定位依据，最多十条。');
  return value.map(entry => {
    feedbackObject(entry, ['reference', 'sha256']);
    const reference = feedbackText(entry, 'reference', 2000);
    const sha256 = feedbackText(entry, 'sha256', 64);
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw badRequest('依据 sha256 必须是 64 位小写十六进制指纹。');
    return { reference, sha256 };
  });
}
function limitations(value) {
  if (!Array.isArray(value) || value.length > 20 || value.some(item => typeof item !== 'string' || item.length > 2000 || item.includes('\0')))
    throw badRequest('limitations 必须是有限的文字列表。');
  return value.map(item => item.trim()).filter(Boolean);
}
function versionHint(value) {
  feedbackObject(value, versionFields);
  const clean = {};
  for (const field of Object.keys(value)) clean[field] = feedbackText(value, field, 256);
  return clean;
}
function facts(value) {
  feedbackObject(value, ['viewportWidth', 'scrollWidth', 'clientWidth']);
  for (const field of Object.keys(value)) {
    if (!Number.isSafeInteger(value[field]) || value[field] < 0 || value[field] > 100000) throw badRequest('视口尺寸必须是有效像素数。');
  }
  return { ...value };
}
async function archivedDigest(directory, artifactRoot) {
  const root = await realpath(directory);
  if (!inside(await realpath(artifactRoot), root) || (await lstat(directory)).isSymbolicLink()) throw new Error();
  const entries = []; let bytes = 0;
  async function walk(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name); const info = await lstat(file);
      if (info.isSymbolicLink() || !inside(root, await realpath(file))) throw new Error();
      if (info.isDirectory()) await walk(file);
      else if (info.isFile()) {
        bytes += info.size;
        if (bytes > 100 * 1024 * 1024 || entries.length >= 10000) throw new Error();
        entries.push([relative(root, file), hash(await readFile(file))]);
      } else throw new Error();
    }
  }
  await walk(root);
  if (!entries.some(([path]) => path === 'index.html')) throw new Error();
  return hash(JSON.stringify(entries.sort((a, b) => a[0].localeCompare(b[0]))));
}

export function createFeedbackManager({ store, telemetry, cloud, artifactRoot,
  targets = defaultEngineeringTargets(), snapshotTarget = snapshotEngineeringTarget, beforeAction = null,
  browserVerificationManager = null } = {}) {
  const feedback = store.feedback;
  const targetsById = new Map(targets.map(target => [target.id, target]));
  const pendingCollections = new Map();
  const guard = async (taskId, actionId) => {
    if (beforeAction) await beforeAction({ taskId, kind: 'feedback', actionId });
  };
  function allSources() {
    return [manualSource, ...(telemetry?.sources() ?? []), ...(cloud?.sources() ?? [])];
  }
  function sourceFor(id) {
    const source = allSources().find(item => item.id === id);
    if (!source) throw badRequest('观测来源未登记。');
    return source;
  }
  function association(signal) {
    const hint = signal.versionHint ?? {};
    const unresolved = { status: 'unresolved', basis: [], limitations: ['尚未核实到工作台任务和固定成果，不据此推定因果。'] };
    if (!hint.manifestId) return hint.taskId || hint.revisionId
      ? { ...unresolved, status: 'candidate', limitations: ['缺少完整发布清单身份链，暂不归入任务。'] } : unresolved;
    let manifest; let revision; let build;
    try {
      store.getTask(hint.taskId);
      manifest = store.release.getManifest(hint.taskId, hint.manifestId);
      revision = store.engineering.getRevision(manifest.taskId, manifest.revisionId);
      build = store.engineering.getOperation(manifest.taskId, manifest.buildOperationId);
    } catch { return { ...unresolved, status: 'candidate', limitations: ['提供的发布引用不存在或归属不一致。'] }; }
    const expected = {
      taskId: manifest.taskId, manifestId: manifest.id, manifestDigest: manifest.digest,
      revisionId: revision.id, sourceDigest: revision.digest, artifactDigest: build.result?.artifactDigest,
    };
    const basis = Object.entries(expected).map(([field, value]) => ({ field, expected: value, observed: hint[field] ?? null, source: 'workbench-manifest-chain' }));
    const observedIdentityMatches = signal.origin !== 'collector' || (signal.state === 'ok'
      && signal.facts?.versionMatches === true && signal.facts?.mode === 'local-rehearsal');
    const consistent = observedIdentityMatches && build.revisionId === revision.id && build.actionId === 'build' && build.status === 'succeeded'
      && manifest.sourceDigest === revision.digest && manifest.artifactDigest === build.result?.artifactDigest
      && basis.every(entry => entry.expected && entry.expected === entry.observed);
    return {
      status: consistent ? 'exact' : 'candidate',
      ...(consistent ? { taskId: manifest.taskId, manifestId: manifest.id, revisionId: revision.id,
        sourceDigest: revision.digest, artifactDigest: manifest.artifactDigest } : {}),
      basis,
      limitations: consistent ? ['仅核实报告引用的版本身份；报告事实与发布因果尚需独立复现。'] : ['报告声称的身份字段与发布链不完整或不匹配，不能自动归属。'],
    };
  }
  function buildFor(taskId, revisionId, buildOperationId) {
    const revision = store.engineering.getRevision(taskId, revisionId);
    const build = store.engineering.getOperation(taskId, buildOperationId);
    if (build.revisionId !== revision.id || build.targetId !== revision.targetId || build.actionId !== 'build'
      || build.status !== 'succeeded' || !/^[a-f0-9]{64}$/.test(build.result?.artifactDigest ?? ''))
      throw new AppError(409, 'investigation_build_required', '调查必须引用该成果成功的固定产物构建。');
    return { revision, build };
  }
  async function verifyArchive(build) {
    try {
      const directory = resolve(artifactRoot, build.id);
      if (!inside(resolve(artifactRoot), directory) || await archivedDigest(directory, artifactRoot) !== build.result.artifactDigest) throw new Error();
    } catch { throw new AppError(409, 'investigation_artifact_changed', '被测固定产物缺失或指纹变化，不能采用报告。'); }
  }
  async function fresh(revision) {
    const target = targetsById.get(revision.targetId);
    if (!target) throw new AppError(409, 'investigation_target_unknown', '返修目标未登记。');
    const snapshot = await snapshotTarget(target);
    if (snapshot.digest !== revision.digest) throw new AppError(409, 'source_changed', '当前代码与返修成果不一致，请重新形成成果后复验。');
    if (store.getTask(revision.taskId).scopeVersion !== revision.scopeVersion || revision.stale)
      throw new AppError(409, 'revision_stale', '返修成果不属于当前任务范围。');
  }
  function original(incident) { return store.engineering.getRevision(incident.originTaskId, incident.originRevisionId); }
  function originalManifest(incident) {
    const manifest = store.release.getManifest(incident.originTaskId, incident.originManifestId);
    const revision = original(incident);
    const { build } = buildFor(incident.originTaskId, revision.id, manifest.buildOperationId);
    if (manifest.revisionId !== revision.id || manifest.sourceDigest !== revision.digest
      || manifest.artifactDigest !== build.result.artifactDigest)
      throw new AppError(409, 'origin_release_mismatch', '原发布清单与成果、构建或制品身份不一致。');
    return manifest;
  }
  function baselineFor(taskId, incident, payload) {
    const baseline = feedback.getInvestigation(taskId, incident.id, payload.baselineEvidenceId);
    const origin = original(incident);
    const manifest = originalManifest(incident);
    if (baseline.kind !== 'reproduction' || baseline.outcome !== 'reproduced' || baseline.recipeId !== payload.recipeId
      || baseline.revisionId !== origin.id || baseline.sourceDigest !== origin.digest || baseline.scopeVersion !== incident.scopeVersion
      || baseline.buildOperationId !== manifest.buildOperationId || baseline.artifactDigest !== manifest.artifactDigest)
      throw new AppError(409, 'reproduction_required', '返修复验必须引用本问题、同场景、旧成果已复现的依据。');
    return baseline;
  }
  async function browserReport(taskId, id) {
    if (!browserVerificationManager) throw new AppError(503, 'browser_report_unavailable', '本机浏览器报告连接器尚未启用。');
    const value = await browserVerificationManager.taskEvidence(taskId, id);
    const report = value.report;
    const checkIds = report.scenarioId === 'demo-list-recovery'
      ? ['initial-list', 'business-error', 'recovery-before-network', 'network-error', 'recovery', 'empty-list', 'page-errors']
      : report.scenarioId === 'demo-mobile-layout' ? ['initial-list', 'mobile-overflow', 'page-errors'] : null;
    if (!checkIds || report.mode !== 'local-fixture' || !report.finishedAt || report.errorCode
      || !['passed', 'failed'].includes(report.outcome) || !['succeeded', 'failed'].includes(report.status)
      || report.checks.length !== checkIds.length
      || checkIds.some(id => report.checks.filter(check => check.id === id && typeof check.passed === 'boolean').length !== 1)
      || (report.outcome === 'passed') !== report.checks.every(check => check.passed)
      || (report.status === 'succeeded') !== (report.outcome === 'passed') || !report.screenshots.length) {
      throw new AppError(409, 'browser_report_incomplete', '浏览器报告没有完整、终态明确的固定场景事实。');
    }
    return { ...value, recipeId: report.scenarioId === 'demo-list-recovery' ? 'demo-list-recovery' : 'demo-mobile-390' };
  }
  async function recheckBrowserEvidence(investigation) {
    if (investigation.origin !== 'browser-execution') return;
    const checked = await browserReport(investigation.browserReportTaskId, investigation.browserReportId);
    if (checked.sha256 !== investigation.browserReportDigest || checked.recipeId !== investigation.recipeId
      || checked.report.revisionId !== investigation.revisionId || checked.report.sourceDigest !== investigation.sourceDigest
      || checked.report.artifactDigest !== investigation.artifactDigest || checked.report.buildOperationId !== investigation.buildOperationId) {
      throw new AppError(409, 'browser_report_changed', '已引用的浏览器报告或版本身份发生变化。');
    }
  }
  return {
    sources: () => ({ sources: allSources().filter(source => !source.internalOnly) }),
    signals: () => feedback.listSignals(),
    list: taskId => feedback.list(taskId),
    async signal(payload) {
      feedbackObject(payload, ['sourceId', 'sourceEventId', 'requestId', 'occurredAt', 'title', 'summary', 'severity',
        'scenario', 'expected', 'actual', 'evidence', 'versionHint']);
      if (payload.sourceId !== 'manual-feedback') throw badRequest('人工提交只接受 manual-feedback 来源。');
      const requestId = feedbackRequest(payload);
      const occurredAt = new Date(payload.occurredAt);
      if (typeof payload.occurredAt !== 'string' || Number.isNaN(occurredAt.getTime())) throw badRequest('occurredAt 必须是有效时间。');
      if (!['info', 'warning', 'error', 'unknown'].includes(payload.severity)) throw badRequest('观测严重程度无效。');
      const values = {
        sourceId: payload.sourceId, sourceEventId: feedbackText(payload, 'sourceEventId', 256), requestId,
        occurredAt: occurredAt.toISOString(), kind: 'manual-feedback', environment: 'local-rehearsal',
        classification: 'real-observation', state: 'reported', origin: 'external-report',
        title: feedbackText(payload, 'title', 200), summary: feedbackText(payload, 'summary'),
        scenario: feedbackText(payload, 'scenario'), expected: feedbackText(payload, 'expected'), actual: feedbackText(payload, 'actual'),
        severity: payload.severity, evidence: evidence(payload.evidence), versionHint: versionHint(payload.versionHint),
        facts: {}, limitations: ['这是外部人工报告，尚未由工作台自动复现；版本关联只核实对象身份。'],
      };
      const fingerprint = feedbackDigest({ ...values, requestId: undefined });
      return feedback.addSignal(values, association(values), fingerprint);
    },
    async collect(sourceId, payload) {
      feedbackObject(payload, ['requestId', 'manifestId']);
      const requestId = feedbackRequest(payload);
      const source = sourceFor(sourceId);
      if (sourceId === 'manual-feedback' || source.internalOnly) throw badRequest('这个来源不开放公共自动采集。');
      if (payload.manifestId !== undefined) feedbackText(payload, 'manifestId', 128);
      const fingerprint = feedbackDigest({ sourceId, manifestId: payload.manifestId ?? null, collection: true });
      const taskId = payload.manifestId ? store.release.getManifestById(payload.manifestId).taskId : null;
      if (taskId) store.getTask(taskId);
      const prior = feedback.findSignalRequest(requestId, fingerprint);
      if (prior) return prior;
      if (pendingCollections.has(requestId)) {
        const pending = pendingCollections.get(requestId);
        if (pending.fingerprint !== fingerprint) throw new AppError(409, 'request_id_conflict', '采集请求标识已用于其他输入。');
        return pending.promise;
      }
      const adapter = telemetry?.sources().some(item => item.id === sourceId) ? telemetry : cloud;
      const promise = (async () => {
        if (taskId) await guard(taskId, 'collect');
        let value;
        try { value = await adapter.collect(sourceId, payload.manifestId === undefined ? {} : { manifestId: payload.manifestId }); }
        catch { value = { sourceId, kind: source.kind, environment: source.environment, classification: 'machine-observation',
          title: source.name, summary: '来源查询未完成，未推断业务故障。', severity: 'unknown', state: 'unavailable',
          observedAt: stamp(), occurredAt: null, facts: {}, versionHint: {}, evidence: [], limitations: ['来源连接器未能确认当前事实。'] }; }
        if (taskId) await guard(taskId, 'collect-result');
        const signal = { ...value, requestId, sourceId, sourceEventId: `collect:${requestId}`, origin: 'collector' };
        return feedback.addSignal(signal, association(signal), fingerprint);
      })().finally(() => pendingCollections.delete(requestId));
      pendingCollections.set(requestId, { fingerprint, promise });
      return promise;
    },
    async route(signalId, payload) {
      feedbackObject(payload, ['requestId', 'route', 'taskId', 'version', 'newTask']);
      feedbackRequest(payload);
      if (!['original-task', 'new-task'].includes(payload.route)) throw badRequest('反馈分流方式无效。');
      const prior = feedback.findRouteRequest(signalId, payload);
      if (prior) return prior;
      const signal = feedback.getSignal(signalId); const matched = feedback.getAssociation(signalId);
      if (matched.status !== 'exact' || payload.taskId !== matched.taskId) throw new AppError(409, 'signal_unassociated', '观测尚未精确关联原任务与成果，不能自动分流。');
      const origin = store.getTask(matched.taskId); const revision = store.engineering.getRevision(origin.id, matched.revisionId);
      if (payload.route === 'original-task' && revision.scopeVersion !== origin.scopeVersion)
        throw new AppError(409, 'signal_scope_changed', '原任务范围已变化，请明确新目标并建立关联任务。');
      if (payload.route === 'new-task') {
        feedbackObject(payload.newTask, ['projectId', 'title', 'goal', 'acceptance', 'owner', 'source']);
        if (payload.newTask.projectId !== origin.projectId) throw badRequest('新任务必须保留原协调项目归属。');
        for (const field of ['title', 'goal', 'acceptance']) feedbackText(payload.newTask, field, field === 'title' ? 200 : 10000);
      } else if (payload.newTask !== undefined) throw badRequest('回原任务时不接受新任务字段。');
      if (![signal.scenario, signal.expected, signal.actual].every(value => typeof value === 'string' && value.trim()))
        throw new AppError(409, 'signal_scenario_missing', '观测尚无可复现场景、预期与实际，请先记录有来源的具体反馈。');
      await guard(origin.id, 'route');
      return feedback.route(signalId, payload, { associationId: matched.id, originRevisionId: revision.id,
        originManifestId: matched.manifestId, title: signal.title, expected: signal.expected, actual: signal.actual, scenario: signal.scenario });
    },
    async investigate(taskId, incidentId, payload) {
      feedbackObject(payload, ['version', 'requestId', 'kind', 'revisionId', 'buildOperationId', 'recipeId',
        'baselineEvidenceId', 'outcome', 'facts', 'evidence', 'limitations']);
      feedbackRequest(payload);
      if (!['reproduction', 'repair-validation', 'effect-readback'].includes(payload.kind)) throw badRequest('调查种类未登记。');
      if (payload.recipeId !== 'demo-mobile-390'
        && !(payload.kind === 'effect-readback' && payload.recipeId === 'demo-list-recovery')) throw badRequest('调查场景未登记。');
      const prior = feedback.findInvestigationRequest(taskId, payload);
      if (prior) {
        if (prior.investigation.incidentId !== incidentId) throw new AppError(409, 'request_id_conflict', '此请求已经用于另一项问题。');
        return prior;
      }
      feedback.assertVersion(taskId, payload.version);
      const incident = feedback.getIncident(taskId, incidentId);
      await guard(taskId, 'investigate');
      if (incident.stale || (incident.status !== 'open' && payload.kind !== 'effect-readback'))
        throw new AppError(409, 'incident_not_current', '问题已关闭或范围变化，不能采用新处理依据。');
      const isOld = payload.kind === 'reproduction';
      const revisionTask = isOld ? incident.originTaskId : taskId;
      const { revision, build } = buildFor(revisionTask, payload.revisionId, payload.buildOperationId);
      const origin = original(incident);
      const registeredTarget = targetsById.get(revision.targetId);
      if ((registeredTarget?.fixture ?? (revision.targetId === 'demo-demand' ? 'demo-demand-list' : null)) !== 'demo-demand-list'
        || revision.targetId !== origin.targetId)
        throw new AppError(409, 'investigation_target_mismatch', '调查目标与原反馈成果不一致。');
      if (isOld && revision.id !== origin.id) throw new AppError(409, 'reproduction_version_mismatch', '旧版复现必须引用原关联成果。');
      if (isOld) {
        const manifest = originalManifest(incident);
        if (build.id !== manifest.buildOperationId || build.result.artifactDigest !== manifest.artifactDigest)
          throw new AppError(409, 'reproduction_artifact_mismatch', '旧版复现必须读取原发布清单指定的构建和制品，不能替换为同源码的另一次构建。');
      }
      if (!isOld && (revision.stale || revision.digest === origin.digest || revision.createdAt <= origin.createdAt))
        throw new AppError(409, 'repair_unchanged', '返修必须属于当前任务并形成实际源码变化的新成果。');
      await verifyArchive(build);
      if (!isOld) await fresh(revision);
      let values;
      if (payload.kind === 'effect-readback') {
        if (['outcome', 'facts', 'evidence', 'limitations'].some(key => payload[key] !== undefined))
          throw badRequest('效果回读由采集器核实，不接受自报结果或事实。');
        await guard(taskId, 'effect-readback');
        const observed = await telemetry.collect('engineering-preview-health', { taskId, revisionId: revision.id, buildOperationId: build.id });
        const hint = observed.versionHint ?? {};
        const matched = observed.state === 'ok' && observed.facts?.versionMatches === true && hint.taskId === taskId && hint.revisionId === revision.id
          && hint.sourceDigest === revision.digest && hint.artifactDigest === build.result.artifactDigest;
        values = { origin: 'collector', outcome: matched ? 'passed' : 'unknown', facts: observed.facts ?? {},
          evidence: observed.evidence ?? [], limitations: [...(observed.limitations ?? []),
            `只核实当前本机实例及版本可访问性，不代替${payload.recipeId === 'demo-mobile-390' ? '390px场景' : '原场景'}复验、业务验收或生产发布。`] };
        await verifyArchive(build);
        await fresh(revision);
      } else {
        if (!outcomes.has(payload.outcome)) throw badRequest('调查结果无效。');
        const measured = facts(payload.facts);
        if (payload.outcome !== 'unknown') {
          if (measured.viewportWidth !== 390 || measured.clientWidth !== 390 || !Number.isSafeInteger(measured.scrollWidth))
            throw badRequest('390px 场景必须提供 viewportWidth=390、clientWidth=390 和 scrollWidth。');
          const overflow = measured.scrollWidth > measured.clientWidth;
          const consistent = isOld
            ? payload.outcome === (overflow ? 'reproduced' : 'not-reproduced')
            : payload.outcome === (overflow ? 'failed' : 'passed');
          if (!consistent) throw badRequest('调查结论与390px尺寸事实不一致。');
        }
        if (!isOld) baselineFor(taskId, incident, payload);
        values = { origin: 'external-report', outcome: payload.outcome, facts: measured, evidence: evidence(payload.evidence),
          limitations: [...limitations(payload.limitations), '尺寸与截图来自外部执行报告，工作台未自动驱动浏览器。'] };
      }
      await guard(taskId, 'investigation-result');
      return feedback.addInvestigation(taskId, incidentId, payload, {
        kind: payload.kind, recipeId: payload.recipeId, baselineEvidenceId: payload.baselineEvidenceId ?? null,
        revisionId: revision.id, sourceDigest: revision.digest, buildOperationId: build.id, artifactDigest: build.result.artifactDigest,
        executorId: values.origin === 'collector' ? 'local-telemetry' : 'external-browser-report', ...values,
      });
    },
    async reverify(taskId, incidentId, payload) {
      feedbackObject(payload, ['version', 'requestId', 'actor', 'reason']);
      feedbackRequest(payload);
      const actor = feedbackText(payload, 'actor', 200);
      const reason = feedbackText(payload, 'reason', 2000);
      const prior = feedback.findReverificationRequest(taskId, incidentId, { ...payload, actor, reason });
      if (prior) return prior;
      feedback.assertVersion(taskId, payload.version);
      const incident = feedback.getIncident(taskId, incidentId);
      if (!incident.stale) throw new AppError(409, 'incident_not_stale', '问题已经属于当前范围，无需重新核实。');
      if (incident.status !== 'open') throw new AppError(409, 'incident_not_current', '已关闭的问题不能重新核实。');
      await guard(taskId, 'reverify');
      return feedback.reverify(taskId, incidentId, { ...payload, actor, reason });
    },
    async importBrowserReport(taskId, incidentId, payload) {
      feedbackObject(payload, ['version', 'requestId', 'kind', 'reportId', 'baselineEvidenceId']);
      feedbackRequest(payload);
      feedbackText(payload, 'reportId', 128);
      if (!['reproduction', 'repair-validation'].includes(payload.kind)) throw badRequest('只接受旧版复现或新版本原场景复验。');
      if (payload.kind === 'reproduction' && payload.baselineEvidenceId !== undefined) throw badRequest('旧版复现不接受其他基线。');
      const prior = feedback.findInvestigationRequest(taskId, payload);
      if (prior) {
        if (prior.investigation.incidentId !== incidentId) throw new AppError(409, 'request_id_conflict', '此请求已经用于另一项问题。');
        return prior;
      }
      feedback.assertVersion(taskId, payload.version);
      const incident = feedback.getIncident(taskId, incidentId);
      if (incident.stale || incident.status !== 'open') throw new AppError(409, 'incident_not_current', '问题已关闭或范围变化。');
      await guard(taskId, 'browser-report');
      const isOld = payload.kind === 'reproduction';
      const reportTaskId = isOld ? incident.originTaskId : taskId;
      const imported = await browserReport(reportTaskId, payload.reportId);
      const { report, recipeId } = imported;
      const { revision, build } = buildFor(reportTaskId, report.revisionId, report.buildOperationId);
      const origin = original(incident);
      if (report.targetId !== revision.targetId || revision.targetId !== origin.targetId
        || report.scopeVersion !== revision.scopeVersion || report.sourceDigest !== revision.digest
        || report.artifactDigest !== build.result.artifactDigest) {
        throw new AppError(409, 'browser_report_version_mismatch', '报告的任务、成果、源码、构建或制品身份不一致。');
      }
      let baseline = null;
      if (isOld) {
        const manifest = originalManifest(incident);
        if (revision.id !== origin.id || build.id !== manifest.buildOperationId || report.artifactDigest !== manifest.artifactDigest) {
          throw new AppError(409, 'reproduction_artifact_mismatch', '旧版报告必须来自原清单指定的成果与构建。');
        }
        const failures = recipeId === 'demo-list-recovery'
          ? ['business-error', 'network-error', 'recovery', 'empty-list'] : ['mobile-overflow'];
        if (report.outcome !== 'failed' || !report.checks.some(check => failures.includes(check.id) && !check.passed)) {
          throw new AppError(409, 'reproduction_not_failed', '旧版报告未复现该固定场景问题，不能登记为已复现。');
        }
      } else {
        if (revision.stale || report.stale || revision.digest === origin.digest || revision.createdAt <= origin.createdAt) {
          throw new AppError(409, 'repair_unchanged', '复验必须来自当前任务有实际源码变化的新成果。');
        }
        baseline = baselineFor(taskId, incident, { ...payload, recipeId });
        await recheckBrowserEvidence(baseline);
        await fresh(revision);
      }
      await verifyArchive(build);
      if (!isOld) await fresh(revision);
      await guard(taskId, 'browser-report-result');
      const current = await browserReport(reportTaskId, payload.reportId);
      if (current.sha256 !== imported.sha256) throw new AppError(409, 'browser_report_changed', '导入期间浏览器报告发生变化。');
      if (!isOld) await fresh(revision);
      await guard(taskId, 'browser-report-result');
      const prefix = `/api/tasks/${encodeURIComponent(reportTaskId)}/browser-verifications/${encodeURIComponent(report.id)}`;
      return feedback.addInvestigation(taskId, incidentId, payload, {
        kind: payload.kind, recipeId, baselineEvidenceId: baseline?.id ?? null,
        revisionId: revision.id, sourceDigest: revision.digest, buildOperationId: build.id, artifactDigest: report.artifactDigest,
        origin: 'browser-execution', executorId: 'local-playwright', outcome: isOld ? 'reproduced' : report.outcome,
        browserReportTaskId: reportTaskId, browserReportId: report.id, browserReportDigest: imported.sha256,
        facts: { scenarioId: report.scenarioId, observedAt: report.finishedAt, checks: report.checks },
        evidence: [{ reference: `${prefix}/artifacts/report.json`, sha256: imported.sha256 },
          ...report.screenshots.map(image => ({ reference: `${prefix}/artifacts/${image.fileName}`, sha256: image.sha256 }))],
        limitations: [...report.limitations, '报告由本机浏览器工具实际执行；仅作为固定场景依据，不生成业务批准。'],
      });
    },
    async resolve(taskId, incidentId, payload) {
      feedbackObject(payload, ['version', 'resolutionRevisionId', 'verificationId', 'repairValidationId']);
      feedback.assertVersion(taskId, payload.version);
      const incident = feedback.getIncident(taskId, incidentId);
      await guard(taskId, 'resolve');
      if (incident.stale || incident.status !== 'open') throw new AppError(409, 'incident_not_current', '问题已关闭或范围变化。');
      const revision = store.engineering.getRevision(taskId, payload.resolutionRevisionId); const origin = original(incident);
      if (revision.targetId !== origin.targetId || revision.digest === origin.digest || revision.createdAt <= origin.createdAt || revision.stale)
        throw new AppError(409, 'repair_unchanged', '解决问题必须引用当前任务有实际代码变化的新成果。');
      const verify = store.engineering.getOperation(taskId, payload.verificationId);
      if (verify.revisionId !== revision.id || verify.actionId !== 'verify' || verify.status !== 'succeeded' || verify.stale)
        throw new AppError(409, 'verification_required', '解决问题必须引用同一返修版本成功的固定回归检查。');
      const validation = feedback.getInvestigation(taskId, incidentId, payload.repairValidationId);
      if (validation.kind !== 'repair-validation' || validation.outcome !== 'passed' || validation.revisionId !== revision.id
        || validation.sourceDigest !== revision.digest || validation.scopeVersion !== incident.scopeVersion)
        throw new AppError(409, 'repair_validation_required', '解决问题必须引用该返修版本通过的同场景独立复验。');
      const baseline = baselineFor(taskId, incident, validation);
      await recheckBrowserEvidence(baseline);
      await recheckBrowserEvidence(validation);
      const { build } = buildFor(taskId, revision.id, validation.buildOperationId);
      if (build.result.artifactDigest !== validation.artifactDigest) throw new AppError(409, 'repair_validation_mismatch', '复验所指制品与构建不匹配。');
      await verifyArchive(build); await fresh(revision);
      await guard(taskId, 'resolve-result');
      return feedback.resolve(taskId, incidentId, payload);
    },
  };
}
