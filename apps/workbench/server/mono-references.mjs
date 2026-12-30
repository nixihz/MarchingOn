import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { knowledgeMaintainer, knowledgeReviewStatus } from './knowledge-review-status.mjs';
import { unmaintained } from './mono-setup.mjs';

export function reviewSource(store, source) {
  const { reviews, proposals } = store.knowledge.getSource(source.id);
  const review = reviews[0];
  return { state: knowledgeReviewStatus(source, review, new Date(), proposals), review, maintainer: knowledgeMaintainer(reviews) };
}

export function inspectReferences(store, sources) {
  const reads = new Map();
  const versions = new Map();
  async function read(sourceId) {
    versions.set(sourceId, store.knowledge.getSource(sourceId).version);
    const result = await sources.projectSource(sourceId);
    return { ...result, ...(result.source && reviewSource(store, result.source)) };
  }
  return {
    unchanged: () => [...versions].every(([id, version]) => store.knowledge.getSource(id).version === version),
    async entry(item, version, content = false) {
      const { id, path, sha256, scope, summary, sourceId } = item;
      const expected = { id, path, sha256, scope, summary, version, sourceId };
      if (!sourceId) return { ...expected, status: unmaintained(item) ? 'unmaintained' : 'available', ...(content && { content: item.content }) };
      if (!reads.has(sourceId)) reads.set(sourceId, read(sourceId));
      const current = await reads.get(sourceId);
      const { source, state, review, maintainer } = current;
      const reference = { ...expected, expectedSha256: sha256 };
      if (!source) return { ...reference, status: current.status, change: current.status === 'denied' ? 'access_lost' : current.status };
      const observed = { currentSha256: source.sha256, currentPath: source.path, reviewId: review?.id, maintainer };
      if (state === 'withdrawn') return { ...reference, ...observed, status: 'denied', change: 'withdrawn' };
      if (state !== 'current' && state !== 'unreviewed') return { ...reference, ...observed, status: 'conflict', change: state };
      if (source.sha256 !== sha256 || source.path !== path) return { ...reference, ...observed, status: 'conflict', change: 'changed' };
      return { ...expected, ...observed, status: 'available', ...(content && { content: source.content }) };
    },
  };
}

export function workflowSteps(workflows, ids) {
  return workflows.flatMap(flow => flow.steps.flatMap(step => step.entries.filter(id => ids.has(id))
    .map(entryId => ({ workflowId: flow.id, workflowTitle: flow.title, workflowVersion: flow.version, stepId: step.id, entryId }))));
}

export function gapAction(reference, project) {
  if (!reference.sourceId) return { instruction: '请项目维护者补充手册，并发布可用的资料。' };
  if (reference.change === 'access_lost') return { instruction: '请项目维护者核对来源授权或更换可共享的来源。历史指纹仍可核对。' };
  return { instruction: '到复用中心核对来源和维护者，提交可公开的说明。维护者重新采集、评审并发布手册。',
    suggestedRead: { tool: 'get_knowledge_source', arguments: { project, sourceId: reference.sourceId } } };
}

export async function workflowGaps(snapshot, reader, project) {
  const steps = workflowSteps(snapshot.workflows, new Set(snapshot.entries.map(entry => entry.id)));
  const refs = new Set(steps.map(step => step.entryId));
  const gaps = await Promise.all(snapshot.entries.filter(item => refs.has(item.id)).map(item => reader.entry(item, snapshot.manualVersion)));
  return gaps.filter(item => item.status !== 'available' && item.status !== 'unmaintained')
    .map(item => ({ ...item, steps: steps.filter(step => step.entryId === item.id), resolution: gapAction(item, project) }));
}

export function basisPublication(store, basis) {
  const publication = store.mono.read(Math.max(basis.manualVersion, basis.workflowVersion));
  if (publication?.manualVersion !== basis.manualVersion) return null;
  const flow = publication.workflows.find(item => item.id === basis.workflowId && item.version === basis.workflowVersion);
  return flow ? { publication, flow } : null;
}

const identity = item => item && [item.sourceId, item.sha256, item.path, item.scope, item.summary];
const forWorkflow = (publication, flow, reader) => {
  const ids = new Set(flow?.steps.flatMap(step => step.entries));
  return Promise.all(publication.entries.filter(item => ids.has(item.id)).map(item => reader.entry(item, publication.manualVersion)));
};

export async function compareBasis(store, sources, task, basis) {
  if (!basis) return { changes: { status: 'untracked' } };
  const saved = basisPublication(store, basis);
  const main = store.mono.read();
  const flow = main?.workflows.find(item => item.id === basis.workflowId);
  const currentBasis = flow ? { manualVersion: main.manualVersion, workflowId: flow.id, workflowVersion: flow.version } : null;
  const reader = inspectReferences(store, sources);
  const [original, current] = await Promise.all([
    saved ? forWorkflow(saved.publication, saved.flow, reader) : [],
    flow ? forWorkflow(main, flow, reader) : [],
  ]);
  const ids = new Set([...original, ...current].map(item => item.id));
  const differences = [...ids].flatMap(id => {
    const from = original.find(item => item.id === id) ?? null;
    const to = current.find(item => item.id === id) ?? null;
    if (from?.status === 'available' && to?.status === 'available' && isDeepStrictEqual(identity(from), identity(to))) return [];
    const change = !to ? 'removed' : !from ? 'added' : to.change ?? from.change ?? (to.status !== 'available' ? to.status : 'published_change');
    const gap = to?.status !== 'available' ? to : from?.status !== 'available' ? from : null;
    return [{ id, change, original: from, current: to,
      originalSteps: workflowSteps(saved ? [saved.flow] : [], new Set([id])), currentSteps: workflowSteps(flow ? [flow] : [], new Set([id])),
      ...(gap && { resolution: gapAction(gap, store.project.id) }) }];
  });
  const gaps = original.filter(item => item.status !== 'available');
  const status = !saved || differences.length || flow?.version !== basis.workflowVersion ? 'review' : 'current';
  const choices = ['retain', ...(currentBasis && !isDeepStrictEqual(basis, currentBasis) && current.every(item => item.status === 'available') ? ['adopt'] : [])];
  const token = createHash('sha256').update(JSON.stringify({ id: task.id, scope: task.scopeVersion, basis, currentBasis, original, current })).digest('hex');
  const recorded = task.records?.findLast(item => item.scopeVersion === task.scopeVersion && item.basisChange);
  const reviewed = recorded?.basisChange.token === token && recorded.basisChange.choice === 'retain';
  const changes = { status, original, current, gaps, changedEntries: differences.map(item => item.id), differences,
    originalBasis: basis, currentBasis, originalPublication: saved ? 'available' : 'missing', currentManualVersion: main?.manualVersion ?? null,
    currentWorkflowVersion: flow?.version ?? null,
    ...(status === 'review' && { review: { token, choices, ...(reviewed && { recordId: recorded.id }) } }),
    ...(recorded && { lastReview: { ...recorded.basisChange, recordId: recorded.id, reason: recorded.reason } }),
  };
  return { changes, unchanged: () => store.mono.read()?.revision === main?.revision && reader.unchanged() };
}

export function knowledgeReferences(store, sourceId) {
  const main = store.mono.read();
  const affected = snapshot => new Set(snapshot?.entries.filter(entry => entry.sourceId === sourceId).map(entry => entry.id));
  const cache = new Map();
  const work = (store.listTasks?.() ?? []).flatMap(task => {
    const seen = new Set();
    return (task.records ?? []).flatMap(({ basis, scopeVersion }) => {
      if (!basis) return [];
      const key = JSON.stringify(basis);
      const scopeKey = `${scopeVersion}:${key}`;
      if (seen.has(scopeKey)) return [];
      seen.add(scopeKey);
      if (!cache.has(key)) cache.set(key, basisPublication(store, basis));
      const saved = cache.get(key);
      const steps = saved ? workflowSteps([saved.flow], affected(saved.publication)) : [];
      return steps.length ? [{ taskId: task.id, taskCode: task.taskCode, taskTitle: task.title, scopeVersion, basis, steps }] : [];
    });
  });
  return { workflowSteps: main ? workflowSteps(main.workflows, affected(main)) : [], work };
}
