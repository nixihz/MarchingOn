import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openStore } from '../server/store.mjs';
import { createContextRetrieval } from '../server/project-context.mjs';
import { headersFor, hostedOrigin, start } from './hosted-identity-fixture.mjs';

const catalog = '/api/project-imports';
const other = { sub: 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72' };
const opts = { name: '示例项目资料', source: '中转接口评审稿，含未提交规范', shared: true };
const repoCode = 'export function relayInterfaces() { return "示例中转准入校验"; }\n';
const files = [
  { path: 'demo-server/relay.ts', content: repoCode },
  { path: 'demo-object/interfaces.go', content: 'package demo\n// 示例中转接口 来源定义\nconst Relay = "demo_relay"\n' },
  { path: 'openspec/changes/relay/proposal.md', content: '# 示例中转接口\n验证中转准入校验；原来源保持不变。\n' },
];
const goal = { title: '示例中转接口', goal: '接入示例中转与准入校验', acceptance: '原来源保持不变' };
async function request(f, path, payload, { signed = true, who = {} } = {}) {
  const method = payload === undefined ? 'GET' : 'POST';
  const response = await fetch(f.url(path), { method, headers: {
    ...(signed ? headersFor(f.signed(path, { htm: method, ...who })) : {}),
    ...(method === 'POST' ? { 'Content-Type': 'application/json', Origin: hostedOrigin, 'X-MarchingOn-Client': 'workbench' } : {}),
  }, ...(method === 'POST' ? { body: JSON.stringify(payload) } : {}) });
  return { status: response.status, data: await response.json() };
}

test('托管用户自助接入多仓资料并接续原任务；停用后保留历史包', async t => {
  const f = await start(t, { enableProjectImports: true });
  const { data: { task } } = await request(f, '/api/tasks', { projectId: f.projectId, ...goal });
  const path = `/api/tasks/${task.id}`;
  const before = await request(f, `${path}/context-targets`);
  assert.equal(before.data.readiness.kind, 'blocked');
  const payload = { ...opts, requestId: randomUUID(), files };
  const created = await request(f, catalog, payload);
  assert.equal(created.status, 201);
  const { project } = created.data;
  assert.deepEqual(project.paths, files.map(file => file.path).sort());
  assert.ok(!JSON.stringify(created.data).includes('function relayInterfaces'));
  assert.deepEqual((await request(f, '/api/project-setups')).data.setups, []);
  assert.equal((await request(f, `${catalog}/requests/${payload.requestId}`)).data.project.id, project.id);
  const replay = await request(f, catalog, { ...payload, files: [...files].reverse() });
  assert.equal(replay.data.project.id, project.id);
  assert.equal((await request(f, catalog, { ...payload, source: '不同的版本说明' })).status, 409);

  const connections = await request(f, `${path}/context-targets`);
  assert.equal(connections.data.readiness.kind, 'select');
  assert.equal(connections.data.targets[0].id, project.id);
  const prepare = { version: task.version, requestId: randomUUID() };
  assert.equal((await request(f, `${path}/context-assemblies`, prepare)).data.error.code, 'context_target_required');
  const assembled = await request(f, `${path}/context-assemblies`, { ...prepare, targetId: project.id });
  assert.equal(assembled.status, 201);
  assert.ok(assembled.data.assembly.sources.some(item => item.path === files[0].path && item.content.includes(repoCode.trim())));
  assert.ok(assembled.data.assembly.sources.some(item => item.path === files[2].path));
  const applied = await request(f, `${path}/context-assemblies/${assembled.data.assembly.id}/apply`, { version: task.version, requestId: randomUUID() });
  assert.equal(applied.status, 201);
  assert.equal(applied.data.task.projectBinding ?? null, null);
  assert.equal((await request(f, `${path}/runs`)).data.runs.length, 0);

  const reopened = openStore({ dbPath: f.dbPath, projectRoot: f.root });
  try {
    const retrieval = createContextRetrieval({ targets: [], projectImports: reopened.projectImports });
    assert.equal(await retrieval.assertFresh(assembled.data.assembly), true);
    assert.equal((await retrieval.listTargets())[0].id, project.id);
  } finally { reopened.close(); }
  assert.equal((await request(f, `${catalog}/${project.id}/disable`, {}, { who: other })).status, 404);
  assert.equal((await request(f, `${catalog}/${project.id}/disable`, {})).status, 200);
  assert.equal((await request(f, `${path}/context-targets`)).data.targets.length, 0);
  const attempt = await request(f, `${path}/context-assemblies`, { version: applied.data.task.version, targetId: project.id, requestId: randomUUID() });
  assert.equal(attempt.data.error.code, 'context_import_disabled');
  const history = (await request(f, `${path}/bundles/${applied.data.bundle.id}`)).data.bundle;
  assert.equal(history.stale, true);
  assert.equal(history.staleReasons[0].code, 'context_import_disabled');
  assert.ok(history.sources.some(item => item.content.includes(repoCode.trim())));
});

test('只读项目接入拒绝未验签、无共享确认、非法目录及敏感或超限文件', async t => {
  const f = await start(t, { enableProjectImports: true });
  const valid = { ...opts, requestId: randomUUID(), files };
  assert.equal((await request(f, catalog, valid, { signed: false })).status, 401);
  for (const changes of [
    { shared: false }, { rootPath: '/workspace' }, { files: [files[0], files[0]] },
    { files: [{ path: '../outside.md', content: '无效路径' }] },
    { files: [{ path: 'repo/.env.md', content: '隐含配置' }] },
    { files: [{ path: 'repo/doc.md', content: 'abc\u0000def' }] },
    { files: [{ path: 'repo/doc.md', content: '多'.repeat(90000) }] },
  ]) assert.equal((await request(f, catalog, { ...valid, ...changes })).status, 400);
  assert.equal((await request(f, catalog, { ...valid, files: [{ path: 'repo/doc.md', content: 'password = "fakeFixtureOnly_123456"' }] })).status, 422);
  const oversized = Array.from({ length: 5 }, (_, index) => ({ path: `repo/${index}.md`, content: 'a'.repeat(240000) }));
  assert.equal((await request(f, catalog, { ...valid, files: oversized })).status, 413);
  assert.deepEqual((await request(f, catalog)).data.projects, []);
  assert.equal((await request(f, catalog, valid)).status, 201);
  assert.equal((await request(f, `${catalog}/requests/${valid.requestId}`, undefined, { who: other })).data.project, null);
  assert.equal((await request(f, catalog, undefined, { who: other })).data.projects[0].canDisable, false);
});
