import { writeFile } from 'node:fs/promises';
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

test('先分析新增功能时，开头的工作目标优先于后文的多个关键词', async t => {
  const { project, publish, read } = await setup(t);
  const develop = { ...analysis, id: 'develop', title: '功能开发', keywords: ['增加', '功能'] };
  await publish({ base: 1, workflows: [analysis, develop] });
  const result = await read('discover_workflows', { project, goal: '请帮我分析 MarchingOn 增加流程模板功能需要做哪些改动' });
  assert.deepEqual(result.candidates.map(item => item.id), ['impact']);
});

test('仅 MCP 跨会话接续三项决定、并行进展、变更与纠正', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-29T04:00:00Z') });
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
  t.mock.timers.setTime(Date.parse('2026-12-30T04:00:00Z'));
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
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-29T04:00:00Z') });
  const { read, post, project } = await setup(t);
  const input = { project, goal: '渠道列表方案', title: '渠道列表', kind: 'progress', text: '已完成讨论', requestId: 'record-01' };
  const { task } = await read('record_progress', input);
  await read('record_progress', { ...input, goal: '渠道导出方案', title: '渠道导出', requestId: 'record-02' });
  assert.equal((await read('resume_work', { query: '渠道' })).status, 'ambiguous');
  t.mock.timers.setTime(Date.parse('2026-12-30T04:00:00Z'));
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

test('接续与推荐按工作日过滤，跨日更新、时区边界、编号冲突均不放宽条件', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-29T16:00:00Z') });
  const { read, project, writes } = await setup(t);
  const add = async title => (await read('record_progress', { project, title, goal: title, kind: 'progress',
    text: '核对范围', requestId: crypto.randomUUID() })).task;
  const resume = (query, options) => read('resume_work', { project, query, ...options });
  const today = await add('今天新增');
  const count = writes.length;
  assert.equal((await resume('继续昨天的工作')).status, 'no_match');
  assert.equal((await read('get_context', { project, goal: '继续昨天的工作' })).relatedCount, 0);
  assert.equal((await resume('今天的工作')).task.id, today.id);
  assert.equal((await resume('昨天', { taskId: today.id })).task.id, today.id);
  assert.equal((await resume('2026-02-30')).status, 'clarify');
  assert.equal((await resume('昨天', { timeZone: '未知' })).status, 'clarify');
  assert.equal(writes.length, count);
  t.mock.timers.setTime(Date.parse('2026-12-28T16:00:00Z'));
  const yesterday = await add('渠道筛选');
  const archived = await add('归档测试');
  await read('update_task', { project, taskId: archived.id, version: archived.version, status: 'archived' });
  t.mock.timers.setTime(Date.parse('2026-12-30T04:00:00Z'));
  const utc = await resume('昨天的工作', { timeZone: 'UTC' });
  assert.equal(utc.task.id, today.id);
  assert.equal(utc.dateRange.timeZone, 'UTC');
  await read('record_progress', { project, taskId: yesterday.id, scopeVersion: 1, kind: 'progress',
    text: '补充进展', requestId: crypto.randomUUID() });
  const found = await resume('继续昨天的工作');
  assert.equal(found.task.id, yesterday.id);
  assert.deepEqual(found.dateRange, { timeZone: 'Asia/Shanghai', start: '2026-12-29', endExclusive: '2026-12-30' });
  t.mock.timers.setTime(Date.parse('2026-12-29T15:59:59Z'));
  await add('会员中心');
  t.mock.timers.setTime(Date.parse('2026-12-30T04:00:00Z'));
  assert.equal((await resume('2026年12月29日的工作')).status, 'ambiguous');
  assert.equal((await resume('昨天的渠道筛选')).task.id, yesterday.id);
  const result = await read('get_context', { project, goal: '继续 2026-12-29 的渠道筛选' });
  assert.equal(result.suggestedRead.arguments.taskId, yesterday.id);
  const legacy = await read('create_task_draft', { project, title: '没有记录的草稿', goal: '仅标题', requestId: crypto.randomUUID() });
  assert.equal((await resume('今天的草稿')).task.id, legacy.task.id);
  assert.equal((await resume('2026-12-29 的草稿')).total, 0);
  const first = await read('record_progress', { project, title: '已纠正', goal: '独立记录', kind: 'progress',
    text: '记录输入有误', requestId: crypto.randomUUID() });
  t.mock.timers.setTime(Date.parse('2026-12-31T04:00:00Z'));
  await read('record_progress', { project, taskId: first.task.id, scopeVersion: 1, kind: 'correction',
    replaces: first.recordId, text: '更正后内容', reason: '核对原文', requestId: crypto.randomUUID() });
  assert.equal((await resume('昨天的已纠正')).status, 'no_match');
});

test('按本次动作选择流程，回顾、否定、分阶段和并列请求不触发执行', async t => {
  const { initialPublication } = await import('../server/mono-defaults.mjs');
  const { read, publish, project, writes } = await setup(t);
  const flows = initialPublication.workflows.slice(0, 3).map(flow => ({ ...flow, steps: analysis.steps }));
  flows.push({ ...analysis, id: 'preflight', title: '上线预检', appliesTo: '核对上线材料', keywords: ['上线预检'] });
  assert.equal((await publish({ base: 1, workflows: flows })).status, 201);
  const before = writes.length;
  const review = '跑一遍刚才实现的流程，看看还有哪些问题，顺便规划下一阶段';
  for (const [goal, expected] of [
    [review, 'analysis'], ['评估刚开发的导入功能还缺什么', 'analysis'], ['复盘已实现的退款入口', 'analysis'],
    ['先别开发，只看影响', 'analysis'], ['实现渠道筛选', 'develop'], ['修好上次提到的导入问题', 'fix'],
    ['上线预检', 'preflight'], ['上线预检，核对影响', 'preflight'], ['不要分析，直接实现渠道筛选', 'develop'],
    ['走查刚做完的订单功能，找出遗漏', 'analysis'], ['先分析影响，再开发筛选', 'analysis'], ['开发搜索然后评估效果', 'develop'],
  ]) {
    const result = await read('get_context', { project, goal });
    assert.equal(result.workflow?.id, expected, goal);
    const discovery = await read('discover_workflows', { project, goal });
    assert.equal(discovery.candidates[0].id, expected);
    assert.equal(discovery.revision, 2);
    if (goal.includes('再开发')) assert.match(result.reason, /先.*分析/);
  }
  const goal = '分析影响还是直接开发';
  const choice = await read('get_context', { project, goal });
  assert.equal(choice.status, 'ambiguous');
  assert.deepEqual(choice.candidates.map(flow => flow.id), ['analysis', 'develop']);
  assert.match(choice.reason, /顺序|选择/);
  assert.equal((await read('get_context', { project, goal, workflowId: 'develop' })).workflow.version, 2);
  assert.equal((await read('get_context', { project, goal, workflowId: 'unknown' })).status, 'no_match');
  assert.equal(writes.length, before);
  await publish({ base: 2, workflows: [flows[1]] });
  const missing = await read('get_context', { project, goal: review });
  assert.equal(missing.status, 'no_match');
  assert.match(missing.reason, /缺少.*分析/);
  assert.equal((await read('list_tasks', {})).total, 0);
});

test('空项目区分可读占位与业务依据，按确认版本补齐后新客户端复用同一来源', async t => {
  const f = await setup(t);
  const { project: { id: project } } = await f.post('/api/projects?project=' + f.project,
    { name: '空白项目', requestId: crypto.randomUUID() });
  const path = '/api/mono/' + project + '?project=' + project;
  const goal = '订单列表增加渠道筛选会影响哪些地方';
  const missing = await f.read('get_context', { project, goal });
  assert.equal(missing.status, 'no_match');
  assert.deepEqual(missing.gaps.map(gap => gap.status), ['unmaintained', 'missing_workflow']);
  const develop = await f.read('get_context', { project, goal: '实现渠道筛选' });
  assert.equal(develop.gaps[0].status, 'unmaintained');
  const original = await f.read('get_mono_entry', { project, id: 'overview', version: 1 });
  assert.equal(original.status, 'unmaintained');
  const saved = await f.post(path, { base: 1, existing: true, item: { kind: 'entry', value: {
    id: 'overview', summary: '渠道规则', scope: '订单', content: 'orders-web 维护列表，channel-api 维护渠道状态。' } } });
  assert.equal(saved.revision, 2);
  assert.deepEqual(saved.workflows.map(flow => flow.id), ['develop']);
  const { analysisDraft } = saved.setup;
  assert.deepEqual(analysisDraft.steps[0].entries, ['overview']);
  const published = await f.post(path, { base: 2, existing: false, item: { kind: 'workflow', value: analysisDraft } });
  assert.equal(published.revision, 3);
  const read = await connect(t, f.port);
  const count = f.writes.length;
  const analysisResult = await read('get_context', { project, goal });
  assert.deepEqual(analysisResult.basis, { manualVersion: 2, workflowId: 'analysis', workflowVersion: 3 });
  assert.match(analysisResult.workflow.steps[0].decisions[0], /范围/);
  assert.deepEqual(analysisResult.gaps, []);
  assert.deepEqual((await read('get_context', { project, goal: '实现渠道筛选' })).references, analysisResult.references);
  assert.match((await read('get_mono_entry', { project, id: 'overview', version: 2 })).content, /orders-web.*channel-api/);
  assert.equal((await read('get_mono_entry', { project, id: 'overview', version: 1 })).status, 'unmaintained');
  assert.equal((await read('list_tasks', { project })).total, 0);
  assert.equal(count, f.writes.length);
});

test('MCP 对照历史与当前依据，撤回后保留历史并拒绝过期确认，采用新版需明确回执', async t => {
  const { file, project, read, post, publish } = await setup(t);
  const goal = '分析渠道筛选';
  const a = await read('get_context', { project, goal });
  const initial = { project, title: '复核渠道展示', goal, basis: a.basis, kind: 'progress', text: '已记录 A 的适用范围', requestId: 'basis-original' };
  const { task, recordId: originalId } = await read('record_progress', initial);
  const ref = { project, taskId: task.id };
  const resume = () => read('resume_work', ref);
  const change = async (action, input) => {
    const result = await post(`/api/knowledge/channels/${action}`, input);
    assert.equal(result.status, 201, JSON.stringify(result));
    return result;
  };
  await writeFile(file, '新版 B 说明，仅启用渠道可选。');
  const beforePublish = await resume();
  assert.equal(beforePublish.changes.status, 'review');
  assert.equal(beforePublish.changes.differences[0].change, 'changed');
  assert.deepEqual(beforePublish.changes.review.choices, ['retain']);
  assert.equal(beforePublish.recordScope, undefined);
  const save = { ...ref, scopeVersion: task.scopeVersion, kind: 'progress', text: '已复核依据', reason: '负责人授权，核对两版适用范围' };
  const review = (result, choice, requestId) => ({ ...save, requestId, basisReview: { choice, token: result.changes.review.token, confirmed: true } });
  const retain = review(beforePublish, 'retain', 'basis-retain');
  const retained = await read('record_progress', retain);
  assert.equal((await resume()).changes.review.recordId, retained.recordId);
  assert.deepEqual((await resume()).recordScope.basis, a.basis);
  assert.equal((await publish({ base: 1, manual })).status, 201);
  const b = await read('get_context', { project, goal });
  assert.equal(b.basis.manualVersion, 2);
  assert.match((await read('get_mono_entry', { project, id: 'order', version: 2 })).content, /新版 B/);
  const pending = await resume();
  assert.equal(pending.changes.differences[0].original.status, 'conflict');
  assert.equal(pending.changes.differences[0].current.status, 'available');
  assert.notEqual(pending.changes.differences[0].original.sha256, pending.changes.differences[0].current.sha256);
  assert.equal((await post('/api/work/records', { ...save, requestId: 'basis-nonconsent', basis: b.basis })).status, 409);
  const adopt = review(pending, 'adopt', 'basis-adopt');
  assert.equal((await post('/api/work/records', { ...adopt, basisReview: { ...adopt.basisReview, confirmed: false } })).status, 400);
  const chosen = await read('record_progress', adopt);
  const checked = await resume();
  assert.deepEqual(checked.basis, b.basis);
  assert.equal(checked.changes.lastReview.choice, 'adopt');
  assert.deepEqual(checked.changes.lastReview.from, a.basis);
  assert.deepEqual(checked.changes.lastReview.comparedWith, b.basis);
  assert.deepEqual(checked.history.find(item => item.id === originalId).basis, a.basis);
  const captured = await change('capture', { version: 1, requestId: 'basis-capture' });
  await change('reviews', { version: captured.source.version, requestId: 'basis-withdraw', observationId: captured.observation.id,
    decision: 'withdrawn', reviewer: '项目负责人', reason: '需要暂停使用' });
  const revoked = await resume();
  assert.equal(revoked.changes.differences[0].change, 'withdrawn');
  assert.equal(revoked.changes.current[0].status, 'denied');
  assert.doesNotMatch(JSON.stringify(revoked), /仅启用渠道可选/);
  assert.deepEqual(revoked.changes.review.choices, ['retain']);
  assert.equal((await post('/api/work/records', { ...adopt, requestId: 'basis-stale' })).status, 409);
  assert.equal((await read('record_progress', adopt)).recordId, chosen.recordId);
  assert.equal((await read('record_progress', retain)).recordId, retained.recordId);
  assert.equal((await resume()).history.length, 3);
});
