import { randomUUID } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';

const kinds = new Set(['observation', 'proposal', 'review']);

export function createKnowledgeStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_sources (
      source_id TEXT PRIMARY KEY, version INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS knowledge_records (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL, source_version INTEGER NOT NULL,
      kind TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS knowledge_requests (
      request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, record_id TEXT NOT NULL
    );
  `);
  const records = sourceId => db.prepare('SELECT data FROM knowledge_records WHERE source_id=? ORDER BY source_version DESC')
    .all(sourceId).map(row => JSON.parse(row.data));
  return {
    getSource(sourceId) {
      const version = db.prepare('SELECT version FROM knowledge_sources WHERE source_id=?').get(sourceId)?.version ?? 1;
      const history = records(sourceId);
      return {
        sourceId, version,
        observations: history.filter(record => record.kind === 'observation'),
        proposals: history.filter(record => record.kind === 'proposal'),
        reviews: history.filter(record => record.kind === 'review'),
      };
    },
    findRequest(requestId, fingerprint) {
      const prior = db.prepare(`SELECT q.fingerprint,r.data FROM knowledge_requests q
        JOIN knowledge_records r ON r.id=q.record_id WHERE q.request_id=?`).get(requestId);
      if (!prior) return null;
      if (prior.fingerprint !== fingerprint)
        throw new AppError(409, 'request_id_conflict', '此请求标识已用于不同的知识维护内容。');
      return { record: JSON.parse(prior.data), reused: true };
    },
    append(sourceId, version, requestId, fingerprint, kind, values) {
      if (!Number.isSafeInteger(version) || version < 1) throw badRequest('version 必须是有效的知识来源修订号。');
      if (!kinds.has(kind)) throw new Error('不支持的知识记录类型。');
      db.exec('BEGIN IMMEDIATE');
      try {
        const prior = this.findRequest(requestId, fingerprint);
        if (prior) { db.exec('COMMIT'); return prior; }
        const current = this.getSource(sourceId);
        if (current.version !== version) throw new AppError(409, 'knowledge_version_conflict', '知识维护记录已更新，请刷新后重试。');
        const record = { ...values, id: randomUUID(), sourceId, kind, sourceVersion: version + 1 };
        db.prepare(`INSERT INTO knowledge_sources(source_id,version) VALUES(?,?)
          ON CONFLICT(source_id) DO UPDATE SET version=excluded.version`).run(sourceId, version + 1);
        db.prepare('INSERT INTO knowledge_records(id,source_id,source_version,kind,created_at,data) VALUES(?,?,?,?,?,?)')
          .run(record.id, sourceId, record.sourceVersion, kind, record.createdAt, JSON.stringify(record));
        db.prepare('INSERT INTO knowledge_requests(request_id,fingerprint,record_id) VALUES(?,?,?)')
          .run(requestId, fingerprint, record.id);
        db.exec('COMMIT');
        return { record, reused: false };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    exportData() {
      return {
        sources: db.prepare('SELECT source_id AS sourceId,version FROM knowledge_sources ORDER BY source_id').all(),
        records: db.prepare('SELECT data FROM knowledge_records ORDER BY created_at,id').all().map(row => JSON.parse(row.data)),
      };
    },
  };
}
