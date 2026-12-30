import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

export const assemblyDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const contextQuery = task => ({ title: task.title, goal: task.goal, acceptance: task.acceptance, contexts: task.contexts });
export const contextQueryDigest = task => assemblyDigest(contextQuery(task));

export function createContextAssemblyStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS context_assemblies (
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL,
      bundle_id VARCHAR(191) UNIQUE, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id),
      FOREIGN KEY (bundle_id) REFERENCES bundles(id)
    );
    CREATE TABLE IF NOT EXISTS context_assembly_requests (
      request_id VARCHAR(191) PRIMARY KEY, fingerprint VARCHAR(191) NOT NULL, data LONGTEXT NOT NULL
    );
  `);
  function atomic(change) {
    const owned = !db.isTransaction;
    if (owned) db.exec('BEGIN IMMEDIATE');
    try {
      const result = change();
      if (result && typeof result.then === 'function') throw new Error('装配事务不能包含异步操作。');
      if (owned) db.exec('COMMIT');
      return result;
    } catch (error) {
      if (owned) db.exec('ROLLBACK');
      throw error;
    }
  }
  function remember(requestId, fingerprint, result) {
    db.prepare('INSERT INTO context_assembly_requests(request_id,fingerprint,data) VALUES(?,?,?)')
      .run(requestId, fingerprint, JSON.stringify(result));
  }
  return {
    atomic,
    get(taskId, id) {
      const row = db.prepare('SELECT data FROM context_assemblies WHERE id=? AND task_id=?').get(id, taskId);
      if (!row) throw new AppError(404, 'assembly_not_found', '找不到这份任务装配建议。');
      return JSON.parse(row.data);
    },
    list(taskId) {
      return db.prepare('SELECT data FROM context_assemblies WHERE task_id=? ORDER BY created_at DESC,id DESC')
        .all(taskId).map(row => JSON.parse(row.data));
    },
    findRequest(requestId, fingerprint) {
      const row = db.prepare('SELECT fingerprint,data FROM context_assembly_requests WHERE request_id=?').get(requestId);
      if (!row) return null;
      if (row.fingerprint !== fingerprint) throw new AppError(409, 'request_id_conflict', '此请求标识已用于其他装配输入。');
      return JSON.parse(row.data);
    },
    create(values, requestId, fingerprint) {
      if (!db.isTransaction) throw new Error('装配建议必须在任务核对事务内保存。');
      const record = { ...values, id: randomUUID(), createdAt: new Date().toISOString(), bundleId: null, appliedAt: null };
      db.prepare('INSERT INTO context_assemblies(id,task_id,bundle_id,created_at,data) VALUES(?,?,NULL,?,?)')
        .run(record.id, record.taskId, record.createdAt, JSON.stringify(record));
      remember(requestId, fingerprint, { assemblyId: record.id });
      return record;
    },
    apply(taskId, id, bundle, requestId, fingerprint) {
      if (!db.isTransaction) throw new Error('装配应用必须与上下文包在同一事务内保存。');
      const record = this.get(taskId, id);
      if (record.bundleId) throw new AppError(409, 'assembly_applied', '这份建议已经生成上下文包，请读取已有包或重新装配。');
      record.bundleId = bundle.id;
      record.appliedAt = new Date().toISOString();
      record.appliedSourcesDigest = assemblyDigest(bundle.sources);
      db.prepare('UPDATE context_assemblies SET bundle_id=?,data=? WHERE id=?')
        .run(bundle.id, JSON.stringify(record), id);
      remember(requestId, fingerprint, { assemblyId: id, bundleId: bundle.id });
      return record;
    },
  };
}
