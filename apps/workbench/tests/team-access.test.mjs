import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { teamCatalogSchema } from '../contracts/teams.ts';
import { createApp } from '../server/app.mjs';
import { openStore } from '../server/store.mjs';
import { analysis } from './mono-fixture.mjs';
import { headersFor, hostedOrigin, issuer, start } from './hosted-identity-fixture.mjs';

const alice = 'hosted-user:733fcb24-fc26-5706-9e57-88d36271eff7';
const bob = 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72';
const addBob = { action: 'addMember', subject: bob, name: '成员乙' };
const group = { action: 'saveGroup', name: '研发组', subjects: [bob] };
const grant = (projectId, kind, target, role) => ({ action: 'grant', projectId, kind, target, role });
const draft = projectId => ({ projectId, title: '本人项目任务', goal: '验证工作区授权' });

function web(f, sub = alice) {
  return async (path, input, status = 200, method = input ? 'POST' : 'GET') => {
    const headers = { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench',
      ...(f.signed ? { Origin: hostedOrigin, ...headersFor(f.signed(path, { htm: method, sub })) } : {}) };
    const response = await fetch(f.url(path), { method, headers, body: JSON.stringify(input) });
    const output = await response.json();
    assert.equal(response.status, status, `${method} ${path} ${input?.action ?? ''}: ${JSON.stringify(output.error)}`);
    return path === '/api/teams' && response.ok ? teamCatalogSchema.parse(output) : output;
  };
}

async function createTeam(request, name) {
  const { teams } = await request('/api/teams', { action: 'create', name, requestId: randomUUID() });
  const current = teams.find(team => team.name === name);
  assert.equal(current.admin, true);
  return current;
}

async function change(request, team, command, status = 200) {
  const result = await request('/api/teams', { teamId: team.id, version: team.version, requestId: randomUUID(), ...command }, status);
  if (status === 200) return result.teams.find(item => item.id === team.id);
}

async function mcp(t, f, request) {
  const { token } = await request('/api/mcp-tokens', { name: '工作区授权检查', days: '1' }, 201);
  const client = new Client({ name: 'team-fixture', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url('/api/mcp')), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return async (name, args, error) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(result.isError), Boolean(error), JSON.stringify(result.content));
    if (error) assert.equal(result.structuredContent.code, error);
    return result.structuredContent;
  };
}

test('共享组在两个项目分别授权；组员调整、单人授权和移除成员对 Web 与原 MCP 连接同时生效', async t => {
  const f = await start(t);
  const owner = web(f), peer = web(f, bob);
  assert.equal((await fetch(f.url('/api/teams'))).status, 401);
  await owner(`/api/teams?project=${f.projectId}`, undefined, 400);
  let team = await createTeam(owner, '示例团队');
  team = await change(owner, team, addBob);
  team = await change(owner, team, group);
  const target = team.groups[0].id;
  for (const name of ['订单', '渠道']) team = await change(owner, team, { action: 'createProject', name });
  const a = team.projects.find(p => p.name === '订单').id;
  const b = team.projects.find(p => p.name === '渠道').id;
  const tasks = id => `/api/tasks?project=${id}`;
  for (const id of [a, b]) await peer(tasks(id), undefined, 403);
  assert.deepEqual((await peer('/api/teams')).teams[0].projects, []);
  assert.deepEqual((await peer('/api/projects')).projects.map(item => item.id), [f.projectId]);
  team = await change(owner, team, grant(a, 'group', target, 'Member'));
  team = await change(owner, team, grant(b, 'group', target, 'Viewer'));
  const directory = await peer('/api/teams');
  assert.equal(directory.subject, bob);
  assert.deepEqual(directory.teams[0].groups, team.groups);
  assert.equal(directory.teams[0].admin, false);
  assert.equal(directory.teams[0].projects.length, 2);
  assert.deepEqual(directory.teams[0].projects.flatMap(p => p.grants), []);
  const projects = (await peer('/api/projects')).projects.filter(item => item.teamId === team.id);
  assert.deepEqual(projects.map(p => [p.id, p.access.permissions]), [[a, ['project.read', 'task.create']], [b, ['project.read']]]);
  await change(peer, team, grant(a, 'member', bob, 'Owner'), 403);
  await change(peer, team, { ...group, groupId: target, subjects: [] }, 403);
  const call = await mcp(t, f, peer);
  await call('get_workflow', { project: b, id: 'develop', version: 1 });
  await peer(`/api/mono/${b}`, { base: 1, workflows: [analysis] }, 403);
  const { task } = await peer(tasks(a), draft(a), 201);
  await owner(`/api/tasks/${task.id}?project=${a}`, undefined, 404);
  assert.equal((await call('get_task', { project: a, taskId: task.id })).task.id, task.id);
  await peer(tasks(b));
  await peer(tasks(b), draft(b), 403);
  await call('create_task_draft', { project: b, title: '拒绝写入', goal: '只读项目', requestId: randomUUID() }, 'project_forbidden');
  assert.equal((await call('list_tasks', { project: b })).total, 0);

  team = await change(owner, team, grant(b, 'member', bob, 'Member'));
  const sources = async () => (await peer('/api/projects')).projects.find(item => item.id === b)?.access.memberships
    .map(({ kind, role }) => [kind, role]).sort();
  assert.deepEqual(await sources(), [['group', 'Viewer'], ['member', 'Member']]);
  const record = { project: b, title: '单人授权', goal: '核对访问范围', requestId: randomUUID() };
  assert.equal((await call('create_task_draft', record)).task.projectId, b);
  team = await change(owner, team, { ...group, groupId: target, subjects: [] });
  await peer(tasks(a), undefined, 403);
  await call('get_task', { project: a, taskId: task.id }, 'project_forbidden');
  await call('get_task', { taskId: task.id }, 'task_not_found');
  await peer(tasks(b), draft(b), 201);
  assert.deepEqual(await sources(), [['member', 'Member']]);
  team = await change(owner, team, { ...group, groupId: target });
  assert.equal((await peer(`/api/tasks/${task.id}`)).task.id, task.id);
  team = await change(owner, team, { action: 'removeMember', subject: bob });
  assert.deepEqual(team.groups[0].subjects, []);
  assert.deepEqual((await peer('/api/teams')).teams, []);
  for (const id of [a, b]) {
    await peer(tasks(id), undefined, 403);
    await call('list_tasks', { project: id }, 'project_forbidden');
  }
  assert.equal((await peer('/api/mcp-tokens')).tokens.length, 1);
  await peer('/api/me');
  await change(owner, team, addBob);
  await call('create_task_draft', record, 'project_forbidden');
});

test('同名组隔离、禁止跨区授权、版本与回执冲突，不允许清空最后的实际负责人', async t => {
  const f = await start(t);
  const owner = web(f), peer = web(f, bob);
  let team = await createTeam(owner, '研发一部');
  const other = await createTeam(owner, '研发二部');
  const request = { ...addBob, requestId: randomUUID() };
  const joined = await change(owner, team, request);
  assert.deepEqual(await change(owner, team, request), joined);
  await change(owner, team, { ...request, name: '修改回执' }, 409);
  await change(owner, team, group, 409);
  await change(owner, joined, addBob, 409);
  await change(owner, joined, { ...group, admin: true }, 400);
  await change(owner, other, group, 400);
  const second = await change(owner, other, { ...group, subjects: [alice] });
  await change(peer, second, { action: 'createProject', name: '越权新建' }, 403);
  assert.deepEqual((await peer('/api/teams')).teams.map(item => item.id), [team.id]);
  team = await change(owner, joined, group);
  const groupId = team.groups[0].id;
  assert.notEqual(groupId, second.groups[0].id);
  team = await change(owner, team, { action: 'createProject', name: '支付' });
  const project = team.projects[0].id;
  await change(owner, team, grant(project, 'group', second.groups[0].id, 'Member'), 400);
  await change(owner, second, grant(project, 'member', alice, 'Owner'), 403);
  await change(owner, team, { action: 'removeMember', subject: alice }, 409);
  await change(owner, team, grant(project, 'member', alice, null), 409);
  team = await change(owner, team, grant(project, 'group', groupId, 'Owner'));
  team = await change(owner, team, grant(project, 'member', alice, null));
  for (const command of [{ action: 'removeGroup', groupId }, { action: 'removeMember', subject: bob },
    { ...group, groupId, subjects: [] }]) await change(owner, team, command, 409);
  team = await change(peer, team, grant(project, 'member', alice, 'Owner'));
  team = await change(owner, team, { action: 'removeGroup', groupId });
  assert.equal(team.projects[0].grants.length, 1);
  await peer(`/api/tasks?project=${project}`, undefined, 403);
  assert.deepEqual((await owner('/api/teams')).teams.find(item => item.id === second.id), second);
});

test('托管工作区不得凭首次登录接管原项目，私人项目只允许创建者纳入', async t => {
  const f = await start(t);
  const owner = web(f), peer = web(f, bob);
  const team = await createTeam(owner, '产品部');
  const other = await createTeam(peer, '设计部');
  await change(owner, team, { action: 'attachProject', projectId: f.projectId }, 403);
  const { project } = await owner(`/api/projects?project=${f.projectId}`, { name: '旧私人项目', requestId: randomUUID() }, 201);
  const attach = { action: 'attachProject', projectId: project.id };
  await change(peer, other, attach, 403);
  const { task } = await owner(`/api/tasks?project=${project.id}`, draft(project.id), 201);
  const attached = await change(owner, team, attach);
  assert.equal(attached.projects[0].id, project.id);
  await change(owner, await createTeam(owner, '另一个工作区'), attach, 403);
  assert.equal((await owner(`/api/tasks/${task.id}`)).task.id, task.id);
  const joined = await change(owner, attached, addBob);
  await change(owner, joined, grant(project.id, 'member', bob, 'Member'));
  await peer(`/api/tasks?project=${project.id}`, draft(project.id), 201);
  await peer(`/api/tasks/${task.id}?project=${project.id}`, undefined, 404);
});

test('原项目只能由受信账号接管，旧任务稳定，未授权用户的既有令牌不能再读原项目', async t => {
  const f = await start(t, { teamBootstrapSubject: alice });
  const owner = web(f), peer = web(f, bob);
  const call = await mcp(t, f, peer);
  const project = f.projectId;
  const legacy = f.store.createTask(draft(project));
  const { task } = await peer('/api/tasks', draft(project), 201);
  const attach = { action: 'attachProject', projectId: project };
  await change(peer, await createTeam(peer, '同名账号'), attach, 403);
  let team = await change(owner, await createTeam(owner, '工作台'), attach);
  assert.equal(team.projects[0].id, project);
  await peer(`/api/tasks/${task.id}?project=${project}`, undefined, 403);
  await call('get_task', { project, taskId: task.id }, 'project_forbidden');
  team = await change(owner, team, addBob);
  team = await change(owner, team, grant(project, 'member', bob, 'Viewer'));
  assert.equal((await call('get_task', { project, taskId: task.id })).task.id, task.id);
  await peer(`/api/tasks?project=${project}`, draft(project), 403);
  await owner(`/api/tasks/${task.id}?project=${project}`, undefined, 404);
  await change(owner, team, grant(project, 'member', bob, 'Maintainer'));
  const path = `/api/tasks/${legacy.id}?project=${project}`;
  await peer(path, { version: legacy.version }, 403, 'DELETE');
  await owner(path, { version: legacy.version }, 200, 'DELETE');
  await peer(path, undefined, 404);
});

test('外部授权项目不可接管；无外部分组同步时，托管 MCP 仍能访问独立授权的工作区项目', async t => {
  const accessConfig = { issuer, bootstrapOwner: 'ops', groups: [{ id: 'ops', name: '运维', claim: 'fixture-group' }] };
  const f = await start(t, { accessConfig, teamBootstrapSubject: alice });
  const owner = web(f);
  const team = await createTeam(owner, '本地分组');
  const before = await owner('/api/project-access');
  await change(owner, team, { action: 'attachProject', projectId: f.projectId }, 403);
  assert.deepEqual(await owner('/api/project-access'), before);
  await owner(`/api/mono/${f.projectId}`, { base: 0, workflows: [analysis],
    manual: [{ id: 'order', summary: '订单', scope: '渠道规则', content: '仅有外部组权限可读' }] }, 201);
  const created = await change(owner, team, { action: 'createProject', name: '工作区项目' });
  const project = created.projects[0].id;
  const call = await mcp(t, f, owner);
  const goal = '开发渠道筛选';
  assert.equal((await call('get_context', { project, goal })).project, project);
  const { task } = await call('create_task_draft', { project, title: '组内工作', goal, requestId: randomUUID() });
  await call('get_mono_entry', { project: f.projectId, id: 'order', version: 1 }, 'project_forbidden');
  await call('list_tasks', { project: f.projectId }, 'project_forbidden');
  assert.equal((await call('get_task', { project, taskId: task.id })).task.id, task.id);
});

test('原项目纳入工作区后，旧应用所有者回退权限不能覆盖项目角色', async t => {
  const f = await start(t, { teamBootstrapSubject: alice, legacyOwnerActor: createHash('sha256').update(bob).digest('hex') });
  const owner = web(f), peer = web(f, bob);
  const old = f.store.createTask({ projectId: f.projectId, title: '交接前的历史任务' });
  assert.equal((await peer('/api/projects')).projects[0].canDeleteLegacy, true);
  let team = await change(owner, await createTeam(owner, '交接验证'), addBob);
  team = await change(owner, team, { action: 'attachProject', projectId: f.projectId });
  await change(owner, team, grant(f.projectId, 'member', bob, 'Member'));
  assert.ok(!(await peer('/api/projects')).projects[0].canDeleteLegacy);
  await peer(`/api/tasks/${old.id}`, { version: old.version }, 403, 'DELETE');
  await owner(`/api/tasks/${old.id}`, { version: old.version }, 200, 'DELETE');
});

test('本机模式不能把唯一负责人交给无法登录的其他身份', async t => {
  const f = await start(t, { hosted: false });
  const request = web({ url: f.url });
  let team = await createTeam(request, '本地');
  team = await change(request, team, addBob);
  team = await change(request, team, { action: 'attachProject', projectId: f.projectId });
  team = await change(request, team, grant(f.projectId, 'member', bob, 'Owner'));
  await change(request, team, grant(f.projectId, 'member', 'local-operator', null), 409);
  assert.deepEqual((await request('/api/teams')).teams[0], team);
});

async function persistentTeam(t) {
  const projectRoot = await mkdtemp(join(tmpdir(), 'marchingon-teams-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const dbPath = join(projectRoot, 'workbench.sqlite');
  async function launch(run) {
    const store = openStore({ projectRoot, dbPath });
    const server = createApp({ store, distDir: projectRoot });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return await run(web({ url: path => `http://127.0.0.1:${server.address().port}${path}` }));
    } finally {
      await new Promise(resolve => server.close(resolve));
      store.close();
    }
  }
  return { dbPath, launch };
}

test('工作区共享目录、项目角色、业务库与幂等回执在关闭后重新打开仍一致', async t => {
  const { launch } = await persistentTeam(t);
  const create = { action: 'createProject', name: '独立项目', requestId: randomUUID() };
  const { before, directory, task } = await launch(async request => {
    let team = await createTeam(request, '本机团队');
    team = await change(request, team, { ...group, subjects: [team.members[0].subject] });
    const project = await change(request, team, create);
    const id = project.projects[0].id;
    await change(request, project, grant(id, 'group', team.groups[0].id, 'Member'));
    const { task } = await request(`/api/tasks?project=${id}`, draft(id), 201);
    return { before: team, directory: await request('/api/teams'), task };
  });
  await launch(async request => {
    assert.deepEqual(await request('/api/teams'), directory);
    await change(request, before, create);
    assert.deepEqual(await request('/api/teams'), directory);
    assert.equal((await request(`/api/tasks/${task.id}`)).task.projectId, task.projectId);
    assert.deepEqual((await request('/api/projects')).projects.map(p => p.id).filter(id => id === task.projectId), [task.projectId]);
  });
});

test('工作区独立编号，短链接校验本人权限，移动草稿保留地址，修改路径或前缀后原地址失效', async t => {
  const f = await start(t);
  const owner = web(f), peer = web(f, bob);
  const settings = { action: 'settings', slug: 'demo', prefix: 'DEMO' };
  let team = await change(owner, await createTeam(owner, '示例团队'), settings);
  for (const name of ['订单', '推荐']) team = await change(owner, team, { action: 'createProject', name });
  const [a, b] = team.projects.map(p => p.id);
  team = await change(owner, team, addBob);
  team = await change(owner, team, grant(a, 'member', bob, 'Member'));
  await change(peer, team, { ...settings, prefix: 'ABC' }, 403);
  for (const slug of ['api', 'a/b', 'a--b', 'Demo']) await change(owner, team, { ...settings, slug }, 400);
  const other = await change(owner, await createTeam(owner, '运营'), { action: 'createProject', name: '活动' });
  const c = other.projects[0].id;
  await change(owner, other, settings, 409);
  assert.deepEqual((await owner('/api/teams')).teams.find(item => item.id === other.id), other);
  const create = async (id, requestId = randomUUID()) =>
    (await owner('/api/tasks?project=' + id, { ...draft(id), requestId }, 201)).task;
  const first = await create(a);
  assert.equal(first.taskPath, '/demo/DEMO-100');
  const requestId = randomUUID();
  const second = await create(b, requestId);
  assert.equal(second.taskNumber, 101);
  assert.equal((await create(b, requestId)).taskCode, 'DEMO-101');
  assert.equal((await create(c)).taskCode, 'WS-100');
  const resolve = path => '/api/task-link?path=' + encodeURIComponent(path);
  const address = resolve(first.taskPath);
  assert.deepEqual(await owner(address), { projectId: a, taskId: first.id });
  await peer(address, undefined, 404);
  for (const path of ['/demo/WS-100', '/demo/DEMO-102', '/demo/DEMO-0100', '/wrong/DEMO-100'])
    await owner(resolve(path), undefined, 404);
  const call = await mcp(t, f, owner);
  const result = await call('list_tasks', { project: b, query: 'demo-101' });
  assert.equal(result.tasks[0].url, hostedOrigin + '/demo/DEMO-101');
  const move = '/api/tasks/' + first.id + '/move?project=' + a;
  await owner(move, { targetProjectId: c, version: 1 }, 400);
  await owner(move, { targetProjectId: b, version: 2 }, 409);
  const { task } = await owner(move, { targetProjectId: b, version: 1 });
  assert.equal(task.taskPath, first.taskPath);
  assert.equal(task.projectId, b);
  assert.deepEqual(await owner(address), { projectId: b, taskId: first.id });
  assert.equal((await owner('/api/tasks?project=' + a)).tasks.length, 0);
  await owner('/api/tasks/' + first.id + '?project=' + a, undefined, 404);
  assert.equal((await owner('/api/tasks/' + first.id)).task.title, first.title);
  assert.equal((await create(a)).taskCode, 'DEMO-102');
  team = await change(owner, team, { ...settings, prefix: 'SL' });
  await owner(address, undefined, 404);
  assert.equal((await owner(resolve('/demo/SL-100'))).taskId, first.id);
  await change(owner, team, { ...settings, slug: 'sales', prefix: 'SL' });
  await owner(resolve('/demo/SL-100'), undefined, 404);
  await change(owner, other, { ...settings, prefix: 'OPS' });
  assert.equal((await owner(resolve('/sales/SL-100'))).taskId, first.id);
  assert.equal((await owner('/api/tasks/' + first.id)).task.taskPath, '/sales/SL-100');
  await owner(resolve('/sales/DEMO-100'), undefined, 404);
  await owner('/api/tasks/' + task.id + '?project=' + b, { version: task.version }, 200, 'DELETE');
  await owner(address, undefined, 404);
  await owner(resolve('/sales/SL-100'), undefined, 404);
  assert.equal((await create(b)).taskCode, 'SL-103');
});

test('旧库两个项目的同号任务升级后均可定位，移动、重启与移回都保留编号', async t => {
  const { dbPath, launch } = await persistentTeam(t);
  const [a, b] = await launch(async request => {
    let team = await createTeam(request, '存量工作区');
    for (const name of ['一号', '二号']) team = await change(request, team, { action: 'createProject', name });
    return Promise.all(team.projects.map(async ({ id }) => (await request('/api/tasks?project=' + id, draft(id), 201)).task));
  });
  // 在临时库中还原 v11 的目录结构，保留两个真实项目库中分别从 100 起的旧编号。
  const db = new DatabaseSync(dbPath);
  try { db.exec('DROP TABLE team_task_numbers; DROP TABLE team_paths; PRAGMA user_version=11'); }
  finally { db.close(); }
  const resolve = path => '/api/task-link?path=' + encodeURIComponent(path);
  const path = await launch(async request => {
    const [first, second] = await Promise.all([a, b].map(async item => (await request('/api/tasks/' + item.id)).task));
    assert.equal(first.taskCode, 'WS-100');
    assert.equal(second.taskCode, 'WS-101');
    assert.deepEqual(await request(resolve(second.taskPath)), { projectId: b.projectId, taskId: b.id });
    const { task } = await request('/api/tasks/' + a.id + '/move?project=' + a.projectId, { version: 1, targetProjectId: b.projectId });
    assert.equal(task.taskPath, first.taskPath);
    return first.taskPath;
  });
  await launch(async request => {
    assert.deepEqual(await request(resolve(path)), { projectId: b.projectId, taskId: a.id });
    assert.deepEqual((await request('/api/tasks?project=' + a.projectId)).tasks, []);
    const move = '/api/tasks/' + a.id + '/move?project=' + b.projectId;
    const { task } = await request(move, { version: 2, targetProjectId: a.projectId });
    assert.equal(task.taskPath, path);
    assert.equal(task.version, 3);
    assert.equal((await request(resolve(path))).projectId, a.projectId);
    await request('/api/tasks/' + a.id + '/contexts?project=' + a.projectId, { version: 3, title: '原项目资料', source: '本地文档' }, 201);
    await request('/api/tasks/' + a.id + '/move?project=' + a.projectId, { version: 4, targetProjectId: b.projectId }, 409);
    assert.equal((await request(resolve(path))).projectId, a.projectId);
  });
});

test('第二位负责人仍不能读取对方的私有链接、接续候选、导出或关联知识分支', async t => {
  const f = await start(t);
  const owner = web(f), peer = web(f, bob);
  let team = await createTeam(owner, '权限验收');
  team = await change(owner, team, addBob);
  team = await change(owner, team, { action: 'createProject', name: '渠道' });
  const project = team.projects[0].id;
  const query = path => `${path}?project=${project}`;
  const { task } = await owner(query('/api/tasks'), { projectId: project, title: '甲的私有上下文', goal: '内部待决事项' }, 201);
  const privateDraft = await owner(query(`/api/mono/${project}/branches`), {
    action: 'create', name: '仅甲可读的草稿', mainRevision: 1, taskId: task.id,
  }, 201);
  const client = await mcp(t, f, peer);
  await client('get_workflow', { project, id: 'develop', version: 1 }, 'project_forbidden');
  team = await change(owner, team, grant(project, 'member', bob, 'Viewer'));
  assert.equal((await client('get_workflow', { project, id: 'develop', version: 1 })).id, 'develop');
  await peer(query(`/api/mono/${project}`), { base: 1, workflows: [analysis] }, 403);
  team = await change(owner, team, grant(project, 'member', bob, 'Owner'));
  await peer(query(`/api/mono/${project}`), { base: 1, workflows: [{ ...analysis, steps: analysis.steps.map(step => ({ ...step, entries: ['overview'] })) }] }, 201);
  assert.equal((await client('get_workflow', { project, id: analysis.id, version: 2 })).id, analysis.id);
  assert.equal((await client('resume_work', { project, query: task.title })).status, 'no_match');
  await client('get_task', { project, taskId: task.id }, 'task_not_found');
  await client('get_knowledge_branch', { project, id: privateDraft.branch.id }, 'branch_not_found');
  await peer(`/api/task-link?path=${encodeURIComponent(task.taskPath)}`, undefined, 404);
  await peer(query(`/api/tasks/${task.id}/export`), undefined, 404);
  await change(owner, team, grant(project, 'member', bob, null));
  await client('get_workflow', { project, id: analysis.id, version: 2 }, 'project_forbidden');
});
