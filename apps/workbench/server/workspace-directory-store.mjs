import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AppError } from './errors.mjs';
import { currentActor } from './task-access.mjs';
import { createTeamStore } from './team-store.mjs';
import { importLimits, projectImportId } from '../contracts/project-imports.ts';

const nameKey = name => name.normalize('NFKC').trim().toLowerCase();
const conflict = message => new AppError(409, 'workspace_conflict', message);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function migrate(db, project) {
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS workspace_catalog (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT UNIQUE NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('original','private','groups')),
      issuer TEXT, creator TEXT, created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS workspace_import_links (
      target_id TEXT NOT NULL REFERENCES workspace_catalog(id), source_id TEXT NOT NULL REFERENCES workspace_catalog(id),
      import_id TEXT NOT NULL, digest TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(target_id, import_id), CHECK(target_id <> source_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS workspace_requests (
      actor TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES workspace_catalog(id), created_at TEXT NOT NULL,
      PRIMARY KEY(actor, request_id)
    ) STRICT;`);
  db.prepare(`INSERT OR IGNORE INTO workspace_catalog VALUES (?, ?, ?, 'original', NULL, NULL, ?)`)
    .run(project.id, project.name, nameKey(project.name), new Date().toISOString());
  db.exec('PRAGMA user_version = 10; COMMIT');
}

// 原库只增加实例目录和回执。业务表、旧 ID、原始文件、授权审计均留在所属库。
export function createWorkspaceDirectory({ db, dbPath, store, accessConfig, schemaVersion, openProjectStore }) {
  if (schemaVersion < 10) migrate(db, store.project);
  const teams = createTeamStore(db);
  const rows = db.prepare('SELECT id, name, mode, issuer, creator FROM workspace_catalog ORDER BY rowid');
  const links = db.prepare('SELECT source_id AS sourceId, import_id AS id, digest FROM workspace_import_links WHERE target_id=? ORDER BY rowid');
  const children = new Map();
  const memory = dbPath === ':memory:';
  const directory = memory ? null : resolve(`${dbPath}.workspaces`);

  function open(row, create = false, bootstrapOwner) {
    if (!uuid.test(row.id) || row.id === store.project.id || (row.mode === 'groups' && row.issuer !== accessConfig?.issuer))
      throw new Error('项目目录标识或权限来源不匹配。');
    let file = ':memory:';
    if (!memory) {
      // 路径只取自服务端生成的标识。不能把丢失的业务库重新初始化为空项目。
      if (create) mkdirSync(directory, { mode: 0o700, recursive: true });
      if (!lstatSync(directory).isDirectory()) throw new Error('项目库目录无效。');
      file = join(directory, `${row.id}.sqlite`);
      if (create) writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      if (!lstatSync(file).isFile()) throw new Error('项目库文件无效。');
    }
    const config = row.mode === 'groups' ? { ...accessConfig, bootstrapOwner } : null;
    return openProjectStore({ dbPath: file, accessConfig: config }, { id: row.id, name: row.name, create, taskLinks: teams.taskLinks });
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
    db.prepare('INSERT INTO workspace_import_links VALUES (?, ?, ?, ?, ?, ?)')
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
      db.prepare('INSERT INTO workspace_catalog VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, name, key, mode, issuer, currentActor(), new Date().toISOString());
      return child;
    } catch (error) { child.close(); throw error; }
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
  // 进程中断时未登记文件不可被枚举，也不通过扫描文件系统自动接入。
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
      db.prepare('INSERT INTO workspace_requests VALUES (?, ?, ?, ?, ?)').run(actor, input.requestId, fingerprint, id, at);
      db.exec('COMMIT');
      if (child) children.set(id, child);
      return { id, reused: false };
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      child?.close();
      throw error;
    }
  }
  return { list, links: id => links.all(id), save, close, teams, changeTeam };
}
