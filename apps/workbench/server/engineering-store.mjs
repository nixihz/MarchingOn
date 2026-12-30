import { randomUUID, createHash } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';
import { createExecutionClaims } from './execution-claims.mjs';

const ACTIVE = new Set(['queued', 'running']);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stamp = () => new Date().toISOString();

function object(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('请求必须是 JSON 对象。');
  if (Object.keys(value).some(key => !allowed.includes(key))) throw badRequest('请求包含不支持的字段。');
}
function text(value, field, max = 2000, required = true) {
  const item = value?.[field];
  if (typeof item !== 'string' || item.length > max || item.includes('\0') || (required && !item.trim())) throw badRequest(`${field} 无效。`);
  return item.trim();
}
function version(payload) {
  if (!Number.isSafeInteger(payload.version) || payload.version < 1) throw badRequest('version 必须是有效的任务修订号。');
}
function event(type, message) { return { id: randomUUID(), type, message, createdAt: stamp() }; }

export function createEngineeringStore({ db, rawTask }) {
  const claims = createExecutionClaims({ db });
  db.exec(`
    CREATE TABLE IF NOT EXISTS engineering_targets (id VARCHAR(191) PRIMARY KEY, data LONGTEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS engineering_revisions (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      UNIQUE KEY uk_engineering_revisions_seq (seq_id)
    );
    CREATE TABLE IF NOT EXISTS engineering_operations (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, request_id VARCHAR(191) NOT NULL UNIQUE,
      status VARCHAR(64) NOT NULL, owner_pid BIGINT NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      active_lock TINYINT GENERATED ALWAYS AS (IF(status IN ('queued','running'), 1, NULL)) VIRTUAL,
      UNIQUE KEY uk_engineering_operations_seq (seq_id),
      UNIQUE KEY one_active_engineering_operation (active_lock)
    );
    CREATE TABLE IF NOT EXISTS engineering_feedback (id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL);
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of db.prepare("SELECT data FROM engineering_operations WHERE status IN ('queued','running')").all()) {
      const item = JSON.parse(row.data);
      if (!item.claimId) {
        item.claimId = claims.importLegacyUnknown({ taskId: item.taskId, operationId: item.id, ownerPid: item.ownerPid }).id;
        db.prepare('UPDATE engineering_operations SET data=? WHERE id=?').run(JSON.stringify(item), item.id);
      }
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  const presentTask = task => ({
    ...task,
    evidence: task.evidence.map(item => ({ ...item, stale: item.scopeVersion !== task.scopeVersion })),
    decisions: task.decisions.map(item => ({ ...item, stale: item.scopeVersion !== task.scopeVersion })),
  });
  const rawRevision = id => {
    const row = db.prepare('SELECT data FROM engineering_revisions WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'revision_not_found', '找不到这个成果版本。');
    return JSON.parse(row.data);
  };
  const rawOperation = id => {
    const row = db.prepare('SELECT data FROM engineering_operations WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'operation_not_found', '找不到这次工程操作。');
    return JSON.parse(row.data);
  };
  const rawFeedback = id => {
    const row = db.prepare('SELECT data FROM engineering_feedback WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'feedback_not_found', '找不到这条反馈。');
    return JSON.parse(row.data);
  };
  const presentRevision = item => ({ ...item, stale: item.scopeVersion !== rawTask(item.taskId).scopeVersion });
  const presentOperation = item => {
    const { ownerPid, requestFingerprint, ...visible } = item;
    return { ...visible, stale: item.scopeVersion !== rawTask(item.taskId).scopeVersion };
  };
  const presentFeedback = item => ({ ...item, stale: item.scopeVersion !== rawTask(item.taskId).scopeVersion });
  const saveOperation = item => {
    db.prepare('UPDATE engineering_operations SET status=?, data=? WHERE id=?').run(item.status, JSON.stringify(item), item.id);
    return presentOperation(item);
  };
  function mutateTask(taskId, expected, change) {
    version({ version: expected });
    db.exec('BEGIN IMMEDIATE');
    try {
      const task = rawTask(taskId);
      if (task.version !== expected) throw new AppError(409, 'version_conflict', '任务已被更新，请刷新后再保存。');
      change(task);
      task.version += 1; task.updatedAt = stamp();
      const result = db.prepare('UPDATE tasks SET version=?,updated_at=?,data=? WHERE id=? AND version=?')
        .run(task.version, task.updatedAt, JSON.stringify(task), taskId, expected);
      if (result.changes !== 1) throw new AppError(409, 'version_conflict', '任务已被更新，请刷新后再保存。');
      db.exec('COMMIT');
      return presentTask(task);
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return {
    claims,
    listTargets() { return db.prepare('SELECT data FROM engineering_targets ORDER BY id').all().map(row => JSON.parse(row.data)); },
    replaceTargets(targets) {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('DELETE FROM engineering_targets');
        const insert = db.prepare('INSERT INTO engineering_targets(id,data) VALUES (?,?)');
        for (const target of targets) insert.run(target.id, JSON.stringify(target));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    getTarget(id) {
      const row = db.prepare('SELECT data FROM engineering_targets WHERE id=?').get(id);
      if (!row) throw new AppError(404, 'target_not_found', '找不到这个工程目标。');
      return JSON.parse(row.data);
    },
    list(taskId) {
      rawTask(taskId);
      return {
        revisions: db.prepare('SELECT data FROM engineering_revisions WHERE task_id=? ORDER BY seq_id DESC').all(taskId).map(row => presentRevision(JSON.parse(row.data))),
        operations: db.prepare('SELECT data FROM engineering_operations WHERE task_id=? ORDER BY seq_id DESC').all(taskId).map(row => presentOperation(JSON.parse(row.data))),
        feedback: db.prepare('SELECT data FROM engineering_feedback WHERE task_id=? ORDER BY created_at DESC,id DESC').all(taskId).map(row => presentFeedback(JSON.parse(row.data))),
      };
    },
    createRevision(taskId, payload, snapshot) {
      object(payload, ['version', 'targetId', 'bundleId', 'implementationRef']);
      version(payload);
      const target = this.getTarget(payload.targetId);
      const implementationRef = text(payload, 'implementationRef', 500);
      if (!snapshot || typeof snapshot !== 'object' || snapshot.targetId !== target.id) throw badRequest('成果版本缺少已核实的代码现场。');
      const task = mutateTask(taskId, payload.version, current => {
        if (current.status === 'archived') throw new AppError(409, 'task_archived', '归档任务不能创建成果版本。');
        if (typeof payload.bundleId !== 'string') throw badRequest('成果版本必须关联当前上下文包。');
        const row = db.prepare('SELECT data FROM bundles WHERE id=? AND task_id=?').get(payload.bundleId, taskId);
        const bundle = row && JSON.parse(row.data);
        if (!bundle || bundle.scopeVersion !== current.scopeVersion) throw new AppError(409, 'bundle_stale', '请先选择当前任务范围的上下文包。');
        const revision = {
          id: randomUUID(), taskId, targetId: target.id, bundleId: payload.bundleId ?? null,
          scopeVersion: current.scopeVersion, createdAt: stamp(), implementationRef,
          baseHead: snapshot.baseHead ?? null, head: snapshot.head ?? null, branch: snapshot.branch ?? null,
          digest: snapshot.digest || digest(snapshot), files: Array.isArray(snapshot.files) ? snapshot.files : [],
          changedFiles: Array.isArray(snapshot.changedFiles) ? snapshot.changedFiles : [],
        };
        db.prepare('INSERT INTO engineering_revisions(id,task_id,created_at,data) VALUES (?,?,?,?)')
          .run(revision.id, taskId, revision.createdAt, JSON.stringify(revision));
        current.events.push(event('engineering.revision.created', `保存成果版本 ${revision.id.slice(0, 8)}，代码版本仍需独立验证。`));
        snapshot.created = revision;
      });
      return { task, revision: presentRevision(snapshot.created) };
    },
    findOperationRequest(taskId, requestId, fingerprint) {
      const row = db.prepare('SELECT data FROM engineering_operations WHERE request_id=?').get(requestId);
      if (!row) return null;
      const item = JSON.parse(row.data);
      if (item.requestFingerprint !== fingerprint) throw new AppError(409, 'request_id_conflict', '这个请求标识已经用于其他工程操作。');
      if (item.taskId !== taskId) throw new AppError(409, 'request_id_conflict', '这个请求标识已经用于其他任务。');
      return presentOperation(item);
    },
    createOperation(taskId, payload, { ownerPid = process.pid } = {}) {
      object(payload, ['version', 'targetId', 'revisionId', 'actionId', 'requestId']);
      version(payload);
      const target = this.getTarget(payload.targetId);
      const actionId = text(payload, 'actionId', 100);
      const requestId = text(payload, 'requestId', 128);
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) throw badRequest('requestId 必须是 8–128 位标识。');
      const fingerprint = digest({ taskId, targetId: target.id, revisionId: payload.revisionId, actionId });
      const existing = this.findOperationRequest(taskId, requestId, fingerprint);
      if (existing) return { task: presentTask(rawTask(taskId)), operation: existing, reused: true };
      const revision = presentRevision(rawRevision(payload.revisionId));
      if (revision.taskId !== taskId || revision.targetId !== target.id) throw badRequest('成果版本与任务目标不匹配。');
      if (!target.actions.some(item => item.id === actionId)) throw badRequest('该工程动作未登记或尚未核实。');
      let operation;
      const task = mutateTask(taskId, payload.version, current => {
        if (actionId !== 'preview.stop' && revision.scopeVersion !== current.scopeVersion) throw new AppError(409, 'revision_stale', '成果版本已过期，请基于当前任务重新实现。');
        if (current.status === 'archived' && actionId !== 'preview.stop') throw new AppError(409, 'task_archived', '归档任务不能启动工程操作。');
        if (db.prepare("SELECT id FROM engineering_operations WHERE status IN ('queued','running') LIMIT 1").get())
          throw new AppError(409, 'operation_active', '已有工程操作进行中，请等待或停止它。');
        const createdAt = stamp();
        operation = {
          id: randomUUID(), taskId, targetId: target.id, revisionId: revision.id, actionId, requestId,
          requestFingerprint: fingerprint, status: 'queued', createdAt, startedAt: null, finishedAt: null,
          exitCode: null, log: '', error: null, errorCode: null, result: null, ownerPid, scopeVersion: current.scopeVersion,
        };
        operation.claimId = claims.acquire({ taskId, operationId: operation.id, kind: 'engineering' }).id;
        db.prepare('INSERT INTO engineering_operations(id,task_id,request_id,status,owner_pid,created_at,data) VALUES (?,?,?,?,?,?,?)')
          .run(operation.id, taskId, requestId, operation.status, ownerPid, createdAt, JSON.stringify(operation));
        current.events.push(event('engineering.operation.created', `登记工程操作「${actionId}」。`));
      });
      return { task, operation: presentOperation(operation), reused: false };
    },
    getOperation(taskId, id) { const item = rawOperation(id); if (item.taskId !== taskId) throw new AppError(404, 'operation_not_found', '找不到这次工程操作。'); return presentOperation(item); },
    getRevision(taskId, id) { const item = rawRevision(id); if (item.taskId !== taskId) throw new AppError(404, 'revision_not_found', '找不到这个成果版本。'); return presentRevision(item); },
    getOperationById(id) { return presentOperation(rawOperation(id)); },
    ownsOperation(id, pid = process.pid) { return rawOperation(id).ownerPid === pid; },
    updateOperation(id, patch) {
      object(patch, ['status', 'startedAt', 'finishedAt', 'exitCode', 'log', 'error', 'errorCode', 'result']);
      db.exec('BEGIN IMMEDIATE');
      try {
        const item = rawOperation(id);
        if (!ACTIVE.has(item.status)) throw new AppError(409, 'operation_finished', '工程操作已经结束，结果不能覆盖。');
        if (patch.status && !['running', ...TERMINAL].includes(patch.status)) throw badRequest('工程操作状态无效。');
        Object.assign(item, patch);
        if (item.status === 'running' && !item.startedAt) item.startedAt = stamp();
        if (TERMINAL.has(item.status) && !item.finishedAt) item.finishedAt = stamp();
        item.log = typeof item.log === 'string' ? item.log.slice(-50000) : '';
        if (TERMINAL.has(item.status) && item.claimId) {
          try { claims.release(item.claimId); } catch { claims.markUnknown(item.claimId); }
        }
        const saved = saveOperation(item);
        db.exec('COMMIT'); return saved;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    appendOperationLog(id, textValue) {
      const item = rawOperation(id);
      if (!ACTIVE.has(item.status)) return presentOperation(item);
      item.log = `${item.log || ''}${textValue}`.slice(-50000);
      return saveOperation(item);
    },
    addFeedback(taskId, payload) {
      object(payload, ['version', 'revisionId', 'location', 'scenario', 'expected', 'actual']);
      version(payload);
      const revision = rawRevision(payload.revisionId);
      const values = Object.fromEntries(['location', 'scenario', 'expected', 'actual'].map(key => [key, text(payload, key, 5000)]));
      let feedback;
      const task = mutateTask(taskId, payload.version, current => {
        if (current.status === 'archived') throw new AppError(409, 'task_archived', '归档任务不能启动工程操作。');
        if (revision.taskId !== taskId || revision.scopeVersion !== current.scopeVersion) throw new AppError(409, 'revision_stale', '反馈必须绑定当前任务成果版本。');
        feedback = { id: randomUUID(), taskId, revisionId: revision.id, scopeVersion: current.scopeVersion, ...values, status: 'open', createdAt: stamp(), resolutionRevisionId: null, verificationId: null, resolvedAt: null };
        db.prepare('INSERT INTO engineering_feedback(id,task_id,created_at,data) VALUES (?,?,?,?)').run(feedback.id, taskId, feedback.createdAt, JSON.stringify(feedback));
        current.events.push(event('engineering.feedback.created', `记录成果反馈「${values.location}」。`));
      });
      return { task, feedback: presentFeedback(feedback) };
    },
    resolveFeedback(taskId, feedbackId, payload) {
      object(payload, ['version', 'resolutionRevisionId', 'verificationId', 'scopeReview']);
      version(payload);
      let feedback;
      const task = mutateTask(taskId, payload.version, current => {
        if (current.status === 'archived') throw new AppError(409, 'task_archived', '归档任务的反馈记录只读。');
        feedback = rawFeedback(feedbackId);
        if (feedback.taskId !== taskId || feedback.status !== 'open') throw new AppError(409, 'feedback_resolved', '反馈已经关闭或不属于当前任务。');
        const revision = rawRevision(payload.resolutionRevisionId);
        if (revision.taskId !== taskId || revision.targetId !== rawRevision(feedback.revisionId).targetId || revision.scopeVersion !== current.scopeVersion) throw new AppError(409, 'resolution_invalid', '返修成果版本不属于当前任务或已过期。');
        const original = rawRevision(feedback.revisionId);
        if (revision.id === feedback.revisionId || revision.digest === original.digest || revision.createdAt <= original.createdAt) throw new AppError(409, 'resolution_unchanged', '返修必须形成有实际代码变化的新成果版本。');
        if (feedback.scopeVersion !== current.scopeVersion) {
          if (payload.scopeReview === undefined)
            throw new AppError(409, 'feedback_stale', '反馈适用范围已变化，请先明确原问题仍适用的理由及新成果复查依据。');
          object(payload.scopeReview, ['actor', 'reason']);
          feedback.scopeReview = { scopeVersion: current.scopeVersion,
            actor: text(payload.scopeReview, 'actor', 200), reason: text(payload.scopeReview, 'reason') };
        } else if (payload.scopeReview !== undefined) throw badRequest('反馈已属于当前范围，不需要额外范围核实。');
        const verify = db.prepare('SELECT data FROM engineering_operations WHERE id=?').get(payload.verificationId);
        if (!verify) throw new AppError(404, 'verification_not_found', '找不到独立验证操作。');
        const operation = JSON.parse(verify.data);
        if (operation.taskId !== taskId || operation.revisionId !== revision.id || operation.actionId !== 'verify' || operation.status !== 'succeeded') throw new AppError(409, 'verification_required', '关闭反馈必须引用该返修版本成功的独立验证。');
        feedback.status = 'resolved'; feedback.resolutionRevisionId = revision.id; feedback.verificationId = operation.id; feedback.resolvedAt = stamp();
        db.prepare('UPDATE engineering_feedback SET data=? WHERE id=?').run(JSON.stringify(feedback), feedback.id);
        current.events.push(event('engineering.feedback.resolved', feedback.scopeReview
          ? `保留原反馈，按范围 ${current.scopeVersion} 复查并关联新成果 ${revision.id.slice(0, 8)} 的通过回归。`
          : `反馈已关联版本 ${revision.id.slice(0, 8)} 及通过的回归检查并关闭。`));
      });
      return { task, feedback: presentFeedback(feedback) };
    },
    recoverOperations({ isAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } } } = {}) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const recovered = [];
        const rows = db.prepare("SELECT data FROM engineering_operations WHERE status IN ('queued','running')").all();
        for (const row of rows) {
          const item = JSON.parse(row.data);
          if (isAlive(item.ownerPid)) continue;
          if (item.claimId) claims.markUnknown(item.claimId, '工程宿主中断，原进程组尚未取得可信停止回执。');
          item.status = 'interrupted'; item.finishedAt = stamp(); item.errorCode = 'host_interrupted'; item.error = '服务中断后无法确认工程操作结果，未自动重跑。';
          item.log = `${item.log || ''}\n${item.error}`.slice(-50000);
          recovered.push(saveOperation(item));
        }
        db.exec('COMMIT'); return recovered;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
}
