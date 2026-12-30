import { randomUUID } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';
import { requirePermission } from './task-access.mjs';

const kinds = new Set(['observation', 'proposal', 'review', 'document', 'removed']);
const metadata = ({ content, ...record }) => record;

export function createKnowledgeStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_sources (
      source_id VARCHAR(191) PRIMARY KEY, version INT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS knowledge_records (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, source_id VARCHAR(191) NOT NULL, source_version INT NOT NULL,
      kind VARCHAR(64) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      UNIQUE KEY uk_knowledge_records_seq (seq_id)
    );
    CREATE TABLE IF NOT EXISTS knowledge_requests (
      request_id VARCHAR(191) PRIMARY KEY, fingerprint VARCHAR(191) NOT NULL, record_id VARCHAR(191) NOT NULL
    );
  `);
  db.ensureIndex(
    'knowledge_records',
    'knowledge_records_by_source',
    'CREATE INDEX knowledge_records_by_source ON knowledge_records(source_id, source_version DESC)',
  );
  const records = sourceId => db.prepare('SELECT data FROM knowledge_records WHERE source_id=? ORDER BY source_version DESC')
    .all(sourceId).map(row => metadata(JSON.parse(row.data)));
  function referenced(sourceId) {
    if (db.prepare('SELECT data FROM bundles').all()
      .some(row => (JSON.parse(row.data).sources ?? []).some(item => item?.id === sourceId))) return true;
    if (db.prepare('SELECT data FROM reuse_templates').all()
      .some(row => (JSON.parse(row.data).sourceIds ?? []).includes(sourceId))) return true;
    if (db.prepare('SELECT data FROM mono_publications').all()
      .some(row => (JSON.parse(row.data).entries ?? []).some(item => item?.sourceId === sourceId))) return true;
    if (db.prepare('SELECT delta FROM mono_branches').all()
      .some(row => Object.values(JSON.parse(row.delta) ?? {}).some(item => item?.value?.sourceId === sourceId))) return true;
    return false;
  }
  return {
    documents(ids) {
      if (Array.isArray(ids) && !ids.length) return [];
      const whereIds = Array.isArray(ids) ? `AND source_id IN (${ids.map(() => '?').join(', ')})` : '';
      const params = Array.isArray(ids) ? ids : [];
      return db.prepare(`SELECT data FROM knowledge_records AS doc WHERE kind='document'
        ${whereIds}
        AND NOT EXISTS (SELECT 1 FROM knowledge_records AS newer WHERE newer.source_id=doc.source_id
          AND newer.kind IN ('document','removed') AND newer.source_version>doc.source_version)
        ORDER BY seq_id`).all(...params).map(row => JSON.parse(row.data))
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
          db.prepare("UPDATE knowledge_records SET data=JSON_REMOVE(data,'$.content') WHERE source_id=? AND kind='document'").run(sourceId);
        }
        const record = { ...values, id: randomUUID(), sourceId, kind, sourceVersion: version + 1 };
        db.prepare(`INSERT INTO knowledge_sources(source_id,version) VALUES(?,?)
          ON DUPLICATE KEY UPDATE version=VALUES(version)`).run(sourceId, version + 1);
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
