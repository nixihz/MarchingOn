import { randomUUID, createHash } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';
import { createExecutionClaims } from './execution-claims.mjs';

const stamp = () => new Date().toISOString();
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requestId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(value);
const allowedStatuses = new Set(['queued', 'running', 'succeeded', 'failed', 'blocked', 'cancelled', 'unknown']);
const presentTask = task => ({
  ...task, evidence: task.evidence.map(item => ({ ...item, stale: item.scopeVersion !== task.scopeVersion })),
  decisions: task.decisions.map(item => ({ ...item, stale: item.scopeVersion !== task.scopeVersion })),
});

export function createExecutionStore({ db, taskFor }) {
  const claims = createExecutionClaims({ db });
  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_plans (
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, request_id VARCHAR(191) NOT NULL UNIQUE,
      fingerprint VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_attempts (
      id VARCHAR(191) PRIMARY KEY, plan_id VARCHAR(191) NOT NULL, task_id VARCHAR(191) NOT NULL, request_id VARCHAR(191) NOT NULL UNIQUE,
      fingerprint VARCHAR(191) NOT NULL, status VARCHAR(64) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_controls (
      request_id VARCHAR(191) PRIMARY KEY, fingerprint VARCHAR(191) NOT NULL, data LONGTEXT NOT NULL
    );
  `);
  const planFor = (taskId, planId) => {
    const row = db.prepare('SELECT data FROM execution_plans WHERE id=? AND task_id=?').get(planId, taskId);
    if (!row) throw new AppError(404, 'execution_plan_not_found', '找不到该任务的执行计划。');
    return JSON.parse(row.data);
  };
  const attempts = planId => db.prepare('SELECT data FROM execution_attempts WHERE plan_id=? ORDER BY created_at,id').all(planId).map(row => JSON.parse(row.data));
  const getAttempt = id => {
    const row = db.prepare('SELECT data FROM execution_attempts WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'execution_attempt_not_found', '找不到原执行尝试。');
    return JSON.parse(row.data);
  };
  const mutate = (taskId, expected, change) => {
    if (!Number.isSafeInteger(expected) || expected < 1) throw badRequest('version 必须是有效任务版本。');
    db.exec('BEGIN IMMEDIATE');
    try {
      const task = taskFor(taskId);
      if (task.version !== expected) throw new AppError(409, 'version_conflict', '任务已更新，请刷新后重试。');
      if (task.status === 'archived') throw new AppError(409, 'task_archived', '归档任务不能发起跨项目执行。');
      change(task);
      task.version++; task.updatedAt = stamp();
      db.prepare('UPDATE tasks SET version=?,updated_at=?,data=? WHERE id=?').run(task.version, task.updatedAt, JSON.stringify(task), taskId);
      db.exec('COMMIT');
      return presentTask(task);
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  function findRequest(table, id, fingerprint) {
    if (!requestId(id)) throw badRequest('requestId 必须是 8–128 位固定标识。');
    const row = db.prepare(`SELECT fingerprint,data FROM ${table} WHERE request_id=?`).get(id);
    if (!row) return null;
    if (row.fingerprint !== fingerprint) throw new AppError(409, 'request_conflict', '原请求键已用于不同输入，未创建新动作。');
    return JSON.parse(row.data);
  }
  return {
    claims,
    plan: planFor,
    attempts,
    attempt: getAttempt,
    list(taskId) { taskFor(taskId); return db.prepare('SELECT data FROM execution_plans WHERE task_id=? ORDER BY created_at DESC,id').all(taskId).map(row => JSON.parse(row.data)); },
    findPlanRequest(taskId, input) {
      return findRequest('execution_plans', input.requestId, hash({ taskId, recipeId: input.recipeId, deliveryId: input.deliveryId }));
    },
    createPlan(taskId, input, frozen) {
      const fingerprint = hash({ taskId, recipeId: input.recipeId, deliveryId: input.deliveryId });
      const prior = findRequest('execution_plans', input.requestId, fingerprint);
      if (prior) return { task: presentTask(taskFor(taskId)), plan: prior, reused: true };
      let plan;
      const task = mutate(taskId, input.version, current => {
        plan = {
          ...frozen, id: randomUUID(), taskId, scopeVersion: current.scopeVersion,
          recipeId: input.recipeId, requestId: input.requestId, deliveryId: input.deliveryId, createdAt: stamp(),
        };
        plan.digest = hash(plan);
        db.prepare('INSERT INTO execution_plans(id,task_id,request_id,fingerprint,created_at,data) VALUES (?,?,?,?,?,?)')
          .run(plan.id, taskId, input.requestId, fingerprint, plan.createdAt, JSON.stringify(plan));
        current.events.push({ id: randomUUID(), type: 'execution.plan.created', message: '已冻结两项目版本、固定检查与交接计划。', createdAt: stamp() });
      });
      return { task, plan, reused: false };
    },
    findAttemptRequest(taskId, planId, input, mode) {
      return findRequest('execution_attempts', input.requestId, hash({ taskId, planId, mode }));
    },
    startAttempt(taskId, planId, input, mode, resumeOfAttemptId = null) {
      const fingerprint = hash({ taskId, planId, mode });
      const prior = findRequest('execution_attempts', input.requestId, fingerprint);
      if (prior) return { task: presentTask(taskFor(taskId)), plan: planFor(taskId, planId), attempt: prior, reused: true };
      const plan = planFor(taskId, planId); let attempt;
      const task = mutate(taskId, input.version, current => {
        if (current.scopeVersion !== plan.scopeVersion) throw new AppError(409, 'execution_plan_stale', '任务范围已变化，请创建新计划。');
        const previous = attempts(planId).at(-1);
        if (mode === 'run' && previous) throw new AppError(409, 'execution_already_started', '该计划已有尝试，请查询原尝试或显式恢复。');
        if (mode === 'recover' && (!previous || !['failed', 'cancelled'].includes(previous.status) || previous.id !== resumeOfAttemptId))
          throw new AppError(409, 'execution_recovery_blocked', '只有已确认停止的失败或取消尝试可显式恢复；未知不可绕过。');
        attempt = {
          id: randomUUID(), taskId, planId, requestId: input.requestId, mode, resumeOfAttemptId,
          status: 'queued', createdAt: stamp(), startedAt: null, finishedAt: null,
          steps: plan.steps.map(step => ({ stepKey: step.key, status: 'queued', consumed: [], produced: [], receiptId: null, error: null, ownerKnownStopped: true })),
          claimId: null, error: null, usage: { durationMs: null, cost: null, unit: 'milliseconds', source: 'local-process-clock; billing-not-connected' },
        };
        attempt.claimId = claims.acquire({ taskId, planId, attemptId: attempt.id }).id;
        db.prepare('INSERT INTO execution_attempts(id,plan_id,task_id,request_id,fingerprint,status,created_at,data) VALUES (?,?,?,?,?,?,?,?)')
          .run(attempt.id, planId, taskId, input.requestId, fingerprint, attempt.status, attempt.createdAt, JSON.stringify(attempt));
        current.events.push({ id: randomUUID(), type: `execution.${mode}.created`, message: mode === 'run' ? '已登记跨项目执行尝试。' : '已登记显式恢复，成功工件将核对后复用。', createdAt: stamp() });
      });
      return { task, plan, attempt, reused: false };
    },
    updateAttempt(id, patch) {
      const current = getAttempt(id);
      if (['succeeded', 'failed', 'cancelled', 'unknown'].includes(current.status))
        throw new AppError(409, 'execution_attempt_finished', '原尝试已结束，不能覆盖历史结果。');
      if (patch.status && !allowedStatuses.has(patch.status)) throw badRequest('执行状态无效。');
      const next = { ...current, ...patch };
      db.prepare('UPDATE execution_attempts SET status=?,data=? WHERE id=?').run(next.status, JSON.stringify(next), id);
      return next;
    },
    cancellation(taskId, planId, input, attemptId) {
      const fingerprint = hash({ taskId, planId, mode: 'cancel' });
      const prior = findRequest('execution_controls', input.requestId, fingerprint);
      if (prior) return prior;
      planFor(taskId, planId);
      const task = taskFor(taskId);
      if (task.version !== input.version) throw new AppError(409, 'version_conflict', '任务已更新，请刷新再停止。');
      const item = { requestId: input.requestId, taskId, planId, attemptId, createdAt: stamp() };
      db.prepare('INSERT INTO execution_controls(request_id,fingerprint,data) VALUES (?,?,?)')
        .run(input.requestId, fingerprint, JSON.stringify(item));
      return item;
    },
    recoverOrphans() {
      claims.recoverOrphans();
      for (const row of db.prepare("SELECT data FROM execution_attempts WHERE status IN ('queued','running')").all()) {
        const item = JSON.parse(row.data);
        if (claims.get(item.claimId).state === 'unknown') {
          this.updateAttempt(item.id, {
            status: 'unknown', finishedAt: stamp(), error: '原执行端已不可核实；保留原占用，不自动重跑。',
            steps: item.steps.map(step => step.status === 'running' ? { ...step, status: 'unknown', ownerKnownStopped: false } : step),
          });
        }
      }
    },
    exportData() {
      return {
        plans: db.prepare('SELECT data FROM execution_plans ORDER BY created_at,id').all().map(row => JSON.parse(row.data)),
        attempts: db.prepare('SELECT data FROM execution_attempts ORDER BY created_at,id').all().map(row => JSON.parse(row.data)),
        claims: claims.exportData(),
      };
    },
  };
}
