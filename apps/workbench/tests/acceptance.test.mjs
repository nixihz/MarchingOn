import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createEngineeringManager } from '../server/engineering-manager.mjs';
import { openStore } from '../server/store.mjs';
import { createAcceptanceManager } from '../server/acceptance-manager.mjs';
import { createBrowserVerificationManager } from '../server/browser-verification-manager.mjs';
import { createApp } from '../server/app.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-acceptance-'));
  const dbPath = join(directory, 'workbench.sqlite');
  const state = { directory, dbPath, store: openStore({ dbPath, projectRoot: directory }), browser: null, server: null };
  state.store.engineering.replaceTargets([{ id: 'target', name: '固定现场', actions: [{ id: 'verify' }, { id: 'build' }] },
    { id: 'other-target', name: '其他现场', actions: [{ id: 'verify' }] }]);
  state.engineering = createEngineeringManager({ store: state.store, targets: state.store.engineering.listTargets(),
    artifactRoot: join(directory, 'artifacts') });
  state.manager = () => createAcceptanceManager({ store: state.store, engineeringManager: state.engineering, browserVerificationManager: state.browser });
  state.task = (acceptance = '失败后清空\n重试恢复') => state.store.createTask({ projectId: state.store.project.id,
    title: '列表恢复', goal: '错误后安全恢复', acceptance, owner: 'Builder', source: '本地验收' });
  state.confirm = async (taskId, items = ['失败后清空', '重试恢复'], extra = {}) => state.manager().confirm(taskId, {
    version: state.store.getTask(taskId).version, requestId: randomUUID(), confirmedBy: 'Builder', items, ...extra,
  });
  state.revision = (taskId, targetId = 'target') => {
    const task = state.store.getTask(taskId);
    const { bundle } = state.store.createBundle(taskId, { version: task.version, sourceIds: ['brief'] },
      [{ id: 'brief', title: '固定资料', content: '验收', sha256: 'known', bytes: 6 }]);
    return state.store.engineering.createRevision(taskId, { version: state.store.getTask(taskId).version,
      targetId, bundleId: bundle.id, implementationRef: '固定成果' },
    { targetId, digest: createHash('sha256').update(randomUUID()).digest('hex'), files: [] }).revision;
  };
  state.operation = (taskId, revision, { actionId = 'verify', status = 'succeeded', exitCode = 0 } = {}) => {
    const { operation } = state.store.engineering.createOperation(taskId, { version: state.store.getTask(taskId).version,
      targetId: revision.targetId, revisionId: revision.id, actionId, requestId: randomUUID() });
    let artifactDigest;
    if (actionId === 'build' && status === 'succeeded') {
      const folder = join(directory, 'artifacts', operation.id); mkdirSync(folder, { recursive: true });
      const content = '<!doctype html><title>固定产物</title>'; writeFileSync(join(folder, 'index.html'), content);
      const fileDigest = createHash('sha256').update(content).digest('hex');
      artifactDigest = createHash('sha256').update(JSON.stringify([['index.html', fileDigest]])).digest('hex');
    }
    return state.store.engineering.updateOperation(operation.id, { status, exitCode,
      result: status === 'succeeded' ? { report: '固定检查完成', ...(actionId === 'build' ? { artifactDigest } : {}) } : null });
  };
  state.judgeInput = (taskId, view, values = {}) => ({ version: state.store.getTask(taskId).version, requestId: randomUUID(),
    checklistId: view.checklist.id, itemId: view.items[0].id, revisionId: view.currentRevision.id,
    verdict: 'pass', judgedBy: '业务负责人', rationale: '按所列场景独立核对',
    evidence: view.evidence.filter(item => item.available && item.result === 'pass').map(({ kind, id }) => ({ kind, id })), ...values });
  state.http = async (acceptanceManager = state.manager()) => {
    state.server = createApp({ store: state.store, acceptanceManager, distDir: directory });
    state.server.listen(0, '127.0.0.1'); await once(state.server, 'listening');
    state.request = async (taskId, suffix = '', input, method = input ? 'POST' : 'GET') => {
      const response = await fetch(`http://127.0.0.1:${state.server.address().port}/api/tasks/${taskId}${suffix}`, {
        method, headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
        body: input ? JSON.stringify(input) : undefined,
      });
      return { status: response.status, data: await response.json() };
    };
  };
  t.after(async () => {
    if (state.server) { state.server.closeAllConnections(); await new Promise(done => state.server.close(done)); }
    await state.browser?.close(); await state.engineering.close(); state.store.close(); await rm(directory, { recursive: true, force: true });
  });
  return state;
}

const code = expected => error => error.code === expected;

test('验收确认原子同步统一条件，文字未改不提升范围，旧文与清单不可覆盖', async t => {
  const s = await fixture(t); const task = s.task();
  assert.equal((await s.manager().view(task.id)).checklist, null);
  let saved = await s.confirm(task.id);
  assert.equal(saved.task.scopeVersion, 1);
  const firstId = saved.acceptance.checklist.id;
  saved = await s.confirm(task.id, ['失败后清空', '重试恢复', '空结果正确']);
  assert.equal(saved.task.acceptance, '失败后清空\n重试恢复\n空结果正确');
  assert.equal(saved.task.scopeVersion, 2);
  assert.equal(saved.acceptance.checklists[0].id, firstId);
  assert.equal(saved.acceptance.checklists[0].sourceAcceptance, task.acceptance);
  assert.equal(saved.acceptance.checklists[0].items.length, 2);
  const bundle = s.store.createBundle(task.id, { version: saved.task.version, sourceIds: ['brief'] },
    [{ id: 'brief', title: '资料', content: '验收', sha256: 'known', bytes: 6 }]).bundle;
  assert.equal(bundle.taskSnapshot.acceptance, '失败后清空\n重试恢复\n空结果正确');
  assert.equal(s.store.getTask(task.id).events.filter(item => item.type === 'acceptance.checklist.confirmed').length, 2);
});

test('真实HTTP拒绝伪造和跨任务证据，技术通过不会自行形成业务通过', async t => {
  const s = await fixture(t); const task = s.task(); await s.confirm(task.id);
  const revision = s.revision(task.id); const operation = s.operation(task.id, revision);
  const other = s.task(); const otherRevision = s.revision(other.id); const foreign = s.operation(other.id, otherRevision);
  await s.http();
  const initial = await s.request(task.id, '/acceptance');
  assert.equal(initial.status, 200); assert.equal(initial.data.summary.pass, 0); assert.equal(initial.data.summary.unverified, 2);
  const input = s.judgeInput(task.id, initial.data);
  for (const evidence of [
    [{ kind: 'engineering', id: foreign.id }], [{ kind: 'engineering', id: 'forged-result' }],
    [{ kind: 'engineering', id: operation.id, result: 'pass' }],
  ]) {
    const rejected = await s.request(task.id, '/acceptance/judgments', { ...input, requestId: randomUUID(), evidence });
    assert.ok([400, 409].includes(rejected.status));
  }
  const saved = await s.request(task.id, '/acceptance/judgments', input);
  assert.equal(saved.status, 201); assert.equal(saved.data.acceptance.summary.pass, 1);
  assert.equal(saved.data.acceptance.items[0].judgment.judgedBy, '业务负责人');
  const exported = await s.request(task.id, '/export');
  assert.equal(exported.data.acceptance.judgments.length, 1);
  assert.equal(exported.data.task.acceptanceRecords.checklists.length, 1);
});

test('新成果、同文本新清单和任务范围使旧业务判断失效但保留历史', async t => {
  const s = await fixture(t); const task = s.task(); await s.confirm(task.id);
  const revision = s.revision(task.id); s.operation(task.id, revision);
  let view = await s.manager().view(task.id);
  await s.manager().judge(task.id, s.judgeInput(task.id, view));
  const second = s.revision(task.id, 'other-target');
  view = await s.manager().view(task.id);
  assert.equal(view.currentRevision.id, second.id); assert.equal(view.summary.pass, 0);
  assert.match(view.judgments[0].invalidReasons.join(''), /成果/);
  s.operation(task.id, second);
  await s.manager().judge(task.id, s.judgeInput(task.id, await s.manager().view(task.id)));
  const before = s.store.getTask(task.id).scopeVersion;
  await s.confirm(task.id);
  view = await s.manager().view(task.id);
  assert.equal(s.store.getTask(task.id).scopeVersion, before); assert.equal(view.summary.pass, 0);
  assert.equal(view.judgments.length, 2); assert.match(view.judgments[1].invalidReasons.join(''), /清单/);
  const current = s.store.getTask(task.id);
  s.store.patchTask(task.id, { version: current.version, goal: '目标变化' });
  view = await s.manager().view(task.id);
  assert.equal(view.currentRevision, null); assert.equal(view.checklistStale, true); assert.equal(view.summary.pass, 0);
});

test('失败未知和新的同类检查不能借用旧成功通过，四种业务状态可回读', async t => {
  const s = await fixture(t); const task = s.task(); await s.confirm(task.id);
  const revision = s.revision(task.id); const old = s.operation(task.id, revision);
  let view = await s.manager().view(task.id);
  await s.manager().judge(task.id, s.judgeInput(task.id, view));
  const failed = s.operation(task.id, revision, { status: 'failed', exitCode: 1 });
  view = await s.manager().view(task.id);
  assert.equal(view.summary.pass, 0);
  assert.equal(view.evidence.find(item => item.id === old.id).available, false);
  await assert.rejects(s.manager().judge(task.id, s.judgeInput(task.id, view, { evidence: [{ kind: 'engineering', id: failed.id }] })), code('acceptance_pass_requires_evidence'));
  const unknown = s.operation(task.id, revision, { status: 'interrupted', exitCode: null });
  view = await s.manager().view(task.id);
  await assert.rejects(s.manager().judge(task.id, s.judgeInput(task.id, view, { evidence: [{ kind: 'engineering', id: unknown.id }] })), code('acceptance_pass_requires_evidence'));
  for (const verdict of ['needs_judgment', 'fail', 'unverified']) {
    const saved = await s.manager().judge(task.id, s.judgeInput(task.id, await s.manager().view(task.id), { verdict, evidence: [] }));
    assert.equal(saved.acceptance.items[0].status, verdict);
  }
});

test('人工声明必须精确匹配成果ID或完整摘要，跨范围与摘要前缀不可通过', async t => {
  const s = await fixture(t); const task = s.task(); await s.confirm(task.id);
  const revision = s.revision(task.id);
  for (const artifactVersion of [revision.digest.slice(0, 8), '其他成果', revision.id, revision.digest]) {
    s.store.addEvidence(task.id, { version: s.store.getTask(task.id).version, title: artifactVersion,
      source: '/reports/manual.md', artifactVersion, result: 'pass', notes: '人工观察声明' });
  }
  const view = await s.manager().view(task.id);
  assert.equal(view.evidence.filter(item => item.available).length, 2);
  assert.ok(view.evidence.every(item => item.origin === 'manual'));
  const saved = await s.manager().judge(task.id, s.judgeInput(task.id, view));
  assert.equal(saved.acceptance.summary.pass, 1);
  assert.ok(saved.acceptance.items[0].judgment.evidence.every(item => item.origin === 'manual'));
});

test('请求回执重启可恢复，同次重复不追加，输入复用和并发冲突不覆盖', async t => {
  const s = await fixture(t); const task = s.task(); await s.http();
  const input = { version: task.version, requestId: randomUUID(), confirmedBy: 'Builder', items: ['失败后清空', '重试恢复'] };
  const [first, repeated] = await Promise.all([s.request(task.id, '/acceptance/checklists', input), s.request(task.id, '/acceptance/checklists', input)]);
  assert.equal(first.status, 201); assert.equal(repeated.status, 201);
  assert.equal(first.data.receipt.recordId, repeated.data.receipt.recordId);
  assert.equal((await s.request(task.id, '/acceptance')).data.checklists.length, 1);
  const conflict = await s.request(task.id, '/acceptance/checklists', { ...input, items: ['不同输入'] });
  assert.equal(conflict.status, 409); assert.equal(conflict.data.error.code, 'request_id_conflict');
  const stale = await s.request(task.id, '/acceptance/checklists', { ...input, requestId: randomUUID(), items: ['仍保留在客户端的输入'] });
  assert.equal(stale.status, 409); assert.equal(stale.data.error.code, 'version_conflict');
  const receipt = await s.request(task.id, `/acceptance/requests/${input.requestId}`);
  assert.equal(receipt.data.receipt.recordId, first.data.receipt.recordId);
  s.server.closeAllConnections(); await new Promise(done => s.server.close(done)); s.server = null;
  await s.engineering.close(); s.store.close(); s.store = openStore({ dbPath: s.dbPath, projectRoot: s.directory });
  s.engineering = createEngineeringManager({ store: s.store, targets: s.store.engineering.listTargets(), artifactRoot: join(s.directory, 'artifacts') });
  assert.equal((await s.manager().view(task.id)).checklists.length, 1);
  assert.equal(s.manager().receipt(task.id, input.requestId).receipt.recordId, first.data.receipt.recordId);
  assert.equal(s.manager().receipt(task.id, 'not-saved-request').receipt, null);
});

test('浏览器报告与截图实时重验，文件篡改使既有通过失效且不能重绑', async t => {
  const s = await fixture(t); const task = s.task(); await s.confirm(task.id);
  const revision = s.revision(task.id); const build = s.operation(task.id, revision, { actionId: 'build' });
  const reportRoot = join(s.directory, 'reports'); const id = randomUUID(); const reportDir = join(reportRoot, id);
  await mkdir(reportDir, { recursive: true });
  const image = Buffer.from('fixed image bytes');
  const report = { schemaVersion: 1, id, taskId: task.id, scopeVersion: 1, targetId: 'target', revisionId: revision.id,
    sourceDigest: revision.digest, artifactDigest: build.result.artifactDigest, buildOperationId: build.id,
    scenarioId: 'demo-list-recovery', status: 'succeeded', outcome: 'passed', createdAt: new Date().toISOString(),
    checks: [{ id: 'recovery', label: '恢复', passed: true }],
    screenshots: [{ fileName: '01.png', sha256: createHash('sha256').update(image).digest('hex'), bytes: image.length }] };
  await writeFile(join(reportDir, 'report.json'), JSON.stringify(report)); await writeFile(join(reportDir, '01.png'), image);
  s.browser = await createBrowserVerificationManager({ store: s.store, engineeringManager: {}, targets: [], reportRoot });
  const ref = [{ kind: 'browser', id }];
  let view = await s.manager().view(task.id);
  assert.equal(view.evidence.find(item => item.id === id).available, true);
  await s.manager().judge(task.id, s.judgeInput(task.id, view, { evidence: ref }));
  await writeFile(join(reportDir, '01.png'), '篡改截图');
  view = await s.manager().view(task.id);
  assert.equal(view.summary.pass, 0); assert.equal(view.evidence.find(item => item.id === id).available, false);
  await assert.rejects(s.manager().judge(task.id, s.judgeInput(task.id, view, { evidence: ref })), code('acceptance_evidence_invalid'));
  await writeFile(join(reportDir, '01.png'), image);
  assert.equal((await s.manager().view(task.id)).summary.pass, 1);
  await writeFile(join(reportDir, 'report.json'), JSON.stringify({ ...report, outcome: 'failed' }));
  view = await s.manager().view(task.id); assert.equal(view.summary.pass, 0);
  assert.match(view.evidence.find(item => item.id === id).reason, /报告/);
});

test('归档验收只读，服务端拒绝修改条件和追加业务判断', async t => {
  const s = await fixture(t); const task = s.task(); await s.confirm(task.id);
  const revision = s.revision(task.id); s.operation(task.id, revision);
  let view = await s.manager().view(task.id);
  s.store.patchTask(task.id, { version: s.store.getTask(task.id).version, status: 'archived' });
  view = await s.manager().view(task.id); assert.equal(view.readOnly, true);
  await assert.rejects(s.confirm(task.id), code('task_archived'));
  await assert.rejects(s.manager().judge(task.id, s.judgeInput(task.id, view)), code('task_archived'));
  assert.equal((await s.manager().view(task.id)).judgments.length, 0);
});

test('固定构建实物缺失或篡改使既有通过失效并拒绝重绑', async t => {
  const s = await fixture(t); const task = s.task(); await s.confirm(task.id);
  const revision = s.revision(task.id); const build = s.operation(task.id, revision, { actionId: 'build' });
  let view = await s.manager().view(task.id);
  await s.manager().judge(task.id, s.judgeInput(task.id, view));
  assert.equal((await s.manager().view(task.id)).summary.pass, 1);
  const index = join(s.directory, 'artifacts', build.id, 'index.html');
  await writeFile(index, '篡改固定产物');
  view = await s.manager().view(task.id); assert.equal(view.summary.pass, 0);
  assert.equal(view.evidence.find(item => item.id === build.id).available, false);
  await rm(index); view = await s.manager().view(task.id); assert.equal(view.summary.pass, 0);
  await assert.rejects(s.manager().judge(task.id, s.judgeInput(task.id, view, { evidence: [{ kind: 'engineering', id: build.id }] })), code('acceptance_evidence_invalid'));
});

test('浏览器记录在异步核验期间更新时重读投影并拒绝旧证据写入', async t => {
  const s = await fixture(t); const task = s.task(); await s.confirm(task.id);
  const revision = s.revision(task.id); const build = s.operation(task.id, revision, { actionId: 'build' });
  const reportRoot = join(s.directory, 'race-reports'); const id = randomUUID(); const folder = join(reportRoot, id);
  await mkdir(folder, { recursive: true });
  const report = { schemaVersion: 1, id, taskId: task.id, scopeVersion: 1, targetId: 'target', revisionId: revision.id,
    sourceDigest: revision.digest, artifactDigest: build.result.artifactDigest, buildOperationId: build.id,
    scenarioId: 'demo-list-recovery', status: 'succeeded', outcome: 'passed', createdAt: '2026-11-17T00:00:00.000Z',
    checks: [{ id: 'recovery', passed: true }], screenshots: [] };
  await writeFile(join(folder, 'report.json'), JSON.stringify(report));
  const browser = await createBrowserVerificationManager({ store: s.store, engineeringManager: {}, targets: [], reportRoot });
  const newer = { ...report, id: randomUUID(), status: 'failed', outcome: 'failed', createdAt: '2026-11-17T00:00:01.000Z' };
  let reports = [report]; let replaceDuringRead = false;
  // 只控制注册时机，报告和截图核验仍由真实文件管理器执行。
  s.browser = { close: () => browser.close(), taskReports: () => ({ reports: structuredClone(reports) }),
    async taskEvidence(taskId, reportId) {
      const value = await browser.taskEvidence(taskId, reportId);
      if (replaceDuringRead) { replaceDuringRead = false; reports = [newer, report]; }
      return value;
    } };
  const manager = s.manager();
  let view = await manager.view(task.id);
  await manager.judge(task.id, s.judgeInput(task.id, view, { evidence: [{ kind: 'browser', id }] }));
  const taskVersion = s.store.getTask(task.id).version;
  replaceDuringRead = true;
  view = await manager.view(task.id);
  assert.equal(s.store.getTask(task.id).version, taskVersion);
  assert.equal(view.summary.pass, 0);
  reports = [report]; view = await manager.view(task.id);
  replaceDuringRead = true;
  await assert.rejects(manager.judge(task.id, s.judgeInput(task.id, view, { evidence: [{ kind: 'browser', id }] })), code('acceptance_evidence_changed'));
  assert.equal(s.store.acceptance.records(task.id).judgments.length, 1);
  reports = [report];
  s.operation(task.id, revision, { actionId: 'build', status: 'failed', exitCode: 1 });
  view = await manager.view(task.id);
  assert.equal(view.evidence.find(item => item.id === id).available, false);
  assert.equal(view.summary.pass, 0);
});

test('连续确认期间写入返回使用同一任务修订与验收投影，判断请求重试不重复追加', async t => {
  const s = await fixture(t); const task = s.task();
  const first = s.confirm(task.id);
  const second = s.confirm(task.id);
  const saved = await Promise.all([first, second]);
  for (const result of saved) assert.equal(result.task.version, result.acceptance.taskVersion);
  assert.equal(saved[0].receipt.taskVersion, 2);
  assert.equal(saved[0].task.version, 3);
  const revision = s.revision(task.id); s.operation(task.id, revision);
  const input = s.judgeInput(task.id, await s.manager().view(task.id));
  const judged = await s.manager().judge(task.id, input);
  const repeated = await s.manager().judge(task.id, input);
  assert.equal(repeated.reused, true); assert.equal(repeated.receipt.recordId, judged.receipt.recordId);
  assert.equal(repeated.acceptance.judgments.length, 1);
});

test('真实HTTP导出期间确认新清单时拒绝混合任务文字和验收投影', async t => {
  const s = await fixture(t); const task = s.task(); await s.confirm(task.id);
  const manager = s.manager(); let changeDuringExport = true;
  await s.http({ ...manager, async view(taskId) {
    if (changeDuringExport) { changeDuringExport = false; await s.confirm(taskId, ['新条件']); }
    return manager.view(taskId);
  } });
  const rejected = await s.request(task.id, '/export');
  assert.equal(rejected.status, 409); assert.equal(rejected.data.error.code, 'export_changed');
  const exported = await s.request(task.id, '/export');
  assert.equal(exported.status, 200);
  assert.equal(exported.data.task.acceptance, '新条件');
  assert.equal(exported.data.task.version, exported.data.acceptance.taskVersion);
  assert.equal(exported.data.acceptance.checklist.items[0].text, '新条件');
});

test('浏览器同毫秒报告在重启后仍按持久顺序识别最新失败', async t => {
  const s = await fixture(t); const task = s.task(); await s.confirm(task.id);
  const revision = s.revision(task.id); const build = s.operation(task.id, revision, { actionId: 'build' });
  const reportRoot = join(s.directory, 'ordered-reports');
  const oldReport = { schemaVersion: 1, id: '1f6b2604-a85c-597e-96cb-9481bf24c8f8', sequence: 1,
    taskId: task.id, scopeVersion: 1, targetId: 'target', revisionId: revision.id,
    sourceDigest: revision.digest, artifactDigest: build.result.artifactDigest, buildOperationId: build.id,
    scenarioId: 'demo-list-recovery', status: 'succeeded', outcome: 'passed', createdAt: '2026-11-17T00:00:00.000Z',
    checks: [{ id: 'recovery', passed: true }], screenshots: [] };
  const persist = async report => {
    const folder = join(reportRoot, report.id); await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'report.json'), JSON.stringify(report));
  };
  await persist(oldReport);
  s.browser = await createBrowserVerificationManager({ store: s.store, engineeringManager: {}, targets: [], reportRoot });
  await s.manager().judge(task.id, s.judgeInput(task.id, await s.manager().view(task.id), { evidence: [{ kind: 'browser', id: oldReport.id }] }));
  await s.browser.close();
  const latest = { ...oldReport, id: '8d05b96e-1019-5d85-8cae-37a354932340', sequence: 2,
    status: 'failed', outcome: 'failed', checks: [{ id: 'recovery', passed: false }] };
  await persist(latest);
  s.browser = await createBrowserVerificationManager({ store: s.store, engineeringManager: {}, targets: [], reportRoot });
  assert.equal(s.browser.list(task.id).reports[0].id, latest.id);
  const view = await s.manager().view(task.id);
  assert.equal(view.summary.pass, 0);
  assert.equal(view.evidence.find(item => item.id === oldReport.id).available, false);
  assert.equal(view.evidence.find(item => item.id === latest.id).result, 'fail');
});
