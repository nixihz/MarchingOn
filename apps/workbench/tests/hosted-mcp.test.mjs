import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { headersFor, hostedOrigin, start } from './hosted-identity-fixture.mjs';

const endpoint = '/api/mcp';
const management = '/api/mcp-tokens';
const other = { sub: 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72' };
const spoofedName = { display_name: '另一显示名' };
const init = { jsonrpc: '2.0', method: 'initialize', id: 1, params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } };

function manage(f, method = 'GET', { target = management, who = {}, input = { name: '工作电脑', days: '7' }, signed = true, extra = {} } = {}) {
  return fetch(f.url(target), { method, headers: {
    ...(signed ? headersFor(f.signed(target, { htm: method, ...who })) : {}), ...extra,
    ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', Origin: hostedOrigin, 'X-MarchingOn-Client': 'workbench' }),
  }, ...(method === 'GET' ? {} : { body: JSON.stringify(input) }) });
}

async function issue(f, options) {
  const response = await manage(f, 'POST', options);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.json();
}

function sendRpc(f, token, message = init, extra = {}, target = endpoint) {
  return fetch(f.url(target), { method: 'POST', headers: {
    Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra,
  }, body: JSON.stringify(message) });
}

async function clientFor(t, f, token) {
  const client = new Client({ name: 'remote-fixture', version: '1.0.0' });
  t.after(() => client.close());
  const transport = new StreamableHTTPClientTransport(new URL(f.url(endpoint)), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

test('MCP Token 按已验签用户管理，列表不返回秘密且数据库只存摘要', async t => {
  const f = await start(t);
  assert.equal((await manage(f, 'POST', { signed: false })).status, 401);
  assert.equal((await manage(f, 'POST', { input: { name: '另一个人的 Token', days: '7', subject: other.sub } })).status, 400);
  assert.equal((await manage(f, 'POST', { input: { name: '永不过期', days: '0' } })).status, 400);
  const { credential, token } = await issue(f, { input: { name: '  工作电脑  ', days: '7' } });
  assert.match(token, /^mo_mcp_[\w-]{43}$/);
  assert.equal(credential.name, '工作电脑');
  assert.equal(Date.parse(credential.expiresAt) - Date.parse(credential.createdAt), 7 * 86400000);
  assert.deepEqual(await (await manage(f, 'GET', { who: spoofedName })).json(), { tokens: [credential] });
  assert.deepEqual(await (await manage(f, 'GET', { who: other })).json(), { tokens: [] });
  assert.equal((await manage(f, 'DELETE', { who: other, target: `${management}/${credential.id}`, input: {} })).status, 404);

  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT * FROM mcp_tokens WHERE id = ?').get(credential.id);
    assert.equal(row.token_digest, createHash('sha256').update(token).digest('hex'));
    assert.ok(!JSON.stringify(row).includes(token));
  } finally { db.close(); }

  assert.equal((await manage(f, 'POST', { signed: false, extra: { Authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await fetch(f.url('/api/tasks'), { headers: { Authorization: `Bearer ${token}` } })).status, 401);
});

test('HTTP MCP 拒绝非 Token 请求，允许同一地址上的个人连接，撤销不影响另一枚 Token', async t => {
  const f = await start(t);
  const { credential, token } = await issue(f);
  const { token: another } = await issue(f, { who: other });
  const signedHeader = headersFor(f.signed(endpoint, { htm: 'POST' }));
  const unsigned = await sendRpc(f, null, init, signedHeader);
  assert.equal(unsigned.status, 401);
  assert.match(unsigned.headers.get('www-authenticate'), /^Bearer /);
  assert.equal((await sendRpc(f, `mo_mcp_${'x'.repeat(43)}`)).status, 401);
  assert.equal((await sendRpc(f, token, init, { Origin: 'https://outside.example' })).status, 403);
  assert.equal((await sendRpc(f, null, init, {}, `${endpoint}?token=placeholder`)).status, 403);
  const connected = await sendRpc(f, token);
  assert.equal(connected.status, 200);
  assert.equal(connected.headers.get('cache-control'), 'no-store');
  assert.equal(connected.headers.get('mcp-session-id'), null);

  const client = await clientFor(t, f, token);
  const { tools } = await client.listTools();
  const names = tools.map(tool => tool.name);
  assert.ok(names.includes('get_task_progress'));
  assert.ok(names.includes('create_task_draft'));
  assert.ok(!names.some(name => /token|approve|deploy/.test(name)));
  const { structuredContent: created, isError } = await client.callTool({ name: 'create_task_draft', arguments: {
    title: '隔离远程任务', goal: '用个人 Token 写入并回读同一任务库', acceptance: '能回读原任务及上下文阻断原因', requestId: 'remote-mcp-receipt-01',
  } });
  assert.equal(isError, undefined);
  const read = await client.callTool({ name: 'get_task_progress', arguments: { taskId: created.task.id } });
  assert.ok(!read.isError, JSON.stringify(read.structuredContent));
  assert.equal(read.structuredContent.task.title, '隔离远程任务');
  assert.equal(read.structuredContent.nextStep.id, 'context');
  assert.equal(read.structuredContent.nextStep.state, 'blocked');
  assert.match(read.structuredContent.nextStep.summary, /尚未配置项目上下文装配/);
  const path = `/api/tasks/${created.task.id}`;
  const fromWeb = await fetch(f.url(path), { headers: headersFor(f.signed(path)) });
  assert.equal((await fromWeb.json()).task.goal, '用个人 Token 写入并回读同一任务库');

  assert.equal((await manage(f, 'DELETE', { target: `${management}/${credential.id}`, input: {} })).status, 200);
  await assert.rejects(client.listTools(), /invalid_mcp_token/);
  assert.equal((await sendRpc(f, another)).status, 200);
  assert.deepEqual(await (await manage(f)).json(), { tokens: [] });
});

test('过期 MCP Token 不能握手，本地工作台不开启远程入口', async t => {
  const f = await start(t);
  const { credential, token } = await issue(f);
  const db = new DatabaseSync(f.dbPath);
  try { db.prepare('UPDATE mcp_tokens SET expires_at = ? WHERE id = ?').run('2001-01-01T00:00:00.000Z', credential.id); }
  finally { db.close(); }
  assert.equal((await sendRpc(f, token)).status, 401);
  assert.equal((await issue(f)).credential.name, '工作电脑');
  assert.ok(!(await (await manage(f)).json()).tokens.some(row => row.id === credential.id));

  const local = await start(t, { hosted: false });
  assert.equal((await fetch(local.url(endpoint), { headers: { Authorization: `Bearer ${token}` } })).status, 404);
  assert.equal((await fetch(local.url(management))).status, 404);
});

test('托管 MCP 按当前授权读取手册，撤销后无法按历史版本取回正文', async t => {
  const { writeFile } = await import('node:fs/promises');
  const { analysis } = await import('./mono-fixture.mjs');
  const f = await start(t);
  await writeFile(f.root + '/PRODUCT.md', '托管项目的渠道规则');
  const { credential, token } = await issue(f);
  const project = f.projectId;
  const publication = await manage(f, 'POST', { target: '/api/mono/' + project, input: {
    base: 0, manual: [{ id: 'order', summary: '渠道', scope: '筛选', sourceId: 'project-product' }],
    workflows: [analysis],
  } });
  assert.equal(publication.status, 201);
  const client = await clientFor(t, f, token);
  const read = () => client.callTool({ name: 'get_mono_entry', arguments: { project, id: 'order', version: 1 } });
  assert.equal((await read()).structuredContent.content, '托管项目的渠道规则');
  assert.equal((await manage(f, 'DELETE', { target: management + '/' + credential.id, input: {} })).status, 200);
  await assert.rejects(read(), /invalid_mcp_token/);
});

test('个人记录在 Web 和 MCP 共用身份，隔离搜索、重放、详情、导出和关联读取', async t => {
  const f = await start(t, { enableProjectImports: true });
  const alice = await clientFor(t, f, (await issue(f)).token);
  const bob = await clientFor(t, f, (await issue(f, { who: other })).token);
  const input = { project: f.projectId, title: '私有方案', goal: '探索渠道规则', kind: 'progress', text: '暂缓公开', requestId: 'private-01' };
  const result = await alice.callTool({ name: 'record_progress', arguments: input });
  assert.ok(!result.isError, JSON.stringify(result.structuredContent));
  const { task } = result.structuredContent;
  const path = '/api/tasks/' + task.id;
  const web = await (await manage(f, 'GET', { target: path })).json();
  assert.equal(web.task.records[0].text, '暂缓公开');
  for (const target of [path, path + '/export', path + '/bundles', path + '/acceptance', path + '/browser-verifications']) {
    assert.equal((await manage(f, 'GET', { target, who: other })).status, 404);
  }
  for (const name of ['list_my_work', 'list_tasks']) {
    assert.equal((await bob.callTool({ name, arguments: {} })).structuredContent.total, 0);
  }
  for (const name of ['resume_work', 'get_task', 'get_task_progress']) {
    const denied = await bob.callTool({ name, arguments: { taskId: task.id } });
    assert.equal(denied.structuredContent.code, 'task_not_found');
  }
  const second = await bob.callTool({ name: 'record_progress', arguments: { ...input, text: '另一份记录' } });
  assert.notEqual(second.structuredContent.task.id, task.id);
  const first = await alice.callTool({ name: 'list_my_work', arguments: {} });
  assert.equal(first.structuredContent.total, 1);
  assert.doesNotMatch(JSON.stringify(first), /另一份记录/);
});

test('仅创建者可按当前版本软删除单条个人任务，Web、MCP 和回执均不能重新读取', async t => {
  const f = await start(t);
  const client = await clientFor(t, f, (await issue(f)).token);
  const record = { project: f.projectId, title: '待删除', goal: '个人目标', kind: 'progress', text: '保留历史', requestId: 'delete-work-01' };
  const { task } = (await client.callTool({ name: 'record_progress', arguments: record })).structuredContent;
  const target = '/api/tasks/' + task.id;
  const input = { version: task.version };
  const draft = { projectId: f.projectId, title: '保留的任务' };
  const kept = (await (await manage(f, 'POST', { target: '/api/tasks', input: draft })).json()).task;
  assert.equal((await manage(f, 'DELETE', { target, input, who: other })).status, 404);
  assert.equal((await manage(f, 'DELETE', { target, input: {} })).status, 400);
  assert.equal((await manage(f, 'DELETE', { target, input: { version: task.version - 1 } })).status, 409);
  assert.deepEqual(await (await manage(f, 'DELETE', { target, input })).json(), { deleted: true });
  assert.equal((await manage(f, 'DELETE', { target, input })).status, 404);
  assert.equal((await manage(f, 'PATCH', { target, input: { version: task.version + 1, title: '改写' } })).status, 404);
  for (const path of [target, target + '/export', target + '/bundles']) {
    assert.equal((await manage(f, 'GET', { target: path })).status, 404);
  }
  const list = await (await manage(f, 'GET', { target: '/api/tasks' })).json();
  assert.deepEqual(list.tasks.map(item => item.id), [kept.id]);
  for (const name of ['list_my_work', 'list_tasks']) {
    const result = await client.callTool({ name, arguments: {} });
    assert.equal(result.structuredContent.total, 1);
    assert.ok(!JSON.stringify(result).includes(task.id));
  }
  for (const name of ['resume_work', 'get_task', 'record_progress']) {
    const result = await client.callTool({ name, arguments: name === 'record_progress' ? record : { taskId: task.id } });
    assert.equal(result.structuredContent.code, 'task_not_found');
  }
  const db = new DatabaseSync(f.dbPath, { readOnly: true });
  try {
    const saved = JSON.parse(db.prepare('SELECT data FROM tasks WHERE id=?').get(task.id).data);
    assert.ok(saved.deletedAt);
    assert.equal(saved.records[0].text, record.text);
    assert.equal(saved.version, task.version + 1);
  } finally { db.close(); }
});

test('跨项目不能删除；未关闭的知识分支阻止删除；创建回执不复活任务', async t => {
  const f = await start(t);
  const client = await clientFor(t, f, (await issue(f)).token);
  const draft = { projectId: f.projectId, title: '普通草稿', requestId: 'delete-draft-01' };
  const create = () => manage(f, 'POST', { target: '/api/tasks', input: draft });
  const { task } = await (await create()).json();
  const { project } = await (await manage(f, 'POST', { target: '/api/projects?project=' + f.projectId,
    input: { name: '另一个项目', requestId: 'delete-project-01' } })).json();
  const remove = id => manage(f, 'DELETE', { target: `/api/tasks/${task.id}?project=${id}`, input: { version: task.version } });
  assert.equal((await remove(project.id)).status, 404);
  assert.equal((await remove(f.projectId)).status, 200);
  assert.equal((await create()).status, 404);
  const record = { project: project.id, title: '分支任务', goal: '确认分支', kind: 'progress', text: '待合并', requestId: 'branch-task-01' };
  const { task: linked } = (await client.callTool({ name: 'record_progress', arguments: record })).structuredContent;
  const branch = await client.callTool({ name: 'create_knowledge_branch', arguments: {
    project: project.id, name: '关联任务', taskId: linked.id, mainRevision: 1, links: [],
  } });
  assert.ok(!branch.isError, JSON.stringify(branch.structuredContent));
  const target = `/api/tasks/${linked.id}?project=${project.id}`;
  const denied = await manage(f, 'DELETE', { target, input: { version: linked.version } });
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).error.code, 'task_busy');
  assert.equal((await manage(f, 'GET', { target })).status, 200);
});

test('旧库重开保留原范围，个人记录和回执重启后仍绑定创建身份', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { openStore } = await import('../server/store.mjs');
  const { withActor } = await import('../server/task-access.mjs');
  const root = await mkdtemp(join(tmpdir(), 'native-legacy-'));
  const options = { dbPath: join(root, 'existing.sqlite'), projectRoot: root };
  let store = openStore(options);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const old = store.createTask({ projectId: store.project.id, title: '旧库任务', goal: '旧目标' });
  store.close();
  const db = new DatabaseSync(options.dbPath);
  db.exec('DROP TABLE work_receipts');
  db.close();
  store = openStore(options);
  const input = { project: store.project.id, title: '新任务', goal: '个人研究', kind: 'progress', text: '完成资料核对', requestId: 'migrate-01' };
  await assert.rejects(withActor('alice', () => store.work.record({ project: store.project.id, taskId: old.id,
    scopeVersion: 1, kind: 'progress', text: '个人内容', requestId: 'legacy-01' })), { code: 'work_conflict' });
  assert.equal(store.getTask(old.id).records, undefined);
  const first = await withActor('alice', () => store.work.record(input));
  const { createExecutionManager } = await import('../server/execution-manager.mjs');
  const execution = createExecutionManager({ store, artifactRoot: root });
  const claim = store.execution.claims.acquire({ taskId: first.task.id });
  assert.throws(() => withActor('alice', () => store.deleteTask(old.id, { version: old.version })), { code: 'task_not_found' });
  assert.throws(() => withActor('alice', () => store.deleteTask(first.task.id, { version: first.task.version })), { code: 'task_busy' });
  assert.equal(withActor('alice', () => execution.resources()).claims[0].id, claim.id);
  assert.equal(withActor('bob', () => execution.resources()).claims.length, 0);
  assert.throws(() => store.execution.claims.acquire({ taskId: old.id }), { code: 'execution_claim_blocked' });
  store.execution.claims.release(claim.id);
  await execution.close();
  const signal = withActor('alice', () => store.feedback.addSignal({
    requestId: 'signal-01', sourceId: 'manual-feedback', sourceEventId: 'event-01',
    versionHint: { taskId: first.task.id }, summary: '私人反馈',
  }, { status: 'candidate' }, 'signal-fingerprint'));
  assert.equal(withActor('alice', () => store.feedback.listSignals()).signals.length, 1);
  assert.equal(withActor('bob', () => store.feedback.listSignals()).signals.length, 0);
  assert.throws(() => withActor('bob', () => store.feedback.getAssociation(signal.signal.id)), { code: 'signal_not_found' });
  store.close();
  store = openStore(options);
  const replayed = await withActor('alice', () => store.work.record(input));
  assert.equal(replayed.recordId, first.recordId);
  assert.equal(replayed.task.records.length, 1);
  assert.deepEqual(withActor('bob', () => store.listTasks()).map(item => item.id), [old.id]);
  assert.equal(withActor('bob', () => store.getTask(old.id)).goal, '旧目标');
});
