import { randomUUID } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';
import { requirePermission } from './task-access.mjs';

const kinds = new Set(['observation', 'proposal', 'review', 'document', 'removed']);
const metadata = ({ content, ...record }) => record;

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
    CREATE INDEX IF NOT EXISTS knowledge_records_by_source ON knowledge_records(source_id, source_version DESC);
  `);
  const records = sourceId => db.prepare('SELECT data FROM knowledge_records WHERE source_id=? ORDER BY source_version DESC')
    .all(sourceId).map(row => metadata(JSON.parse(row.data)));
  function referenced(sourceId) {
    return [
      ['bundles', 'data', '$.sources', '$.id'],
      ['reuse_templates', 'data', '$.sourceIds', null],
      ['mono_publications', 'data', '$.entries', '$.sourceId'],
      ['mono_branches', 'delta', '$', '$.value.sourceId'],
    ].some(([table, column, path, field]) => db.prepare(
      `SELECT 1 FROM ${table} AS parent, json_each(parent.${column}, '${path}') AS item
       WHERE ${field ? `json_extract(item.value,'${field}')` : 'item.value'}=? LIMIT 1`).get(sourceId));
  }
  return {
    documents(ids) {
      const filter = ids ? JSON.stringify(ids) : null;
      return db.prepare(`SELECT data FROM knowledge_records AS doc WHERE kind='document'
        AND (? IS NULL OR source_id IN (SELECT value FROM json_each(?)))
        AND NOT EXISTS (SELECT 1 FROM knowledge_records AS newer WHERE newer.source_id=doc.source_id
          AND newer.kind IN ('document','removed') AND newer.source_version>doc.source_version)
        ORDER BY rowid`).all(filter, filter).map(row => JSON.parse(row.data))
        .map(({ sourceId, sourceVersion, title, path, content, sha256, bytes }) =>
          ({ id: sourceId, documentVersion: sourceVersion, title, path, content, sha256, bytes, available: true, origin: 'project', editable: true, error: null }));
    },
    getSource(sourceId) {
      const version = db.prepare('SELECT version FROM knowledge_sources WHERE source_id=?').get(sourceId)?.version ?? 1;
      const history = records(sourceId);
      return {
        sourceId, version,
        observations: history.filter(record => record.kind === 'observation' || record.kind === 'document'),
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
      return { record: metadata(JSON.parse(prior.data)), reused: true };
    },
    append(sourceId, version, requestId, fingerprint, kind, values) {
      if (!Number.isSafeInteger(version) || version < 1) throw badRequest('version 必须是有效的知识来源修订号。');
      if (!kinds.has(kind)) throw new Error('不支持的知识记录类型。');
      const isReport = kind === 'proposal' && values.evidenceKind === 'project-member';
      requirePermission(isReport ? 'task.create' : 'mono.edit');
      db.exec('BEGIN IMMEDIATE');
      try {
        const prior = this.findRequest(requestId, fingerprint);
        if (prior) { db.exec('COMMIT'); return prior; }
        const current = this.getSource(sourceId);
        if (current.version !== version) throw new AppError(409, 'knowledge_version_conflict', '知识维护记录已更新，请刷新后重试。');
        if (isReport) {
          // 同一内容上的相同缺口只登记一次。新请求标识也保留回执，便于核对重放。
          const duplicate = current.proposals.find(item => item.evidenceKind === 'project-member' && item.summary === values.summary
            && item.sha256 === values.sha256 && item.path === values.path && item.sourceVersion > (current.reviews[0]?.sourceVersion ?? 0));
          if (duplicate) {
            db.prepare('INSERT INTO knowledge_requests(request_id,fingerprint,record_id) VALUES(?,?,?)').run(requestId, fingerprint, duplicate.id);
            db.exec('COMMIT');
            return { record: duplicate, reused: true };
          }
        }
        if (kind === 'removed') {
          if (referenced(sourceId) || current.reviews.length || current.proposals.length)
            throw new AppError(409, 'knowledge_in_use', '已有评审、建议或引用，请撤回使用并保留历史。');
          db.prepare("UPDATE knowledge_records SET data=json_remove(data,'$.content') WHERE source_id=? AND kind='document'").run(sourceId);
        }
        const record = { ...values, id: randomUUID(), sourceId, kind, sourceVersion: version + 1 };
        db.prepare(`INSERT INTO knowledge_sources(source_id,version) VALUES(?,?)
          ON CONFLICT(source_id) DO UPDATE SET version=excluded.version`).run(sourceId, version + 1);
        db.prepare('INSERT INTO knowledge_records(id,source_id,source_version,kind,created_at,data) VALUES(?,?,?,?,?,?)')
          .run(record.id, sourceId, record.sourceVersion, kind, record.createdAt, JSON.stringify(record));
        db.prepare('INSERT INTO knowledge_requests(request_id,fingerprint,record_id) VALUES(?,?,?)')
          .run(requestId, fingerprint, record.id);
        db.exec('COMMIT');
        return { record: metadata(record), reused: false };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    exportData() {
      return {
        sources: db.prepare('SELECT source_id AS sourceId,version FROM knowledge_sources ORDER BY source_id').all(),
        records: db.prepare('SELECT data FROM knowledge_records ORDER BY created_at,id').all().map(row => metadata(JSON.parse(row.data))),
      };
    },
  };
}
