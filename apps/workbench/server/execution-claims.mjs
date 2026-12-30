import { randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';
import { isDuplicateError } from './mysql-db.mjs';

const ownerInstanceId = randomUUID();
const ownerStartedAt = new Date().toISOString();
const now = () => new Date().toISOString();
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};

export function createExecutionClaims({ db } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_claims (
      id VARCHAR(191) PRIMARY KEY, resource_key VARCHAR(191) NOT NULL, state VARCHAR(64) NOT NULL,
      created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      active_resource_key VARCHAR(191) GENERATED ALWAYS AS (IF(state IN ('held','unknown'), resource_key, NULL)) VIRTUAL,
      UNIQUE KEY execution_global_claim (active_resource_key)
    );
  `);
  const rows = () => db.prepare('SELECT data FROM execution_claims ORDER BY created_at DESC,id DESC').all().map(row => JSON.parse(row.data));
  const get = id => {
    const row = db.prepare('SELECT data FROM execution_claims WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'claim_not_found', '找不到原执行占用。');
    return JSON.parse(row.data);
  };
  const save = item => {
    item.lastObservedAt = now();
    db.prepare('UPDATE execution_claims SET state=?,data=? WHERE id=?').run(item.state, JSON.stringify(item), item.id);
    return item;
  };
  function unknown(item, reason) {
    if (item.state === 'released') return item;
    return save({ ...item, state: 'unknown', releaseEvidence: null, reason });
  }
  return {
    ownerInstanceId,
    list: rows,
    get,
    blocking: () => rows().find(item => item.state !== 'released') ?? null,
    acquire({ taskId, planId = null, operationId = null, attemptId = null, kind = 'cross-project' }) {
      if (rows().some(item => item.state !== 'released'))
        throw new AppError(409, 'execution_claim_blocked', '已有工程执行占用；未知原执行未核清前不能启动冲突动作。');
      if (db.tableExists('engineering_operations')
        && db.prepare("SELECT id FROM engineering_operations WHERE status IN ('queued','running') LIMIT 1").get())
        throw new AppError(409, 'execution_claim_blocked', '已有原工程操作进行中，不能绕过旧执行记录。');
      const item = {
        id: randomUUID(), taskId, planId, operationId, attemptId, kind,
        executorId: 'local-fixed-checks', resourceKey: 'local-execution-global',
        ownerInstanceId, ownerPid: process.pid, ownerStartedAt, state: 'held',
        createdAt: now(), lastObservedAt: now(), processes: [], releaseEvidence: null,
      };
      try {
        db.prepare('INSERT INTO execution_claims(id,resource_key,state,created_at,data) VALUES (?,?,?,?,?)')
          .run(item.id, item.resourceKey, item.state, item.createdAt, JSON.stringify(item));
      } catch (error) {
        if (isDuplicateError(error)) throw new AppError(409, 'execution_claim_blocked', '已有工程执行占用，未发出第二个动作。');
        throw error;
      }
      return item;
    },
    processStarted(id, processInfo) {
      const item = get(id);
      if (item.state !== 'held' || item.ownerInstanceId !== ownerInstanceId)
        throw new AppError(409, 'claim_not_owned', '当前进程不持有原执行占用。');
      if (!Number.isSafeInteger(processInfo.pid) || processInfo.pid < 1) throw new TypeError('自有进程记录无效。');
      item.processes.push({
        pid: processInfo.pid, pgid: processInfo.pgid ?? processInfo.pid, commandId: processInfo.commandId ?? 'registered-check',
        ownerInstanceId, startedAt: now(), stoppedAt: null, exitCode: null,
      });
      return save(item);
    },
    processStopped(id, pid, exitCode) {
      const item = get(id);
      if (item.ownerInstanceId !== ownerInstanceId || item.state !== 'held')
        throw new AppError(409, 'claim_not_owned', '不能补写其他执行端的停止事实。');
      const child = item.processes.findLast(value => value.pid === pid && value.stoppedAt === null);
      if (child) {
        if (process.platform !== 'win32' && alive(-child.pgid)) {
          unknown(item, '主进程已关闭，但原自有进程组仍存在；占用保持未知。');
          throw new AppError(409, 'claim_process_group_active', '原自有进程组未全部停止，不能释放占用。');
        }
        child.stoppedAt = now(); child.exitCode = Number.isSafeInteger(exitCode) ? exitCode : null;
      }
      return save(item);
    },
    release(id, evidence = '本执行端已收到全部自有子进程关闭及受控动作完成回执。') {
      const item = get(id);
      if (item.state === 'released') return item;
      if (item.state !== 'held' || item.ownerInstanceId !== ownerInstanceId || item.processes.some(child => !child.stoppedAt))
        throw new AppError(409, 'claim_unknown', '原执行未取得可信停止回执，占用继续阻断。');
      return save({ ...item, state: 'released', releaseEvidence: evidence, releasedAt: now() });
    },
    markUnknown(id, reason = '原执行结果不明；不按超时或进程 PID 自动释放。') { return unknown(get(id), reason); },
    importLegacyUnknown({ taskId, operationId, ownerPid }) {
      const existing = rows().find(item => item.operationId === operationId);
      if (existing) return existing;
      const blocking = rows().find(item => item.state !== 'released');
      if (blocking) return blocking;
      const item = {
        id: randomUUID(), taskId, planId: null, operationId, attemptId: null, kind: 'engineering',
        executorId: 'local-fixed-checks', resourceKey: 'local-execution-global',
        ownerInstanceId: `legacy-unverified-${operationId}`, ownerPid, ownerStartedAt: null, state: 'unknown',
        createdAt: now(), lastObservedAt: now(), processes: [], releaseEvidence: null,
        reason: '旧工程活跃记录没有执行实例或进程组回执；迁移保留未知占用，未自动释放。',
      };
      db.prepare('INSERT INTO execution_claims(id,resource_key,state,created_at,data) VALUES (?,?,?,?,?)')
        .run(item.id, item.resourceKey, item.state, item.createdAt, JSON.stringify(item));
      return item;
    },
    recoverOrphans({ isAlive = alive } = {}) {
      const recovered = [];
      for (const item of rows()) {
        if (item.state === 'held' && (!isAlive(item.ownerPid) || (item.ownerPid === process.pid && item.ownerInstanceId !== ownerInstanceId)))
          recovered.push(unknown(item, '原执行端实例已不可核实；子进程或外部回执未确认，占用保留未知。'));
      }
      return recovered;
    },
    exportData: rows,
  };
}
