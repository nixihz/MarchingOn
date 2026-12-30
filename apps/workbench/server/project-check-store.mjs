import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';
export const checkDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bytesDigest = value => createHash('sha256').update(value).digest('hex');
export function createProjectCheckStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_check_records (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, kind VARCHAR(64) NOT NULL, owner VARCHAR(191) NOT NULL, source_key VARCHAR(191) UNIQUE, data LONGTEXT NOT NULL,
      UNIQUE KEY uk_project_check_records_seq (seq_id)
    );
    CREATE TABLE IF NOT EXISTS project_check_requests (
      request_id VARCHAR(191) PRIMARY KEY, fingerprint VARCHAR(191) NOT NULL, data LONGTEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS project_check_file_anchors (
      id VARCHAR(191) PRIMARY KEY, sha256 VARCHAR(191) NOT NULL);
    CREATE TABLE IF NOT EXISTS project_check_recoveries (
      id VARCHAR(191) PRIMARY KEY, previous_sha256 VARCHAR(191) NOT NULL, next_sha256 VARCHAR(191) NOT NULL, data LONGTEXT NOT NULL);`);
  db.ensureIndex('project_check_records', 'project_check_owner', 'CREATE INDEX project_check_owner ON project_check_records(kind, owner)');
  function atomic(change) {
    const owned = !db.isTransaction;
    if (owned) db.exec('BEGIN IMMEDIATE');
    try { const value = change(); if (value && typeof value.then === 'function') throw new TypeError('项目检查事务不能包含异步操作。'); if (owned) db.exec('COMMIT'); return value; }
    catch (error) { if (owned) db.exec('ROLLBACK'); throw error; }
  }
  const records = {
    atomic,
    get(id) {
      const row = db.prepare('SELECT data FROM project_check_records WHERE id=?').get(id);
      if (!row) throw new AppError(404, 'project_check_not_found', '找不到这份项目检查记录。');
      return JSON.parse(row.data);
    },
    list(kind, owner) {
      return (owner === undefined ? db.prepare('SELECT data FROM project_check_records WHERE kind=? ORDER BY seq_id').all(kind)
        : db.prepare('SELECT data FROM project_check_records WHERE kind=? AND owner=? ORDER BY seq_id').all(kind, owner)).map(row => JSON.parse(row.data));
    },
    source(key) { const row = db.prepare('SELECT data FROM project_check_records WHERE source_key=?').get(key); return row ? JSON.parse(row.data) : null; },
    create(kind, owner, data, sourceKey = null) {
      const value = { ...data, id: data.id ?? randomUUID() };
      db.prepare('INSERT INTO project_check_records (id, kind, owner, source_key, data) VALUES(?,?,?,?,?)').run(value.id, kind, owner, sourceKey, JSON.stringify(value));
      return value;
    },
    update(id, change) {
      return atomic(() => { const value = records.get(id); change(value); value.version = (value.version ?? 1) + 1;
        db.prepare('UPDATE project_check_records SET data=? WHERE id=?').run(JSON.stringify(value), id); return value; });
    },
    request(requestId, fingerprint = null) {
      const row = db.prepare('SELECT fingerprint,data FROM project_check_requests WHERE request_id=?').get(requestId);
      if (!row) return null;
      if (fingerprint && row.fingerprint !== fingerprint) throw new AppError(409, 'request_id_conflict', '请求标识已用于其他项目检查输入。');
      return JSON.parse(row.data);
    },
    remember(requestId, fingerprint, data) {
      db.prepare('INSERT INTO project_check_requests (request_id, fingerprint, data) VALUES(?,?,?)').run(requestId, fingerprint, JSON.stringify({ requestId, ...data }));
    },
    createProof({ candidateId, requestId, fingerprint, data, assertReady }) {
      return atomic(() => {
        const prior = records.request(requestId, fingerprint);
        if (prior) return { kind: 'reused', record: records.get(prior.subjectId) };
        assertReady();
        const record = records.create('proof', candidateId, data);
        records.remember(requestId, fingerprint, { action: 'prove', subjectId: record.id });
        return { kind: 'created', record };
      });
    },
    createTaskRun({ taskId, requestId, fingerprint, data, assertReady }) {
      return atomic(() => {
        const prior = records.request(requestId, fingerprint);
        if (prior) return { kind: 'reused', record: records.get(prior.subjectId) };
        assertReady();
        const record = records.create('task-run', taskId, data);
        records.remember(requestId, fingerprint, { action: 'run', subjectId: record.id });
        return { kind: 'created', record };
      });
    },
    anchor(id, sha256) {
      return atomic(() => {
        const old = db.prepare('SELECT sha256 FROM project_check_file_anchors WHERE id=?').get(id);
        if (old && old.sha256 !== sha256) throw new AppError(409, 'verification_report_changed', '报告与数据库登记的原始摘要不一致。');
        if (!old) db.prepare('INSERT INTO project_check_file_anchors (id, sha256) VALUES(?,?)').run(id, sha256);
      });
    },
    recovery(id) {
      const row = db.prepare('SELECT previous_sha256,next_sha256,data FROM project_check_recoveries WHERE id=?').get(id);
      if (!row) return null;
      if (typeof row.data !== 'string' || bytesDigest(row.data) !== row.next_sha256)
        throw new AppError(409, 'verification_report_changed', '报告恢复正文与登记摘要不一致。');
      return { previousSha256: row.previous_sha256, nextSha256: row.next_sha256, data: row.data };
    },
    beginRecovery(id, previousSha256, nextSha256, data) {
      return atomic(() => {
        if (typeof data !== 'string' || bytesDigest(data) !== nextSha256)
          throw new AppError(409, 'verification_report_changed', '报告恢复目标与正文摘要不一致。');
        const pending = records.recovery(id);
        if (pending) {
          if (pending.previousSha256 !== previousSha256 || pending.nextSha256 !== nextSha256 || pending.data !== data)
            throw new AppError(409, 'verification_report_changed', '报告恢复意图与已登记内容不一致。');
          return pending;
        }
        const anchor = db.prepare('SELECT sha256 FROM project_check_file_anchors WHERE id=?').get(id);
        if (!anchor || anchor.sha256 !== previousSha256)
          throw new AppError(409, 'verification_report_changed', '报告恢复前摘要已变化。');
        db.prepare('INSERT INTO project_check_recoveries (id, previous_sha256, next_sha256, data) VALUES(?,?,?,?)').run(id, previousSha256, nextSha256, data);
        return { previousSha256, nextSha256, data };
      });
    },
    completeRecovery(id, previousSha256, nextSha256) {
      return atomic(() => {
        const pending = records.recovery(id);
        if (!pending || pending.previousSha256 !== previousSha256 || pending.nextSha256 !== nextSha256)
          throw new AppError(409, 'verification_report_changed', '报告恢复意图已变化。');
        const anchor = db.prepare('SELECT sha256 FROM project_check_file_anchors WHERE id=?').get(id);
        if (!anchor || ![previousSha256, nextSha256].includes(anchor.sha256))
          throw new AppError(409, 'verification_report_changed', '报告恢复期间摘要已变化。');
        if (anchor.sha256 !== nextSha256)
          db.prepare('UPDATE project_check_file_anchors SET sha256=? WHERE id=?').run(nextSha256, id);
        db.prepare('DELETE FROM project_check_recoveries WHERE id=?').run(id);
      });
    },
    assertAnchor(id, sha256, required = true) {
      const old = db.prepare('SELECT sha256 FROM project_check_file_anchors WHERE id=?').get(id);
      if ((!old && required) || (old && old.sha256 !== sha256)) throw new AppError(409, 'verification_report_changed', '报告缺少原始摘要或内容已变化。');
    },
    assertAdoption(preview) {
      for (const review of preview.reviews ?? [preview]) {
        const value = records.get(review.candidateId);
        const proof = records.get(review.proofId);
        const latest = records.list('proof', value.id).at(-1);
        const rejections = records.list('rejection', value.id);
        if (!value.definition || !value.source || value.setupId !== review.setupId || proof.candidateId !== value.id
          || latest?.id !== proof.id || proof.status !== 'finished' || proof.outcome !== 'proved' || rejections.length
          || checkDigest({ value, proof, rejections }) !== review.reviewToken)
          throw new AppError(409, 'check_review_changed', '整组检查的审阅依据已变化。');
      }
    },
    assertRefs(setupId, refs) {
      for (const ref of refs) {
        const value = records.get(ref.candidateId);
        const proof = records.get(ref.proofId);
        if (!value.definition || !value.source || value.setupId !== setupId || proof.candidateId !== value.id
          || proof.status !== 'finished' || proof.outcome !== 'proved' || records.list('rejection', value.id).length)
          throw new AppError(409, 'check_review_changed', '配置引用的检查证明已变化。');
        const expected = { checkVersionId: checkDigest({ candidate: value.id, definition: value.definition, proof: proof.digest }),
          candidateId: value.id, proofId: proof.id, proofDigest: proof.digest, definition: value.definition };
        if (checkDigest(ref) !== checkDigest(expected))
          throw new AppError(409, 'project_check_ref_changed', '配置引用的固定检查身份不一致。');
      }
    },
    reportPurpose(id) {
      for (const proof of records.list('proof')) if (proof.reportIds.includes(id)) return {
        kind: 'check-proof', candidateId: proof.candidateId, proofId: proof.id,
        side: proof.brokenReportId === id ? 'broken' : 'fixed',
      };
      for (const run of records.list('task-run')) {
        const index = run.reportIds.indexOf(id);
        if (index >= 0) return { kind: 'task-check', runId: run.id, configRevisionId: run.binding.revisionId,
          checkVersionId: run.checks[index].checkVersionId };
      }
      return null;
    },
    interruptActive() {
      for (const kind of ['proof', 'task-run']) for (const item of records.list(kind)) if (item.status !== 'finished')
        records.update(item.id, current => Object.assign(current, { status: 'finished', outcome: 'unknown', finishedAt: new Date().toISOString(), reason: '服务中断，已有报告保留，未自动重跑。' }));
    },
  };
  return records;
}
