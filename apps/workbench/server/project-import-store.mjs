import { createHash, randomUUID } from 'node:crypto';
import { importLimits } from '../contracts/project-imports.ts';
import { AppError } from './errors.mjs';

// 使用与导入时相同的规范化输入重算摘要，不能只相信元数据里声明的版本。
export function checkedImportSnapshot(snapshot, id, digest) {
  const { name, source, files, paths } = snapshot;
  if (snapshot.id !== id || snapshot.digest !== digest || !Array.isArray(files) || !Array.isArray(paths)
    || files.length !== paths.length || files.some((file, index) => file.path !== paths[index])
    || createHash('sha256').update(JSON.stringify({ name, source, files })).digest('hex') !== digest)
    throw new AppError(409, 'context_import_changed', '只读资料与导入记录不一致，请核对来源。');
  return snapshot;
}

export function createProjectImportStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_imports (
    seq_id BIGINT NOT NULL AUTO_INCREMENT,
    id VARCHAR(191) PRIMARY KEY, subject VARCHAR(191) NOT NULL, request_id VARCHAR(191) NOT NULL, digest VARCHAR(191) NOT NULL,
    metadata LONGTEXT NOT NULL, files LONGTEXT, disabled_at VARCHAR(64),
    UNIQUE KEY uk_project_imports_seq (seq_id),
    UNIQUE KEY uk_project_imports_req (subject, request_id)
  )`);
  const byId = db.prepare('SELECT subject, metadata, disabled_at FROM project_imports WHERE id = ?');
  const byRequest = db.prepare('SELECT subject, metadata, disabled_at, digest FROM project_imports WHERE subject = ? AND request_id = ?');
  const present = (row, subject) => ({ ...JSON.parse(row.metadata), disabledAt: row.disabled_at, canDisable: !row.disabled_at && row.subject === subject });
  function assertActive(id) {
    const row = byId.get(id);
    if (!row) throw new AppError(404, 'context_target_not_found', '所选只读项目未登记。');
    if (row.disabled_at) throw new AppError(409, 'context_import_disabled', '只读项目已停用；旧资料仅作历史。');
    return row;
  }
  return {
    list(subject) {
      return db.prepare('SELECT subject, metadata, disabled_at FROM project_imports ORDER BY seq_id DESC').all().map(row => present(row, subject));
    },
    listActive() {
      return db.prepare('SELECT metadata FROM project_imports WHERE disabled_at IS NULL ORDER BY seq_id DESC').all().map(row => JSON.parse(row.metadata));
    },
    receipt(subject, requestId) {
      const row = byRequest.get(subject, requestId);
      return row ? present(row, subject) : null;
    },
    create(subject, requestId, snapshot, recordLimit = importLimits.records) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const prior = byRequest.get(subject, requestId);
        if (prior && prior.digest !== snapshot.digest) throw new AppError(409, 'request_id_conflict', '同一请求标识不能保存不同的项目资料。');
        if (prior) {
          db.exec('COMMIT');
          return { project: present(prior, subject), reused: true };
        }
        const counts = db.prepare('SELECT count(*) total, count(files) active FROM project_imports').get();
        if (counts.active >= importLimits.activeProjects || counts.total >= Math.min(recordLimit, importLimits.records))
          throw new AppError(409, 'project_import_limit', '工作台已达到只读项目容量。请核对项目列表或联系维护者。');
        const { files, ...summary } = snapshot;
        const metadata = { ...summary, id: `import-${randomUUID()}`, createdAt: new Date().toISOString() };
        db.prepare('INSERT INTO project_imports (id, subject, request_id, digest, metadata, files) VALUES (?, ?, ?, ?, ?, ?)')
          .run(metadata.id, subject, requestId, snapshot.digest, JSON.stringify(metadata), JSON.stringify(files));
        db.exec('COMMIT');
        return { project: { ...metadata, disabledAt: null, canDisable: true }, reused: false };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    disable(subject, id) {
      const row = byId.get(id);
      if (!row || row.subject !== subject) throw new AppError(404, 'project_import_not_found', '没有可由当前用户停用的只读项目。');
      db.prepare('UPDATE project_imports SET disabled_at = ?, files = NULL WHERE id = ? AND subject = ? AND disabled_at IS NULL')
        .run(new Date().toISOString(), id, subject);
      return present(byId.get(id), subject);
    },
    assertActive(id) { assertActive(id); },
    snapshot(id) {
      const row = db.prepare('SELECT metadata, files, digest FROM project_imports WHERE id = ? AND disabled_at IS NULL').get(id);
      if (!row?.files) { assertActive(id); throw new AppError(409, 'context_import_unavailable', '只读项目资料暂不可用。'); }
      return checkedImportSnapshot({ ...JSON.parse(row.metadata), files: JSON.parse(row.files) }, id, row.digest);
    },
  };
}
