import { randomUUID } from 'node:crypto';
import { AppError } from '../../errors.mjs';
import { confirmAcceptanceInputSchema, judgeAcceptanceInputSchema, receiptRequestIdSchema } from '../../../contracts/workbench.ts';
import { parseContractInput } from '../../contract-validation.mjs';

const now = () => new Date().toISOString();
const key = ref => `${ref.kind}:${ref.id}`;
function reasoned(evidence, reasons) {
  return { ...evidence, available: reasons.length === 0, reason: reasons.join(' ') || null };
}

export function createAcceptanceManager({ store, engineeringManager = null, browserVerificationManager = null, projectCheckManager = null }) {
  const currentRevision = task => store.engineering.list(task.id).revisions.find(item => item.scopeVersion === task.scopeVersion) ?? null;
  function evidenceToken(taskId, revisionId) {
    return JSON.stringify({ operations: store.engineering.list(taskId).operations.filter(item => item.revisionId === revisionId),
      reports: browserVerificationManager?.taskReports(taskId).reports.filter(item => item.revisionId === revisionId) ?? [],
      projectChecks: projectCheckManager?.guardToken(taskId) ?? null });
  }
  async function candidates(task, revision) {
    const token = evidenceToken(task.id, revision?.id);
    if (!revision) return { evidence: [], token, operations: [] };
    const engineering = store.engineering.list(task.id);
    const operations = engineering.operations.filter(item => item.revisionId === revision.id);
    const results = operations.filter(item => ['verify', 'build'].includes(item.actionId)).map(item => {
      const reasons = [];
      if (item.scopeVersion !== task.scopeVersion || item.targetId !== revision.targetId) reasons.push('证据范围或工程目标不匹配。');
      if (operations.find(other => other.actionId === item.actionId)?.id !== item.id) reasons.push('已有更新的同类工程检查。');
      const result = item.status === 'succeeded' && item.exitCode === 0 && !item.error ? 'pass'
        : item.status === 'failed' && item.exitCode !== null && item.exitCode !== 0 ? 'fail' : 'unverified';
      if (['queued', 'running'].includes(item.status)) reasons.push('工程检查仍在执行。');
      return reasoned({ kind: 'engineering', id: item.id, title: item.actionId === 'verify' ? '固定回归' : '构建',
        summary: item.result?.report || item.error || `${item.actionId} · ${item.status}`, result, origin: 'recorded',
        revisionId: revision.id, scopeVersion: item.scopeVersion }, reasons);
    });
    await Promise.all(results.filter(item => item.kind === 'engineering' && item.title === '构建' && item.result === 'pass').map(async item => {
      if (!engineeringManager) { Object.assign(item, reasoned(item, ['当前服务未配置固定构建产物核验。'])); return; }
      try { item.sha256 = (await engineeringManager.evidence(task.id, item.id)).sha256; }
      catch (error) { Object.assign(item, reasoned(item, [error instanceof AppError ? error.message : '固定构建产物无法核对。'])); }
    }));
    for (const item of task.evidence) {
      const reasons = [];
      if (item.scopeVersion !== task.scopeVersion) reasons.push('人工证据适用范围已变化。');
      if (item.artifactVersion !== revision.id && item.artifactVersion !== revision.digest) reasons.push('人工证据未精确标注当前成果 ID 或完整源码摘要。');
      results.push(reasoned({ kind: 'manual', id: item.id, title: item.title, summary: `${item.source}${item.notes ? ` · ${item.notes}` : ''}`,
        result: item.result === 'pass' || item.result === 'fail' ? item.result : 'unverified', origin: 'manual',
        revisionId: revision.id, scopeVersion: item.scopeVersion }, reasons));
    }
    if (browserVerificationManager) {
      const reports = browserVerificationManager.taskReports(task.id).reports;
      await Promise.all(reports.filter(item => item.revisionId === revision.id).map(async report => {
        const reasons = []; let sha256;
        if (report.scopeVersion !== task.scopeVersion || report.targetId !== revision.targetId || report.sourceDigest !== revision.digest)
          reasons.push('浏览器报告的范围、工程目标或源码摘要不匹配。');
        if (reports.find(other => other.revisionId === revision.id && other.scenarioId === report.scenarioId)?.id !== report.id)
          reasons.push('已有更新的同场景浏览器报告。');
        const build = operations.find(item => item.id === report.buildOperationId);
        if (!build || build.actionId !== 'build' || build.status !== 'succeeded' || build.result?.artifactDigest !== report.artifactDigest
          || operations.find(item => item.actionId === 'build')?.id !== build.id
          || !results.find(item => item.kind === 'engineering' && item.id === build.id)?.available)
          reasons.push('浏览器报告缺少匹配的固定构建。');
        try { sha256 = (await browserVerificationManager.taskEvidence(task.id, report.id)).sha256; }
        catch (error) { reasons.push(error instanceof AppError ? error.message : '浏览器报告或截图无法核对。'); }
        const result = report.status === 'succeeded' && report.outcome === 'passed' && report.checks.length > 0
          && report.checks.every(check => check.passed) ? 'pass' : report.outcome === 'failed' ? 'fail' : 'unverified';
        results.push(reasoned({ kind: 'browser', id: report.id, title: `浏览器场景 · ${report.scenarioId}`,
          summary: report.error || `${report.checks.length} 项场景检查 · ${report.status}`, result, origin: 'recorded',
          revisionId: revision.id, scopeVersion: report.scopeVersion, ...(sha256 ? { sha256 } : {}) }, reasons));
      }));
    }
    if (evidenceToken(task.id, revision.id) !== token)
      throw new AppError(409, 'acceptance_evidence_changed', '核对期间证据记录已变化，请保留输入并刷新。');
    return { evidence: results, token, operations };
  }

  function bindings(task, checklist, revision, judgment) {
    const reasons = [];
    if (judgment.scopeVersion !== task.scopeVersion) reasons.push('任务范围已变化。');
    if (!checklist || judgment.checklistId !== checklist.id) reasons.push('已有新的确认清单。');
    if (!revision || judgment.revisionId !== revision.id) reasons.push('已有新的成果，或当前范围尚无成果。');
    return reasons;
  }
  async function captureCurrent(taskId) {
    // 文件核验期间允许其他请求推进任务，变化时重新读取整份投影，避免混合两个修订。
    for (let attempt = 0; attempt < 3; attempt++) {
      const task = store.getTask(taskId);
      const { checklists, judgments } = store.acceptance.records(taskId);
      const checklist = checklists.at(-1) ?? null;
      const revision = currentRevision(task);
      let evidence; let token; let operations;
      try { ({ evidence, token, operations } = await candidates(task, revision)); }
      catch (error) { if (error.code === 'acceptance_evidence_changed') continue; throw error; }
      if (store.getTask(taskId).version !== task.version || currentRevision(task)?.id !== revision?.id
        || evidenceToken(taskId, revision?.id) !== token) continue;
      const requiredChecks = task.projectBinding ? store.projectSetups.revision(task.projectBinding.revisionId).config.engineering.projectChecks ?? [] : [];
      const projectChecks = projectCheckManager ? await projectCheckManager.taskView(taskId)
        : requiredChecks.length ? { required: true, checks: requiredChecks, binding: task.projectBinding, runs: [], current: null,
          digest: null, blockedReasons: ['项目检查模块不可用，不能确认完整检查结果。'] } : null;
      if (store.getTask(taskId).version !== task.version || evidenceToken(taskId, revision?.id) !== token) continue;
      const byEvidence = new Map(evidence.map(item => [key(item), item]));
      const latest = new Map();
      for (const judgment of judgments) latest.set(`${judgment.checklistId}:${judgment.itemId}`, judgment.id);
      const history = judgments.map(judgment => {
        const invalidReasons = bindings(task, checklist, revision, judgment);
        if (judgment.verdict === 'pass' && projectChecks?.required && (!projectChecks.digest || judgment.projectChecksDigest !== projectChecks.digest)) invalidReasons.push('绑定项目检查未当前全部通过，或检查证据已变化。');
        if (latest.get(`${judgment.checklistId}:${judgment.itemId}`) !== judgment.id) invalidReasons.push('已有更新的业务判断。');
        for (const saved of judgment.evidence) {
          const current = byEvidence.get(key(saved));
          if (!current || !current.available) invalidReasons.push(current?.reason || '关联证据不属于当前成果。');
          else if (current.result !== saved.result || current.sha256 !== saved.sha256) invalidReasons.push('关联证据的结果或文件摘要已变化。');
        }
        return { ...judgment, effective: invalidReasons.length === 0, invalidReasons: [...new Set(invalidReasons)] };
      });
      const items = (checklist?.items ?? []).map(item => {
        const judgment = history.findLast(entry => entry.checklistId === checklist.id && entry.itemId === item.id) ?? null;
        return { ...item, status: judgment?.effective ? judgment.verdict : 'unverified', judgment,
          invalidReasons: judgment?.invalidReasons ?? [] };
      });
      const summary = { total: items.length, pass: 0, fail: 0, unverified: 0, needs_judgment: 0 };
      for (const item of items) summary[item.status]++;
      const view = { taskId, taskVersion: task.version, scopeVersion: task.scopeVersion, readOnly: task.status === 'archived',
        currentRevision: revision, checklist, checklistStale: Boolean(checklist && checklist.scopeVersion !== task.scopeVersion),
        items, evidence, checklists, judgments: history, summary, projectChecks };
      return { view, operations, assertUnchanged() {
        if (store.getTask(taskId).version !== task.version || currentRevision(task)?.id !== revision?.id
          || evidenceToken(taskId, revision?.id) !== token)
          throw new AppError(409, 'acceptance_evidence_changed', '当前成果或验收依据已变化，请刷新后重新核对。');
      } };
    }
    throw new AppError(409, 'acceptance_changed', '核对期间任务连续变化，请刷新验收记录。');
  }
  async function view(taskId) { return (await captureCurrent(taskId)).view; }
  async function result(taskId, saved) {
    const acceptance = await view(taskId);
    const task = store.getTask(taskId);
    if (task.version !== acceptance.taskVersion)
      throw new AppError(409, 'acceptance_changed', '验收已保存，但读取结果期间任务更新；请核对原请求回执。');
    return { task, acceptance, ...saved };
  }
  return {
    view,
    captureCurrent,
    receipt(taskId, requestId) {
      parseContractInput(receiptRequestIdSchema, requestId);
      return { task: store.getTask(taskId), receipt: store.acceptance.receipt(taskId, requestId) };
    },
    async confirm(taskId, payload) {
      const input = parseContractInput(confirmAcceptanceInputSchema, payload);
      const existing = store.acceptance.existing(taskId, 'checklist', input);
      if (existing) return result(taskId, { receipt: existing, reused: true });
      const saved = store.acceptance.write(taskId, 'checklist', input, (task, records) => {
        const sourceAcceptance = task.acceptance;
        const acceptance = input.items.join('\n');
        if (acceptance !== task.acceptance) { task.acceptance = acceptance; task.scopeVersion++; }
        const checklist = { id: randomUUID(), number: records.checklists.length + 1, scopeVersion: task.scopeVersion,
          confirmedAt: now(), confirmedBy: input.confirmedBy, sourceAcceptance,
          items: input.items.map(text => ({ id: randomUUID(), text })) };
        records.checklists.push(checklist);
        task.events.push({ id: randomUUID(), type: 'acceptance.checklist.confirmed', createdAt: now(),
          message: `${input.confirmedBy} 确认了第 ${checklist.number} 版验收清单，共 ${checklist.items.length} 条。` });
        return checklist.id;
      });
      return result(taskId, saved);
    },
    async judge(taskId, payload) {
      const input = parseContractInput(judgeAcceptanceInputSchema, payload);
      const existing = store.acceptance.existing(taskId, 'judgment', input);
      if (existing) return result(taskId, { receipt: existing, reused: true });
      const task = store.getTask(taskId);
      const revision = currentRevision(task);
      const { evidence: candidatesList, token } = await candidates(task, revision);
      const available = new Map(candidatesList.map(item => [key(item), item]));
      const evidence = input.evidence.map(ref => {
        const item = available.get(key(ref));
        if (!item || !item.available) throw new AppError(409, 'acceptance_evidence_invalid', item?.reason || '证据不属于当前任务与成果。');
        return item;
      });
      if (input.verdict === 'pass' && (!evidence.length || evidence.some(item => item.result !== 'pass')))
        throw new AppError(409, 'acceptance_pass_requires_evidence', '通过须引用至少一份已通过的当前成果证据，失败或未知证据不能支持通过。');
      if (input.verdict === 'pass' && !projectCheckManager && task.projectBinding
        && store.projectSetups.revision(task.projectBinding.revisionId).config.engineering.projectChecks?.length)
        throw new AppError(409, 'project_checks_unavailable', '项目检查模块不可用，不能保存业务通过。');
      const projectChecksDigest = input.verdict === 'pass' && projectCheckManager ? await projectCheckManager.assertTaskPassed(taskId, revision?.id) : null;
      const saved = store.acceptance.write(taskId, 'judgment', input, (current, records) => {
        if (evidenceToken(taskId, revision?.id) !== token)
          throw new AppError(409, 'acceptance_evidence_changed', '保存前证据记录已变化，请保留输入并刷新。');
        const checklist = records.checklists.at(-1);
        if (!checklist || checklist.id !== input.checklistId || checklist.scopeVersion !== current.scopeVersion
          || !checklist.items.some(item => item.id === input.itemId))
          throw new AppError(409, 'acceptance_checklist_stale', '清单或条件已变化，请基于当前范围重新确认清单。');
        const latest = currentRevision(current);
        if (!latest || latest.id !== input.revisionId || latest.id !== revision?.id)
          throw new AppError(409, 'acceptance_revision_stale', '只能判断当前任务范围的最新成果。');
        const judgment = { id: randomUUID(), checklistId: checklist.id, itemId: input.itemId, scopeVersion: current.scopeVersion,
          revisionId: latest.id, verdict: input.verdict, judgedBy: input.judgedBy, rationale: input.rationale,
          createdAt: now(), evidence, ...(projectChecksDigest ? { projectChecksDigest } : {}) };
        records.judgments.push(judgment);
        current.events.push({ id: randomUUID(), type: 'acceptance.judgment.recorded', createdAt: now(),
          message: `${input.judgedBy} 记录验收业务判断「${input.verdict}」，关联 ${evidence.length} 份证据。` });
        return judgment.id;
      });
      return result(taskId, saved);
    },
  };
}
