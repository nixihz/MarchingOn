import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

export const deliveryOutcomeDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createDeliveryOutcomeStore({ db, mutate, getTask }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delivery_outcomes (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL,
      request_id VARCHAR(191) NOT NULL, fingerprint VARCHAR(191) NOT NULL, data LONGTEXT NOT NULL,
      UNIQUE KEY uk_delivery_outcomes_seq (seq_id),
      UNIQUE KEY uk_delivery_outcomes_req (task_id, request_id),
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
  `);
  const byRequest = db.prepare('SELECT fingerprint,data FROM delivery_outcomes WHERE task_id=? AND request_id=?');
  function existing(taskId, requestId, fingerprint) {
    const saved = byRequest.get(taskId, requestId);
    if (!saved) return null;
    if (saved.fingerprint !== fingerprint)
      throw new AppError(409, 'request_id_conflict', '该请求标识已经用于其他交付结果，请核对原回执。');
    return { task: getTask(taskId), outcome: JSON.parse(saved.data), reused: true };
  }
  return {
    list(taskId) {
      getTask(taskId);
      return {
        outcomes: db.prepare('SELECT data FROM delivery_outcomes WHERE task_id=? ORDER BY seq_id')
          .all(taskId).map(row => JSON.parse(row.data)),
      };
    },
    receipt(taskId, requestId) {
      const task = getTask(taskId);
      const saved = byRequest.get(taskId, requestId);
      return { task, outcome: saved ? JSON.parse(saved.data) : null };
    },
    write(taskId, input, fingerprint, captureValues) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const saved = existing(taskId, input.requestId, fingerprint);
        if (saved) {
          db.exec('COMMIT');
          return saved;
        }
        let outcome;
        const task = mutate(taskId, input, current => {
          if (current.status === 'archived') throw new AppError(409, 'task_archived', '归档任务的交付结果只读。');
          outcome = {
            id: randomUUID(), taskId, requestId: input.requestId, taskVersion: current.version + 1,
            scopeVersion: current.scopeVersion, createdAt: new Date().toISOString(), ...captureValues(),
          };
          outcome.digest = deliveryOutcomeDigest(outcome);
          db.prepare('INSERT INTO delivery_outcomes(id,task_id,request_id,fingerprint,data) VALUES(?,?,?,?,?)')
            .run(outcome.id, taskId, input.requestId, fingerprint, JSON.stringify(outcome));
          current.events.push({
            id: randomUUID(), createdAt: outcome.createdAt, type: 'delivery-outcome.recorded',
            message: `已记录交付结果：执行 ${outcome.execution.status}、线上验收 ${outcome.onlineAcceptance.status}、采用 ${outcome.adoption.status}。`,
          });
        });
        db.exec('COMMIT');
        return { task, outcome, reused: false };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
