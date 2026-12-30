import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

const now = () => new Date().toISOString();
const fingerprint = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');

export function createAcceptanceRepairStore({ db, getTask }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS acceptance_repairs (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, run_version INT NOT NULL,
      state VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      active_lock TINYINT GENERATED ALWAYS AS (IF(state IN ('active','stopping'), 1, NULL)) VIRTUAL,
      UNIQUE KEY uk_acceptance_repairs_seq (seq_id),
      UNIQUE KEY one_active_acceptance_repair (active_lock)
    );
    CREATE TABLE IF NOT EXISTS acceptance_repair_requests (
      request_id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, repair_id VARCHAR(191) NOT NULL,
      kind VARCHAR(64) NOT NULL, fingerprint VARCHAR(191) NOT NULL
    );
  `);
  function raw(id) {
    const row = db.prepare('SELECT data FROM acceptance_repairs WHERE id=?').get(id);
    if (!row) throw new AppError(404, 'repair_not_found', '找不到这次限次返修。');
    return JSON.parse(row.data);
  }
  function save(run, expected) {
    run.runVersion = expected + 1;
    const result = db.prepare('UPDATE acceptance_repairs SET run_version=?,state=?,data=? WHERE id=? AND run_version=?')
      .run(run.runVersion, run.state.kind, JSON.stringify(run), run.id, expected);
    if (result.changes !== 1) throw new AppError(409, 'repair_changed', '返修记录已变化，请回读原运行。');
    return run;
  }
  function transaction(change) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = change(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function existing(taskId, requestId, kind, input) {
    const row = db.prepare('SELECT * FROM acceptance_repair_requests WHERE request_id=?').get(requestId);
    if (!row) return null;
    if (row.task_id !== taskId || row.kind !== kind || row.fingerprint !== fingerprint(input))
      throw new AppError(409, 'request_id_conflict', '该请求标识已用于其他返修输入或动作。');
    return { repair: raw(row.repair_id), reused: true };
  }
  return {
    existing,
    list(taskId) {
      getTask(taskId);
      return db.prepare('SELECT data FROM acceptance_repairs WHERE task_id=? ORDER BY seq_id DESC').all(taskId).map(row => JSON.parse(row.data));
    },
    get(taskId, id) {
      getTask(taskId); const run = raw(id);
      if (run.taskId !== taskId) throw new AppError(404, 'repair_not_found', '找不到本任务的限次返修。');
      return run;
    },
    active() {
      const row = db.prepare("SELECT data FROM acceptance_repairs WHERE state IN ('active','stopping') LIMIT 1").get();
      return row ? JSON.parse(row.data) : null;
    },
    receipt(taskId, requestId) {
      getTask(taskId);
      const row = db.prepare('SELECT * FROM acceptance_repair_requests WHERE request_id=? AND task_id=?').get(requestId, taskId);
      return row ? { receipt: { requestId: row.request_id, repairId: row.repair_id, kind: row.kind }, repair: raw(row.repair_id) }
        : { receipt: null, repair: null };
    },
    create(taskId, input, authorization, sourceDigest, externalRecordsDigest) {
      return transaction(() => {
        const duplicate = existing(taskId, input.requestId, 'start', input);
        if (duplicate) return { kind: 'reused', record: duplicate.repair };
        const task = getTask(taskId);
        if (task.version !== input.version) throw new AppError(409, 'version_conflict', '任务已变化，请核对当前验收条目再授权。');
        if (this.active()) throw new AppError(409, 'repair_active', '已有返修正在执行或停止，请先核对原运行。');
        const run = { id: randomUUID(), taskId, runVersion: 1, createdAt: now(), finishedAt: null,
          authorization, state: { kind: 'active', stage: 'propose' }, rounds: [], currentRevisionId: input.revisionId,
          sourceDigest, externalRecordsDigest };
        db.prepare('INSERT INTO acceptance_repairs(id,task_id,run_version,state,data) VALUES (?,?,?,?,?)')
          .run(run.id, taskId, 1, 'active', JSON.stringify(run));
        db.prepare('INSERT INTO acceptance_repair_requests (request_id, task_id, repair_id, kind, fingerprint) VALUES (?,?,?,?,?)')
          .run(input.requestId, taskId, run.id, 'start', fingerprint(input));
        return { kind: 'created', record: run };
      });
    },
    update(id, change) {
      return transaction(() => { const run = raw(id); const expected = run.runVersion; change(run); return save(run, expected); });
    },
    stop(taskId, id, input) {
      return transaction(() => {
        const request = { repairId: id, ...input };
        const duplicate = existing(taskId, input.requestId, 'stop', request);
        if (duplicate) return duplicate;
        const run = this.get(taskId, id); const expected = run.runVersion;
        if (run.state.kind === 'active') { run.state = { kind: 'stopping', requestedAt: now() }; save(run, expected); }
        db.prepare('INSERT INTO acceptance_repair_requests (request_id, task_id, repair_id, kind, fingerprint) VALUES (?,?,?,?,?)')
          .run(input.requestId, taskId, id, 'stop', fingerprint(request));
        return { repair: run, reused: false };
      });
    },
    interruptActive() {
      return transaction(() => {
        const run = this.active();
        if (!run) return;
        const expected = run.runVersion;
        run.state = { kind: 'finished', outcome: 'interrupted', reason: '服务中断，原步骤可能已执行。已有记录保留，不自动续跑。', errorCode: 'host_interrupted' };
        run.finishedAt = now();
        const round = run.rounds.at(-1);
        if (round && !round.finishedAt) { round.result = 'unknown'; round.finishedAt = now(); round.reason = run.state.reason; }
        save(run, expected);
      });
    },
  };
}
