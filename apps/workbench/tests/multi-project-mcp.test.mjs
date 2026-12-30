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

test('完成个人 Issue 后仍能补充记录，重新推进时保留原范围和记录', async t => {
  const fixture = await startMono();
  t.after(() => fixture.close());
  const call = await connect(t, stdio(fixture.port));
  const { task } = await call('create_task_draft', { ...draft, project: fixture.project, requestId: randomUUID() });
  const ref = { project: fixture.project, taskId: task.id };
  await call('update_task', { ...ref, version: task.version, status: 'completed' });
  const { tasks } = await call('list_tasks', { project: fixture.project, status: 'completed' });
  assert.deepEqual(tasks.map(item => item.id), [task.id]);
  await call('record_progress', { ...ref, requestId: randomUUID(), scopeVersion: task.scopeVersion,
    kind: 'progress', text: '补充复测结果' });
  const completed = await call('get_task_progress', ref);
  assert.equal(completed.work.group, '已完成');
  await call('update_task', { ...ref, version: completed.task.version, status: 'active' });
  const reopened = await call('get_task_progress', ref);
  assert.equal(reopened.work.group, '进行中');
  assert.equal(reopened.work.latest.text, '补充复测结果');
});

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
    assert.equal(resumed.changes.status, index ? 'review' : 'current');
    if (index) assert.equal(resumed.changes.gaps[0].status, 'unmaintained');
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

test('按工作区编号接续发布任务，识别标题版本差异，分开记录阻塞与待决定事项', async t => {
  const f = await startMono();
  t.after(() => f.close());
  const call = await connect(t, stdio(f.port));
  const project = f.project;
  const team = (await f.post('/api/teams', { action: 'create', name: '发布组', requestId: randomUUID() })).teams[0];
  const attached = await f.post('/api/teams', { action: 'attachProject', projectId: project,
    teamId: team.id, version: team.version, requestId: randomUUID() });
  assert.equal(attached.status, 200);
  await f.publish({ base: 0, manual, workflows: [analysis] });
  const context = await call('get_context', { project, goal: '分析发布影响' });
  const create = title => call('record_progress', { project, title, goal: title, kind: 'goal', text: '核对发布范围',
    requestId: randomUUID(), basis: context.basis });
  const { task } = await create('发布 MCP 1.4.1');
  await create('发布 MCP 1.4.2');
  const ref = { project, taskId: task.id, scopeVersion: task.scopeVersion, basis: context.basis };
  await call('record_progress', { ...ref, requestId: randomUUID(), kind: 'artifact', text: '安装包已通过检查', reference: 'mcp-1.4.3 ac171d2' });
  const blocker = { ...ref, requestId: randomUUID(), kind: 'blocker', text: '缺少生产备份' };
  const writes = f.writes.length;
  const error = await call('record_progress', { ...blocker, attention: 'decision' }, 'invalid_input');
  assert.equal(error.field, 'attention');
  assert.match(error.message, /next_step/);
  assert.equal(f.writes.length, writes);
  const saved = await call('record_progress', blocker);
  const lookup = { project, taskId: task.id };
  const { work } = await call('get_task', lookup);
  assert.equal(work.group, '阻塞');
  assert.equal(work.blockers[0].id, saved.recordId);
  assert.equal((await call('get_task_progress', lookup)).nextStep.action, blocker.text);
  const conflictDate = '2001-01-01 ' + task.taskCode;
  assert.match((await call('resume_work', { project, query: conflictDate })).guidance, /日期/);
  assert.equal((await call('get_context', { project, goal: conflictDate })).suggestedRead, undefined);
  const suggested = await call('get_context', { project, goal: `继续 ${task.taskCode} 的发布 MCP` });
  assert.equal(suggested.relatedCount, 1);
  const resumed = await call(suggested.suggestedRead.tool, suggested.suggestedRead.arguments);
  assert.equal((await call('resume_work', { project, query: `继续 ${task.taskCode.toLowerCase()} 的发布 MCP` })).task.id, task.id);
  assert.equal(resumed.task.id, task.id);
  assert.deepEqual(resumed.recordScope, ref);
  assert.equal(resumed.titleWarning.artifactVersion, '1.4.3');
  assert.equal(resumed.titleWarning.update.version, saved.task.version);
  assert.equal((await call('resume_work', { project, query: 'WS-999 发布 MCP' })).status, 'no_match');
  assert.equal((await call('resume_work', { project, query: '发布 MCP' })).status, 'ambiguous');
  const partial = `继续 ${task.taskCode} 和 WS-999`;
  const unresolved = await call('resume_work', { project, query: partial });
  assert.equal(unresolved.status, 'ambiguous');
  assert.deepEqual(unresolved.missingCodes, ['ws-999']);
  assert.equal(unresolved.candidates[0].id, task.id);
  assert.equal((await call('get_context', { project, goal: partial })).suggestedRead, undefined);
  const http = (await create('修复 HTTP-500 错误')).task;
  assert.equal((await call('resume_work', { project, query: http.title })).task.id, http.id);
  const collision = (await create(`处理 ${task.taskCode} 的错误`)).task;
  const choices = await call('resume_work', { project, query: collision.title });
  assert.equal(choices.status, 'ambiguous');
  assert.deepEqual(choices.candidates.map(item => item.id).sort(), [task.id, collision.id].sort());
  const pending = await call('record_progress', { ...resumed.recordScope, requestId: randomUUID(),
    kind: 'next_step', attention: 'decision', text: '确认观察时长' });
  const progress = await call('get_task_progress', lookup);
  assert.equal(progress.work.group, '待决定');
  assert.equal(progress.nextStep.id, pending.recordId);
  assert.equal(progress.work.blockers[0].id, saved.recordId);
  await call('record_progress', { ...ref, kind: 'correction', requestId: randomUUID(), replaces: pending.recordId,
    reason: '观察时长已确认', text: '已核对观察时长', resolved: true });
  assert.equal((await call('get_task_progress', lookup)).nextStep.id, saved.recordId);
  await call('record_progress', { ...ref, requestId: randomUUID(), kind: 'artifact', text: '比对 1.4.2 和 1.4.3', reference: 'mcp-1.4.3 ac171d2' });
  assert.equal((await call('resume_work', lookup)).titleWarning, undefined);
  const comparison = (await create('比对 1.4.1 与 1.4.2')).task;
  await call('record_progress', { ...ref, taskId: comparison.id, requestId: randomUUID(), kind: 'artifact',
    text: '补充对照结果', reference: 'mcp-1.4.3 ac171d2' });
  assert.equal((await call('resume_work', { project, taskId: comparison.id })).titleWarning, undefined);
});

test('按实际工作节点建议 Issue 状态，待验收时拒绝提前完成，回读与重放不改状态', async t => {
  const f = await startMono();
  t.after(() => f.close());
  const call = await connect(t, stdio(f.port));
  const project = f.project;
  const first = await call('record_progress', { project, ...draft, kind: 'goal', text: '先记录想法', requestId: randomUUID() });
  const ref = { project, taskId: first.task.id };
  const record = (kind, text, fields = {}) => call('record_progress', { ...ref, scopeVersion: first.task.scopeVersion,
    requestId: randomUUID(), kind, text, ...fields });
  assert.equal(first.task.status, 'draft');
  assert.equal(first.statusAdvice.update, undefined);
  const start = { ...ref, scopeVersion: first.task.scopeVersion, requestId: randomUUID(), kind: 'progress', text: '已开始编写接入说明' };
  const started = await call('record_progress', start);
  assert.deepEqual(started.statusAdvice.update, { ...ref, version: started.task.version, status: 'active' });
  const { task: active } = await call('update_task', started.statusAdvice.update);
  assert.equal(active.status, 'active');
  const replay = await call('record_progress', start);
  assert.equal(replay.reused, true);
  assert.equal(replay.statusAdvice, undefined);
  const blocked = await record('blocker', '缺少测试账号，无法继续');
  assert.equal(blocked.statusAdvice.update.status, 'blocked');
  await call('update_task', { ...ref, version: blocked.task.version, status: 'completed' }, 'completion_pending');
  await call('update_task', blocked.statusAdvice.update);
  const resolved = await record('correction', '账号可用，恢复测试', { replaces: blocked.recordId, reason: '已登录', resolved: true });
  assert.equal(resolved.statusAdvice.update?.status, 'active', resolved.statusAdvice.reason);
  await call('update_task', resolved.statusAdvice.update);
  const saved = await record('artifact', '说明已提交，测试通过', { reference: 'docs/guide.md @ 1a2b3c4' });
  assert.equal(saved.task.status, 'active');
  assert.equal(saved.statusAdvice.update, undefined);
  const waiting = await record('next_step', '请负责人核对接入说明', { attention: 'acceptance' });
  const writes = f.writes.length;
  const resumed = await call('resume_work', ref);
  assert.equal(resumed.group, '待验收');
  assert.equal(resumed.statusAdvice.update, undefined);
  assert.equal((await call('get_task', ref)).work.statusAdvice.reason, resumed.statusAdvice.reason);
  assert.equal((await call('get_task_progress', ref)).work.group, '待验收');
  await call('update_task', { ...ref, version: waiting.task.version, status: 'completed' }, 'completion_pending');
  assert.equal(f.writes.length, writes);
  const accepted = await record('correction', '负责人确认通过', { replaces: waiting.recordId, reason: '已收到验收结论', resolved: true, acceptanceResult: 'passed' });
  const done = await call('update_task', { ...ref, version: accepted.task.version, status: 'completed' });
  assert.equal(done.task.status, 'completed');
  assert.equal((await record('progress', '补充复测记录')).statusAdvice.update, undefined);
  const after = await call('resume_work', ref);
  assert.equal(after.task.status, 'completed');
  assert.equal(after.statusAdvice.update, undefined);
  await call('update_task', { ...ref, version: after.task.version, status: 'archived' });
  assert.equal((await call('resume_work', ref)).statusAdvice.update, undefined);
});


test('工程 Issue 有未通过的验收清单时，MCP 不写入完成状态', async t => {
  const f = await startMono();
  t.after(() => f.close());
  const call = await connect(t, stdio(f.port));
  const project = f.project;
  const { task } = await call('create_task_draft', { project, ...draft, acceptance: '负责人确认接入成功', requestId: randomUUID() });
  const saved = await f.post(`/api/tasks/${task.id}/acceptance/checklists`, {
    version: task.version, requestId: randomUUID(), confirmedBy: '负责人', items: [task.acceptance],
  });
  assert.equal(saved.status, 201);
  const writes = f.writes.length;
  const ref = { project, taskId: task.id };
  await call('update_task', { ...ref, version: saved.task.version, status: 'completed' }, 'completion_pending');
  assert.equal(f.writes.length, writes);
  assert.equal((await call('get_task', ref)).task.status, 'draft');
});

test('个人 Issue 修改验收范围后，旧记录不能作为新范围的完成依据', async t => {
  const f = await startMono();
  t.after(() => f.close());
  const call = await connect(t, stdio(f.port));
  const project = f.project;
  const { task } = await call('record_progress', { project, ...draft, kind: 'artifact', text: '已完成初稿',
    reference: 'guide.md @ 1a2b3c4', requestId: randomUUID() });
  const ref = { project, taskId: task.id };
  const acceptance = '负责人核对新版说明';
  await call('update_task', { ...ref, version: task.version, acceptance, status: 'completed' }, 'completion_pending');
  const changed = await call('update_task', { ...ref, version: task.version, acceptance });
  const writes = f.writes.length;
  await call('update_task', { ...ref, version: changed.task.version, status: 'completed' }, 'completion_pending');
  assert.equal(f.writes.length, writes);
  assert.equal((await call('resume_work', ref)).task.status, 'draft');
  const scope = { ...ref, scopeVersion: changed.task.scopeVersion };
  const started = await call('record_progress', { ...scope, requestId: randomUUID(), kind: 'progress', text: '开始核对新版说明' });
  assert.equal(started.statusAdvice.update?.status, 'active', started.statusAdvice.reason);
  const waiting = await call('record_progress', { ...scope, requestId: randomUUID(), kind: 'next_step',
    text: acceptance, attention: 'acceptance' });
  const closed = await call('record_progress', { ...scope, requestId: randomUUID(), kind: 'correction',
    replaces: waiting.recordId, resolved: true, reason: '取消本次安排', text: '验收改期' });
  await call('update_task', { ...ref, version: closed.task.version, status: 'completed' }, 'completion_pending');
  const scheduled = await call('record_progress', { ...scope, requestId: randomUUID(), kind: 'next_step',
    text: acceptance, attention: 'acceptance', recheckOf: closed.recordId });
  const failed = await call('record_progress', { ...scope, requestId: randomUUID(), kind: 'correction',
    replaces: scheduled.recordId, resolved: true, reason: '缺少权限配置', text: '验收未通过', acceptanceResult: 'failed' });
  await call('update_task', { ...ref, version: failed.task.version, status: 'completed' }, 'completion_pending');
  assert.match(failed.statusAdvice.reason, /验收未通过/);
  assert.equal(failed.statusAdvice.update, undefined);
  const independent = await call('record_progress', { ...scope, requestId: randomUUID(), kind: 'next_step',
    text: '核对文档链接', attention: 'acceptance' });
  const links = await call('record_progress', { ...scope, requestId: randomUUID(), kind: 'correction',
    replaces: independent.recordId, resolved: true, reason: '负责人确认链接有效', text: '链接验收通过', acceptanceResult: 'passed' });
  await call('update_task', { ...ref, version: links.task.version, status: 'completed' }, 'completion_pending');
  const retry = await call('record_progress', { ...scope, requestId: randomUUID(), kind: 'next_step',
    text: '再次核对新版说明', attention: 'acceptance', recheckOf: failed.recordId });
  const confirmed = await call('record_progress', { ...scope, requestId: randomUUID(), kind: 'correction',
    replaces: retry.recordId, resolved: true, acceptanceResult: 'passed', reason: '负责人已核对新版说明', text: '新版说明验收通过' });
  assert.equal((await call('update_task', { ...ref, version: confirmed.task.version, status: 'completed' })).task.status, 'completed');
});

test('人工完成保留两项独立验收，失败复验、版本冲突和重放不掩盖原状态', async t => {
  const f = await startMono();
  t.after(() => f.close());
  const call = await connect(t, stdio(f.port));
  const project = f.project;
  const first = await call('record_progress', { project, ...draft, kind: 'next_step', attention: 'acceptance',
    text: '核对停用渠道', requestId: randomUUID() });
  const ref = { project, taskId: first.task.id };
  const record = input => call('record_progress', { ...ref, scopeVersion: 1, requestId: randomUUID(), ...input });
  const second = await record({ kind: 'next_step', attention: 'acceptance', text: '核对导出' });
  const attempt = await call('update_task', { ...ref, version: second.task.version, status: 'completed' }, 'completion_pending');
  assert.match(attempt.message, /核对停用渠道.*核对导出/s);
  const patch = () => fetch(f.origin + '/api/tasks/' + ref.taskId, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
    body: JSON.stringify({ version: second.task.version, status: 'completed' }) });
  assert.equal((await patch()).status, 200);
  assert.equal((await patch()).status, 409);
  const read = () => call('resume_work', ref);
  const list = async () => (await call('list_my_work', { project })).items[0];
  assert.equal((await read()).task.status, 'completed');
  assert.equal((await list()).group, '待验收');
  const pass = { kind: 'correction', text: '导出符合要求', reason: '负责人确认', replaces: second.recordId,
    resolved: true, acceptanceResult: 'passed', requestId: randomUUID() };
  const saved = await record(pass);
  assert.equal((await record(pass)).recordId, saved.recordId);
  assert.equal((await read()).history.length, 3);
  assert.deepEqual((await list()).unresolved.map(item => item.text), ['核对停用渠道']);
  const failed = await record({ ...pass, replaces: first.recordId, requestId: randomUUID(),
    text: '停用渠道未隐藏', acceptanceResult: 'failed' });
  assert.equal((await read()).group, '待验收');
  assert.match((await read()).statusAdvice.reason, /验收未通过/);
  assert.equal((await list()).unresolved[0].id, failed.recordId);
  assert.equal((await call('get_task_progress', ref)).nextStep.id, failed.recordId);
  const retry = await record({ kind: 'next_step', text: '复核停用渠道', attention: 'acceptance', recheckOf: failed.recordId });
  const unknown = await record({ kind: 'correction', text: '负责人尚未回复', reason: '延期', replaces: retry.recordId, resolved: true });
  assert.match((await read()).statusAdvice.reason, /未确认/);
  const last = await record({ kind: 'next_step', text: '再次核对', attention: 'acceptance', recheckOf: unknown.recordId });
  await record({ ...pass, text: '渠道符合要求', requestId: randomUUID(), replaces: last.recordId });
  assert.deepEqual((await read()).unresolved, []);
  assert.equal((await list()).group, '已完成');
});
