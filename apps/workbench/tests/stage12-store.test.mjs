import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { openStore } from '../server/store.mjs';
import { createContextSources } from '../server/context-sources.mjs';
import { createApp } from '../server/app.mjs';

const result = { summary: '资料需核实', findings: [], nextSteps: ['确认负责人'], limitations: ['只分析固定输入'] };
const status = expected => error => error.status === expected;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-stage12-'));
  const projectRoot = join(directory, 'project');
  await mkdir(projectRoot);
  await writeFile(join(projectRoot, 'source.md'), '原始资料：需由负责人核实');
  const dbPath = join(directory, 'workbench.sqlite');
  const state = { directory, projectRoot, dbPath, store: openStore({ dbPath, projectRoot }), server: null };
  state.sources = createContextSources({
    projectRoot,
    catalog: [{ id: 'source', title: '项目资料', root: projectRoot, path: 'source.md', origin: 'project' }],
  });
  state.task = state.store.createTask({
    projectId: state.store.project.id, title: '分析知识缺口', goal: '识别缺失资料',
    acceptance: '结论引用来源，未知事实明确列出', owner: 'Codex', source: '本地验收',
  });
  state.bundle = async () => state.store.createBundle(state.task.id,
    { version: state.store.getTask(state.task.id).version, sourceIds: ['source'] },
    await state.sources.snapshot(['source']));
  t.after(async () => {
    if (state.server) {
      state.server.closeAllConnections();
      await new Promise(resolve => state.server.close(resolve));
    }
    state.store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return state;
}

test('任务编号从 100 起，旧库补号、重试、编辑和重启不改变编号', async t => {
  const state = await fixture(t);
  const { task, dbPath, projectRoot } = state;
  assert.equal(task.taskNumber, 100);
  const input = { projectId: task.projectId, title: '第二条', requestId: 'number-retry' };
  const second = state.store.createTask(input);
  assert.equal(second.taskNumber, 101);
  state.store.close();
  const db = new DatabaseSync(dbPath);
  db.exec("DROP INDEX task_number; UPDATE tasks SET data=json_remove(data, '$.taskNumber')");
  db.close();
  state.store = openStore({ dbPath, projectRoot });
  assert.deepEqual(state.store.getTask(task.id), task);
  assert.deepEqual(state.store.createTask(input), second);
  assert.throws(() => state.store.patchTask(task.id, { version: 1, taskNumber: 101 }), status(400));
  state.store.patchTask(task.id, { version: 1, status: 'archived' });
  state.store.close();
  state.store = openStore({ dbPath, projectRoot });
  assert.equal(state.store.getTask(task.id).taskNumber, 100);
  assert.equal(state.store.createTask({ projectId: task.projectId, title: '第三条' }).taskNumber, 102);
});

test('上下文包保持输入快照，来源变化拒绝启动，范围变化标记历史失效', async t => {
  const state = await fixture(t);
  const { task, bundle } = await state.bundle();
  assert.equal(bundle.sources[0].content, '原始资料：需由负责人核实');
  assert.equal(bundle.taskVersion, task.version - 1);
  await state.sources.assertFresh(bundle);
  await writeFile(join(state.projectRoot, 'source.md'), '资料发生变化');
  await assert.rejects(state.sources.assertFresh(bundle), error => error.code === 'bundle_sources_changed');
  assert.equal(state.store.getBundle(task.id, bundle.id).sources[0].content, '原始资料：需由负责人核实');
  state.store.patchTask(task.id, { version: task.version, acceptance: '新增验收范围' });
  assert.equal(state.store.getBundle(task.id, bundle.id).stale, true);
  state.store.close();
  state.store = openStore({ dbPath: state.dbPath, projectRoot: state.projectRoot });
  assert.equal(state.store.getBundle(task.id, bundle.id).digest, bundle.digest);
  assert.equal(state.store.getBundle(task.id, bundle.id).stale, true);
});

test('来源目录拒绝任意ID、缺失文件、链接越界、大文件和非文本内容', async t => {
  const state = await fixture(t);
  await assert.rejects(state.sources.snapshot(['../../secret']), status(400));
  await assert.rejects(state.sources.snapshot(['source', 'source']), status(400));
  await rm(join(state.projectRoot, 'source.md'));
  let metadata = await state.sources.list();
  assert.equal(metadata[0].available, false);
  assert.equal(Object.hasOwn(metadata[0], 'content'), false);
  await assert.rejects(state.sources.snapshot(['source']), error => error.code === 'source_unavailable');
  await writeFile(join(state.directory, 'outside.md'), '不应读入');
  await symlink(join(state.directory, 'outside.md'), join(state.projectRoot, 'source.md'));
  await assert.rejects(state.sources.snapshot(['source']), error => error.code === 'source_unavailable');
  await rm(join(state.projectRoot, 'source.md'));
  await writeFile(join(state.projectRoot, 'source.md'), 'x'.repeat(65537));
  await assert.rejects(state.sources.snapshot(['source']), error => error.code === 'source_unavailable');
  await writeFile(join(state.projectRoot, 'source.md'), Buffer.from([0xff, 0xfe]));
  await assert.rejects(state.sources.snapshot(['source']), error => error.code === 'source_unavailable');
  await mkdir(join(state.directory, 'external'));
  await writeFile(join(state.directory, 'external', 'nested.md'), '外部文件');
  await symlink(join(state.directory, 'external'), join(state.projectRoot, 'linked'));
  const linked = createContextSources({ projectRoot: state.projectRoot, catalog: [
    { id: 'linked', title: '越界父目录', root: state.projectRoot, path: 'linked/nested.md', origin: 'project' },
  ] });
  await assert.rejects(linked.snapshot(['linked']), error => error.code === 'source_unavailable');
});

test('v1数据库升级后原任务及人工记录完整保留', async t => {
  const state = await fixture(t);
  const original = state.store.addContext(state.task.id, {
    version: state.task.version, title: '已有资料', source: '原始引用', notes: '原有记录',
  });
  const originalProject = state.store.project;
  state.store.close();
  const legacy = new DatabaseSync(state.dbPath);
  legacy.exec('DROP TABLE runs; DROP TABLE bundles; PRAGMA user_version=1;');
  legacy.close();
  state.store = openStore({ dbPath: state.dbPath, projectRoot: state.projectRoot });
  assert.deepEqual(state.store.getTask(original.id), original);
  assert.deepEqual(state.store.project, originalProject);
  assert.deepEqual(state.store.listRuns(original.id), []);
  const { bundle } = await state.bundle();
  assert.equal(bundle.taskSnapshot.contexts[0].notes, '原有记录');
});

test('同请求幂等，不同输入不可复用ID；全局单运行且结果保留原范围', async t => {
  const state = await fixture(t);
  const { task, bundle } = await state.bundle();
  const payload = { version: task.version, bundleId: bundle.id, role: 'analyst', requestId: 'request-0001' };
  const first = state.store.createRun(task.id, payload);
  assert.equal(first.reused, false);
  const retried = state.store.createRun(task.id, payload);
  assert.equal(retried.reused, true);
  assert.equal(retried.run.id, first.run.id);
  assert.equal(retried.task.version, first.task.version);
  assert.throws(() => state.store.createRun(task.id, { ...payload, role: 'reviewer' }), error => error.code === 'request_id_conflict');
  assert.throws(() => state.store.createRun(task.id, { ...payload, version: first.task.version, requestId: 'request-0002' }), error => error.code === 'run_active');
  state.store.updateRun(first.run.id, { status: 'running' });
  state.store.appendRunEvent(first.run.id, { type: 'turn.started', message: '开始分析' });
  const changed = state.store.patchTask(task.id, { version: first.task.version, goal: '改为检查接入风险' });
  const finished = state.store.updateRun(first.run.id, { status: 'succeeded', result });
  assert.equal(finished.stale, true);
  assert.equal(finished.bundleDigest, bundle.digest);
  assert.equal(state.store.getTask(task.id).version, changed.version);
  assert.throws(() => state.store.updateRun(first.run.id, { status: 'failed', error: '覆盖结果' }), error => error.code === 'run_finished');
  assert.deepEqual(state.store.getRunById(first.run.id).result, result);
  const connection = openStore({ dbPath: state.dbPath, projectRoot: state.projectRoot });
  connection.appendRunEvent(first.run.id, { type: 'late.event', message: '迟到事件不能恢复运行中状态' });
  connection.close();
  assert.deepEqual(state.store.getRunById(first.run.id).result, result);
  assert.equal(state.store.getRunById(first.run.id).status, 'succeeded');
});

test('检查角色只接受同任务同包成功分析，缺少目标或归档任务不运行', async t => {
  const state = await fixture(t);
  const { task, bundle } = await state.bundle();
  const create = changes => state.store.createRun(task.id, {
    version: state.store.getTask(task.id).version, bundleId: bundle.id, role: 'reviewer', requestId: 'review-00001', ...changes,
  });
  assert.throws(() => create({}), status(400));
  const analysis = create({ role: 'analyst', requestId: 'analysis-0001' });
  state.store.updateRun(analysis.run.id, { status: 'failed', error: '试验失败' });
  assert.throws(() => create({ parentRunId: analysis.run.id }), status(400));
  const passed = create({ role: 'analyst', requestId: 'analysis-0002' });
  state.store.updateRun(passed.run.id, { status: 'succeeded', result });
  const reviewed = create({ parentRunId: passed.run.id });
  assert.equal(reviewed.run.parentRunId, passed.run.id);
  state.store.updateRun(reviewed.run.id, { status: 'cancelled' });
  const current = state.store.getTask(task.id);
  state.store.patchTask(task.id, { version: current.version, status: 'archived' });
  assert.throws(() => create({ role: 'analyst', requestId: 'analysis-0003' }), error => error.code === 'task_archived');
  const empty = state.store.createTask({ projectId: state.store.project.id, title: '还没明确目标' });
  const built = state.store.createBundle(empty.id, { version: empty.version, sourceIds: ['source'] }, await state.sources.snapshot(['source']));
  assert.throws(() => state.store.createRun(empty.id, {
    version: built.task.version, bundleId: built.bundle.id, role: 'analyst', requestId: 'analysis-empty',
  }), status(400));
});

test('重启仅恢复确认失去owner的运行，存活owner不被接管', async t => {
  const state = await fixture(t);
  const { task, bundle } = await state.bundle();
  const { run } = state.store.createRun(task.id, {
    version: task.version, bundleId: bundle.id, role: 'analyst', requestId: 'restart-0001',
  }, { ownerPid: 1234567 });
  state.store.updateRun(run.id, { status: 'running', hostThreadId: 'host-reference' });
  state.store.close();
  state.store = openStore({ dbPath: state.dbPath, projectRoot: state.projectRoot });
  assert.deepEqual(state.store.recoverRuns({ isAlive: () => true }), []);
  assert.equal(state.store.getRunById(run.id).status, 'running');
  const restored = state.store.recoverRuns({ isAlive: pid => { assert.equal(pid, 1234567); return false; } });
  assert.equal(restored[0].status, 'interrupted');
  assert.equal(restored[0].hostThreadId, 'host-reference');
  assert.equal(restored[0].result, null);
  assert.equal(state.store.listRuns(task.id).length, 1);
});

test('HTTP打包与运行保持版本、幂等和来源检查，导出包含完整运行输入', async t => {
  const state = await fixture(t);
  let starts = 0;
  const manager = {
    capabilities: async () => ({ host: { id: 'codex', installed: true, version: 'fixture', mode: 'analysis-only', message: '' },
      roles: [{ id: 'analyst', name: '任务分析', skillVersion: '1.0.0', description: '固定输入分析' }] }),
    prepare: async () => ({ hostVersion: 'fixture', skillVersion: '1.0.0' }),
    start: () => { starts += 1; },
    cancel: async runId => state.store.updateRun(runId, { status: 'cancelled' }),
  };
  state.server = createApp({ store: state.store, distDir: state.projectRoot, contextSources: state.sources, runManager: manager });
  state.server.listen(0, '127.0.0.1');
  await once(state.server, 'listening');
  const url = `http://127.0.0.1:${state.server.address().port}`;
  async function request(path, payload) {
    const response = await fetch(url + path, payload ? { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench',
    }, body: JSON.stringify(payload) } : {});
    return { status: response.status, data: await response.json() };
  }
  const route = `/api/tasks/${state.task.id}`;
  const built = await request(route + '/bundles', { version: state.task.version, sourceIds: ['source'] });
  assert.equal(built.status, 201);
  const payload = { version: built.data.task.version, bundleId: built.data.bundle.id, role: 'analyst', requestId: 'http-run-0001' };
  const created = await request(route + '/runs', payload);
  assert.equal(created.status, 202);
  assert.equal((await request(route + '/runs', payload)).data.run.id, created.data.run.id);
  assert.equal(starts, 1);
  assert.equal((await request(route + '/runs', { ...payload, bundleId: undefined })).status, 400);
  const stopped = await request(route + '/runs/' + created.data.run.id + '/cancel', {});
  assert.equal(stopped.data.run.status, 'cancelled');
  await writeFile(join(state.projectRoot, 'source.md'), '已经更新');
  const rejected = await request(route + '/runs', { ...payload, version: created.data.task.version, requestId: 'http-run-0002' });
  assert.equal(rejected.status, 409);
  assert.equal(rejected.data.error.code, 'bundle_sources_changed');
  const exported = await request(route + '/export');
  assert.equal(exported.data.schemaVersion, 8);
  assert.deepEqual(exported.data.release, { manifests: [], links: [], preflights: [], observations: [] });
  assert.equal(exported.data.runs[0].status, 'cancelled');
  assert.equal(exported.data.bundles[0].sources[0].content, '原始资料：需由负责人核实');
  assert.equal(starts, 1);
});
