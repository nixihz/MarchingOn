import { createHash, randomUUID } from 'node:crypto';
import * as z from 'zod';
import { AppError, badRequest } from './errors.mjs';
import { isDeepStrictEqual } from 'node:util';
import { basisPublication, compareBasis } from './mono-references.mjs';
import { currentActor } from './task-access.mjs';
import { recordFields, recordIssue } from './work-input.mjs';
import { summarizeWork } from '../contracts/work-records.ts';

const schema = z.strictObject(recordFields);
const conflict = message => new AppError(409, 'work_conflict', message);

function validate(input, project) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw badRequest('工作记录字段无效：' + parsed.error.issues[0].path.join('.'));
  const item = parsed.data;
  if (![project.name, project.id].includes(item.project)) throw badRequest('请核对工作台项目。');
  const issue = recordIssue(item);
  if (issue) throw badRequest(issue.message);
  return item;
}

function checkBasis(store, basis) {
  if (!basis) return;
  // 两个版本必须在同一次发布中共存，避免拼接从未配套的依据。
  if (!basisPublication(store, basis))
    throw conflict('手册和流程引用不匹配，请核对原版本。');
}

export function createWorkRecords({ db, store, mutate }) {
  db.exec(`CREATE TABLE IF NOT EXISTS work_receipts (
    actor VARCHAR(191) NOT NULL, request_id VARCHAR(191) NOT NULL, fingerprint VARCHAR(191) NOT NULL,
    task_id VARCHAR(191) NOT NULL, record_id VARCHAR(191) NOT NULL,
    PRIMARY KEY (actor, request_id),
    FOREIGN KEY (task_id) REFERENCES tasks(id)
  )`);
  const find = db.prepare('SELECT * FROM work_receipts WHERE actor = ? AND request_id = ?');
  const save = db.prepare('INSERT INTO work_receipts (actor, request_id, fingerprint, task_id, record_id) VALUES (?, ?, ?, ?, ?)');

  async function record(payload, setupManager, sources) {
    const input = validate(payload, store.project);
    const { requestId, taskId, scopeVersion, title, goal, source, setupId, project: _project, basisReview, ...fields } = input;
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
    let review;
    if (basisReview) {
      const task = store.getTask(taskId);
      if (task.visibility !== 'private' || task.scopeVersion !== scopeVersion || task.status === 'archived')
        throw conflict('请重新接续可写的个人任务，核对当前范围。');
      const { basis } = summarizeWork(task);
      review = await compareBasis(store, sources, task, basis);
    }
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
        const { basis: previousBasis } = summarizeWork(task);
        let basisChange;
        let selectedBasis = fields.basis;
        if (basisReview) {
          const { changes, unchanged } = review;
          if (!isDeepStrictEqual(previousBasis, changes.originalBasis) || changes.review?.token !== basisReview.token
              || (changes.review.recordId && basisReview.choice === 'retain') || !changes.review.choices.includes(basisReview.choice) || !unchanged())
            throw conflict('资料、评审或任务依据已变化，请重新接续并核对后确认。');
          selectedBasis = basisReview.choice === 'adopt' ? changes.currentBasis : previousBasis;
          basisChange = { choice: basisReview.choice, token: basisReview.token, from: previousBasis, to: selectedBasis, comparedWith: changes.currentBasis };
        } else if (previousBasis && selectedBasis && !isDeepStrictEqual(previousBasis, selectedBasis)) {
          throw conflict('请先接续原任务并确认采用新依据。普通进展不能切换手册或流程版本。');
        }
        if (fields.recheckOf) {
          const { closed, next } = summarizeWork(task);
          const prior = closed.find(item => item.id === fields.recheckOf && item.attention === 'acceptance');
          if (!prior || prior.acceptanceResult === 'passed' || [...closed, ...next].some(item => item.recheckOf === prior.id))
            throw conflict('请引用当前范围内尚未安排复验的未通过或未确认验收记录。');
        }
        if (fields.replaces) {
          const target = summarizeWork(task).records.find(item => item.id === fields.replaces);
          if (!target) throw conflict('原记录已更新或不属于当前范围，请重新接续。');
          if (fields.acceptanceResult && target.attention !== 'acceptance')
            throw badRequest('只有待验收事项可以记录验收结论。');
          if (fields.resolved && !['blocker', 'next_step'].includes(target.kind))
            throw badRequest('只能关闭阻塞或下一步。');
        }
        const entry = { ...fields, ...(selectedBasis && { basis: selectedBasis }), ...(basisChange && { basisChange }), id: randomUUID(), createdAt: new Date().toISOString(), scopeVersion: task.scopeVersion };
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
