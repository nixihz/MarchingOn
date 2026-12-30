import { createHash, randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';
import { childDatabaseName, dropMysqlDatabase } from './mysql-db.mjs';
import { currentActor } from './task-access.mjs';
import { createTeamStore } from './team-store.mjs';
import { importLimits, projectImportId } from '../contracts/project-imports.ts';

const nameKey = name => name.normalize('NFKC').trim().toLowerCase();
const conflict = message => new AppError(409, 'workspace_conflict', message);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function migrate(db, project) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_catalog (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, name VARCHAR(255) NOT NULL, name_key VARCHAR(255) UNIQUE NOT NULL,
      mode VARCHAR(32) NOT NULL CHECK(mode IN ('original','private','groups')),
      issuer VARCHAR(255), creator VARCHAR(255), created_at VARCHAR(64) NOT NULL,
      UNIQUE KEY uk_workspace_catalog_seq (seq_id)
    );
    CREATE TABLE IF NOT EXISTS workspace_import_links (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      target_id VARCHAR(191) NOT NULL, source_id VARCHAR(191) NOT NULL,
      import_id VARCHAR(191) NOT NULL, digest VARCHAR(191) NOT NULL, actor VARCHAR(255) NOT NULL, created_at VARCHAR(64) NOT NULL,
      PRIMARY KEY(target_id, import_id),
      UNIQUE KEY uk_workspace_import_links_seq (seq_id),
      CHECK(target_id <> source_id),
      FOREIGN KEY (target_id) REFERENCES workspace_catalog(id),
      FOREIGN KEY (source_id) REFERENCES workspace_catalog(id)
    );
    CREATE TABLE IF NOT EXISTS workspace_requests (
      actor VARCHAR(191) NOT NULL, request_id VARCHAR(191) NOT NULL, fingerprint VARCHAR(191) NOT NULL,
      project_id VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL,
      PRIMARY KEY(actor, request_id),
      FOREIGN KEY (project_id) REFERENCES workspace_catalog(id)
    );
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT IGNORE INTO workspace_catalog (id, name, name_key, mode, issuer, creator, created_at)
      VALUES (?, ?, ?, 'original', NULL, NULL, ?)`)
      .run(project.id, project.name, nameKey(project.name), new Date().toISOString());
    db.setSchemaVersion(10);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// 原库只增加实例目录和回执。业务表、旧 ID、原始文件、授权审计均留在所属库。
export function createWorkspaceDirectory({ db, store, accessConfig, schemaVersion, openProjectStore }) {
  if (schemaVersion < 10) migrate(db, store.project);
  const teams = createTeamStore(db);
  const rows = db.prepare('SELECT id, name, mode, issuer, creator FROM workspace_catalog ORDER BY seq_id');
  const links = db.prepare('SELECT source_id AS sourceId, import_id AS id, digest FROM workspace_import_links WHERE target_id=? ORDER BY seq_id');
  const children = new Map();

  function open(row, create = false, bootstrapOwner) {
    if (!uuid.test(row.id) || row.id === store.project.id || (row.mode === 'groups' && row.issuer !== accessConfig?.issuer))
      throw new Error('项目目录标识或权限来源不匹配。');
    const database = childDatabaseName(db.database, row.id);
    const config = row.mode === 'groups' ? { ...accessConfig, bootstrapOwner } : null;
    return openProjectStore({ mysqlConfig: db.config, accessConfig: config }, { id: row.id, name: row.name, create, database, taskLinks: teams.taskLinks });
  }

  function list() {
    return rows.all().map(row => {
      if (row.id === store.project.id) return { ...row, store };
      if (!children.has(row.id)) children.set(row.id, open(row));
      return { ...row, store: children.get(row.id) };
    });
  }
  function close() {
    for (const child of children.values()) child.close();
    children.clear();
  }
  try {
    const projects = list();
    const originals = projects.filter(row => row.mode === 'original');
    if (originals.length !== 1 || originals[0].id !== store.project.id || originals[0].name !== store.project.name)
      throw new Error('实例目录与原工作台项目不匹配。');
    teams.taskLinks.migrate(projects);
  } catch (error) { close(); throw error; }

  function link(targetId, sourceId, input, actor, at) {
    const existing = links.all(targetId);
    if (existing.some(item => item.id === input.importId)) throw conflict('已关联该版本的只读资料。');
    if (existing.length >= importLimits.activeProjects) throw conflict('该项目的关联资料已达到上限。');
    db.prepare('INSERT INTO workspace_import_links (target_id, source_id, import_id, digest, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(targetId, sourceId, input.importId, input.importDigest, actor, at);
  }

  function newProject(id, name, mode, issuer, ownerGroupId) {
    const key = nameKey(name);
    const catalog = rows.all();
    if (uuid.test(key) || projectImportId.test(key)) throw conflict('项目名称不能使用项目 ID 或只读资料 ID。');
    if (catalog.some(row => nameKey(row.name) === key || row.id === key)) throw conflict('项目名称与已有名称或标识重复，请换一个名称。');
    if (catalog.length >= 64) throw conflict('此实例的项目数已达到上限。');
    const child = open({ id, name, mode, issuer }, true, ownerGroupId);
    try {
      db.prepare('INSERT INTO workspace_catalog (id, name, name_key, mode, issuer, creator, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, name, key, mode, issuer, currentActor(), new Date().toISOString());
      return child;
    } catch (error) {
      child.close();
      try { dropMysqlDatabase(db.config, childDatabaseName(db.database, id)); } catch { /* 清理失败时保留原异常。 */ }
      throw error;
    }
  }

  // 工作区归属、初始负责人和目录行在同一事务提交，提交前不缓存子库。
  function changeTeam(identity, command, initialize) {
    let child;
    try {
      const catalog = teams.change(identity, command, name => {
        const id = randomUUID();
        child = newProject(id, name, 'private', identity.issuer);
        initialize(child, null);
        return id;
      }, id => teams.taskLinks.backfill(list().find(row => row.id === id).store));
      if (child) children.set(child.project.id, child);
      return catalog;
    } catch (error) { child?.close(); throw error; }
  }

  // 子库和初始内容先持久化，最后在同一目录事务发布项目、资料引用和回执。
  function save({ issuer, sourceId, input, getSnapshot, initialize }) {
    const actor = currentActor();
    const at = new Date().toISOString();
    const fingerprint = createHash('sha256').update(JSON.stringify({ issuer, sourceId, input })).digest('hex');
    let child;
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = db.prepare('SELECT fingerprint, project_id FROM workspace_requests WHERE actor=? AND request_id=?').get(actor, input.requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw conflict('该请求标识已用于其他项目操作。');
        db.exec('COMMIT');
        return { id: prior.project_id, reused: true };
      }
      const id = input.targetProjectId ?? randomUUID();
      const snapshot = input.importId ? getSnapshot() : null;
      if (!input.targetProjectId) {
        const mode = accessConfig ? 'groups' : 'private';
        child = newProject(id, input.name, mode, issuer, input.ownerGroupId);
        initialize(child, snapshot);
      }
      if (input.importId) link(id, sourceId, input, actor, at);
      db.prepare('INSERT INTO workspace_requests (actor, request_id, fingerprint, project_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(actor, input.requestId, fingerprint, id, at);
      db.exec('COMMIT');
      if (child) children.set(id, child);
      return { id, reused: false };
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (child) {
        child.close();
        try { dropMysqlDatabase(db.config, childDatabaseName(db.database, child.project.id)); } catch { /* 清理失败时保留原异常。 */ }
      }
      throw error;
    }
  }
  return { list, links: id => links.all(id), save, close, teams, changeTeam };
}
