import { operations, permissionNames, roles, roleNames, rolePermissions } from '../contracts/project-access.ts';
import { currentActor } from './task-access.mjs';
import { AppError, badRequest } from './errors.mjs';

const conflict = message => new AppError(409, 'access_conflict', message);
const denied = () => new AppError(403, 'project_forbidden', '当前身份没有此项目的操作权限。');
const eventFields = `project_id AS projectId, version, request_id AS requestId, group_id AS groupId,
  previous_role AS previousRole, role, actor, created_at AS at`;

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_roles (code TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS project_permissions (code TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS role_permissions (
      role TEXT NOT NULL REFERENCES project_roles(code), permission TEXT NOT NULL REFERENCES project_permissions(code),
      PRIMARY KEY(role, permission)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS project_group_links (
      project_id TEXT NOT NULL REFERENCES projects(id), group_id TEXT NOT NULL,
      role TEXT NOT NULL REFERENCES project_roles(code), PRIMARY KEY(project_id, group_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS project_access_audit (
      project_id TEXT NOT NULL REFERENCES projects(id), version INTEGER NOT NULL, request_id TEXT NOT NULL,
      issuer TEXT NOT NULL, actor TEXT NOT NULL, group_id TEXT NOT NULL, previous_role TEXT REFERENCES project_roles(code),
      role TEXT REFERENCES project_roles(code), created_at TEXT NOT NULL,
      PRIMARY KEY(project_id, version), UNIQUE(project_id, request_id), CHECK(previous_role IS NOT role)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS access_audit_no_update BEFORE UPDATE ON project_access_audit
      BEGIN SELECT RAISE(ABORT, 'append_only'); END;
    CREATE TRIGGER IF NOT EXISTS access_audit_no_delete BEFORE DELETE ON project_access_audit
      BEGIN SELECT RAISE(ABORT, 'append_only'); END;
  `);
  const addRole = db.prepare('INSERT OR IGNORE INTO project_roles VALUES (?, ?)');
  const addPermission = db.prepare('INSERT OR IGNORE INTO project_permissions VALUES (?, ?)');
  const grant = db.prepare('INSERT OR IGNORE INTO role_permissions VALUES (?, ?)');
  for (const code of operations) addPermission.run(code, permissionNames[code]);
  for (const role of roles) {
    addRole.run(role, roleNames[role]);
    for (const permission of rolePermissions[role]) grant.run(role, permission);
  }
}

function atomic(db, write) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function createProjectAccessStore(db, projectId, schemaVersion, config) {
  const directory = new Map(config?.groups.map(group => [group.id, group]));
  const links = () => db.prepare('SELECT group_id AS groupId, role FROM project_group_links WHERE project_id = ? ORDER BY group_id').all(projectId);
  const latest = () => db.prepare('SELECT version, issuer FROM project_access_audit WHERE project_id = ? ORDER BY version DESC LIMIT 1').get(projectId);
  function save(version, requestId, actor, groupId, previousRole, role) {
    if (role === null) db.prepare('DELETE FROM project_group_links WHERE project_id=? AND group_id=?').run(projectId, groupId);
    else db.prepare(`INSERT INTO project_group_links VALUES (?, ?, ?)
      ON CONFLICT(project_id, group_id) DO UPDATE SET role=excluded.role`).run(projectId, groupId, role);
    const at = new Date().toISOString();
    db.prepare('INSERT INTO project_access_audit VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(projectId, version, requestId, config.issuer, actor, groupId, previousRole, role, at);
    return { projectId, version, requestId, actor, groupId, previousRole, role, at };
  }
  function hasOwner() {
    return links().some(link => link.role === 'Owner' && directory.has(link.groupId) &&
      (!config.localGroupIds || config.localGroupIds.includes(link.groupId)));
  }
  atomic(db, () => {
    if (schemaVersion < 9) migrate(db);
    // 权限目录由当前版本定义，拒绝用漂移的授权矩阵解释已有组关联。
    const policy = db.prepare('SELECT role, permission FROM role_permissions').all();
    if (policy.length !== roles.flatMap(role => rolePermissions[role]).length ||
      policy.some(({ role, permission }) => !roles.includes(role) || !rolePermissions[role].includes(permission)))
      throw new Error('项目权限矩阵与当前版本不一致。');
    const state = latest();
    const bound = links();
    if (state) {
      if (state.issuer !== config?.issuer || bound.some(link => !directory.has(link.groupId)) || !hasOwner())
        throw new Error('已启用项目权限，必须保留相同身份来源、所有已关联组和可用负责人。');
    } else if (bound.length) {
      throw new Error('项目权限记录不完整。');
    } else if (config) {
      if (!directory.has(config.bootstrapOwner)) throw new Error('首次启用需要指定目录内的负责人组。');
      save(1, 'bootstrap', 'system', config.bootstrapOwner, null, 'Owner');
      if (!hasOwner()) throw new Error('本机操作者必须属于初始负责人组。');
    }
    if (schemaVersion < 9) db.exec('PRAGMA user_version = 9');
  });

  const permissions = db.prepare(`SELECT DISTINCT p.permission FROM project_group_links l
    JOIN role_permissions p ON p.role=l.role WHERE l.project_id=? AND l.group_id IN (SELECT value FROM json_each(?))
    ORDER BY p.permission`);
  const granted = groupIds => {
    const values = new Set(permissions.all(projectId, JSON.stringify(groupIds)).map(row => row.permission));
    return operations.filter(operation => values.has(operation));
  };
  function check(groupIds, permission) {
    if (!config) {
      // 另一个进程启用后，未重载目录的实例不能继续按旧范围提供访问。
      if (latest()) throw denied();
      return;
    }
    if (!granted(groupIds).includes(permission)) throw denied();
  }

  function summary(groupIds) {
    check(groupIds, 'project.read');
    const memberships = links().filter(link => groupIds.includes(link.groupId))
      .map(link => ({ ...link, name: directory.get(link.groupId).name }));
    return { version: latest().version, memberships, permissions: granted(groupIds) };
  }

  return {
    enabled: Boolean(config),
    issuer: config?.issuer,
    resolveGroups(claims) {
      if (!config) return [];
      if (config.localGroupIds) return config.localGroupIds;
      if (!Array.isArray(claims)) throw denied();
      const values = new Set(claims);
      return config.groups.filter(group => values.has(group.claim)).map(group => group.id);
    },
    check, summary,
    view(groupIds, before) {
      const info = summary(groupIds);
      if (!info.permissions.includes('member.manage')) {
        if (before !== null) throw denied();
        return { projectId, summary: info, groups: [], events: [], hasMore: false };
      }
      const assigned = new Map(links().map(link => [link.groupId, link.role]));
      const groups = config.groups.map(({ id, name }) => ({ groupId: id, name, role: assigned.get(id) ?? null }));
      const events = db.prepare(`SELECT ${eventFields} FROM project_access_audit WHERE project_id=? AND version<?
        ORDER BY version DESC LIMIT 31`).all(projectId, before ?? info.version + 1);
      return { projectId, summary: info, groups, events: events.slice(0, 30), hasMore: events.length > 30 };
    },
    change(groupIds, input) {
      return atomic(db, () => {
        const actor = currentActor();
        if (!config || !actor || input.projectId !== projectId) throw denied();
        check(groupIds, 'member.manage');
        check(groupIds, 'role.manage');
        const { version, groupId, requestId, role } = input;
        const prior = db.prepare(`SELECT ${eventFields} FROM project_access_audit WHERE project_id=? AND request_id=?`).get(projectId, requestId);
        if (prior) {
          if (prior.actor !== actor || prior.groupId !== groupId || prior.role !== role || prior.version !== version + 1)
            throw conflict('该请求标识已经用于其他变更。');
          return prior;
        }
        if (latest().version !== version) throw conflict('成员角色已变化，请刷新后核对。');
        if (!directory.has(groupId)) throw badRequest('请选择项目目录中的用户组。');
        const previous = links().find(link => link.groupId === groupId)?.role ?? null;
        if (previous === role) throw badRequest('该组角色没有变化。');
        const event = save(version + 1, requestId, actor, groupId, previous, role);
        if (!hasOwner()) throw conflict('请先指定另一位可用的项目负责人。');
        return event;
      });
    },
  };
}
