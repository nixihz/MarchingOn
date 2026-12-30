import { workDate } from './work-date.mjs';
import * as z from 'zod';
import { summarizeWork } from '../../contracts/work-records.ts';
import { recordFields } from '../work-input.mjs';
import { taskSummary, statusAdvice } from './harness-progress.mjs';
import { branchId, gitLink, listBranches } from './branch-tools.mjs';

const project = z.string().trim().min(1).max(200);
const query = z.string().trim().min(1).max(1000);
const taskId = z.string().regex(/^[\w-]{1,128}$/);
const timeZone = z.string().trim().max(100).optional().describe('工作日期时区，默认 Asia/Shanghai。');
const page = z.int().nonnegative().optional();
const mono = (api, operation, params) => api('/api/mono/' + operation + '?' + new URLSearchParams(params));

const normalize = value => value.trim().toLowerCase().replace(/\s+/gu, ' ');
const searchTerm = value => normalize(value).replace(/^(?:请|帮我|接着|继续|一下|上次|那个|的|\s)+/u, '');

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

function candidates({ tasks, asOf }, goal, link, zone, preferTitle = false) {
  const day = workDate(goal, asOf, zone);
  if (day.clarification) return day;
  const visible = tasks.filter(task => task.status !== 'archived');
  const pool = visible.filter(day.includes);
  const term = searchTerm(day.query);
  const result = day.dateRange ? { dateRange: day.dateRange } : {};
  const describe = task => ({ ...taskSummary(task), visibility: task.visibility ?? 'legacy',
    goal: task.goal.slice(0, 200), source: task.source, url: link(task) });
  const codes = [...new Set(term.match(/(?<![a-z0-9_-])[a-z][a-z0-9]{0,11}-[1-9]\d{2,15}(?![a-z0-9_-])/gu) ?? [])];
  const numbered = pool.filter(task => codes.includes(task.taskCode?.toLowerCase()));
  const conflicts = visible.filter(task => codes.includes(task.taskCode?.toLowerCase()) && !day.includes(task));
  if (conflicts.length) {
    result.dateConflicts = conflicts.map(task => task.taskCode);
    result.clarification = '编号对应的工作记录与指定日期不符，请核对日期或明确指定 taskId。';
    return { ...result, matches: numbered.map(describe) };
  }
  if (preferTitle && goal) {
    for (const title of [normalize(goal), term]) {
      const exact = pool.filter(task => normalize(task.title) === title);
      // 完整标题可能包含 HTTP-500 等字样，若同时命中其他任务编号则交给用户选择。
      if (exact.length && !codes.includes(title)) return { ...result, matches: [...new Set([...exact, ...numbered])].map(describe) };
    }
  }
  if (codes.length && (preferTitle || day.dateRange || numbered.length)) {
    const missingCodes = codes.filter(code => !numbered.some(task => task.taskCode.toLowerCase() === code));
    return { ...result, matches: numbered.map(describe), missingCodes };
  }
  return { ...result, matches: pool.map(task => ({ task, score: rank(task, term) }))
    .filter(match => match.score > 0).sort((a, b) => b.score - a.score)
    .map(({ task }) => describe(task)) };
}

async function inspectEntries(api, projectId, version, ids, selector = {}) {
  const result = [];
  for (let i = 0; i < ids.length; i += 5) {
    const batch = await Promise.all(ids.slice(i, i + 5).map(async id => {
      const entry = await mono(api, 'entry', { project: projectId, version, id, metadata: 1, ...selector });
      return { id, status: entry.status, path: entry.path, sha256: entry.sha256, version,
        sourceId: entry.sourceId, scope: entry.scope, summary: entry.summary, change: entry.change };
    }));
    result.push(...batch);
  }
  return result;
}

async function context({ project, goal, timeZone, workflowId, knowledgeBranchId, git }, api, scope) {
  if (git) {
    const match = await listBranches({ git }, api, scope);
    const selected = knowledgeBranchId ? match.branches.find(branch => branch.id === knowledgeBranchId)
      : match.status === 'matched' ? match.branches[0] : undefined;
    if (!selected) return { ...match, status: knowledgeBranchId ? 'no_match' : match.status,
      guidance: '请核对仓库和 Git 分支，明确选择知识分支或主干。未读取任何手册或流程。' };
    knowledgeBranchId = selected.id;
  }
  const selector = knowledgeBranchId ? { branch: knowledgeBranchId } : {};
  const [found, listing, reuse] = await Promise.all([
    mono(api, 'discover', { project, goal, ...selector }), api('/api/tasks'),
    api('/api/templates?' + new URLSearchParams({ goal })).catch(error => {
      if (error.data?.code === 'reuse_unavailable') return {};
      throw error;
    }),
  ]);
  const candidate = workflowId ? found.workflows.find(flow => flow.id === workflowId)
    : found.status === 'matched' ? found.candidates[0] : undefined;
  const { matches: related, missingCodes, ...filters } = candidates(listing, goal, scope.link, timeZone);
  const reason = workflowId ? (candidate ? '已指定当前项目的「' + candidate.title + '」。' : '指定流程不在当前项目版本中。') : found.reason;
  const result = { ...filters, reason, project: found.project, manualVersion: found.manualVersion,
    ...(missingCodes?.length ? { missingCodes } : {}),
    ...(!filters.clarification && related.length === 1 && !missingCodes?.length ? { suggestedRead: { tool: 'resume_work', arguments: { project: found.project, taskId: related[0].id } } } : {}),
    ...(knowledgeBranchId ? { knowledgeBranchId, branchVersion: found.manualVersion } : {}),
    relatedTasks: related.slice(0, 5), relatedCount: related.length, relatedTemplates: reuse.relatedTemplates ?? [] };
  if (!candidate) return { ...result, status: workflowId ? 'no_match' : found.status,
    gaps: found.gaps, candidates: found.candidates, workflows: found.workflows, entries: found.entries,
    guidance: '未选定流程。先核对相关任务，按适用条件选择 workflowId。仅在意图不明确时请用户确认，不要据此新建任务。' };
  const workflow = await mono(api, 'workflow', { project: found.project, id: candidate.id, version: candidate.version, ...(candidate.templateId || !knowledgeBranchId ? { methods: 1 } : {}), ...selector });
  const ids = [...new Set(workflow.steps.flatMap(step => step.entries))];
  const references = await inspectEntries(api, found.project, found.manualVersion, ids, selector);
  return { ...result, status: 'matched', workflow,
    ...(knowledgeBranchId ? {} : { basis: { manualVersion: found.manualVersion, workflowId: workflow.id, workflowVersion: workflow.version } }),
    entries: found.entries.filter(entry => ids.includes(entry.id)), references,
    gaps: references.filter(item => item.status !== 'available').map(item => found.gaps.find(gap => gap.id === item.id && gap.status === item.status) ?? item),
    ...(found.gaps.some(gap => gap.steps) && { affectedSteps: found.gaps.flatMap(gap => gap.steps ?? []) }),
    guidance: references.some(item => item.status === 'unmaintained')
      ? '引用的是初始化提示。请先在项目手册补充仓库职责与业务规则，不能用提示作为业务依据。'
      : knowledgeBranchId ? '用 get_mono_entry 传 branch=knowledgeBranchId 和 version=branchVersion 读原文。分支不是正式依据，不要将其版本传给 record_progress 的 basis。'
      : '按需用 get_mono_entry 读取原文。仅引用可用依据。简单咨询只读，持续工作先核对已有任务，按节点记录进展。' };
}

function resumeGuidance(task, summary, changesSince) {
  if (task.visibility !== 'private') return '旧任务按原权限读取。需保存个人进展时先查重，另建个人任务并用 source 引用原链接。';
  if (task.status === 'completed' && summary.unresolved.length) return '人工状态已完成，仍有未结项。先核对 unresolved，按负责人结论处理，保留原状态。';
  if (task.status === 'archived' || task.status === 'completed') return '先报告原结果和未验证项。仅按用户明确要求重新推进。';
  if (changesSince.review?.recordId) return '已确认保留原依据。缺口仍需处理，不能把失效原文当作依据。';
  if (changesSince.status === 'review') return '先核对 changes 的原依据、当前依据及缺口。取得确认后可用 record_progress 的 basisReview 保留原依据或采用可用的新版。';
  if (summary.conflicts.length) return '先核对冲突决定，确认后用 correction 修正原记录。';
  if (summary.group === '待决定' || summary.group === '待验收') return '列出待确认事项和依据，交由负责人判断。';
  if (summary.group === '阻塞') return '先核对阻塞原因与原回执，处理后用 correction 关闭对应阻塞。';
  return '按原目标、已确认决定和有效待办继续。只读查询不追加记录。';
}

function titleWarning(task, records) {
  const uniqueVersion = text => {
    const versions = new Set(text.match(/\b\d+\.\d+\.\d+\b/gu));
    if (versions.size === 1) return versions.values().next().value;
  };
  const version = uniqueVersion(task.title);
  if (!version) return;
  const artifact = records.findLast(record => record.kind === 'artifact');
  if (!artifact) return;
  const artifactVersion = uniqueVersion(`${artifact.text} ${artifact.reference ?? ''}`);
  if (artifactVersion && artifactVersion !== version) return {
    message: '标题与最近成果提到的版本不同，请核对实际范围。仅按用户明确要求修改标题。',
    titleVersion: version, artifactVersion, recordId: artifact.id,
    update: { project: task.projectId, taskId: task.id, version: task.version },
  };
}

export function registerWorkTools(tool) {
  tool('get_context', '新目标先查流程、相关工作、资料和缺口。核对适用条件后可指定 workflowId。已有任务优先用 resume_work。只读。',
    { project, goal: query, timeZone, workflowId: taskId.optional(), knowledgeBranchId: branchId.optional(), git: gitLink.optional() }, context);

  tool('record_progress', '按授权记关键节点。接续沿用 resume_work 的 recordScope，首次用 title 和 goal。legacy 另建个人任务并用 source 引用。阻塞用 blocker，待决定或待验收用 next_step 和 attention。成果需 reference，决定需 topic 和 reason。依据切换或确认保留用 basisReview。返回 statusAdvice，追加记录不会直接改变状态。',
    recordFields, async (input, api, { link }) => {
      const { task, recordId, reused } = await api('/api/work/records', input);
      const summary = summarizeWork(task);
      return { task: taskSummary(task), url: link(task), recordId, reused, conflicts: summary.conflicts,
        ...(!reused ? { statusAdvice: statusAdvice(task, summary) } : {}) };
    }, false);

  tool('resume_work', '接续或查询已有工作首选。传 taskId 或用 query 查编号、标题、关键词、今天、昨天或 YYYY-MM-DD。多项先确认。核对原目标、版本变化、决定、成果、阻塞与待办。只读。',
    { taskId: taskId.optional(), query: query.optional(), timeZone, historyOffset: page, offset: page },
    async ({ taskId, query, timeZone, historyOffset = 0, offset = 0 }, api, { link }) => {
      let filters = {};
      if (!taskId) {
        const { matches, missingCodes, ...details } = candidates(await api('/api/tasks'), query ?? '', link, timeZone, true);
        filters = details;
        if (filters.clarification) return { ...filters, status: 'clarify', guidance: filters.clarification,
          candidates: matches, total: matches.length };
        if (matches.length !== 1 || missingCodes?.length) return { ...filters, status: matches.length ? 'ambiguous' : 'no_match',
          candidates: matches.slice(offset, offset + 10), total: matches.length,
          ...(missingCodes?.length ? { missingCodes } : {}),
          guidance: matches.length ? '先确认是哪项任务，再按 taskId 接续。'
            : filters.dateRange ? `在 ${filters.dateRange.timeZone} 的 ${filters.dateRange.start} 没有匹配工作，请核对日期、项目与关键词。`
              : '核对项目和编号，已归档任务可用 list_tasks 查找。不要直接新建。' };
        taskId = matches[0].id;
      }
      const { task, reuse, changes: changesSince } = await api('/api/tasks/' + taskId + '?basis=1');
      const summary = summarizeWork(task);
      const history = [...(task.records ?? [])].reverse();
      const { records, closed: _closed, ...state } = summary;
      const warning = titleWarning(task, records);
      const recordScope = { project: task.projectId, taskId: task.id, scopeVersion: task.scopeVersion,
        ...(summary.basis ? { basis: summary.basis } : {}) };
      return { ...filters, status: 'found', guidance: resumeGuidance(task, summary, changesSince),
        ...(reuse ? { reuse: { ...reuse, suggestedRead: { tool: 'get_onboarding',
          arguments: { project: task.projectId, instanceId: reuse.instanceId } } } } : {}),
        statusAdvice: changesSince.status === 'review' ? { reason: '依据已变化，先核对原范围与变化。' } : statusAdvice(task, summary),
        ...(task.visibility === 'private' && task.status !== 'archived' && (changesSince.status !== 'review' || changesSince.review?.recordId) ? { recordScope } : {}),
        ...(warning ? { titleWarning: warning } : {}), task: { ...taskSummary(task), visibility: task.visibility ?? 'legacy', goal: task.goal, acceptance: task.acceptance,
        source: task.source, url: link(task) }, ...state, changes: changesSince,
        decisions: records.filter(item => item.kind === 'decision' && !summary.conflicts.includes(item.topic)),
        artifacts: records.filter(item => item.kind === 'artifact'),
        priorDecisions: task.decisions.filter(item => item.answer && !item.stale && !item.freshnessStale),
        history: history.slice(historyOffset, historyOffset + 20),
        nextHistoryOffset: history.length > historyOffset + 20 ? historyOffset + 20 : null };
    });

  tool('list_my_work', '按待决定、待验收、阻塞、进行中、已完成与已归档顺序查看我的工作。旧库任务标明原范围。',
    { offset: page }, async ({ offset = 0 }, api, { link }) => {
      const { tasks } = await api('/api/tasks');
      const items = tasks.map(task => {
        const { group, rank, latest, pending, conflicts, next, blockers, unresolved } = summarizeWork(task);
        return { ...taskSummary(task), visibility: task.visibility ?? 'legacy', url: link(task),
          group, rank, latest, pending, conflicts, next, blockers, unresolved };
      }).sort((a, b) => a.rank - b.rank);
      return { items: items.slice(offset, offset + 20), total: items.length,
        nextOffset: items.length > offset + 20 ? offset + 20 : null };
    });
}
