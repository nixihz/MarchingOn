import { randomUUID } from 'node:crypto';
import { quiverRecordSchema } from '../contracts/quiver-readback.ts';
import { AppError } from './errors.mjs';

function readRecord(taskId, row) {
  const record = quiverRecordSchema.parse(JSON.parse(row.data));
  if (record.taskId !== taskId || record.requestId !== row.request_id) throw new Error('靶场回读记录归属不一致。');
  return record;
}

export function createQuiverReadbackStore({ db, mutate, getTask }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS quiver_readback_records (
      task_id VARCHAR(191) PRIMARY KEY NOT NULL,
      request_id VARCHAR(191) NOT NULL, fingerprint VARCHAR(191) NOT NULL, data LONGTEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
  `);
  const byTask = db.prepare('SELECT request_id,fingerprint,data FROM quiver_readback_records WHERE task_id=?');
  const insert = db.prepare('INSERT INTO quiver_readback_records(task_id,request_id,fingerprint,data) VALUES(?,?,?,?)');

  function existing(taskId, requestId, fingerprint) {
    const row = byTask.get(taskId);
    if (!row) return null;
    if (row.request_id !== requestId)
      throw new AppError(409, 'quiver_readback_exists', '本任务已绑定一条靶场运行，不能覆盖记录。');
    if (row.fingerprint !== fingerprint)
      throw new AppError(409, 'request_id_conflict', '该请求标识已用于其他靶场回读输入，请核对原回执。');
    return { task: getTask(taskId), record: readRecord(taskId, row), reused: true };
  }

  return {
    get(taskId) {
      const row = byTask.get(taskId);
      return row ? readRecord(taskId, row) : null;
    },
    receipt(taskId, requestId) {
      const task = getTask(taskId);
      const row = byTask.get(taskId);
      return { task, record: row?.request_id === requestId ? readRecord(taskId, row) : null };
    },
    existing,
    write(taskId, input, fingerprint, { target, run, observedAt }) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const saved = existing(taskId, input.requestId, fingerprint);
        if (saved) {
          db.exec('COMMIT');
          return saved;
        }
        let record;
        const task = mutate(taskId, input, current => {
          if (current.status === 'archived') throw new AppError(409, 'task_archived', '归档任务的靶场回读记录只读。');
          record = quiverRecordSchema.parse({ taskId, requestId: input.requestId, requestVersion: input.version, scopeVersion: current.scopeVersion,
            target, run, observedAt });
          insert.run(taskId, input.requestId, fingerprint, JSON.stringify(record));
          current.events.push({ id: randomUUID(), createdAt: observedAt, type: 'quiver-readback.recorded',
            message: `已绑定靶场非生产运行 ${run.id} 的历史回读。` });
        });
        db.exec('COMMIT');
        return { task, record, reused: false };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
