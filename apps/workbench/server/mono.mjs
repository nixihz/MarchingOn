import { createHash } from 'node:crypto';
import { requirePermission } from './task-access.mjs';
import { initialPublication } from './mono-defaults.mjs';
import { createBranchHandler, branchView } from './mono-branches.mjs';
import { knowledgeReviewStatus } from './knowledge-manager.mjs';
import * as z from 'zod';
import { AppError, badRequest } from './errors.mjs';
import { entry, workflow } from './mono-schema.mjs';

const publication = z.strictObject({
  base: z.int().nonnegative(), manual: z.array(entry).min(1).max(100).optional(),
  workflows: z.array(workflow).min(1).max(100).optional(),
});

function missing(message) {
  throw new AppError(404, 'mono_not_found', message);
}

function uniqueIds(items, label) {
  const ids = new Set();
  for (const item of items) {
    if (ids.has(item.id)) throw badRequest(label + ' 标识重复：' + item.id);
    ids.add(item.id);
  }
  return ids;
}

function validateReferences(entries, flows) {
  const known = uniqueIds(entries, '手册');
  uniqueIds(flows, '流程');
  for (const flow of flows) {
    const ids = uniqueIds(flow.steps, flow.id);
    const preceding = new Set();
    for (const step of flow.steps) {
      const location = flow.id + ' / ' + step.id;
      for (const key of step.entries) {
        if (!known.has(key)) throw badRequest(location + ' 引用了未知条目 ' + key);
      }
      for (const key of step.dependsOn) {
        if (!preceding.has(key)) throw badRequest(location + ' 依赖的步骤须排在前面：' + key);
      }
      for (const branch of step.branches) {
        if (!ids.has(branch.next)) throw badRequest(location + ' 分支指向未知步骤 ' + branch.next);
      }
      preceding.add(step.id);
    }
  }
}

function discover(project, current, goal) {
  const exploring = /(?:先别|暂不|不要|先不|无需|不急着)(?:开始|直接)?(?:开发|实现|动手|写代码|改代码|实施)|值不值得|是否值得|如何创新|如何继续推进|牵扯到|影响哪些|有什么影响|怎么推进|缺少什么功能/u.test(goal);
  const matches = current.workflows.map(flow => {
    const terms = new Set(flow.keywords.map(word => word.toLowerCase()));
    const matched = [...terms].filter(term => goal.includes(term));
    const { id, title, appliesTo, version } = flow;
    return { id, title, appliesTo, version, matched };
  });
  const intent = goal.replace(/^(?:请|帮我|先|麻烦|一下|\s)+/u, '');
  const leading = matches.filter(flow => flow.matched.some(term => intent.startsWith(term)));
  const analysis = matches.filter(flow => /分析|探索|调研|评估/.test(flow.title));
  if (exploring) {
    for (const flow of analysis) flow.matched.push('探索意图');
  }
  const pool = exploring ? analysis : leading.length ? leading : matches;
  const best = Math.max(...pool.map(flow => flow.matched.length));
  const candidates = pool.filter(flow => best > 0 && flow.matched.length === best);
  const status = candidates.length === 0 ? 'no_match' : candidates.length > 1 ? 'ambiguous' : 'matched';
  return { project, revision: current.revision,
    workflows: matches.map(({ id, title, appliesTo, version }) => ({ id, title, appliesTo, version })),
    manualVersion: current.manualVersion, candidates, status,
    entries: current.entries.map(({ id, summary, scope }) => ({ id, summary, scope })) };
}

function reviewStatus(store, source) {
  const { reviews, proposals } = store.knowledge.getSource(source.id);
  const review = reviews[0];
  if (review?.decision === 'withdrawn') return 'denied';
  if (review && knowledgeReviewStatus(source, review, new Date()) !== 'current') return 'conflict';
  if (proposals.some(item => item.proposalKind === 'conflict' && item.sha256 === source.sha256 &&
      item.sourceVersion > (review?.sourceVersion ?? 0))) return 'conflict';
  return 'available';
}

async function resolveEntry(store, sources, item) {
  if ('content' in item) {
    return { ...item, path: '手册 / ' + item.summary, sha256: createHash('sha256').update(item.content).digest('hex') };
  }
  const { source } = await sources.projectSource(item.sourceId);
  if (!source || reviewStatus(store, source) !== 'available') throw badRequest(item.id + ' 的项目来源不可用或需复核。');
  return { ...item, sha256: source.sha256, path: source.path };
}

function append(store, revision, manualVersion, entries, workflows, change) {
  validateReferences(entries, workflows);
  if (manualVersion === revision) requirePermission('mono.edit');
  if (workflows.some(item => item.version === revision)) requirePermission('workflow.manage');
  return store.mono.append({ revision, manualVersion, entries, workflows, change, publishedAt: new Date().toISOString() });
}

const edit = z.strictObject({
  base: z.int().positive(), existing: z.boolean(),
  item: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('entry'), value: entry }),
    z.strictObject({ kind: z.literal('workflow'), value: workflow }),
  ]),
});

function replaceItem(items, value, existing) {
  const found = items.some(item => item.id === value.id);
  if (found !== existing) throw badRequest(found ? '标识已存在，请更换标识。' : '待编辑的内容不存在。');
  return found ? items.map(item => item.id === value.id ? value : item) : [...items, value];
}

async function publishEdit(store, sources, payload) {
  const parsed = edit.safeParse(payload);
  if (!parsed.success) throw badRequest('请核对必填字段和标识：' + parsed.error.issues[0].path.join('.'));
  const { base, existing, item } = parsed.data;
  const current = store.mono.read();
  if (base !== current?.revision) throw new AppError(409, 'mono_changed', '已有新版本，请保留草稿并重新核对。');
  const revision = base + 1;
  const change = existing ? '修改' : '新增';
  if (item.kind === 'entry') {
    const value = await resolveEntry(store, sources, item.value);
    const entries = replaceItem(current.entries, value, existing);
    return append(store, revision, revision, entries, current.workflows, change + '文档 · ' + value.summary);
  }
  const flows = replaceItem(current.workflows, { ...item.value, version: revision }, existing);
  return append(store, revision, current.manualVersion, current.entries, flows, change + '流程 · ' + item.value.title);
}

export async function initializeMono(store, sources) {
  if (store.mono.read()) return;
  await publish(store, sources, initialPublication);
}

async function publish(store, sources, input) {
  const parsed = publication.safeParse(input);
  if (!parsed.success) throw badRequest('发布字段无效：' + parsed.error.issues[0].path.join('.'));
  const { base, manual, workflows } = parsed.data;
  const current = store.mono.read();
  if (base !== (current?.revision ?? 0)) throw new AppError(409, 'mono_changed', '请核对当前发布版本。');
  if (!manual && !workflows) throw badRequest('请提供手册或流程。');
  const revision = base + 1;
  const entries = manual ? await Promise.all(manual.map(item => resolveEntry(store, sources, item))) : current?.entries;
  const flows = workflows?.map(flow => ({ ...flow, version: revision })) ?? current?.workflows;
  if (!entries || !flows) throw badRequest('首次发布请同时提供手册与流程。');
  return append(store, revision, manual ? revision : current.manualVersion, entries, flows, base ? '批量发布' : '首次发布');
}

const branches = createBranchHandler({ item: edit.shape.item, validateReferences, resolveEntry });

export async function monoRequest({ store, sources, method, url, readBody }) {
  const project = store.project.id;
  const parts = url.pathname.split('/');
  if (parts.length === 5 && parts[3] === project && parts[4] === 'branches') {
    return branches({ store, sources, method, url, readBody });
  }
  if (parts.length === 4 && parts[3] === project) {
    if (url.searchParams.has('branch')) throw badRequest('请使用知识分支接口，不能向正式版本提交分支操作。');
    if (method === 'POST') {
      const input = await readBody();
      if (input.initialize || input.manual || input.item?.kind === 'entry') requirePermission('mono.edit');
      if (input.initialize || input.workflows || input.item?.kind === 'workflow') requirePermission('workflow.manage');
      if (input?.initialize === true && store.project.name === 'MarchingOn') {
        await initializeMono(store, sources);
        return store.mono.read();
      }
      if (input?.item) {
        const result = await publishEdit(store, sources, input);
        return { ...result, history: store.mono.history() };
      }
      return publish(store, sources, input);
    }
    if (method === 'GET') {
      const revision = url.searchParams.get('revision');
      if (revision && !/^[1-9]\d{0,14}$/.test(revision)) throw badRequest('版本无效。');
      const saved = store.mono.read(revision ? Number(revision) : undefined);
      if (!saved && revision) missing('版本不存在。');
      return { ...saved, revision: saved?.revision ?? 0, history: store.mono.history() };
    }
  }
  if (method !== 'GET' || parts.length !== 4) missing('找不到手册操作。');
  const query = url.searchParams;
  if (![project, store.project.name].includes(query.get('project'))) missing('找不到该项目。');
  const draft = query.has('branch') ? branchView(store, query.get('branch'), parts[3] === 'discover') : null;
  if (parts[3] === 'discover') {
    const current = draft ?? store.mono.read();
    if (!current) missing('项目尚未发布手册。');
    const goal = query.get('goal')?.trim().toLowerCase();
    if (!goal) throw badRequest('请提供工作目标。');
    return discover(project, current, goal);
  }
  const version = Number(query.get('version'));
  if (!Number.isSafeInteger(version) || version < 1) throw badRequest('需要明确的版本号。');
  if (draft && draft.revision !== version) throw new AppError(409, 'branch_changed', '请重新读取知识分支。');
  const saved = draft ?? store.mono.read(version);
  if (!saved) missing('指定版本不存在。');
  const itemId = query.get('id');
  if (parts[3] === 'workflow') {
    return saved.workflows.find(flow => flow.id === itemId && flow.version === version) ?? missing('找不到指定流程版本。');
  }
  if (parts[3] !== 'entry' || saved.manualVersion !== version) missing('找不到指定手册版本。');
  const item = saved.entries.find(entry => entry.id === itemId);
  if (!item) missing('找不到手册条目。');
  if ('content' in item) return { ...item, version, status: 'available' };
  const { status, source } = await sources.projectSource(item.sourceId);
  const gap = { id: item.id, version, sourceId: item.sourceId, expectedSha256: item.sha256 };
  if (!source) return { ...gap, status };
  const review = reviewStatus(store, source);
  if (review !== 'available') return { ...gap, status: review };
  if (source.sha256 !== item.sha256 || source.path !== item.path) return { ...gap, status: 'conflict' };
  return { ...item, version, status: 'available', content: source.content };
}
