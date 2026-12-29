-- 仅用于独立内存库演练，避免把模拟身份或拟议授权写入工作台。
PRAGMA foreign_keys = ON;

CREATE TEMP TABLE model_projects (
  id TEXT PRIMARY KEY CHECK (trim(id) <> '')
) STRICT;

-- NULL 表示没有分组依据，空数组表示已确认用户未入组。
CREATE TEMP TABLE model_identities (
  subject TEXT PRIMARY KEY CHECK (trim(subject) <> ''),
  groups TEXT CHECK (groups IS NULL OR (json_valid(groups) AND json_type(groups) = 'array'))
) STRICT;

-- 混有无效值的分组声明不能部分生效。
CREATE TEMP VIEW group_memberships AS
  SELECT DISTINCT i.subject, g.value AS groupValue
  FROM model_identities AS i, json_each(i.groups) AS g
  WHERE NOT EXISTS (
    SELECT 1 FROM json_each(i.groups) AS item
    WHERE item.type <> 'text' OR trim(item.value) = ''
  );

CREATE TEMP TABLE project_roles (code TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;
CREATE TEMP TABLE project_permissions (code TEXT PRIMARY KEY, name TEXT NOT NULL) STRICT;

CREATE TEMP TABLE project_group_links (
  projectId TEXT NOT NULL REFERENCES model_projects(id),
  groupValue TEXT NOT NULL CHECK (trim(groupValue) <> ''),
  role TEXT NOT NULL REFERENCES project_roles(code),
  PRIMARY KEY (projectId, groupValue)
) STRICT;

CREATE TEMP TABLE role_permissions (
  role TEXT NOT NULL REFERENCES project_roles(code),
  permission TEXT NOT NULL REFERENCES project_permissions(code),
  PRIMARY KEY (role, permission)
) STRICT;

INSERT INTO project_roles VALUES
  ('Owner', '负责人'), ('Maintainer', '维护者'), ('Member', '成员'), ('Viewer', '观察者');

INSERT INTO project_permissions VALUES
  ('project.read', '查看项目资料'),
  ('task.create', '创建项目任务'),
  ('mono.edit', '编辑项目手册'),
  ('workflow.manage', '管理工作流程'),
  ('member.manage', '管理项目成员'),
  ('role.manage', '管理项目角色');

-- 新操作必须显式分配，不能让已有角色自动获得权限。
INSERT INTO role_permissions VALUES
  ('Owner', 'project.read'), ('Owner', 'task.create'),
  ('Owner', 'mono.edit'), ('Owner', 'workflow.manage'),
  ('Owner', 'member.manage'), ('Owner', 'role.manage'),
  ('Maintainer', 'project.read'), ('Maintainer', 'task.create'),
  ('Maintainer', 'mono.edit'), ('Maintainer', 'workflow.manage'),
  ('Member', 'project.read'), ('Member', 'task.create'),
  ('Viewer', 'project.read');

-- 保留授权来源，便于解释某个组退出后仍然有效的权限。
CREATE TEMP VIEW project_permission_sources AS
  SELECT m.subject, l.projectId, p.permission, l.groupValue, l.role
  FROM group_memberships AS m
  JOIN project_group_links AS l ON l.groupValue = m.groupValue
  JOIN role_permissions AS p ON p.role = l.role;

CREATE TEMP VIEW effective_project_permissions AS
  SELECT DISTINCT subject, projectId, permission FROM project_permission_sources;
