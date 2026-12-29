import { rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { startMono, manual, analysis } from './mono-fixture.mjs';

async function connect(t, port) {
  const client = new Client({ name: 'mono-reader', version: '1' });
  t.after(() => client.close());
  const entry = fileURLToPath(new URL('../scripts/harness-mcp.mjs', import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, '--port', String(port)] }));
  return async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  };
}

async function setup(t) {
  const f = await startMono();
  t.after(() => f.close());
  const result = await f.publish({ base: 0, manual, workflows: [analysis] });
  assert.equal(result.status, 201, JSON.stringify(result));
  return { ...f, read: await connect(t, f.port) };
}

test('无任务和执行器时，从目录定位流程再按需读取项目原文', async t => {
  const { read, project } = await setup(t);
  const found = await read('discover_workflows', { project: '示例应用', goal: '分析渠道筛选' });
  assert.equal(found.project, project);
  assert.equal(found.entries[0].id, 'order');
  assert.doesNotMatch(JSON.stringify(found), /channel-api/);
  const flow = await read('get_workflow', { project, id: 'impact', version: found.candidates[0].version });
  assert.deepEqual(flow.steps[0].decisions, ['是否包含停用渠道？']);
  const source = await read('get_mono_entry', { project, id: 'order', version: found.manualVersion });
  assert.match(source.content, /orders-web.*channel-api/);
  assert.equal((await read('list_tasks', {})).total, 0);
});

test('发布校验、两类目标和版本接续', async t => {
  const { read, port, project, publish } = await setup(t);
  const discover = goal => read('discover_workflows', { project, goal });
  const broken = structuredClone(analysis);
  broken.steps[0].branches = [{ when: '待核对', next: 'unknown' }];
  const failed = await publish({ base: 1, workflows: [broken] });
  assert.equal(failed.status, 400);
  assert.match(failed.error.message, /inspect.*unknown/);
  assert.equal((await discover('分析')).candidates[0].version, 1);
  const build = { ...analysis, id: 'build', title: '功能开发', appliesTo: '修改代码',
    keywords: ['实现', '渠道筛选'], completion: '提供变更、预览和验证结果' };
  const updated = { ...analysis, completion: '列出受影响的服务及对应负责人' };
  assert.equal((await publish({ base: 1, workflows: [updated, build] })).status, 201);
  assert.equal((await publish({ base: 1, workflows: [analysis] })).status, 409);
  assert.deepEqual((await discover('实现渠道筛选')).candidates.map(flow => flow.id), ['build']);
  assert.equal((await discover('看看渠道筛选')).status, 'ambiguous');
  assert.equal((await discover('调查登录故障')).status, 'no_match');
  const reader = await connect(t, port);
  const old = await reader('get_workflow', { project, id: 'impact', version: 1 });
  assert.equal(old.completion, '交付有依据的分析后结束');
  const current = await reader('get_workflow', { project, id: 'impact', version: 2 });
  assert.match(current.completion, /负责人/);
  const implementation = await reader('get_workflow', { project, id: 'build', version: 2 });
  assert.deepEqual(implementation.steps[0].entries, ['order']);
  assert.equal((await discover('分析')).manualVersion, 1);
  assert.equal((await publish({ base: 2, manual: [{ ...manual[0], id: 'other' }] })).status, 400);
});

test('来源改动、撤回、移除时不向旧版本泄露新正文', async t => {
  const { file, project, read, publish, post } = await setup(t);
  const entry = version => read('get_mono_entry', { project, id: 'order', version });
  await writeFile(file, '新规则：仅展示启用渠道');
  const changed = await entry(1);
  assert.equal(changed.status, 'conflict');
  assert.doesNotMatch(JSON.stringify(changed), /仅展示/);
  assert.equal((await publish({ base: 1, manual })).status, 201);
  assert.match((await entry(2)).content, /仅展示/);
  const captured = await post('/api/knowledge/channels/capture', { requestId: 'capture-01', version: 1 });
  const withdrawn = await post('/api/knowledge/channels/reviews', {
    requestId: 'withdraw-01', version: captured.source.version, observationId: captured.observation.id,
    decision: 'withdrawn', reviewer: '项目负责人', reason: '内容撤回',
  });
  assert.equal(withdrawn.status, 201);
  assert.equal((await entry(2)).status, 'denied');
  assert.doesNotMatch(JSON.stringify(await entry(2)), /仅展示/);
  assert.equal((await entry(1)).status, 'denied');
});

test('原文丢失时明确指出缺口', async t => {
  const { file, project, read } = await setup(t);
  await rm(file);
  const result = await read('get_mono_entry', { project, id: 'order', version: 1 });
  assert.equal(result.status, 'missing');
  assert.equal(result.content, undefined);
});

test('并行发布只接受同一基线的一次修改，申报冲突后暂停引用', async t => {
  const { read, project, publish, post } = await setup(t);
  const responses = await Promise.all(['渠道', '订单'].map(scope =>
    publish({ base: 1, manual: [{ ...manual[0], scope }] })));
  assert.deepEqual(responses.map(result => result.status).sort(), [201, 409]);
  const captured = await post('/api/knowledge/channels/capture', { requestId: 'capture-02', version: 1 });
  const conflict = await post('/api/knowledge/channels/proposals', {
    version: captured.source.version, requestId: 'conflict-02', observationId: captured.observation.id,
    kind: 'conflict', summary: '与渠道系统口径冲突',
  });
  assert.equal(conflict.status, 201);
  const gap = await read('get_mono_entry', { project, version: 2, id: 'order' });
  assert.equal(gap.status, 'conflict');
  assert.equal(gap.content, undefined);
});

test('只读验证流程不会触发外部检查或改动已有任务的运行、验收和发布记录', async t => {
  const { project, post, publish, origin, read, writes } = await setup(t);
  const { task } = await post('/api/tasks', { projectId: project, title: '已存在的验收任务' });
  const inspect = async () => {
    const response = await fetch(origin + '/api/tasks/' + task.id + '/export');
    assert.equal(response.status, 200);
    const { runs, release, acceptance, manualRelease, attempts } = await response.json();
    return { runs, release, acceptance, manualRelease, attempts };
  };
  const before = await inspect();
  const verify = { ...analysis, id: 'verify', steps: [{ id: 'check', instruction: '运行验证并申请发布',
    capabilities: ['verify', 'release'], outputs: ['验证报告'] }] };
  assert.equal((await publish({ base: 1, workflows: [verify] })).status, 201);
  writes.length = 0;
  const flow = await read('get_workflow', { project, id: 'verify', version: 2 });
  assert.deepEqual(flow.steps[0].capabilities, ['verify', 'release']);
  assert.deepEqual(writes, []);
  assert.deepEqual(await inspect(), before);
  assert.equal((await read('list_tasks', {})).total, 1);
});

test('宿主乙凭交接版本恢复旧手册，旧原文被替换后要求重新核对', async t => {
  const { project, port, file, read, publish } = await setup(t);
  const found = await read('discover_workflows', { project, goal: '分析' });
  const reference = { project, id: found.entries[0].id, version: found.manualVersion };
  assert.equal((await publish({ base: 1, manual: [{ ...manual[0], summary: '新版职责说明' }] })).status, 201);
  const resume = await connect(t, port);
  assert.equal((await resume('get_mono_entry', reference)).summary, '订单列表与渠道职责');
  await writeFile(file, '未确认的新口径');
  assert.equal((await resume('get_mono_entry', reference)).status, 'conflict');
});

test('先分析新增功能时，开头的工作目标优先于后文的多个关键词', async t => {
  const { project, publish, read } = await setup(t);
  const develop = { ...analysis, id: 'develop', title: '功能开发', keywords: ['增加', '功能'] };
  await publish({ base: 1, workflows: [analysis, develop] });
  const result = await read('discover_workflows', { project, goal: '请帮我分析 MarchingOn 增加流程模板功能需要做哪些改动' });
  assert.deepEqual(result.candidates.map(item => item.id), ['impact']);
});

test('仅 MCP 跨会话接续三项决定、并行进展、变更与纠正', async t => {
  const f = await setup(t);
  const project = '示例应用';
  const other = await connect(t, f.port);
  const goal = '先别开发，看看增加渠道筛选功能值不值得做';
  const context = await f.read('get_context', { project, goal });
  assert.equal(context.workflow.id, 'impact');
  assert.equal(context.references[0].status, 'available');
  assert.equal((await other('list_my_work', {})).total, 0);
  const first = { project, title: '渠道筛选', goal, kind: 'decision', topic: '历史订单', text: '保留停用渠道',
    reason: '业务负责人确认', requestId: 'choice-01', basis: context.basis };
  const saved = await f.read('record_progress', first);
  const replay = await other('record_progress', first);
  assert.equal(replay.recordId, saved.recordId);
  assert.equal(replay.reused, true);
  const again = await other('record_progress', { ...first, topic: '列表', text: '支持多选', requestId: 'choice-02' });
  assert.equal(again.task.id, saved.task.id);
  const ref = { project, taskId: saved.task.id, scopeVersion: saved.task.scopeVersion };
  await Promise.all([
    f.read('record_progress', { ...ref, kind: 'decision', topic: '导出', text: '按筛选范围导出', reason: '需求确认', requestId: 'choice-03' }),
    other('record_progress', { ...ref, kind: 'artifact', text: '交互稿', reference: 'design-v2', requestId: 'artifact-01' }),
  ]);
  await other('record_progress', { ...ref, kind: 'next_step', attention: 'acceptance', text: '验收交互稿', requestId: 'next-step-01' });
  const work = await f.read('list_my_work', {});
  assert.equal(work.total, 1);
  assert.equal(work.items[0].group, '待验收');
  const resumed = await other('resume_work', { query: '继续昨天那个渠道筛选' });
  assert.equal(resumed.task.id, saved.task.id);
  assert.equal(resumed.task.scopeVersion, 1);
  assert.deepEqual(resumed.decisions.map(item => item.text), ['保留停用渠道', '支持多选', '按筛选范围导出']);
  assert.equal(resumed.artifacts[0].reference, 'design-v2');
  assert.equal(resumed.next[0].text, '验收交互稿');
  assert.equal(resumed.changes.status, 'current');
  const duplicate = await f.read('record_progress', { ...ref, kind: 'decision', topic: '列表', text: '仅单选',
    reason: '新反馈', requestId: 'choice-04' });
  assert.deepEqual(duplicate.conflicts, ['列表']);
  const conflict = await other('resume_work', { query: '继续昨天的工作' });
  assert.equal(conflict.task.id, saved.task.id);
  assert.equal(conflict.decisions.some(item => item.topic === '列表'), false);
  assert.notEqual(conflict.latest?.text, '仅单选');
  const engineering = await other('get_task_progress', { taskId: ref.taskId });
  assert.equal(engineering.task.workOnly, true);
  assert.equal(engineering.stages.length, 0);
  assert.equal(engineering.work.group, '待决定');
  assert.equal(engineering.work.next[0].text, '验收交互稿');
  const fix = { ...ref, kind: 'correction', replaces: duplicate.recordId, text: '支持多选', reason: '明确沿用原决定', requestId: 'correction-01' };
  await other('record_progress', fix);
  assert.equal((await f.post('/api/work/records', { ...fix, text: '另一回答' })).status, 409);
  assert.equal((await f.post('/api/work/records', { ...fix, requestId: 'correction-02' })).status, 409);
  await f.publish({ base: 1, workflows: [{ ...analysis, instructions: '先查历史决定', outputFormat: '按系统列表', notes: '注明依据' }] });
  const next = await f.read('get_context', { project, goal });
  assert.equal(next.workflow.instructions, '先查历史决定');
  assert.equal(next.basis.workflowVersion, 2);
  await writeFile(f.file, '新版内容');
  const changed = await other('resume_work', { taskId: ref.taskId });
  assert.equal(changed.basis.workflowVersion, 1);
  assert.equal(changed.changes.currentWorkflowVersion, 2);
  assert.equal(changed.changes.gaps[0].status, 'conflict');
  assert.deepEqual(changed.conflicts, []);
  assert.equal(changed.history.length, 7);
  await f.publish({ base: 2, manual: [{ ...manual[0], content: '新版手册', sourceId: undefined }] });
  const mismatch = await f.post('/api/work/records', { ...first, requestId: 'mismatch-01',
    basis: { ...context.basis, manualVersion: 3 } });
  assert.equal(mismatch.status, 409);
  assert.equal((await other('resume_work', { taskId: ref.taskId })).history.length, 7);
  assert.doesNotMatch(JSON.stringify(changed), /新版内容/);
});

test('外部记录保留归档和旧范围边界，两个相似目标要求选择', async t => {
  const { read, post, project } = await setup(t);
  const input = { project, goal: '渠道列表方案', title: '渠道列表', kind: 'progress', text: '已完成讨论', requestId: 'record-01' };
  const { task } = await read('record_progress', input);
  await read('record_progress', { ...input, goal: '渠道导出方案', title: '渠道导出', requestId: 'record-02' });
  assert.equal((await read('resume_work', { query: '渠道' })).status, 'ambiguous');
  assert.equal((await read('resume_work', { query: '继续昨天的工作' })).total, 2);
  assert.equal((await read('resume_work', { query: '调整列表布局' })).status, 'no_match');
  const update = await read('update_task', { taskId: task.id, version: task.version, goal: '调整需求范围' });
  const ref = { project, taskId: task.id, scopeVersion: 1, kind: 'progress', text: '旧结论', requestId: 'record-03' };
  assert.equal((await post('/api/work/records', ref)).status, 409);
  const resumed = await read('resume_work', { taskId: task.id });
  assert.equal(resumed.latest, undefined);
  assert.equal(resumed.history[0].text, '已完成讨论');
  await read('update_task', { taskId: task.id, version: update.task.version, status: 'archived' });
  assert.equal((await post('/api/work/records', { ...ref, scopeVersion: 2 })).status, 409);
});

test('接续按完整标题排除弱匹配，多个同名任务仍需确认', async t => {
  const { read, project } = await setup(t);
  const input = { project, title: 'MarchingOn 自用评估', kind: 'progress', text: '记录现场' };
  const { task } = await read('record_progress', { ...input, goal: '分析当前项目', requestId: 'exact-title-1' });
  await read('record_progress', { ...input, title: '旧版试用', goal: '参考 MarchingOn 自用评估', requestId: 'exact-title-2' });
  const query = '继续上次的 marchingon  自用评估';
  assert.equal((await read('resume_work', { query })).task?.id, task.id);
  await read('record_progress', { ...input, goal: '另一次独立评估', requestId: 'exact-title-3' });
  const result = await read('resume_work', { query });
  assert.equal(result.status, 'ambiguous');
  assert.equal(result.total, 2);
  assert.equal((await read('resume_work', { taskId: task.id })).task.id, task.id);
});

test('处理阻塞后保留原依据，手册适用范围改变需要复核', async t => {
  const { read, publish, project } = await setup(t);
  const goal = '分析订单变更';
  const { basis } = await read('get_context', { project, goal });
  const { task, recordId } = await read('record_progress', { project, title: '核对订单', goal, basis,
    kind: 'blocker', text: '等待订单负责人', requestId: 'blocked-01' });
  await read('record_progress', { project, taskId: task.id, scopeVersion: task.scopeVersion, kind: 'correction',
    replaces: recordId, text: '已收到确认', reason: '负责人回复', resolved: true, requestId: 'unblocked-01' });
  await publish({ base: 1, manual: [{ ...manual[0], scope: '仅历史订单' }] });
  const result = await read('resume_work', { taskId: task.id });
  assert.equal(result.blockers.length, 0);
  assert.equal(result.basis.manualVersion, 1);
  assert.equal(result.changes.status, 'review');
  assert.deepEqual(result.changes.changedEntries, ['order']);
});

test('工作台已关闭时，记录工具明确返回未同步和原标识', async t => {
  const f = await startMono();
  const port = f.port;
  await f.close();
  const client = new Client({ name: 'offline', version: '1' });
  t.after(() => client.close());
  const entry = fileURLToPath(new URL('../scripts/harness-mcp.mjs', import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, '--port', String(port)] }));
  const response = await client.callTool({ name: 'record_progress', arguments: {
    project: f.project, title: '渠道筛选', goal: '核对渠道', kind: 'progress', text: '已核对', requestId: 'offline-01',
  } });
  assert.equal(response.isError, true);
  assert.equal(response.structuredContent.requestId, 'offline-01');
  assert.match(response.structuredContent.message, /未同步/);
});

test('只读客户端仅提供手册和流程工具', async t => {
  const f = await setup(t);
  const client = new Client({ name: 'mono-only', version: '1' });
  t.after(() => client.close());
  const entry = fileURLToPath(new URL('../scripts/harness-mcp.mjs', import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, '--mono', '--port', String(f.port)] }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['discover_workflows', 'get_mono_entry', 'get_workflow']);
  assert.equal((await client.callTool({ name: 'get_mono_entry', arguments: { project: f.project, id: 'order', version: 1 } })).structuredContent.status, 'available');
});
