import { createHash, randomUUID } from 'node:crypto';
import * as z from 'zod';
import { AppError, badRequest } from './errors.mjs';
import { currentActor } from './task-access.mjs';
import { recordFields } from './work-input.mjs';
import { summarizeWork } from '../contracts/work-records.ts';

const schema = z.strictObject(recordFields);
const conflict = message => new AppError(409, 'work_conflict', message);

function validate(input, project) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw badRequest('工作记录字段无效：' + parsed.error.issues[0].path.join('.'));
  const item = parsed.data;
  if (![project.name, project.id].includes(item.project)) throw badRequest('请核对工作台项目。');
  if (item.taskId) {
    if (!item.scopeVersion || item.title || item.goal || item.setupId || item.source)
      throw badRequest('接续需提供 scopeVersion，不能在追加时改写任务字段。');
  } else if (!item.title || !item.goal || item.scopeVersion || item.replaces) {
    throw badRequest('首次记录需提供 title 和 goal。');
  }
  if (item.kind === 'decision' && (!item.topic || !item.reason)) throw badRequest('决定需要问题和确认依据。');
  if (item.kind === 'artifact' && !item.reference) throw badRequest('成果需要提供位置和版本。');
  if (item.kind === 'correction') {
    if (!item.replaces || !item.reason || item.topic) throw badRequest('纠正需指定原记录和理由，沿用原问题。');
  } else if (item.replaces || item.resolved) throw badRequest('请通过纠正更新原记录。');
  if (item.attention && item.kind !== 'next_step') throw badRequest('待决定或待验收请记录为下一步。');
  return item;
}

function checkBasis(store, basis) {
  if (!basis) return;
  // 两个版本必须在同一次发布中共存，避免将历史流程与从未配套的新版手册拼接。
  const publication = store.mono.read(Math.max(basis.manualVersion, basis.workflowVersion));
  if (publication?.manualVersion !== basis.manualVersion || !publication.workflows.some(item =>
    item.id === basis.workflowId && item.version === basis.workflowVersion))
    throw conflict('手册和流程引用不匹配，请核对原版本。');
}

export function createWorkRecords({ db, store, mutate }) {
  db.exec(`CREATE TABLE IF NOT EXISTS work_receipts (
    actor TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks(id), record_id TEXT NOT NULL,
    PRIMARY KEY (actor, request_id)
  )`);
  const find = db.prepare('SELECT * FROM work_receipts WHERE actor = ? AND request_id = ?');
  const save = db.prepare('INSERT INTO work_receipts VALUES (?, ?, ?, ?, ?)');

  async function record(payload, setupManager) {
    const input = validate(payload, store.project);
    const { requestId, taskId, scopeVersion, title, goal, source, setupId, project: _project, ...fields } = input;
    const actor = currentActor();
    if (!actor) throw new AppError(401, 'identity_required', '记录个人工作需要确认当前身份。');
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    function replay() {
      const row = find.get(actor, requestId);
      if (!row) return null;
      if (row.fingerprint !== fingerprint) throw conflict('该请求标识已用于不同的工作记录。');
      const task = store.getTask(row.task_id);
      return { task, recordId: row.record_id, reused: true };
    }
    const prior = replay();
    if (prior) return prior;
    function commit(draft, options) {
      return store.projectSetups.atomic(() => {
        // 配置核对期间可能已有客户端完成提交，须在写事务内再次查重。
        const existing = replay();
        if (existing) return existing;
        checkBasis(store, fields.basis);
        let task;
        if (taskId) {
          task = store.getTask(taskId);
          if (task.visibility !== 'private') throw conflict('旧任务沿用原访问范围，请为个人进展新建任务并在 source 中引用旧任务。');
          if (task.scopeVersion !== scopeVersion) throw conflict('任务范围已变化，请重新接续。');
        } else {
          const matches = store.listTasks().filter(item => item.createdBy === actor && item.status !== 'archived'
            && item.goal === goal && item.source === (source ?? '') && item.projectBinding?.setupId === options?.projectBinding?.setupId);
          if (matches.length > 1 || (matches.length && matches[0].title !== title))
            throw conflict('已有相同目标的任务，请先接续并核对任务标识。');
          task = matches[0] ?? store.createTask(draft, options);
        }
        if (task.status === 'archived') throw conflict('任务已归档，请核对原任务。');
        if (fields.replaces) {
          const target = summarizeWork(task).records.find(item => item.id === fields.replaces);
          if (!target) throw conflict('原记录已更新或不属于当前范围，请重新接续。');
          if (fields.resolved && !['blocker', 'next_step'].includes(target.kind))
            throw badRequest('只能关闭阻塞或下一步。');
        }
        const entry = { ...fields, id: randomUUID(), createdAt: new Date().toISOString(), scopeVersion: task.scopeVersion };
        const updated = mutate(task.id, { version: task.version }, current => {
          current.records ??= [];
          current.records.push(entry);
        });
        save.run(actor, requestId, fingerprint, task.id, entry.id);
        return { task: updated, recordId: entry.id, reused: false };
      });
    }
    if (taskId) return commit();
    const draft = { projectId: store.project.id, title, goal, source };
    // 手册所属项目和工程接入是两个独立范围，不能借用唯一启用的业务配置。
    if (!setupId) return commit(draft, { workOnly: true });
    if (!setupManager) throw badRequest('未配置业务项目接入。');
    return setupManager.createTask({ ...draft, setupId }, commit);
  }
  return { record };
}
