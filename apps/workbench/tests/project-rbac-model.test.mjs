import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const model = readFileSync(new URL('../scripts/lib/project-rbac-model.sql', import.meta.url), 'utf8');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(model);
  db.exec(`
    INSERT INTO model_projects VALUES ('orders'), ('billing');
    INSERT INTO project_group_links VALUES
      ('orders', 'dev', 'Maintainer'), ('billing', 'dev', 'Member'),
      ('orders', 'product', 'Owner'), ('billing', 'product', 'Viewer'),
      ('orders', 'qa', 'Member');
    INSERT INTO model_identities VALUES
      ('lin', '["dev","qa","dev"]'), ('chen', '["product"]'), ('wu', '["qa"]');
  `);
  const query = db.prepare(`SELECT permission FROM effective_project_permissions
    WHERE subject = ? AND projectId = ? ORDER BY permission`);
  return { db, permissions: (subject, project) => query.all(subject, project).map(row => row.permission) };
}

test('同一组在不同项目分别授权，未关联的成员不自动获得只读权限', t => {
  const { permissions } = fixture(t);
  assert.deepEqual(permissions('lin', 'orders'), ['mono.edit', 'project.read', 'task.create', 'workflow.manage']);
  assert.deepEqual(permissions('lin', 'billing'), ['project.read', 'task.create']);
  assert.deepEqual(permissions('chen', 'billing'), ['project.read']);
  assert.deepEqual(permissions('wu', 'billing'), []);
  assert.deepEqual(permissions('lin', 'missing'), []);
});

test('多组权限去重但保留来源，退组、解除关联后只保留仍有依据的权限', t => {
  const { db, permissions } = fixture(t);
  const sources = db.prepare(`SELECT groupValue, role FROM project_permission_sources
    WHERE subject = 'lin' AND projectId = 'orders' AND permission = 'task.create' ORDER BY groupValue`);
  assert.deepEqual(sources.all().map(row => [row.groupValue, row.role]), [['dev', 'Maintainer'], ['qa', 'Member']]);
  db.exec(`UPDATE model_identities SET groups = '["qa"]' WHERE subject = 'lin'`);
  assert.deepEqual(permissions('lin', 'orders'), ['project.read', 'task.create']);
  assert.deepEqual(sources.all().map(row => row.groupValue), ['qa']);
  db.exec("DELETE FROM project_group_links WHERE projectId = 'orders' AND groupValue = 'qa'");
  assert.deepEqual(permissions('lin', 'orders'), []);
  assert.deepEqual(permissions('wu', 'orders'), []);
});

test('两组权限互不包含时取并集，不按角色排序或跨项目补权', t => {
  const { db, permissions } = fixture(t);
  // 默认矩阵的权限逐级包含，无法区分合并权限和只取一个角色。
  db.exec("DELETE FROM role_permissions WHERE role = 'Maintainer' AND permission = 'task.create'");
  assert.deepEqual(permissions('lin', 'orders'), ['mono.edit', 'project.read', 'task.create', 'workflow.manage']);
  db.exec("DELETE FROM project_group_links WHERE projectId = 'orders' AND groupValue = 'qa'");
  assert.deepEqual(permissions('lin', 'orders'), ['mono.edit', 'project.read', 'workflow.manage']);
  assert.deepEqual(permissions('lin', 'billing'), ['project.read', 'task.create']);
});

test('改角色只影响目标关联，同一项目与组不能重复绑定或引用未知角色', t => {
  const { db, permissions } = fixture(t);
  const add = db.prepare('INSERT INTO project_group_links VALUES (?, ?, ?)');
  assert.throws(() => add.run('orders', 'dev', 'Owner'), /UNIQUE/);
  assert.throws(() => add.run('billing', 'qa', 'Admin'), /FOREIGN KEY/);
  assert.throws(() => add.run('missing', 'qa', 'Viewer'), /FOREIGN KEY/);
  db.exec("UPDATE project_group_links SET role = 'Viewer' WHERE projectId = 'orders' AND groupValue = 'dev'");
  assert.deepEqual(permissions('lin', 'orders'), ['project.read', 'task.create']);
  assert.deepEqual(permissions('lin', 'billing'), ['project.read', 'task.create']);
  assert.deepEqual(permissions('wu', 'billing'), []);
});

test('分组缺失、为空或包含无效值时不复用上一次授权', t => {
  const { db, permissions } = fixture(t);
  const update = db.prepare("UPDATE model_identities SET groups = ? WHERE subject = 'chen'");
  for (const groups of [null, '[]', '["product",1]', '["product",""]', '["PRODUCT"]']) {
    update.run('["product"]');
    assert.deepEqual(permissions('chen', 'billing'), ['project.read']);
    update.run(groups);
    assert.deepEqual(permissions('chen', 'orders'), []);
  }
});

test('负责人只能获得显式授权，新增操作不自动开放，撤销单项授权立即生效', t => {
  const { db, permissions } = fixture(t);
  const grant = db.prepare('INSERT INTO role_permissions VALUES (?, ?)');
  assert.throws(() => grant.run('Owner', 'role.manage'), /UNIQUE/);
  assert.throws(() => grant.run('Owner', 'release.approve'), /FOREIGN KEY/);
  db.exec("INSERT INTO project_permissions VALUES ('release.approve', '发布批准')");
  assert.deepEqual(permissions('chen', 'orders'),
    ['member.manage', 'mono.edit', 'project.read', 'role.manage', 'task.create', 'workflow.manage']);
  db.exec("DELETE FROM role_permissions WHERE role = 'Owner' AND permission = 'mono.edit'");
  assert.ok(!permissions('chen', 'orders').includes('mono.edit'));
  assert.ok(permissions('lin', 'orders').includes('mono.edit'));
});
