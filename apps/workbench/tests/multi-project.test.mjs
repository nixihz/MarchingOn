import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createApp } from '../server/app.mjs';
import { createProjectImportManager } from '../server/features/project-imports/index.mjs';
import { snapshotBeforeWorkspacesUpgrade } from '../server/pre-mcp-snapshot.mjs';
import { openStore } from '../server/store.mjs';
import { withActor } from '../server/task-access.mjs';
import { headersFor, hostedOrigin, issuer, start } from './hosted-identity-fixture.mjs';

const peer = { sub: 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72', groups: ['engineering'] };
const config = { issuer, bootstrapOwner: 'ops', groups: [
  { id: 'ops', name: '管理组', claim: 'fixture-group' }, { id: 'dev', name: '研发组', claim: 'engineering' },
] };
const draft = { title: '同名任务', goal: '开发权限功能', acceptance: '按项目核实返回值' };
const upload = () => ({ requestId: randomUUID(), name: 'platform-admin', source: '隔离库资料 v1', shared: true,
  files: ['AGENTS.md', 'GLOSSARY.md', 'PROJECT.md', 'docs/architecture.md', 'docs/development.md', 'docs/repository-map.md']
    .map(path => ({ path, content: `# 权限规则\n${path} · 只读快照的原文` })) });
const creation = (snapshot, fields = {}) => ({ requestId: randomUUID(), name: 'platform-admin',
  ...(snapshot ? { importId: snapshot.id, importDigest: snapshot.digest } : {}), ...fields });

function client(f, scope, who = {}) {
  return async (path, input, status = input ? 201 : 200, method = input ? 'POST' : 'GET') => {
    const response = await fetch(f.url('/api/' + path), { method,
      headers: { ...(f.signed ? headersFor(f.signed('/api/' + path, { htm: method, ...who })) : {}),
        ...(scope ? { 'X-MarchingOn-Project': scope } : {}), ...(input ? {
          'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench', ...(f.signed ? { Origin: hostedOrigin } : {}),
        } : {}) }, body: JSON.stringify(input) });
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data).slice(0, 400)}`);
    return data;
  };
}

test('项目创建按身份隔离并可重放；目录、任务、手册、知识和导出均以本次项目为准', async t => {
  const f = await start(t, { enableProjectImports: true });
  const a = client(f, f.projectId);
  const unscoped = client(f);
  const create = creation();
  assert.equal((await unscoped('projects', create, 409)).error.code, 'project_required');
  await a('projects', { ...create, rootPath: f.root }, 400);
  await a('projects', { ...create, name: '  ' }, 400);
  await a('projects', { ...create, ownerGroupId: 'ops' }, 400);
  const { project } = await a('projects', create);
  const b = client(f, project.id);
  assert.equal(project.rootPath, '');
  assert.equal((await a('projects', create, 200)).project.id, project.id);
  await a('projects', { ...create, name: '另一个项目' }, 409);
  for (const name of [' PLATFORM-Admin ', 'MarchingOn', project.id, f.projectId, randomUUID(), `import-${randomUUID()}`])
    await a('projects', creation(null, { name }), 409);
  const catalog = await unscoped('projects');
  assert.equal(catalog.multiple, true);
  assert.equal(catalog.legacyProjectId, f.projectId);
  assert.deepEqual(catalog.projects.map(item => item.id), [f.projectId, project.id]);
  assert.deepEqual((await client(f, null, peer)('projects')).projects.map(item => item.id), [f.projectId]);
  await client(f, project.id, peer)('tasks', undefined, 403);
  assert.equal((await unscoped('tasks', undefined, 409)).error.code, 'project_required');
  await unscoped('tasks?project=unknown', undefined, 404);
  await unscoped('tasks?project=MarchingOn&project=platform-admin', undefined, 400);
  await b('tasks?project=MarchingOn', undefined, 400);
  const [old, current] = await Promise.all([a('tasks', { ...draft, projectId: f.projectId }),
    unscoped('tasks', { ...draft, projectId: project.id })]);
  assert.equal((await unscoped('tasks?project=platform-admin')).tasks[0].id, current.task.id);
  assert.equal((await a('tasks')).tasks.length, 1);
  assert.equal((await unscoped('tasks/' + old.task.id)).task.projectId, f.projectId);
  await a('tasks/' + current.task.id, undefined, 404);
  await b('tasks/' + old.task.id + '/export', undefined, 404);
  await b('tasks/' + old.task.id, { title: '越界', version: 1 }, 404, 'PATCH');
  await b('tasks', { ...draft, projectId: f.projectId }, 400);
  await b('work/records', { project: 'MarchingOn', requestId: randomUUID(), ...draft, kind: 'goal', text: '错误项目' }, 400);
  assert.equal((await b('tasks/' + current.task.id + '/export')).project.id, project.id);
  assert.equal((await b('governance/export')).project.id, project.id);
  assert.deepEqual((await b('project-setups')).setups, []);
  assert.deepEqual((await b('context-projects')).targets, []);
  assert.deepEqual((await b('knowledge')).sources, []);
  await b('knowledge/project-rules/capture', { version: 1, requestId: randomUUID() }, 400);
  await b('tasks/' + current.task.id + '/inspect', { version: 1 }, 409);
  await b('tasks', { ...draft, projectId: project.id, setupId: 'demo-demand' }, 409);
  await b('project-setups/demo-demand', undefined, 404);
  await b('execution-targets', undefined, 503);
  await a(`mono/${project.id}`, undefined, 400);
  const manual = await b(`mono/${project.id}`);
  await b(`mono/${project.id}`, { base: 1, existing: true, item: { kind: 'entry', value: {
    id: manual.entries[0].id, content: '仅限新项目', summary: '新规则', scope: '新项目' } } });
  assert.equal((await unscoped(`mono/${project.id}`)).revision, 2);
  assert.equal((await a(`mono/${f.projectId}`)).revision, 0);
});

test('同一身份在两个项目按组分别授权；关联资料需上传人和两边权限，停用后保留原历史', async t => {
  const f = await start(t, { accessConfig: config, enableProjectImports: true });
  const a = client(f, f.projectId);
  const { project: snapshot } = await a('project-imports', upload());
  const input = creation(snapshot, { ownerGroupId: 'ops' });
  await a('projects', { ...input, ownerGroupId: 'dev' }, 403);
  await a('projects', { ...input, importDigest: '0'.repeat(64) }, 409);
  await client(f, f.projectId, { sub: peer.sub })('projects', input, 403);
  const { project } = await a('projects', input);
  const b = client(f, project.id);
  const peerA = client(f, f.projectId, peer);
  const peerB = client(f, project.id, peer);
  const setRole = (projectId, version, role) => client(f, projectId)('project-access', {
    projectId, version, role, requestId: randomUUID(), groupId: 'dev' }, 200);
  await setRole(f.projectId, 1, 'Maintainer');
  await peerA('projects', creation(null, { name: '越权项目', ownerGroupId: 'dev' }), 403);
  await peerB('project-imports', undefined, 403);
  assert.equal((await b('project-access')).events.length, 1);
  await setRole(project.id, 1, 'Viewer');
  await peerB('tasks', { ...draft, projectId: project.id }, 403);
  await peerB('project-access', { projectId: project.id, version: 2, role: 'Owner', groupId: 'dev', requestId: randomUUID() }, 403);
  const peerTask = (await peerA('tasks', { ...draft, projectId: f.projectId })).task;
  await a('tasks/' + peerTask.id, undefined, 404);
  await b('tasks/' + peerTask.id, undefined, 404);
  const publication = await peerB('mono/' + project.id);
  assert.equal(publication.entries.length, 6);
  const entry = publication.entries[0];
  const endpoint = `mono/entry?project=${project.id}&id=${entry.id}&version=1`;
  assert.match((await peerB(endpoint)).content, /只读快照的原文/);
  const capture = 'knowledge/' + entry.sourceId + '/capture';
  await peerB(capture, { version: 1, requestId: randomUUID() }, 403);
  await b(capture, { version: 1, requestId: randomUUID() });
  await peerB('mono/' + project.id, { base: 1, workflows: [] }, 403);
  assert.equal((await b('project-imports')).projects[0].canDisable, false);
  await b(`project-imports/${snapshot.id}/disable`, {}, 404);
  const { task } = await b('tasks', { ...draft, projectId: project.id });
  const path = `tasks/${task.id}`;
  assert.equal((await b(path + '/context-targets')).targets[0].id, snapshot.id);
  const { assembly } = await b(path + '/context-assemblies', { targetId: snapshot.id, version: 1, requestId: randomUUID() });
  const { bundle } = await b(`${path}/context-assemblies/${assembly.id}/apply`, { version: 1, requestId: randomUUID() });
  assert.equal(bundle.sources.length, 6);
  await peerB(`${path}/bundles/${bundle.id}`, undefined, 404);
  await setRole(f.projectId, 2, null);
  assert.deepEqual((await client(f, null, peer)('projects')).projects.map(item => item.id), [project.id]);
  assert.deepEqual((await peerB('context-projects')).targets, []);
  assert.equal((await peerB(endpoint)).content, undefined);
  assert.deepEqual((await peerB('knowledge')).sources, []);
  assert.equal((await a('project-imports')).projects[0].digest, snapshot.digest);
  await a(`project-imports/${snapshot.id}/disable`, {}, 200);
  assert.equal((await b(endpoint)).content, undefined);
  assert.deepEqual((await b('context-projects')).targets, []);
  const history = (await b(`${path}/bundles/${bundle.id}`)).bundle;
  assert.equal(history.stale, true);
  assert.equal(history.digest, bundle.digest);
  assert.equal((await a('projects', input, 200)).reused, true);
});

test('已建项目可直接关联原始快照；不重写手册，不允许沿关联再次转授', async t => {
  const f = await start(t, { enableProjectImports: true });
  const a = client(f, f.projectId);
  const { project: source } = await a('project-imports', upload());
  const { project: target } = await a('projects', creation());
  const { project: another } = await a('projects', creation(null, { name: '项目 C' }));
  const b = client(f, target.id);
  const link = { requestId: randomUUID(), targetProjectId: target.id, importId: source.id, importDigest: source.digest };
  const before = await b(`mono/${target.id}`);
  await a('project-links', link);
  assert.equal((await a('project-links', link, 200)).reused, true);
  await a('project-links', { ...link, requestId: randomUUID() }, 409);
  await b('project-links', { ...link, requestId: randomUUID(), targetProjectId: another.id }, 403);
  assert.deepEqual(await b(`mono/${target.id}`), before);
  assert.equal((await b('context-sources')).sources.length, 6);
  assert.equal((await b('project-imports')).projects[0].digest, source.digest);
  assert.deepEqual((await client(f, another.id)('project-imports')).projects, []);
});

test('v9 原库升级保留 ID、旧任务、个人记录与回执；重启不覆盖旧版本或补建丢失的项目库', async t => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'marchingon-upgrade-workspaces-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const dbPath = join(projectRoot, 'old.sqlite');
  const options = { projectRoot, dbPath, accessConfig: { ...config, issuer: 'local', localGroupIds: ['ops'] } };
  const old = openStore(options);
  const projectId = old.project.id;
  const legacy = old.createTask({ ...draft, projectId });
  const actor = 'local-operator';
  const privateRecord = { project: projectId, requestId: randomUUID(), title: '历史个人任务', goal: '保留接续依据', kind: 'goal', text: '升级前的记录' };
  const previousWork = await withActor(actor, () => old.work.record(privateRecord));
  const token = old.mcpTokens.issue(actor, { name: '升级前的测试令牌', days: '1' });
  const { project: snapshot } = createProjectImportManager(old.projectImports).create(actor, upload());
  withActor(actor, () => old.access.change(['ops'], {
    projectId, version: 1, groupId: 'dev', role: 'Member', requestId: randomUUID(),
  }));
  const originalAccess = old.access.view(['ops'], null);
  const originalPublication = { revision: 1, manualVersion: 1, entries: [], workflows: [], publishedAt: new Date().toISOString(), change: '原版本' };
  old.mono.append(originalPublication);
  old.close();
  const previous = new DatabaseSync(dbPath);
  previous.exec('DROP TABLE workspace_requests; DROP TABLE workspace_import_links; DROP TABLE workspace_catalog; PRAGMA user_version=9');
  previous.close();
  const launch = async run => {
    await snapshotBeforeWorkspacesUpgrade(dbPath);
    const store = openStore(options);
    const server = createApp({ store, distDir: projectRoot });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const f = { url: path => `http://127.0.0.1:${server.address().port}${path}` };
      assert.equal(store.project.id, projectId);
      assert.deepEqual(store.getTask(legacy.id), legacy);
      assert.deepEqual(store.mono.read(1), originalPublication);
      assert.deepEqual(store.access.view(['ops'], null), originalAccess);
      assert.equal(store.mcpTokens.authenticate(token.token).id, token.credential.id);
      assert.deepEqual(store.projectImports.list(actor), [snapshot]);
      assert.equal((await client(f, projectId)('work/records', privateRecord, 200)).recordId, previousWork.recordId);
      assert.throws(() => withActor('另一个操作者', () => store.getTask(previousWork.task.id)), { code: 'task_not_found' });
      await run(f);
    } finally {
      server.close();
      await once(server, 'close');
      store.close();
    }
  };
  const create = creation(snapshot, { ownerGroupId: 'ops' });
  const record = { project: 'platform-admin', requestId: randomUUID(), title: '接续', goal: '核对历史', kind: 'progress', text: '旧记录' };
  let id, taskId;
  await launch(async f => {
    id = (await client(f, projectId)('projects', create)).project.id;
    taskId = (await client(f)('work/records', record, 200)).task.id;
  });
  for (let i = 0; i < 2; i++) await launch(async f => {
    assert.equal((await client(f, projectId)('projects', create, 200)).project.id, id);
    assert.equal((await client(f)('work/records', record, 200)).reused, true);
    assert.equal((await client(f)('tasks/' + taskId)).task.records.length, 1);
    assert.equal((await client(f)('tasks/' + legacy.id)).task.id, legacy.id);
    assert.equal((await client(f, id)('mono/' + id)).revision, 1);
    assert.equal((await client(f, id)('project-access')).events.length, 1);
    assert.deepEqual((await client(f, id)('project-imports')).projects, [{ ...snapshot, canDisable: false }]);
    assert.equal((await client(f, id)('context-sources')).sources.length, 6);
  });
  const backup = new DatabaseSync(join(projectRoot, 'upgrade-backups', 'before-workspaces.sqlite'), { readOnly: true });
  assert.equal(backup.prepare('PRAGMA user_version').get().user_version, 9);
  assert.equal(backup.prepare('SELECT count(*) AS n FROM tasks').get().n, 2);
  assert.equal(backup.prepare('SELECT id FROM tasks WHERE id = ?').get(legacy.id).id, legacy.id);
  assert.equal(backup.prepare('SELECT digest FROM project_imports').get().digest, snapshot.digest);
  backup.close();
  const child = join(`${dbPath}.workspaces`, `${id}.sqlite`);
  assert.ok(child.startsWith(projectRoot + '/') && /^[0-9a-f-]{36}$/.test(id));
  await rename(child, child + '.missing');
  assert.throws(() => openStore(options), { code: 'ENOENT' });
  await rename(dbPath, dbPath + '.missing');
  assert.throws(() => openStore(options), /实例主库缺失/);
});
