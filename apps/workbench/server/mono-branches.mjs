import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as z from 'zod';
import { AppError, badRequest } from './errors.mjs';
import { inspectReferences } from './mono-references.mjs';
import { currentActor, requirePermission } from './task-access.mjs';

const version = z.int().positive();
const label = z.string().trim().min(1).max(256);
const kind = z.enum(['entry', 'workflow']);
const lock = { id: z.uuid(), version };
const link = z.strictObject({ repository: label, branch: label });
const resolution = z.strictObject({ kind, id: label, choice: z.enum(['main', 'branch']) });
const collection = { entry: 'entries', workflow: 'workflows' };
const permission = kind => kind === 'entry' ? 'mono.edit' : 'workflow.manage';
const key = item => `${item.kind}:${item.id}`;
const conflict = message => new AppError(409, 'branch_changed', message);

function read(store, id) {
  const record = store.mono.branch(id);
  if (!record || (record.branch.taskId && !store.canReadTask(record.branch.taskId))) {
    throw new AppError(404, 'branch_not_found', '找不到知识分支。');
  }
  return record;
}

// 流程版本属于发布记录，不参与内容比较。来源指纹则是手册内容的一部分。
function valueAt(snapshot, { kind, id }) {
  const item = snapshot[collection[kind]].find(item => item.id === id);
  if (!item) return null;
  if (kind === 'entry') return item;
  const value = { ...item };
  delete value.version;
  return value;
}

function overlay(snapshot, delta, revision) {
  const entries = new Map(snapshot.entries.map(item => [item.id, item]));
  const workflows = new Map(snapshot.workflows.map(item => [item.id, item]));
  for (const { kind, id, value } of delta) {
    const items = kind === 'entry' ? entries : workflows;
    if (!value) items.delete(id);
    else items.set(id, kind === 'entry' ? value : { ...value, version: revision });
  }
  return { entries: [...entries.values()], workflows: [...workflows.values()] };
}

function view(base, { branch, delta }) {
  const revision = branch.version;
  const { entries, workflows } = overlay(base, delta, revision);
  return { revision, manualVersion: revision, entries, workflows: workflows.map(flow => ({ ...flow, version: revision })), history: [] };
}

export function branchView(store, id, requireOpen) {
  const record = read(store, id);
  if (requireOpen && record.branch.status !== 'open') throw conflict('知识分支已关闭。');
  return view(store.mono.read(record.branch.base), record);
}

function detail(store, record, main = store.mono.read()) {
  const { branch, delta } = record;
  const origin = store.mono.read(branch.base);
  const current = branch.reviewedRevision ? store.mono.read(branch.reviewedRevision) : main;
  const changes = delta.map(item => {
    const base = valueAt(origin, item);
    const main = valueAt(current, item);
    return { kind: item.kind, id: item.id, base, main, branch: item.value,
      conflict: !isDeepStrictEqual(base, main) && !isDeepStrictEqual(main, item.value) };
  });
  return { branch, view: view(origin, record), mainRevision: main.revision, changes };
}

function selectChanges(changes, resolutions) {
  const choices = new Map(resolutions.map(item => [key(item), item.choice]));
  const conflicts = changes.filter(item => item.conflict);
  if (choices.size !== resolutions.length || choices.size !== conflicts.length || conflicts.some(item => !choices.has(key(item)))) {
    throw new AppError(409, 'branch_conflict', '请逐项核对冲突，选择保留主干或分支内容。');
  }
  return changes.filter(item => choices.get(key(item)) !== 'main' && !isDeepStrictEqual(item.main, item.branch))
    .map(({ kind, id, branch }) => ({ kind, id, value: branch }));
}

export function createBranchHandler({ item, validateReferences, resolveEntry }) {
  const request = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('create'), name: label, taskId: label.optional(), links: z.array(link).max(64).default([]), mainRevision: version }),
    z.strictObject({ action: z.literal('save'), ...lock, item, existing: z.boolean() }),
    z.strictObject({ action: z.literal('delete'), ...lock, kind, itemId: label }),
    z.strictObject({ action: z.literal('discard'), ...lock }),
    z.strictObject({ action: z.literal('merge'), ...lock, mainRevision: version, confirmed: z.literal(true),
      evidence: z.string().trim().min(1).max(2000), resolutions: z.array(resolution).max(400).default([]) }),
  ]);

  function validate({ entries, workflows }) {
    if (!entries.length || !workflows.length || entries.length > 100 || workflows.length > 100) {
      throw badRequest('手册和流程各需保留 1 至 100 项。');
    }
    validateReferences(entries, workflows);
  }

  return async function branches({ store, sources, method, url, readBody }) {
    const mono = store.mono;
    if (method === 'GET') {
      const id = url.searchParams.get('id');
      if (id !== null) return detail(store, read(store, id));
      return { mainRevision: mono.read()?.revision ?? 0,
        branches: mono.listBranches().filter(branch => !branch.taskId || store.canReadTask(branch.taskId)) };
    }
    if (method !== 'POST') throw badRequest('不支持该分支操作。');
    const parsed = request.safeParse(await readBody());
    if (!parsed.success) throw badRequest('请核对分支操作字段：' + parsed.error.issues[0].path.join('.'));
    const input = parsed.data;
    const current = mono.read();
    if (!current || ('mainRevision' in input && input.mainRevision !== current.revision)) throw conflict('请重新核对主干版本。');
    const audit = { updatedAt: new Date().toISOString(), updatedBy: currentActor() };
    if (input.action === 'create') {
      requirePermission('mono.edit');
      const { name, taskId, links } = input;
      if (taskId) store.getTask(taskId);
      const branch = { id: randomUUID(), name, taskId, links, status: 'open', version: 1, base: current.revision,
        createdBy: currentActor(), createdAt: audit.updatedAt, ...audit };
      mono.saveBranch(branch, []);
      return detail(store, { branch, delta: [] });
    }

    const record = read(store, input.id);
    const { branch, delta } = record;
    if (branch.status !== 'open' || branch.version !== input.version) throw conflict('知识分支已关闭或已有新版本，请重新核对。');
    const next = { ...branch, ...audit, version: branch.version + 1 };
    if (input.action === 'save' || input.action === 'delete') {
      const kind = input.item?.kind ?? input.kind;
      const id = input.item?.value.id ?? input.itemId;
      requirePermission(permission(kind));
      const base = mono.read(branch.base);
      const existing = view(base, record)[collection[kind]].some(item => item.id === id);
      if (existing !== (input.existing ?? true)) throw badRequest(existing ? '标识已存在。' : '待修改的内容不存在。');
      let value = input.item?.value ?? null;
      if (value && kind === 'entry') value = await resolveEntry(store, sources, value);
      const updated = delta.filter(item => item.kind !== kind || item.id !== id);
      if (!isDeepStrictEqual(valueAt(base, { kind, id }), value)) updated.push({ kind, id, value });
      validate(overlay(base, updated, next.version));
      requirePermission(permission(kind));
      mono.saveBranch(next, updated);
      return detail(store, { branch: next, delta: updated });
    }

    const permissions = new Set(delta.map(change => permission(change.kind)));
    if (!permissions.size || input.action === 'discard') permissions.add('mono.edit');
    for (const right of permissions) requirePermission(right);
    next.reviewedRevision = current.revision;
    if (input.action === 'discard') {
      next.status = 'discarded';
      mono.saveBranch(next, delta);
    } else {
      if (!delta.length) throw badRequest('知识分支没有待合并的变更。');
      const selected = selectChanges(detail(store, record, current).changes, input.resolutions);
      const revision = current.revision + (selected.length ? 1 : 0);
      const merged = overlay(current, selected, revision);
      validate(merged);
      const affected = new Set();
      for (const { kind, id, value } of selected) {
        if (kind === 'entry') affected.add(id);
        else for (const step of value?.steps ?? []) for (const ref of step.entries) affected.add(ref);
      }
      const reader = inspectReferences(store, sources);
      await Promise.all(merged.entries.filter(value => affected.has(value.id) && value.sourceId).map(async value => {
        const checked = await reader.entry(value, current.manualVersion);
        if (checked.status !== 'available') throw conflict('资料来源已变化或需复核，请重新核对并保存分支文档。');
      }));
      if (!reader.unchanged()) throw conflict('资料评审在合并核对期间已变化，请重新核对。');
      for (const right of permissions) requirePermission(right);
      Object.assign(next, { status: 'merged', mergedRevision: revision, evidence: input.evidence, resolutions: input.resolutions });
      const manualVersion = selected.some(item => item.kind === 'entry') ? revision : current.manualVersion;
      mono.saveBranch(next, delta, selected.length ? { ...merged, revision, manualVersion, publishedAt: audit.updatedAt,
        ...(branch.taskId ? { change: '合并知识分支' } : { change: '合并知识分支 · ' + branch.name, branchId: branch.id }) } : null);
    }
    return detail(store, { branch: next, delta });
  };
}
