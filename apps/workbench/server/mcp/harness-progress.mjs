import { summarizeWork } from '../../contracts/work-records.ts';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { deliveryOutcomeViewSchema } from '../../contracts/delivery-outcome.ts';
import { acceptanceDataSchema } from '../../contracts/workbench.ts';
import { contextTargetOptionsSchema } from '../../contracts/context-targets.ts';
import { accepted, needsContextTargets, settled, workflowProgress } from '../../contracts/workflow-progress.ts';

export const taskSummary = ({ id, taskCode, projectId, title, status, owner, version, scopeVersion, updatedAt, workOnly }) =>
  ({ id, ...(taskCode ? { taskCode } : {}), projectId, title, status, owner, version, scopeVersion, updatedAt, ...(workOnly ? { workOnly } : {}) });
export const pendingDecisions = task => task.decisions.filter(decision =>
  decision.scopeVersion === task.scopeVersion && !decision.stale && !decision.freshnessStale && !decision.answer);
export const analysisSummary = ({ id, role, parentRunId, bundleId, status, requestId, error, stale, freshnessStale }) =>
  ({ id, role, parentRunId, bundleId, status, requestId, error, stale, freshnessStale });

export function completionPending(work) {
  if (!work.unresolved.length) return;
  return work.unresolved.map(item => {
    const retry = item.id && item.kind === 'acceptance' && work.closed.some(record => record.id === item.id);
    return item.reason + '「' + item.text + '」' + (retry ? '，请用 recheckOf 引用 ' + item.id + ' 重新验收。' : '');
  }).join('、');
}

export function statusAdvice(task, work) {
  if (task.status === 'completed' && work.unresolved.length) return { reason: completionPending(work) };
  if (task.status === 'completed' || task.status === 'archived') return { reason: '保留现有状态，仅按用户要求重新推进。' };
  const pending = completionPending(work);
  if (task.visibility !== 'private') return { reason: '旧任务沿用原权限，先核对任务归属。' };
  const update = (status, reason) => ({ reason, ...(task.status === status ? {} : {
    update: { project: task.projectId, taskId: task.id, version: task.version, status },
  }) });
  if (work.blockers.length) return update('blocked', '阻塞确实阻止推进时，标记为已阻塞。');
  if (pending && work.unresolved.some(item => item.id || item.kind !== 'acceptance' || task.checklistPending)) return { reason: pending };
  if (task.status === 'blocked') {
    if (work.closed.some(item => item.kind === 'blocker'))
      return update('active', '阻塞已关闭，确认实际恢复执行后标记为进行中。');
    return { reason: '核对原阻塞原因，实际恢复执行后再标记为进行中。' };
  }
  if (task.status === 'draft' && !work.records.some(item => ['progress', 'artifact'].includes(item.kind)))
    return { reason: '仅记录目标或计划时保留草稿，实际开始执行后标记为进行中。' };
  return update('active', '实际执行中标记为进行中。目标达成且必要验证和人工验收通过后，才可标记为已完成。');
}

export function workSummary(task) {
  const work = summarizeWork(task);
  const { group, latest, next, blockers, conflicts, basis } = work;
  return { group, latest, next, blockers, conflicts, basis, unresolved: work.unresolved, statusAdvice: statusAdvice(task, work) };
}

function nextWorkItem(work) {
  if (work.group === '阻塞') return work.blockers[0];
  if (work.group === '待决定') return work.next.find(item => item.attention === 'decision');
  if (work.group === '待验收') return work.next.find(item => item.attention === 'acceptance')
    ?? work.unresolved.find(item => item.kind === 'acceptance');
  if (work.group === '进行中') return work.next[0];
}

function rows(data, key) {
  if (!Array.isArray(data[key])) throw new Error('工作台未返回可核对的列表。');
  return data[key];
}

function recordForTask(schema, data, taskId) {
  const record = schema.parse(data);
  if (record.taskId !== taskId) throw new Error('工作台返回的记录不属于此任务。');
  return record;
}

export async function readAcceptance(api, path, task) {
  return recordForTask(acceptanceDataSchema, await api(`${path}/acceptance`), task.id);
}

export async function readProgress(path, link, api, signal, materialsOnly = false) {
  const { task } = await api(path);
  const url = link(task);
  if (task.workOnly) {
    const work = workSummary(task);
    const next = nextWorkItem(work);
    const value = {
      task: { ...taskSummary(task), url }, work, stages: [], pendingDecisions: pendingDecisions(task),
      nextStep: next ? { id: next.id, title: work.group, action: next.text } : null,
      earlierPending: [], references: { basis: work.basis }, readErrors: [],
    };
    return observed(value);
  }
  const [bundles, runs, engineering, incidents, browser, acceptance, implementations] = await Promise.allSettled([
    api(`${path}/bundles`).then(data => rows(data, 'bundles')),
    materialsOnly ? null : api(`${path}/runs`).then(data => rows(data, 'runs')),
    materialsOnly ? null : api(`${path}/engineering`).then(data => ({ revisions: rows(data, 'revisions'), operations: rows(data, 'operations'),
      feedback: rows(data, 'feedback') })),
    materialsOnly ? null : api(`${path}/incidents`).then(data => ({ incidents: rows(data, 'incidents'), investigations: rows(data, 'investigations') })),
    materialsOnly ? null : api(`${path}/browser-verifications`).then(data => rows(data, 'reports').filter(report => report.evidenceUse.kind === 'task')),
    materialsOnly ? null : readAcceptance(api, path, task),
    materialsOnly ? null : api(`${path}/implementations?view=progress`).then(data => rows(data, 'runs')),
  ]);
  signal.throwIfAborted();
  const checkedBundles = settled(bundles);
  const checkedAcceptance = settled(acceptance);
  const [contextTargets, delivery] = await Promise.allSettled([
    needsContextTargets(task, checkedBundles)
      ? api(`${path}/context-targets`).then(data => recordForTask(contextTargetOptionsSchema, data, task.id)) : null,
    accepted(checkedAcceptance.value, task)
      ? api(`${path}/delivery-outcomes`).then(data => recordForTask(deliveryOutcomeViewSchema, data, task.id)) : null,
  ]);
  signal.throwIfAborted();
  const { task: latest } = await api(path);
  if (task.version !== latest.version)
    return { versionChanged: true };
  const data = { bundles: checkedBundles, contextTargets: settled(contextTargets), runs: settled(runs), engineering: settled(engineering),
    delivery: settled(delivery), incidents: settled(incidents), browser: settled(browser), acceptance: checkedAcceptance,
    implementations: settled(implementations) };
  const progress = workflowProgress(task, data, null, false, materialsOnly);
  const stages = progress.stages.map(({ id, title, owner, state, label, summary, details, action, implementationEntry }) =>
    ({ id, title, owner, state, label, summary, details, action, ...(implementationEntry ? { implementationEntry } : {}) }));
  const value = {
    task: { ...taskSummary(task), url },
    work: workSummary(task),
    stages,
    nextStep: stages.find(stage => stage.id === progress.suggested?.id) ?? null,
    earlierPending: progress.earlierPending.map(stage => stage.id),
    pendingDecisions: pendingDecisions(task),
    references: {
      bundleId: progress.bundle?.id ?? null, revisionId: progress.revision?.id ?? null,
      analyst: progress.analyst ? analysisSummary(progress.analyst) : null,
      reviewer: progress.reviewer ? analysisSummary(progress.reviewer) : null,
      operations: progress.operations.slice(0, 20).map(({ id, actionId, status }) => ({ id, actionId, status })),
      browserReports: progress.latestScenarios.map(({ id, scenarioId, status, outcome }) => ({ id, scenarioId, status, outcome })),
      handoffId: progress.delivery?.currentHandoffId ?? null, outcomeId: progress.delivery?.currentOutcomeId ?? null,
    },
    readErrors: Object.entries(data).flatMap(([source, read]) => read.error ? [{ source, message: read.error }] : []),
  };
  return observed(value);
}

function observed(value) {
  return { observation: createHash('sha256').update(JSON.stringify(value)).digest('hex'), ...value };
}

export async function waitForProgress({ since, timeoutMs }, read, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const bounded = AbortSignal.any([signal, timeout]);
  let progress = null;
  try {
    while (!bounded.aborted) {
      const current = await read(bounded);
      if (!current.versionChanged) {
        progress = current;
        if (current.observation !== since) return { status: 'changed', progress };
      }
      await delay(1500, undefined, { signal: bounded });
    }
  } catch (error) {
    if (!timeout.aborted || signal.aborted) throw error;
  }
  return { status: 'timeout', progress };
}
