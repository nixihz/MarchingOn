import * as z from 'zod';
import { summarizeWork } from '../../contracts/work-records.ts';
import { recordFields } from '../work-input.mjs';
import { taskSummary } from './harness-progress.mjs';
import { branchId, gitLink, listBranches } from './branch-tools.mjs';

const project = z.string().trim().min(1).max(200);
const query = z.string().trim().min(1).max(1000);
const taskId = z.string().regex(/^[\w-]{1,128}$/);
const page = z.int().nonnegative().optional();
const mono = (api, operation, params) => api('/api/mono/' + operation + '?' + new URLSearchParams(params));

const normalize = value => value.trim().toLowerCase().replace(/\s+/gu, ' ');
const searchTerm = value => normalize(value).replace(/^(?:请|帮我|接着|继续|一下|昨天|上次|那个|的|\s)+/u, '');

function rank(task, term) {
  if (!term || /^(?:工作|任务|进展|事项)$/u.test(term)) return 1;
  const target = [task.title, task.goal, task.source, task.owner, task.taskCode].join(' ').toLowerCase();
  if (target.includes(term)) return 1000;
  if (term.includes(task.title.toLowerCase())) return 900;
  const words = new Set(term.match(/[a-z0-9_-]{2,}/gu));
  for (let i = 1; i < term.length; i++) {
    const pair = term.slice(i - 1, i + 1);
    if (/^[\u3400-\u9fff]{2}$/u.test(pair)) words.add(pair);
  }
  const hits = [...words].filter(word => target.includes(word)).length;
  return hits >= 2 ? hits : 0;
}

function candidates(tasks, goal, link, { preferTitle = false } = {}) {
  const pool = tasks.filter(task => task.status !== 'archived');
  const term = searchTerm(goal);
  const describe = task => ({ ...taskSummary(task), visibility: task.visibility ?? 'legacy',
    goal: task.goal.slice(0, 200), source: task.source, url: link(task) });
  if (preferTitle && goal) {
    // 先保留完整标题中的“继续”等原词，再尝试去掉口语前缀。相关工作推荐仍允许弱匹配。
    for (const title of [normalize(goal), term]) {
      const exact = pool.filter(task => normalize(task.title) === title);
      if (exact.length) return exact.map(describe);
    }
  }
  return pool.map(task => ({ task, score: rank(task, term) }))
    .filter(match => match.score > 0).sort((a, b) => b.score - a.score)
    .map(({ task }) => describe(task));
}

async function inspectEntries(api, projectId, version, ids, selector = {}) {
  const result = [];
  for (let i = 0; i < ids.length; i += 5) {
    const batch = await Promise.all(ids.slice(i, i + 5).map(async id => {
      const entry = await mono(api, 'entry', { project: projectId, version, id, ...selector });
      return { id, status: entry.status, path: entry.path, sha256: entry.sha256, version,
        sourceId: entry.sourceId, scope: entry.scope, summary: entry.summary };
    }));
    result.push(...batch);
  }
  return result;
}

async function context({ project, goal, workflowId, knowledgeBranchId, git }, api, scope) {
  if (git) {
    const match = await listBranches({ git }, api, scope);
    const selected = knowledgeBranchId ? match.branches.find(branch => branch.id === knowledgeBranchId)
      : match.status === 'matched' ? match.branches[0] : undefined;
    if (!selected) return { ...match, status: knowledgeBranchId ? 'no_match' : match.status,
      guidance: '请核对仓库和 Git 分支，明确选择知识分支或主干。未读取任何手册或流程。' };
    knowledgeBranchId = selected.id;
  }
  const selector = knowledgeBranchId ? { branch: knowledgeBranchId } : {};
  const [found, { tasks }] = await Promise.all([mono(api, 'discover', { project, goal, ...selector }), api('/api/tasks')]);
  const candidate = workflowId ? found.workflows.find(flow => flow.id === workflowId)
    : found.status === 'matched' ? found.candidates[0] : undefined;
  const related = candidates(tasks, goal, scope.link);
  const result = { project: found.project, manualVersion: found.manualVersion,
    ...(knowledgeBranchId ? { knowledgeBranchId, branchVersion: found.manualVersion } : {}),
    relatedTasks: related.slice(0, 5), relatedCount: related.length };
  if (!candidate) return { ...result, status: workflowId ? 'no_match' : found.status,
    candidates: found.candidates, workflows: found.workflows, entries: found.entries,
    guidance: '结合适用条件核对意图。目标有歧义时说明差异，请用户确认。' };
  const workflow = await mono(api, 'workflow', { project: found.project, id: candidate.id, version: candidate.version, ...selector });
  const ids = [...new Set(workflow.steps.flatMap(step => step.entries))];
  const references = await inspectEntries(api, found.project, found.manualVersion, ids, selector);
  return { ...result, status: 'matched', workflow,
    ...(knowledgeBranchId ? {} : { basis: { manualVersion: found.manualVersion, workflowId: workflow.id, workflowVersion: workflow.version } }),
    entries: found.entries.filter(entry => ids.includes(entry.id)), references,
    gaps: references.filter(item => item.status !== 'available'),
    guidance: knowledgeBranchId ? '用 get_mono_entry 传 branch=knowledgeBranchId 和 version=branchVersion 读原文。分支不是正式依据，不要将其版本传给 record_progress 的 basis。'
      : '按需用 get_mono_entry 读取原文。仅引用可用依据。简单咨询只读，持续工作先核对已有任务，按节点记录进展。' };
}

async function changes(api, task, basis) {
  if (!basis) return { status: 'untracked' };
  const project = task.projectId;
  const [current, workflow] = await Promise.all([
    mono(api, 'discover', { project, goal: task.goal || task.title }),
    mono(api, 'workflow', { project, id: basis.workflowId, version: basis.workflowVersion }),
  ]);
  const next = current.workflows.find(item => item.id === basis.workflowId);
  const ids = [...new Set(workflow.steps.flatMap(step => step.entries))];
  const original = await inspectEntries(api, project, basis.manualVersion, ids);
  const changedEntries = [];
  if (current.manualVersion !== basis.manualVersion) {
    const available = ids.filter(id => current.entries.some(entry => entry.id === id));
    const latest = await inspectEntries(api, project, current.manualVersion, available);
    for (const entry of original) {
      const item = latest.find(row => row.id === entry.id);
      if (!item || item.status !== 'available' || item.sha256 !== entry.sha256 || item.path !== entry.path
          || item.scope !== entry.scope || item.summary !== entry.summary || item.sourceId !== entry.sourceId)
        changedEntries.push(entry.id);
    }
  }
  const gaps = original.filter(entry => entry.status !== 'available');
  const changed = gaps.length || changedEntries.length || next?.version !== basis.workflowVersion;
  return { status: changed ? 'review' : 'current', original, gaps, changedEntries,
    currentManualVersion: current.manualVersion, currentWorkflowVersion: next?.version ?? null };
}

export function registerWorkTools(tool) {
  tool('get_context', '按项目和目标读取适用流程、相关工作、资料目录与缺口。可按语义显式选 workflowId。只读。',
    { project, goal: query, workflowId: taskId.optional(), knowledgeBranchId: branchId.optional(), git: gitLink.optional() }, context);

  tool('record_progress', '在关键节点追加个人工作记录。已有任务传 taskId 和 scopeVersion，首次用 title 和 goal。旧任务标记为 legacy，另建个人任务并用 source 引用。仅记录已确认决定，建议作为待办。不会开始执行或确认验收。',
    recordFields, async (input, api, { link }) => {
      const { task, recordId, reused } = await api('/api/work/records', input);
      return { task: taskSummary(task), url: link(task), recordId, reused, conflicts: summarizeWork(task).conflicts };
    }, false);

  tool('resume_work', '按 taskId 或关键词 query 接续工作。多个候选先确认。返回原版本、变化、决定、成果、阻塞与下一步。可用 historyOffset 回查原记录。',
    { taskId: taskId.optional(), query: query.optional(), historyOffset: page, offset: page },
    async ({ taskId, query, historyOffset = 0, offset = 0 }, api, { link }) => {
      if (!taskId) {
        const { tasks } = await api('/api/tasks');
        const matches = candidates(tasks, query ?? '', link, { preferTitle: true });
        if (matches.length !== 1) return { status: matches.length ? 'ambiguous' : 'no_match',
          candidates: matches.slice(offset, offset + 10), total: matches.length };
        taskId = matches[0].id;
      }
      const { task } = await api('/api/tasks/' + taskId);
      const summary = summarizeWork(task);
      const history = [...(task.records ?? [])].reverse();
      const { records, ...state } = summary;
      const changesSince = await changes(api, task, summary.basis);
      return { status: 'found', task: { ...taskSummary(task), visibility: task.visibility ?? 'legacy', goal: task.goal, acceptance: task.acceptance,
        source: task.source, url: link(task) }, ...state, changes: changesSince,
        decisions: records.filter(item => item.kind === 'decision' && !summary.conflicts.includes(item.topic)),
        artifacts: records.filter(item => item.kind === 'artifact'),
        priorDecisions: task.decisions.filter(item => item.answer && !item.stale && !item.freshnessStale),
        history: history.slice(historyOffset, historyOffset + 20),
        nextHistoryOffset: history.length > historyOffset + 20 ? historyOffset + 20 : null };
    });

  tool('list_my_work', '按待决定、待验收、阻塞、进行中与归档顺序查看我的工作。旧库任务标明原范围。',
    { offset: page }, async ({ offset = 0 }, api, { link }) => {
      const { tasks } = await api('/api/tasks');
      const items = tasks.map(task => {
        const { group, rank, latest, pending, conflicts, next, blockers } = summarizeWork(task);
        return { ...taskSummary(task), visibility: task.visibility ?? 'legacy', url: link(task),
          group, rank, latest, pending, conflicts, next, blockers };
      }).sort((a, b) => a.rank - b.rank);
      return { items: items.slice(offset, offset + 20), total: items.length,
        nextOffset: items.length > offset + 20 ? offset + 20 : null };
    });
}
