import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

export const manualReleaseDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createManualReleaseStore({ db, mutate, getTask }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS manual_release_records (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL,
      request_id VARCHAR(191) NOT NULL, kind VARCHAR(32) NOT NULL CHECK(kind IN ('handoff','readback')),
      fingerprint VARCHAR(191) NOT NULL, data LONGTEXT NOT NULL,
      UNIQUE KEY uk_manual_release_seq (seq_id),
      UNIQUE KEY uk_manual_release_req (task_id, request_id),
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
  `);
  const byRequest = db.prepare('SELECT fingerprint,data FROM manual_release_records WHERE task_id=? AND request_id=?');
  function existing(taskId, requestId, fingerprint) {
    const saved = byRequest.get(taskId, requestId);
    if (!saved) return null;
    if (saved.fingerprint !== fingerprint)
      throw new AppError(409, 'request_id_conflict', '该请求标识已经用于其他交接输入，请核对原回执。');
    return { task: getTask(taskId), record: JSON.parse(saved.data), reused: true };
  }
  function handoff(taskId, id) {
    const row = db.prepare("SELECT data FROM manual_release_records WHERE task_id=? AND id=? AND kind='handoff'").get(taskId, id);
    if (!row) throw new AppError(404, 'handoff_not_found', '未找到本任务的指定业务交接。');
    return JSON.parse(row.data);
  }
  return {
    list(taskId) {
      const rows = db.prepare('SELECT data FROM manual_release_records WHERE task_id=? ORDER BY seq_id').all(taskId)
        .map(row => JSON.parse(row.data));
      return { handoffs: rows.filter(record => record.kind === 'handoff'), readbacks: rows.filter(record => record.kind === 'readback') };
    },
    handoff,
    existing,
    receipt(taskId, requestId) {
      const task = getTask(taskId);
      const saved = byRequest.get(taskId, requestId);
      return { task, record: saved ? JSON.parse(saved.data) : null };
    },
    write(taskId, input, fingerprint, values, assertCurrent) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const saved = existing(taskId, input.requestId, fingerprint);
        if (saved) { db.exec('COMMIT'); return saved; }
        let record;
        const task = mutate(taskId, input, current => {
          if (current.status === 'archived') throw new AppError(409, 'task_archived', '归档任务的交接记录只读。');
          assertCurrent();
          if (input.kind === 'readback') handoff(taskId, values.handoffId);
          record = { id: randomUUID(), taskId, requestId: input.requestId, kind: input.kind,
            taskVersion: current.version + 1, createdAt: new Date().toISOString(), ...values };
          record.digest = manualReleaseDigest(record);
          db.prepare('INSERT INTO manual_release_records(id,task_id,request_id,kind,fingerprint,data) VALUES(?,?,?,?,?,?)')
            .run(record.id, taskId, input.requestId, record.kind, fingerprint, JSON.stringify(record));
          current.events.push({ id: randomUUID(), createdAt: record.createdAt, type: `manual-release.${record.kind}`,
            message: record.kind === 'handoff' ? `已固定业务发布交接 ${record.id.slice(0, 8)}，未执行发布。`
              : `已保存 Shipyard 运行 ${record.executionNumber} 的历史查询记录，生产关联仍待核实。` });
        });
        db.exec('COMMIT');
        return { task, record, reused: false };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
}
