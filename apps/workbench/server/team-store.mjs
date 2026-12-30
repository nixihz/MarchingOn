import { createHash, randomUUID } from 'node:crypto';
import { operations, rolePermissions } from '../contracts/project-access.ts';
import { teamCatalogSchema } from '../contracts/teams.ts';
import { createTeamTaskLinks } from './team-task-links.mjs';
import { AppError, badRequest } from './errors.mjs';

const denied = () => new AppError(403, 'project_forbidden', '当前身份没有此工作区或项目的操作权限。');
const conflict = message => new AppError(409, 'team_conflict', message);
const nameKey = name => name.normalize('NFKC').trim().toLowerCase();

function atomic(db, run, readOnly = false) {
  db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function initialize(db) {
  const version = db.getSchemaVersion();
  if (version >= 11) {
    for (const name of ['teams', 'team_principals', 'team_memberships', 'team_projects', 'team_grants', 'team_requests']) {
      if (!db.tableExists(name)) throw new Error('工作区目录表不完整，请恢复原始备份。');
    }
    return;
  }
  // 用工作区内的独立标识关联成员和组，不让平台账号与组 ID 共享授权键。
  db.exec(`
    CREATE TABLE IF NOT EXISTS teams (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, issuer VARCHAR(191) NOT NULL, creator VARCHAR(191) NOT NULL, name VARCHAR(255) NOT NULL,
      name_key VARCHAR(191) NOT NULL, version INT NOT NULL,
      UNIQUE KEY uk_teams_seq (seq_id),
      UNIQUE KEY uk_teams_name (issuer, creator, name_key)
    );
    CREATE TABLE IF NOT EXISTS team_principals (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      team_id VARCHAR(191) NOT NULL, id VARCHAR(191) NOT NULL, subject VARCHAR(191), name VARCHAR(255) NOT NULL,
      group_key VARCHAR(191), PRIMARY KEY(team_id, id),
      UNIQUE KEY uk_team_principals_seq (seq_id),
      UNIQUE KEY uk_team_principals_subject (team_id, subject),
      UNIQUE KEY uk_team_principals_group (team_id, group_key),
      CHECK ((subject IS NULL) <> (group_key IS NULL)),
      FOREIGN KEY (team_id) REFERENCES teams(id)
    );
    CREATE TABLE IF NOT EXISTS team_memberships (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      team_id VARCHAR(191) NOT NULL, group_id VARCHAR(191) NOT NULL, member_id VARCHAR(191) NOT NULL,
      PRIMARY KEY(team_id, group_id, member_id),
      UNIQUE KEY uk_team_memberships_seq (seq_id),
      FOREIGN KEY(team_id, group_id) REFERENCES team_principals(team_id, id) ON DELETE CASCADE,
      FOREIGN KEY(team_id, member_id) REFERENCES team_principals(team_id, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS team_projects (
      team_id VARCHAR(191) NOT NULL, project_id VARCHAR(191) NOT NULL UNIQUE,
      PRIMARY KEY(team_id, project_id),
      FOREIGN KEY (team_id) REFERENCES teams(id),
      FOREIGN KEY (project_id) REFERENCES workspace_catalog(id)
    );
    CREATE TABLE IF NOT EXISTS team_grants (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      team_id VARCHAR(191) NOT NULL, project_id VARCHAR(191) NOT NULL, principal_id VARCHAR(191) NOT NULL,
      role VARCHAR(64) NOT NULL, PRIMARY KEY(team_id, project_id, principal_id),
      UNIQUE KEY uk_team_grants_seq (seq_id),
      FOREIGN KEY (role) REFERENCES project_roles(code),
      FOREIGN KEY(team_id, project_id) REFERENCES team_projects(team_id, project_id),
      FOREIGN KEY(team_id, principal_id) REFERENCES team_principals(team_id, id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS team_requests (
      issuer VARCHAR(191) NOT NULL, subject VARCHAR(191) NOT NULL, request_id VARCHAR(191) NOT NULL, fingerprint VARCHAR(191) NOT NULL,
      team_id VARCHAR(191) NOT NULL, version INT NOT NULL, action VARCHAR(64) NOT NULL, at VARCHAR(64) NOT NULL,
      PRIMARY KEY(issuer, subject, request_id),
      UNIQUE KEY uk_team_requests_version (team_id, version),
      FOREIGN KEY (team_id) REFERENCES teams(id)
    );
  `);
}

// 直接授权与组授权共用同一套解析规则。空组不产生权限，也不能充当最后的项目负责人。
const effective = `WITH effective AS (
  SELECT g.team_id, g.project_id, g.principal_id, g.role, p.subject
  FROM team_grants g JOIN team_principals p ON p.team_id=g.team_id AND p.id=g.principal_id
  WHERE p.subject IS NOT NULL
  UNION ALL
  SELECT g.team_id, g.project_id, g.principal_id, g.role, p.subject
  FROM team_grants g JOIN team_memberships m ON m.team_id=g.team_id AND m.group_id=g.principal_id
  JOIN team_principals p ON p.team_id=m.team_id AND p.id=m.member_id
)`;

export function createTeamStore(db) {
  initialize(db);
  const taskLinks = createTeamTaskLinks(db);
  const binding = db.prepare('SELECT t.id, t.name FROM team_projects p JOIN teams t ON t.id=p.team_id WHERE p.project_id=?');
  const member = db.prepare('SELECT id FROM team_principals WHERE team_id=? AND subject=?');
  const group = db.prepare('SELECT id FROM team_principals WHERE team_id=? AND subject IS NULL AND id=?');
  const userGrants = db.prepare(`${effective}
    SELECT p.id AS groupId, p.name, e.role, t.version, CASE WHEN p.subject IS NULL THEN 'group' ELSE 'member' END AS kind FROM effective e
    JOIN teams t ON t.id=e.team_id JOIN team_principals p ON p.team_id=t.id AND p.id=e.principal_id
    WHERE e.project_id=? AND t.issuer=? AND e.subject=? ORDER BY p.seq_id`);
  const unowned = db.prepare(`${effective}
    SELECT 1 FROM team_projects p WHERE p.team_id=? AND NOT EXISTS (
      SELECT 1 FROM effective e WHERE e.project_id=p.project_id AND e.role='Owner' AND (? IS NULL OR e.subject=?)
    ) LIMIT 1`);

  function summary({ issuer, subject }, projectId) {
    const rows = userGrants.all(projectId, issuer, subject);
    if (!rows.length) throw denied();
    const memberships = rows.map(({ groupId, name, role, kind }) => ({ groupId, name, role, kind }));
    const permissions = operations.filter(op => rows.some(item => rolePermissions[item.role].includes(op)));
    return { version: rows[0].version, memberships, permissions };
  }

  // 目录中的版本、成员和授权来自同一个快照，避免并发交接时拼接不同版本的名单。
  function catalog(identity) {
    return db.isTransaction ? readCatalog(identity) : atomic(db, () => readCatalog(identity), true);
  }

  function readCatalog({ issuer, subject }) {
    const teams = db.prepare(`SELECT t.id, t.name, t.version, t.creator FROM teams t
      JOIN team_principals p ON p.team_id=t.id WHERE t.issuer=? AND p.subject=? ORDER BY t.seq_id`).all(issuer, subject);
    return teamCatalogSchema.parse({ subject, teams: teams.map(({ id, name, version, creator }) => {
      const members = db.prepare(`SELECT subject, name FROM team_principals
        WHERE team_id=? AND subject IS NOT NULL ORDER BY seq_id`).all(id);
      const groups = db.prepare('SELECT id, name FROM team_principals WHERE team_id=? AND subject IS NULL ORDER BY seq_id')
        .all(id).map(row => ({ ...row, subjects: [] }));
      const subjects = db.prepare(`SELECT m.group_id, p.subject FROM team_memberships m
        JOIN team_principals p ON p.team_id=m.team_id AND p.id=m.member_id WHERE m.team_id=? ORDER BY m.seq_id`).all(id);
      const byGroup = new Map(groups.map(g => [g.id, g.subjects]));
      for (const row of subjects) byGroup.get(row.group_id).push(row.subject);
      const projects = db.prepare(`${effective}
        SELECT c.id, c.name, MAX(e.role='Owner') AS owner FROM workspace_catalog c
        JOIN effective e ON e.project_id=c.id WHERE e.team_id=? AND e.subject=?
        GROUP BY c.id, c.name, c.seq_id ORDER BY c.seq_id`).all(id, subject);
      const assignments = db.prepare(`SELECT CASE WHEN p.subject IS NULL THEN 'group' ELSE 'member' END AS kind,
        COALESCE(p.subject,p.id) AS target, g.role FROM team_grants g
        JOIN team_principals p ON p.team_id=g.team_id AND p.id=g.principal_id WHERE g.project_id=? ORDER BY g.seq_id`);
      return { id, name, version, ...taskLinks.settings(id), admin: creator === subject, members, groups,
        projects: projects.map(p => ({ ...p, owner: Boolean(p.owner), grants: p.owner ? assignments.all(p.id) : [] })) };
    }) });
  }

  function addMember(id, subject, name) {
    if (member.get(id, subject)) throw conflict('该账号已是工作区成员。');
    db.prepare('INSERT INTO team_principals (team_id, id, subject, name, group_key) VALUES (?, ?, ?, ?, NULL)')
      .run(id, randomUUID(), subject, name);
  }

  function saveGroup(id, { groupId, name, subjects }) {
    const key = nameKey(name);
    const current = db.prepare('SELECT id FROM team_principals WHERE team_id=? AND group_key=?').get(id, key);
    if (current && current.id !== groupId) throw conflict('工作区内已有同名用户组。');
    if (new Set(subjects).size !== subjects.length) throw badRequest('组内成员不能重复。');
    if (groupId) {
      if (!group.get(id, groupId)) throw badRequest('请选择当前工作区的用户组。');
      db.prepare('UPDATE team_principals SET name=?,group_key=? WHERE team_id=? AND id=?').run(name, key, id, groupId);
      db.prepare('DELETE FROM team_memberships WHERE team_id=? AND group_id=?').run(id, groupId);
    } else {
      groupId = randomUUID();
      db.prepare('INSERT INTO team_principals (team_id, id, subject, name, group_key) VALUES (?, ?, NULL, ?, ?)')
        .run(id, groupId, name, key);
    }
    const insert = db.prepare('INSERT INTO team_memberships (team_id, group_id, member_id) VALUES (?, ?, ?)');
    for (const subject of subjects) {
      const principal = member.get(id, subject);
      if (!principal) throw badRequest('只能选择当前工作区的成员。');
      insert.run(id, groupId, principal.id);
    }
  }

  function grant(id, projectId, kind, target, role) {
    const principal = (kind === 'member' ? member : group).get(id, target);
    if (!principal) throw badRequest('请选择当前工作区的成员或用户组。');
    if (role === null) {
      db.prepare('DELETE FROM team_grants WHERE team_id=? AND project_id=? AND principal_id=?').run(id, projectId, principal.id);
    } else {
      db.prepare(`INSERT INTO team_grants (team_id, project_id, principal_id, role) VALUES (?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE role=VALUES(role)`).run(id, projectId, principal.id, role);
    }
  }

  function update(identity, input, createProject) {
    const { issuer, subject } = identity;
    const { teamId: id, version, action, projectId } = input;
    const team = db.prepare('SELECT creator,version FROM teams WHERE id=? AND issuer=?').get(id, issuer);
    if (!team) throw denied();
    if (action === 'grant') {
      if (binding.get(projectId)?.id !== id || !summary(identity, projectId).permissions.includes('role.manage')) throw denied();
    } else if (team.creator !== subject) throw denied();
    if (version !== team.version) throw conflict('工作区已变化，请刷新后核对。');
    switch (action) {
      case 'settings': taskLinks.configure(id, input); break;
      case 'addMember': addMember(id, input.subject, input.name); break;
      case 'saveGroup': saveGroup(id, input); break;
      case 'removeMember':
      case 'removeGroup': {
        if (input.subject === team.creator) throw conflict('不能移除工作区管理员。');
        const principal = action === 'removeMember' ? member.get(id, input.subject) : group.get(id, input.groupId);
        if (!principal) throw badRequest('请选择当前工作区的成员或用户组。');
        db.prepare('DELETE FROM team_principals WHERE team_id=? AND id=?').run(id, principal.id);
        break;
      }
      case 'grant': grant(id, projectId, input.kind, input.target, input.role); break;
      case 'createProject':
      case 'attachProject': {
        // 旧项目的原归属由入口先核对；此处持有目录写锁，禁止重复关联或跨区迁移。
        const target = action === 'createProject' ? createProject(input.name) : projectId;
        if (binding.get(target) || !db.prepare('SELECT 1 FROM workspace_catalog WHERE id=?').get(target)) throw denied();
        db.prepare('INSERT INTO team_projects (team_id, project_id) VALUES (?, ?)').run(id, target);
        grant(id, target, 'member', subject, 'Owner');
        break;
      }
      default: throw badRequest('不支持此工作区操作。');
    }
    // 本机模式只有当前账号能登录，不能把唯一管理权交给手工录入的其他身份。
    const requiredOwner = issuer === 'local' ? subject : null;
    if (unowned.get(id, requiredOwner, requiredOwner)) throw conflict(requiredOwner
      ? '本机模式必须保留本机操作者的负责人权限。' : '每个项目须保留至少一名实际负责人，请先完成交接。');
    db.prepare('UPDATE teams SET version=version+1 WHERE id=?').run(id);
  }

  function change(identity, input, createProject, attached) {
    const { issuer, subject, displayName } = identity;
    const { action, requestId } = input;
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return atomic(db, () => {
      const prior = db.prepare('SELECT fingerprint FROM team_requests WHERE issuer=? AND subject=? AND request_id=?')
        .get(issuer, subject, requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw conflict('该请求标识已用于其他操作。');
        return catalog(identity);
      }
      const id = action === 'create' ? randomUUID() : input.teamId;
      if (action === 'create') {
        const key = nameKey(input.name);
        if (db.prepare('SELECT 1 FROM teams WHERE issuer=? AND creator=? AND name_key=?').get(issuer, subject, key))
          throw conflict('你已创建同名工作区。');
        db.prepare('INSERT INTO teams (id, issuer, creator, name, name_key, version) VALUES (?, ?, ?, ?, ?, 1)')
          .run(id, issuer, subject, input.name, key);
        taskLinks.defaults(id);
        const label = displayName?.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').trim() || subject;
        addMember(id, subject, label.slice(0, 100).replace(/\p{Cs}$/u, ''));
      } else update(identity, input, createProject);
      if (action === 'attachProject') attached(input.projectId);
      db.prepare('INSERT INTO team_requests (issuer, subject, request_id, fingerprint, team_id, version, action, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(issuer, subject, requestId, fingerprint, id, (input.version ?? 0) + 1, action, new Date().toISOString());
      // 与首个目录变更同步提交；旧版不得忽略工作区授权后按旧范围开放项目。
      db.setSchemaVersion(12);
      return catalog(identity);
    });
  }

  return { catalog, change, summary, taskLinks, teamId: id => binding.get(id)?.id ?? null, teamName: id => binding.get(id)?.name ?? null };
}
