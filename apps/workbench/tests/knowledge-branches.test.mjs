import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import { analysis, manual, startMono } from './mono-fixture.mjs';
import { headersFor, hostedOrigin, issuer, start } from './hosted-identity-fixture.mjs';

const links = [{ repository: 'orders-web', branch: 'feature/filter' }, { repository: 'orders-api', branch: 'feat/channels' }];
const entry = (id, content) => ({ id, content, scope: '订单', summary: id });
const create = name => ({ action: 'create', name, links, mainRevision: 1 });
const ref = ({ branch: { id, version } }) => ({ id, version });
const save = (detail, value, existing = false, kind = 'entry') => ({ action: 'save', ...ref(detail), existing, item: { kind, value } });
const merge = detail => ({ action: 'merge', ...ref(detail), mainRevision: detail.mainRevision,
  confirmed: true, evidence: '已核对 orders-web !23 和 orders-api !38 均已合并', resolutions: [] });

async function setup(t, enableRootKnowledge = false) {
  const f = await start(t, { enableProjectImports: true, enableRootKnowledge, accessConfig: { issuer, bootstrapOwner: 'ops', groups: [
    { id: 'ops', name: '管理组', claim: 'fixture-group' }, { id: 'dev', name: '研发组', claim: 'engineering' },
  ] } });
  const projectId = f.projectId;
  const mono = `/api/mono/${projectId}`;
  const path = `${mono}/branches`;
  async function request(url, data, expected = data ? 201 : 200, project = projectId, claims = {}) {
    const method = data ? 'POST' : 'GET';
    const response = await fetch(f.url(url), { method, body: JSON.stringify(data), headers: {
      ...headersFor(f.signed(url, { htm: method, ...claims })), 'X-MarchingOn-Project': project,
      ...(data && { Origin: hostedOrigin, 'X-MarchingOn-Client': 'workbench', 'Content-Type': 'application/json' }),
    } });
    const body = await response.json();
    assert.ok([expected].flat().includes(response.status), `${method} ${url} ${data?.action ?? ''}: ${response.status} ${JSON.stringify(body).slice(0, 300)}`);
    return body;
  }
  await request(mono, { base: 0, manual: [entry('order', '基线'), entry('old', '旧规则')], workflows: [analysis] });
  return { request, mono, projectId, path, main: () => request(mono), read: detail => request(`${path}?id=${detail.branch.id}`),
    post: (input, status) => request(path, input, status) };
}

test('任务关联多个仓库，分支文档和流程相互隔离；合并保留主干并行变更并留存依据', async t => {
  const { request, projectId, main, post, read, path } = await setup(t);
  const { task } = await request('/api/tasks', { projectId, title: '渠道筛选', goal: '增加渠道筛选', acceptance: '显示渠道列表' });
  const a = await post({ ...create('仅本人可见的筛选方案'), taskId: task.id });
  const b = await post(create('订单说明'));
  assert.deepEqual(a.branch.links, links);
  assert.equal(a.branch.taskId, task.id);
  assert.equal(a.branch.base, 1);
  const peer = { sub: 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72' };
  await request(`${path}?id=${a.branch.id}`, undefined, 404, projectId, peer);
  assert.deepEqual((await request(path, undefined, 200, projectId, peer)).branches.map(item => item.id), [b.branch.id]);
  assert.equal((await request(path)).branches.length, 2);
  const added = await post(save(a, entry('channel', '渠道职责')));
  const flow = { ...analysis, id: 'filter', steps: [{ ...analysis.steps[0], entries: ['channel'] }] };
  const edited = await post(save(added, flow, false, 'workflow'));
  assert.equal((await read(edited)).view.entries.find(e => e.id === 'channel').content, '渠道职责');
  assert.deepEqual((await read(b)).view.entries, (await main()).entries);
  const discovered = await request(`/api/mono/discover?project=${projectId}&goal=filter`);
  assert.ok(!discovered.workflows.some(w => w.id === 'filter'));
  assert.ok(!discovered.entries.some(e => e.id === 'channel'));
  const reference = `/api/mono/entry?project=${projectId}&branch=${a.branch.id}&id=channel`;
  await request(`${reference}&version=${added.branch.version}`, undefined, 409);
  assert.equal((await request(`${reference}&version=${edited.branch.version}`)).content, '渠道职责');
  await post(save(a, entry('other', '过期写入')), 409);
  const parallel = await post(save(b, entry('order', '主干修改'), true));
  await post(merge(parallel));
  await post(merge(edited), 409);
  const latest = await read(edited);
  assert.equal(latest.mainRevision, 2);
  assert.equal(latest.changes.length, 2);
  assert.ok(latest.changes.every(c => !c.conflict));
  const payload = merge(latest);
  await post(payload);
  await post(payload, 409);
  const published = await main();
  assert.equal(published.revision, 3);
  assert.equal(published.entries.find(e => e.id === 'order').content, '主干修改');
  assert.equal(published.entries.find(e => e.id === 'channel').content, '渠道职责');
  assert.equal(published.workflows.find(w => w.id === 'filter').version, 3);
  const { branch } = await read(latest);
  assert.equal(branch.status, 'merged');
  assert.equal(branch.mergedRevision, 3);
  assert.equal(branch.evidence, payload.evidence);
  const shared = await request(`/api/mono/${projectId}`, undefined, 200, projectId, peer);
  assert.equal(shared.branchId, undefined);
  assert.ok(!JSON.stringify(shared).includes(a.branch.name));
  assert.equal((await request(`${reference}&version=${branch.version}`)).content, '渠道职责');
});

test('分支新增流程引用已有文档时复核来源指纹', async t => {
  const f = await startMono();
  t.after(() => f.close());
  assert.equal((await f.publish({ base: 0, manual, workflows: [analysis] })).status, 201);
  const post = input => f.post(`/api/mono/${f.project}/branches`, input);
  const draft = await post(create('补充规则'));
  const saved = await post(save(draft, { ...analysis, id: 'check' }, false, 'workflow'));
  await writeFile(f.file, '来源已变化');
  assert.equal((await post(merge(saved))).status, 409);
  assert.equal((await (await fetch(`${f.origin}/api/mono/${f.project}`)).json()).revision, 1);
});

test('分支删除与主干新增引用冲突时不发布，恢复文档后仅合并流程', async t => {
  const { main, post, read, request, mono } = await setup(t);
  const first = await post(create('清理规则'));
  const deleted = await post({ action: 'delete', ...ref(first), kind: 'entry', itemId: 'old' });
  const flow = { ...analysis, id: 'parallel', steps: [{ ...analysis.steps[0], entries: ['old'] }] };
  await request(mono, { base: 1, existing: false, item: { kind: 'workflow', value: flow } });
  await post(merge(await read(deleted)), 400);
  assert.equal((await main()).revision, 2);
  const restored = await post(save(deleted, entry('old', '旧规则')));
  assert.deepEqual(restored.changes, []);
  const edited = await post(save(restored, { ...analysis, title: '新流程' }, true, 'workflow'));
  await post(merge(edited));
  const result = await main();
  assert.equal(result.manualVersion, 1);
  assert.equal(result.workflows.find(w => w.id === 'parallel').version, 2);
  assert.equal(result.workflows.find(w => w.id === analysis.id).version, 3);
});

test('并行修改同一文档时展示三方内容；未确认或未裁决不能覆盖主干', async t => {
  const { main, post, read, request, mono } = await setup(t);
  const edit = await post(save(await post(create('变更职责')), entry('order', '分支'), true));
  await request(mono, { base: 1, existing: true, item: { kind: 'entry', value: entry('order', '主干') } });
  const current = await read(edit);
  const [diff] = current.changes;
  assert.equal(diff.conflict, true);
  assert.deepEqual([diff.base.content, diff.main.content, diff.branch.content], ['基线', '主干', '分支']);
  await post(merge(current), 409);
  const input = { ...merge(current), resolutions: [{ kind: 'entry', id: 'order', choice: 'branch' }] };
  await post({ ...input, confirmed: false }, [400, 403]);
  assert.equal((await main()).revision, 2);
  await post(input);
  assert.equal((await main()).entries.find(e => e.id === 'order').content, '分支');
});

test('全部保留主干不生成空版本，后续发布不改变封存的审阅内容', async t => {
  const { main, post, read, request, mono } = await setup(t);
  const draft = await post(save(await post(create('保留现行规则')), entry('order', '备选规则'), true));
  const publish = (base, content) => request(mono, { base, existing: true, item: { kind: 'entry', value: entry('order', content) } });
  await publish(1, '现行规则');
  const input = { ...merge(await read(draft)), resolutions: [{ kind: 'entry', id: 'order', choice: 'main' }] };
  await post({ ...input, evidence: ' ' }, 400);
  const closed = await post(input);
  assert.equal(closed.branch.mergedRevision, 2);
  assert.equal((await main()).revision, 2);
  await publish(2, '下一版规则');
  const archived = await read(draft);
  assert.equal(archived.mainRevision, 3);
  assert.equal(archived.branch.reviewedRevision, 2);
  assert.equal(archived.changes[0].main.content, '现行规则');
});

test('分支可删除未引用文档，不能破坏流程引用；放弃后禁止合并', async t => {
  const { main, post, read } = await setup(t);
  const first = await post(create('清理'));
  const remove = { action: 'delete', ...ref(first), kind: 'entry', itemId: 'old' };
  await post({ ...remove, itemId: 'order' }, [400, 409]);
  const deleted = await post(remove);
  assert.equal(deleted.changes[0].branch, null);
  assert.equal((await main()).entries.length, 2);
  await post(merge(deleted));
  assert.deepEqual((await main()).entries.map(e => e.id), ['order']);
  const other = await post({ ...create('放弃变更'), mainRevision: 2 });
  const draft = await post(save(other, entry('draft', '不发布')));
  await post({ action: 'discard', ...ref(draft) });
  const closed = await read(draft);
  assert.equal(closed.branch.status, 'discarded');
  await post(merge(closed), 409);
  assert.equal((await main()).revision, 2);
});

test('项目分库隔离分支；只读成员不能写入、合并或放弃', async t => {
  const { request, post, path, projectId, main } = await setup(t);
  const draft = await post(save(await post(create('权限')), entry('draft', '待审阅')));
  const { project } = await request('/api/projects', { name: '另一个项目', ownerGroupId: 'ops', requestId: randomUUID() });
  const other = `/api/mono/${project.id}/branches`;
  assert.deepEqual((await request(other, undefined, 200, project.id)).branches, []);
  await request(`${other}?id=${draft.branch.id}`, undefined, 404, project.id);
  await request('/api/project-access', { projectId, version: 1, role: 'Viewer', groupId: 'dev', requestId: randomUUID() }, 200);
  const viewer = { sub: 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72', groups: ['engineering'] };
  for (const data of [create('越权'), save(draft, entry('other', '越权')), merge(draft), { action: 'discard', ...ref(draft) }]) {
    await request(path, data, 403, projectId, viewer);
  }
  assert.equal((await main()).revision, 1);
});

test('共享资料影响两个流程，成员仅能报告公开缺口，私有分支复核并确认后才发布新版', async t => {
  const { request, projectId, mono, main, post, read, path } = await setup(t, true);
  const doc = '/api/knowledge';
  const title = '渠道规则';
  const a = (await request(doc, { title, content: 'A 原文只保留历史渠道编号。', requestId: randomUUID() })).observation;
  const source = `${doc}/${a.sourceId}`;
  const approve = (observation, version = observation.sourceVersion) => request(`${source}/reviews`, {
    version, observationId: observation.id, requestId: randomUUID(), decision: 'approved', reason: '核对项目规则',
    reviewer: '项目维护者', maintainer: '渠道负责人', expiresAt: new Date(Date.now() + 86400000).toISOString(),
  });
  const reviewedA = await approve(a);
  const flow = { ...analysis, id: 'develop', title: '功能开发', steps: [{ ...analysis.steps[0], id: 'build' }] };
  const entryA = { id: 'order', summary: '渠道规则 A', scope: '历史订单', sourceId: a.sourceId };
  await request(mono, { base: 1, manual: [entryA], workflows: [analysis, flow] });
  const originalBasis = { manualVersion: 2, workflowId: analysis.id, workflowVersion: 2 };
  const { task } = await request('/api/work/records', { project: projectId, title: '仅本人可见的渠道范围', goal: '分析渠道历史',
    kind: 'progress', text: '已按 A 核对历史订单', basis: originalBasis, requestId: randomUUID() }, 200);
  const member = { sub: 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72', groups: ['engineering'] };
  const access = (version, role) => request('/api/project-access', { projectId, version, role, groupId: 'dev', requestId: randomUUID() }, 200);
  await access(1, 'Member');
  const readAsMember = (url, expected = 200) => request(url, undefined, expected, projectId, member);
  const revise = (version, content) => request(`${source}/revise`, { version, title, content, requestId: randomUUID() });
  const intermediate = (await revise(reviewedA.source.version, '评审中的 B 草稿。')).observation;
  const b = (await revise(intermediate.sourceVersion, 'B 正式原文补充启用渠道筛选。')).observation;
  const staleReview = await request(`${source}/reviews`, { version: b.sourceVersion, observationId: intermediate.id,
    requestId: randomUUID(), decision: 'needs-update', reviewer: '项目维护者', reason: '核对旧采集' }, 409);
  assert.equal(staleReview.error.code, 'knowledge_source_changed');
  const discover = "/api/mono/discover?" + new URLSearchParams({ project: projectId, goal: '分析渠道' });
  const entryPath = `/api/mono/entry?project=${projectId}&id=order&version=2`;
  const gap = (await readAsMember(discover)).gaps.find(item => item.id === 'order');
  assert.equal(gap.change, 'changed');
  assert.deepEqual(gap.steps.map(step => [step.workflowId, step.stepId]), [[analysis.id, 'inspect'], ['develop', 'build']]);
  assert.equal(gap.expectedSha256, a.sha256);
  assert.equal(gap.currentSha256, b.sha256);
  assert.equal(gap.maintainer, '渠道负责人');
  assert.equal((await readAsMember(entryPath)).content, undefined);
  const use = await readAsMember(`${source}/impact`);
  assert.equal(use.workflowSteps.length, 2);
  assert.deepEqual(use.work, []);
  assert.deepEqual((await request(`${source}/impact`)).work.map(item => [item.taskId, item.basis]), [[task.id, originalBasis]]);
  await readAsMember(`/api/tasks/${task.id}/basis`, 404);
  const report = { version: b.sourceVersion, requestId: randomUUID(), summary: '两个流程需复核渠道展示口径。', confirmed: true };
  const submit = (data, expected = 201) => request(`${source}/report`, data, expected, projectId, member);
  await submit({ ...report, confirmed: false }, 400);
  await submit({ ...report, evidence: '此接口不接受私有附件' }, 400);
  const suggestion = await submit(report);
  assert.equal((await submit(report)).proposal.id, suggestion.proposal.id);
  assert.equal((await submit({ ...report, version: suggestion.source.version, requestId: randomUUID() })).reused, true);
  assert.equal((await request(source)).source.proposals.length, 1);
  const reviewedB = await approve(b, suggestion.source.version);
  const draft = await post({ ...create('仅本人可见的复核分支'), mainRevision: 2, taskId: task.id });
  const edited = await post(save(draft, { ...entryA, summary: '渠道规则 B', scope: '历史订单与启用渠道' }, true));
  await readAsMember(`${path}?id=${edited.branch.id}`, 404);
  const preview = `/api/mono/entry?project=${projectId}&branch=${edited.branch.id}&id=order&version=${edited.branch.version}`;
  assert.match((await request(preview)).content, /B 正式原文/);
  await readAsMember(preview, 404);
  await post({ ...merge(edited), confirmed: false }, 400);
  assert.equal((await main()).manualVersion, 2);
  const churn = (await revise(reviewedB.source.version, '第三次改动，旧分支确认已经失效。')).observation;
  await approve(churn);
  await post(merge(edited), 409);
  assert.equal((await main()).manualVersion, 2);
  const rechecked = await post(save(await read(edited), { ...entryA, summary: '渠道规则 B', scope: '历史订单与启用渠道' }, true));
  await post(merge(rechecked));
  await post(merge(rechecked), 409);
  const now = await readAsMember(entryPath.replace('version=2', 'version=3'));
  assert.match(now.content, /第三次改动/);
  assert.equal((await readAsMember(entryPath)).content, undefined);
  assert.equal((await main()).history[0].label, '合并知识分支');
  await access(2, null);
  await readAsMember(entryPath.replace('version=2', 'version=3'), 403);
  await readAsMember(`${source}/impact`, 403);
});
