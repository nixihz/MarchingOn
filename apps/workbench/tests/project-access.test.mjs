import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { openStore } from '../server/store.mjs';
import { snapshotBeforeAccessUpgrade } from '../server/pre-mcp-snapshot.mjs';
import { loadProjectAccess, mcpGroupResolver } from '../server/project-access.mjs';
import { withActor } from '../server/task-access.mjs';
import { analysis } from './mono-fixture.mjs';
import { headersFor, hostedOrigin, issuer, start } from './hosted-identity-fixture.mjs';

const accessConfig = { issuer, bootstrapOwner: 'ops', groups: [
  { id: 'ops', name: '管理组', claim: 'fixture-group' },
  { id: 'dev', name: '研发组', claim: 'engineering' },
  { id: 'qa', name: '测试组', claim: 'testing' },
] };
const peer = { sub: 'hosted-user:1723264e-64c6-574d-be06-58264f96145f', groups: ['engineering'] };
const access = '/api/project-access';
function send(f, target, input, who = {}, extra = {}, method = input ? 'POST' : 'GET') {
  const headers = { ...headersFor(f.signed(target, { htm: method, ...who })), Origin: hostedOrigin,
    'X-MarchingOn-Client': 'workbench', 'Content-Type': 'application/json', ...extra };
  return fetch(f.url(target), { method, headers, body: JSON.stringify(input) });
}
const change = (f, version, role, groupId = 'dev') => ({
  projectId: f.projectId, version, requestId: 'rbac-command-' + version, groupId, role,
});

const legacyOwnerActor = createHash('sha256').update(peer.sub).digest('hex');
test('未启用组授权时只有绑定的应用所有者可删除原项目历史任务', async t => {
  const f = await start(t, { legacyOwnerActor });
  const draft = { projectId: f.projectId, title: '旧任务' };
  const old = f.store.createTask(draft);
  const remove = (task, who) => send(f, `/api/tasks/${task.id}`, { version: task.version }, who, {}, 'DELETE');
  const projects = async who => (await (await send(f, '/api/projects', undefined, who)).json()).projects;
  assert.equal((await projects(peer))[0].canDeleteLegacy, true);
  assert.ok(!(await projects({}))[0].canDeleteLegacy);
  assert.equal((await remove(old, {})).status, 404);
  const { task } = await (await send(f, '/api/tasks', draft)).json();
  assert.equal((await remove(task, peer)).status, 404);
  const res = await send(f, '/api/projects?project=' + f.projectId, { name: '新空间', requestId: 'owner-space-001' }, peer);
  assert.equal(res.status, 201);
  const { project } = await res.json();
  assert.ok(!(await projects(peer)).find(item => item.id === project.id).canDeleteLegacy);
  assert.equal((await remove(old, peer)).status, 200);
  assert.equal((await send(f, '/api/tasks/' + old.id)).status, 404);
});

test('仅当前项目负责人能删除历史任务，撤权立即生效，个人任务不放宽', async t => {
  const f = await start(t, { accessConfig, legacyOwnerActor });
  const draft = { projectId: f.projectId, title: '原工作台任务' };
  const old = f.store.createTask(draft);
  const target = `/api/tasks/${old.id}?project=${f.projectId}`;
  const remove = (who, version = old.version) => send(f, target, { version }, who, {}, 'DELETE');
  let revision = 1;
  for (const role of ['Viewer', 'Member', 'Owner', 'Maintainer']) {
    assert.equal((await send(f, access, change(f, revision++, role))).status, 200);
    if (role === 'Owner') {
      // 随后降级原项目角色，仍保留新项目的负责人身份。
      const created = await send(f, `/api/projects?project=${f.projectId}`, {
        name: '另一项目', ownerGroupId: 'dev', requestId: 'legacy-owner-project',
      }, peer);
      assert.equal(created.status, 201);
      const { project } = await created.json();
      const wrong = `/api/tasks/${old.id}?project=${project.id}`;
      assert.equal((await send(f, wrong, { version: old.version }, peer, {}, 'DELETE')).status, 404);
    } else assert.equal((await remove(peer)).status, 403);
  }
  const { task } = await (await send(f, `/api/tasks?project=${f.projectId}`, draft, peer)).json();
  assert.equal((await send(f, `/api/tasks/${task.id}`, { version: task.version }, {}, {}, 'DELETE')).status, 404);
  assert.equal((await remove({}, old.version + 1)).status, 409);
  assert.equal((await send(f, target, undefined, peer)).status, 200);
  assert.deepEqual(await (await remove({})).json(), { deleted: true });
  assert.equal((await send(f, target, undefined, peer)).status, 404);
  assert.equal((await remove({})).status, 404);
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    const saved = JSON.parse(db.prepare('SELECT data FROM tasks WHERE id=?').get(old.id).data);
    assert.ok(saved.deletedAt);
    assert.equal(saved.title, draft.title);
    assert.equal(saved.events.at(-1).type, 'task.deleted');
    assert.ok(saved.events.at(-1).actor);
  } finally { db.close(); }
});

test('旧库显式启用后保留原任务，重启不重授初始角色或回退', async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'marchingon-access-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const dbPath = join(projectRoot, 'workbench.sqlite');
  const opts = { dbPath, projectRoot };
  const old = openStore(opts);
  const task = old.createTask({ projectId: old.project.id, title: '升级前的记录' });
  old.close();
  const v8 = new DatabaseSync(dbPath);
  v8.exec(`DROP TABLE project_access_audit; DROP TABLE project_group_links; DROP TABLE role_permissions;
    DROP TABLE project_roles; DROP TABLE project_permissions; PRAGMA user_version=8;`);
  v8.close();
  await snapshotBeforeAccessUpgrade(dbPath);
  const migrated = openStore(opts);
  assert.equal(migrated.access.enabled, false);
  assert.equal(migrated.getTask(task.id).title, task.title);
  migrated.close();
  await snapshotBeforeAccessUpgrade(dbPath);
  const snapshot = new DatabaseSync(join(projectRoot, 'upgrade-backups', 'before-project-access.sqlite'), { readOnly: true });
  assert.equal(snapshot.prepare('PRAGMA user_version').get().user_version, 8);
  assert.equal(snapshot.prepare('SELECT id FROM tasks').get().id, task.id);
  snapshot.close();

  const store = openStore({ ...opts, accessConfig });
  const f = { projectId: store.project.id };
  withActor('operator', () => {
    store.access.change(['ops'], change(f, 1, 'Owner'));
    store.access.change(['ops'], change(f, 2, null, 'ops'));
  });
  store.close();
  assert.throws(() => openStore(opts), /已启用项目权限/);
  assert.throws(() => openStore({ ...opts, accessConfig: { ...accessConfig, issuer: 'local' } }), /已启用项目权限/);
  const reopened = openStore({ ...opts, accessConfig });
  t.after(() => reopened.close());
  assert.throws(() => reopened.access.summary(['ops']), { code: 'project_forbidden' });
  assert.deepEqual(reopened.access.view(['dev'], null).events.map(row => row.role), [null, 'Owner', 'Owner']);
  assert.equal(reopened.getTask(task.id).id, task.id);
});

test('项目写入按组隔离，改角色立即生效且不放宽个人任务', async t => {
  const f = await start(t, { accessConfig });
  const draft = { projectId: f.projectId, title: '本人任务', goal: '分组授权演练' };
  const mono = '/api/mono/' + f.projectId;
  const publication = { base: 0, manual: [{ id: 'order', summary: '订单', scope: '查询', content: '核对订单' }], workflows: [analysis] };
  for (const path of ['/api/projects', '/api/tasks', '/api/context-sources', mono, access]) {
    assert.equal((await send(f, path, undefined, peer, { 'x-marchingon-groups': 'fixture-group' })).status, 403);
  }
  assert.equal((await send(f, access, change(f, 1, 'Viewer'))).status, 200);
  assert.equal((await send(f, '/api/tasks', undefined, peer)).status, 200);
  for (const path of ['/api/tasks', '/api/work/records', '/api/templates/demo/instantiate', '/api/signals', '/api/project-imports']) {
    assert.equal((await send(f, path, draft, peer)).status, 403);
  }
  assert.equal((await send(f, access, change(f, 2, 'Owner'), peer)).status, 403);
  const view = await (await send(f, access, undefined, peer)).json();
  assert.deepEqual(view.events, []);
  assert.deepEqual(view.groups, []);
  assert.deepEqual(view.summary.permissions, ['project.read']);
  assert.equal((await send(f, access, change(f, 2, 'Member'))).status, 200);
  assert.equal((await send(f, mono, publication, peer)).status, 403);
  const created = await send(f, '/api/tasks', draft, peer);
  assert.equal(created.status, 201);
  const path = '/api/tasks/' + (await created.json()).task.id;
  assert.equal((await send(f, path)).status, 404);
  assert.equal((await send(f, path + '/export')).status, 404);
  assert.equal((await send(f, access, change(f, 3, 'Maintainer', 'qa'))).status, 200);
  const both = { ...peer, groups: ['engineering', 'testing', 'testing'] };
  assert.equal((await send(f, mono, publication, both)).status, 201);
  const summary = (await (await send(f, access, undefined, both)).json()).summary;
  assert.deepEqual(summary.memberships.map(g => g.groupId), ['dev', 'qa']);
  assert.deepEqual(summary.permissions, ['project.read', 'task.create', 'mono.edit', 'workflow.manage']);
  assert.equal((await send(f, access, change(f, 4, null, 'qa'))).status, 200);
  assert.equal((await send(f, mono, { base: 1, workflows: [analysis] }, both)).status, 403);
  assert.equal((await send(f, path, undefined, both)).status, 200);
  assert.equal((await send(f, path, undefined, { ...peer, groups: [] })).status, 403);
});

test('审计和角色原子提交，防重复、版本冲突和最后一个负责人', async t => {
  const f = await start(t, { accessConfig });
  const add = change(f, 1, 'Member');
  assert.equal((await send(f, access, { ...add, actor: 'forged' })).status, 400);
  assert.equal((await send(f, access, { ...add, projectId: 'other' })).status, 403);
  assert.equal((await send(f, access, { ...add, groupId: 'missing' })).status, 400);
  const first = await (await send(f, access, add)).json();
  assert.equal(first.previousRole, null);
  assert.equal(first.version, 2);
  assert.match(first.actor, /^[a-f0-9]{64}$/);
  assert.deepEqual(await (await send(f, access, add)).json(), first);
  assert.equal((await send(f, access, { ...add, role: 'Owner' })).status, 409);
  assert.equal((await send(f, access, { ...add, role: 'Owner', requestId: 'stale-version' })).status, 409);
  for (const role of ['Member', null]) assert.equal((await send(f, access, change(f, 2, role, 'ops'))).status, 409);
  const db = new DatabaseSync(f.dbPath);
  t.after(() => db.close());
  assert.throws(() => db.exec('DELETE FROM project_access_audit'), /append_only/);
  db.exec("CREATE TRIGGER reject_log BEFORE INSERT ON project_access_audit BEGIN SELECT RAISE(ABORT, 'unavailable'); END");
  assert.equal((await send(f, access, change(f, 2, 'Owner'))).status, 500);
  assert.equal((await send(f, access, change(f, 2, 'Owner'), peer)).status, 403);
  db.exec('DROP TRIGGER reject_log');
  const entries = await (await send(f, access)).json();
  assert.deepEqual(entries.events.map(event => event.version), [2, 1]);
  assert.equal(entries.groups.find(g => g.groupId === 'dev').role, 'Member');
  const results = await Promise.all(['Viewer', 'Maintainer'].map(role =>
    send(f, access, { ...change(f, 2, role), requestId: 'parallel-' + role })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual((await (await send(f, access + '?before=2')).json()).events.map(e => e.version), [1]);
});

test('托管 MCP 逐次读取可信组，缺失、过期和撤权均拒绝', async t => {
  const root = await mkdtemp(join(tmpdir(), 'marchingon-groups-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'groups.json');
  const f = await start(t, { accessConfig, mcpGroups: mcpGroupResolver(path) });
  await send(f, access, change(f, 1, 'Member'));
  const { token } = await (await send(f, '/api/mcp-tokens', { name: '隔离验证', days: '1' }, peer)).json();
  const client = new Client({ name: 'rbac-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url('/api/mcp')), {
    requestInit: { headers: { Authorization: 'Bearer ' + token, 'x-marchingon-groups': 'fixture-group' } },
  }));
  const list = () => client.callTool({ name: 'list_tasks', arguments: {} });
  const publish = (groups, ttl = 30000) => writeFile(path, JSON.stringify({
    issuer, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + ttl).toISOString(), subjects: { [peer.sub]: groups },
  }));
  assert.equal((await list()).structuredContent.code, 'mcp_groups_unavailable');
  await publish(peer.groups);
  assert.equal((await list()).structuredContent.total, 0);
  await send(f, access, change(f, 2, 'Viewer'));
  const publication = await send(f, '/api/mono/' + f.projectId, { base: 0, manual: [
    { id: 'order', summary: '渠道', scope: '订单', content: '测试原文' }], workflows: [analysis] });
  assert.equal(publication.status, 201);
  const check = () => client.callTool({ name: 'discover_workflows', arguments: { project: f.projectId, goal: '分析' } });
  const report = (await check()).structuredContent;
  assert.deepEqual(report.connection.roles, ['Viewer']);
  assert.deepEqual(report.connection.permissions, ['project.read']);
  assert.equal(report.connection.mode, 'full');
  assert.equal(report.connection.canRecordProgress, false);
  assert.match(report.connection.guidance, /负责人/);
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'record_progress'));
  const create = await client.callTool({ name: 'create_task_draft', arguments: {
    title: '不可创建', goal: '拒绝降级后的写入', requestId: 'deny-remote-task',
  } });
  assert.equal(create.structuredContent.code, 'project_forbidden');
  await publish([]);
  const denied = (await check()).structuredContent;
  assert.equal(denied.code, 'project_forbidden');
  assert.match(denied.message, /声明.*权限/);
  assert.equal(denied.connection, undefined);
  assert.equal((await list()).structuredContent.code, 'project_forbidden');
  await publish(peer.groups, 300000);
  assert.equal((await list()).structuredContent.code, 'mcp_groups_unavailable');
  await publish(peer.groups, -1000);
  assert.equal((await list()).structuredContent.code, 'mcp_groups_unavailable');
});

test('分组读取期间撤销的 Token 不能继续写工作记录', { timeout: 10000 }, async t => {
  const lookup = Promise.withResolvers();
  const groups = Promise.withResolvers();
  const f = await start(t, { accessConfig, mcpGroups: () => {
    lookup.resolve();
    return groups.promise;
  } });
  const { token, credential } = await (await send(f, '/api/mcp-tokens', { name: '撤权测试', days: '1' })).json();
  const client = new Client({ name: 'rbac-revoke', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url('/api/mcp')), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }));
  const pending = client.callTool({ name: 'record_progress', arguments: {
    project: f.projectId, title: '过期请求', goal: '核对权限', kind: 'progress', text: '不应写入', requestId: 'revoked-record-01',
  } });
  await lookup.promise;
  const target = '/api/mcp-tokens/' + credential.id;
  const revoked = await fetch(f.url(target), { method: 'DELETE', body: '{}', headers: {
    ...headersFor(f.signed(target, { htm: 'DELETE' })), Origin: hostedOrigin,
    'X-MarchingOn-Client': 'workbench', 'Content-Type': 'application/json',
  } });
  groups.resolve(['fixture-group']);
  assert.equal(revoked.status, 200);
  assert.equal((await pending).structuredContent.code, 'invalid_mcp_token');
  assert.deepEqual((await (await send(f, '/api/tasks')).json()).tasks, []);
});

test('静态页面不按查询参数探测任务，能力接口仍校验任务归属', async t => {
  const f = await start(t);
  await writeFile(join(f.root, 'index.html'), '<main>工作台</main>');
  const task = (await (await send(f, '/api/tasks', { projectId: f.projectId, title: '仅本人' })).json()).task;
  for (const id of [task.id, 'not-a-task']) {
    const page = await fetch(f.url('/tasks?taskId=' + id));
    assert.equal(await page.text(), '<main>工作台</main>');
    assert.equal((await send(f, '/api/capabilities?taskId=' + id, undefined, peer)).status, 404);
  }
});

test('可信目录不能出现歧义映射或混用本机与托管身份', async t => {
  const root = await mkdtemp(join(tmpdir(), 'marchingon-rbac-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { MARCHINGON_RBAC_FILE: join(root, 'access.json') };
  await writeFile(env.MARCHINGON_RBAC_FILE, JSON.stringify(accessConfig));
  assert.equal(loadProjectAccess(env, issuer).groups[1].id, 'dev');
  assert.throws(() => loadProjectAccess(env, 'local'));
  await writeFile(env.MARCHINGON_RBAC_FILE, JSON.stringify({ ...accessConfig, groups: [
    ...accessConfig.groups, { id: 'duplicate', name: '错误映射', claim: 'engineering' },
  ] }));
  assert.throws(() => loadProjectAccess(env, issuer), /用户组无效/);
});
