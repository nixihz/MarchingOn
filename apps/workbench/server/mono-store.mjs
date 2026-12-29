import { AppError } from './errors.mjs';

export function createMonoStore(db) {
  db.exec('CREATE TABLE IF NOT EXISTS mono_publications (revision INTEGER PRIMARY KEY, data TEXT NOT NULL)');
  db.exec(`CREATE TABLE IF NOT EXISTS mono_branches (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, metadata TEXT NOT NULL, delta TEXT NOT NULL
  )`);
  const latest = db.prepare('SELECT data FROM mono_publications ORDER BY revision DESC LIMIT 1');
  const at = db.prepare('SELECT data FROM mono_publications WHERE revision = ?');
  return {
    listBranches() {
      return db.prepare('SELECT metadata FROM mono_branches ORDER BY rowid DESC').all().map(row => JSON.parse(row.metadata));
    },
    branch(id) {
      const row = db.prepare('SELECT metadata, delta FROM mono_branches WHERE id = ?').get(id);
      return row && { branch: JSON.parse(row.metadata), delta: JSON.parse(row.delta) };
    },
    saveBranch(branch, delta, publication) {
      // 分支封存与正式发布共用事务。异步复核来源期间两边都可能有新版本。
      db.exec('BEGIN IMMEDIATE');
      try {
        const { id, version } = branch;
        const expected = version === 1 ? branch.base : branch.reviewedRevision;
        if (expected !== undefined && db.prepare('SELECT MAX(revision) AS revision FROM mono_publications').get().revision !== expected) {
          throw new AppError(409, 'mono_changed', '主干版本已变化，请重新核对。');
        }
        const args = [version, JSON.stringify(branch), JSON.stringify(delta), id];
        if (version === 1) {
          db.prepare('INSERT INTO mono_branches (version, metadata, delta, id) VALUES (?, ?, ?, ?)').run(...args);
        } else {
          const result = db.prepare('UPDATE mono_branches SET version=?, metadata=?, delta=? WHERE id=? AND version=?').run(...args, version - 1);
          if (!result.changes) throw new AppError(409, 'branch_changed', '知识分支已变化，请重新核对。');
        }
        if (publication) this.append(publication);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    history() {
      return db.prepare("SELECT revision, json_extract(data,'$.publishedAt') AS publishedAt, json_extract(data,'$.change') AS label FROM mono_publications ORDER BY revision DESC").all();
    },
    read(version) {
      const row = version === undefined ? latest.get() : at.get(version);
      return row ? JSON.parse(row.data) : null;
    },
    append(publication) {
      const { revision } = publication;
      const inserted = db.prepare('INSERT OR IGNORE INTO mono_publications VALUES (?, ?)').run(revision, JSON.stringify(publication));
      if (!inserted.changes) throw new AppError(409, 'mono_changed', '发布版本已变化，请核对当前内容。');
      return publication;
    },
  };
}
