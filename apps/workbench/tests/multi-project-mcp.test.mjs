import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { analysis, manual, startMono } from './mono-fixture.mjs';
import { headersFor, hostedOrigin, start } from './hosted-identity-fixture.mjs';

const script = fileURLToPath(new URL('../scripts/harness-mcp.mjs', import.meta.url));
const draft = { title: '接入说明', goal: '开发接入说明' };
const stdio = (port, ...options) => new StdioClientTransport({
  command: process.execPath, args: [script, '--port', String(port), ...options],
});

async function connect(t, transport) {
  const client = new Client({ name: 'workspace-fixture', version: '1' });
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(client.getServerVersion().version, '0.3.0');
  assert.match(client.getInstructions(), /AGENTS\.md.*MarchingOn 项目：/);
  for (const tool of (await client.listTools()).tools) {
    assert.equal(tool.inputSchema.properties.project.type, 'string', tool.name);
  }
  return async (name, args, expectedError) => {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(result.isError), Boolean(expectedError), JSON.stringify(result.content));
    if (expectedError) assert.equal(result.structuredContent.code, expectedError, JSON.stringify(result.content));
    return result.structuredContent;
  };
}

test('同一 stdio 连接按两个仓库声明并发传参，任务、同名流程、工作记录及进度请求始终使用所属项目', async t => {
  const f = await startMono();
  t.after(() => f.close());
  const flow = { ...analysis, id: 'develop', title: '示例应用开发', keywords: ['开发'] };
  assert.equal((await f.publish({ base: 0, manual, workflows: [flow] })).status, 201);
  const call = await connect(t, stdio(f.port));
  const data = { ...draft, requestId: randomUUID() };
  const { task: original } = await call('create_task_draft', data);
  assert.equal(original.url, `${f.origin}/#task=${original.id}`);
  const created = await f.post(`/api/projects?project=${f.project}`, { name: 'platform-admin', requestId: randomUUID() });
  assert.equal(created.status, 201, JSON.stringify(created));
  const child = created.project.id;
  const [a, b] = await Promise.all(['示例应用', 'platform-admin'].map(project => call('create_task_draft', { project, ...data })));
  assert.equal(a.task.id, original.id);
  assert.notEqual(a.task.id, b.task.id);
  assert.equal(b.task.projectId, child);
  assert.equal(b.task.url, `${f.origin}/?project=${child}#task=${b.task.id}`);
  for (const [name, args] of [['list_tasks', {}], ['list_my_work', {}], ['project_options', {}],
    ['resume_work', { query: draft.title }], ['create_task_draft', data]]) {
    await call(name, args, 'project_required');
  }
  await call('list_my_work', { project: '不存在的项目' }, 'project_not_found');
  await call('get_task', { project: f.project, taskId: b.task.id }, 'task_not_found');
  await call('update_task', { project: child, taskId: original.id, version: original.version, title: '错误改动' }, 'task_not_found');
  const contexts = await Promise.all(['示例应用', 'platform-admin'].map(project => call('get_context', { project, goal: draft.goal })));
  assert.deepEqual(contexts.map(value => value.project), [f.project, child]);
  assert.deepEqual(contexts.map(value => value.workflow.id), ['develop', 'develop']);
  assert.notEqual(contexts[0].workflow.title, contexts[1].workflow.title);
  assert.deepEqual(contexts.map(value => value.relatedTasks.map(task => task.id)), [[a.task.id], [b.task.id]]);

  await Promise.all([a, b].map(async ({ task }, index) => {
    const ref = { project: task.projectId, taskId: task.id };
    const record = { ...ref, kind: 'progress', text: '进展-' + index,
      scopeVersion: task.scopeVersion, basis: contexts[index].basis, requestId: 'same-record-request' };
    const saved = await call('record_progress', record);
    assert.equal((await call('record_progress', record)).reused, true);
    const resumed = await call('resume_work', { project: ref.project, query: draft.title });
    assert.equal(resumed.latest.id, saved.recordId);
    assert.equal(resumed.latest.text, record.text);
    assert.equal(resumed.changes.status, 'current');
    assert.equal((await call('resume_work', { taskId: task.id })).task.url, task.url);
    const before = await call('get_task_progress', ref);
    if (index) {
      assert.deepEqual(before.readErrors, []);
      assert.deepEqual(before.stages.map(stage => stage.id), ['goal', 'context', 'work']);
    }
    await call('wait_task_progress', { ...ref, project: index ? f.project : child, since: before.observation, timeoutMs: 1000 }, 'task_not_found');
    const { task: updated } = await call('update_task', { ...ref, version: before.task.version, owner: `负责人-${index}` });
    const after = await call('wait_task_progress', { ...ref, since: before.observation, timeoutMs: 2000 });
    assert.equal(after.status, 'changed');
    assert.equal(after.progress.task.owner, updated.owner);
    assert.equal(after.progress.task.url, task.url);
    assert.deepEqual((await call('list_my_work', { project: ref.project })).items.map(item => item.id), [task.id]);
  }));
  await call('create_task_draft', { project: child, ...draft, requestId: randomUUID() });
  assert.equal((await call('resume_work', { project: child, query: draft.title })).status, 'ambiguous');
  assert.equal((await call('resume_work', { project: '示例应用', query: draft.title })).task.id, original.id);
  const read = await connect(t, stdio(f.port, '--mono'));
  const ref = { id: 'develop', version: 1 };
  assert.equal((await read('get_workflow', { project: '示例应用', ...ref })).title, flow.title);
  assert.equal((await read('get_workflow', { project: child, ...ref })).title, contexts[1].workflow.title);
});

test('知识分支按仓库和 Git 分支精确匹配，歧义不回退，分支版本不能当作正式依据', async t => {
  const f = await startMono();
  t.after(() => f.close());
  assert.equal((await f.publish({ base: 0, manual, workflows: [analysis] })).status, 201);
  const call = await connect(t, stdio(f.port));
  const read = await connect(t, stdio(f.port, '--mono'));
  const project = '示例应用';
  const git = { repository: 'orders-web', branch: 'feature/filter' };
  const context = { project, goal: '分析渠道筛选' };
  const { mainRevision } = await call('list_knowledge_branches', { project });
  assert.equal(mainRevision, 1);
  const create = { project, mainRevision, name: '筛选', links: [git, { ...git, repository: 'channel-api' }] };
  const { branch } = await call('create_knowledge_branch', create);
  const second = (await call('create_knowledge_branch', { ...create, name: '另一方案' })).branch;
  assert.equal((await call('get_context', { ...context, git })).status, 'ambiguous');
  assert.equal((await call('get_context', { ...context, git: { ...git, repository: 'elsewhere' } })).status, 'no_match');
  await call('discard_knowledge_branch', { project, id: second.id, version: second.version });
  const ref = { project, id: branch.id };
  const value = { id: 'order', summary: '新规则', scope: '筛选', content: '按渠道筛选' };
  const saved = await call('save_branch_item', { ...ref, version: branch.version, existing: true, item: { kind: 'entry', value } });
  const updated = await call('save_branch_item', { ...ref, version: saved.branch.version, existing: true,
    item: { kind: 'workflow', value: { ...analysis, title: '新版分析',
      steps: Array.from({ length: 100 }, (_, i) => ({ ...analysis.steps[0], id: 'inspect-' + i })) } } });
  const version = updated.branch.version;
  const selected = await call('get_context', { ...context, git });
  assert.equal(selected.knowledgeBranchId, branch.id);
  assert.equal(selected.branchVersion, version);
  assert.equal(selected.workflow.title, '新版分析');
  assert.equal(selected.workflow.steps.length, 100);
  assert.equal(selected.basis, undefined);
  assert.equal(selected.references[0].summary, value.summary);
  assert.equal((await read('get_mono_entry', { project, id: 'order', version, branch: branch.id })).content, value.content);
  await read('get_mono_entry', { project, id: 'order', version: 1, branch: branch.id }, 'branch_changed');
  assert.equal((await call('get_context', context)).workflow.title, analysis.title);
  assert.equal((await call('get_knowledge_branch', ref)).changes.length, 2);
  const merged = await call('merge_knowledge_branch', { ...ref, version, mainRevision, confirmed: true,
    evidence: 'orders-web !123，channel-api !456 已合并', resolutions: [] });
  assert.equal(merged.branch.mergedRevision, 2);
  assert.equal((await call('get_context', context)).workflow.title, '新版分析');
  assert.equal((await call('list_knowledge_branches', { project, git })).status, 'no_match');
});

test('托管连接复用一个 Token，关联原快照但不继承运行配置，其他身份不能借用项目或旧任务 ID', async t => {
  const f = await start(t, { enableProjectImports: true });
  async function post(path, input, who = {}) {
    const response = await fetch(f.url(path), { method: 'POST', headers: {
      ...headersFor(f.signed(path, { htm: 'POST', ...who })), Origin: hostedOrigin,
      'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench',
    }, body: JSON.stringify(input) });
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result.error));
    return result;
  }
  async function hosted(who) {
    const { token } = await post('/api/mcp-tokens', { name: '多项目验证', days: '1' }, who);
    return connect(t, new StreamableHTTPClientTransport(new URL(f.url('/api/mcp')), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
  }
  const owner = await hosted();
  const other = await hosted({ sub: 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72' });
  const content = '隔离样本：访问权限与接入说明。';
  const { project: snapshot } = await post('/api/project-imports', { name: 'platform-admin', requestId: randomUUID(),
    source: '测试快照', shared: true, files: [{ path: 'PROJECT.md', content }] });
  const { project } = await post(`/api/projects?project=${f.projectId}`, { name: '示例后台', requestId: randomUUID(),
    importId: snapshot.id, importDigest: snapshot.digest });
  const [context, options] = await Promise.all([
    owner('get_context', { project: project.name, goal: draft.goal }), owner('project_options', { project: project.id }),
  ]);
  assert.equal(context.project, project.id);
  const { branch } = await owner('create_knowledge_branch', { project: project.name, name: '接入补充', links: [], mainRevision: 1 });
  const ref = { project: project.id, id: branch.id };
  assert.equal((await owner('get_knowledge_branch', ref)).branch.id, branch.id);
  await other('get_knowledge_branch', ref, 'project_forbidden');
  await owner('get_knowledge_branch', { ...ref, project: f.projectId }, 'branch_not_found');
  assert.deepEqual(options.contextTargets.map(target => target.id), [snapshot.id]);
  assert.deepEqual(options.setups, []);
  assert.deepEqual(options.engineeringTargets, []);
  const entry = { project: project.id, id: context.references[0].id, version: context.manualVersion };
  assert.equal((await owner('get_mono_entry', entry)).content, content);
  const record = { ...draft, project: project.name, basis: context.basis, kind: 'progress', text: '私有进展', requestId: randomUUID() };
  const { task } = await owner('record_progress', record);
  assert.equal(task.projectId, project.id);
  assert.equal((await owner('list_tasks', { project: f.projectId })).total, 0);
  assert.equal((await owner('list_tasks', { project: project.id })).tasks[0].id, task.id);
  await owner('list_tasks', { project: snapshot.id }, 'project_not_found');
  await owner('record_progress', { project: f.projectId, taskId: task.id, scopeVersion: 1,
    requestId: randomUUID(), kind: 'progress', text: '错误写入' }, 'task_not_found');
  await other('list_my_work', {}, 'project_required');
  await other('get_mono_entry', entry, 'project_forbidden');
  await other('record_progress', record, 'project_forbidden');
  await other('resume_work', { taskId: task.id }, 'task_not_found');
  assert.equal((await owner('resume_work', { taskId: task.id })).history.length, 1);
  await post(`/api/project-imports/${snapshot.id}/disable?project=${f.projectId}`, {});
  assert.equal((await owner('get_mono_entry', entry)).content, undefined);
});
