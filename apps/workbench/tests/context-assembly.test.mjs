import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../server/store.mjs';
import { createContextSources } from '../server/context-sources.mjs';
import { createContextRetrieval } from '../server/project-context.mjs';
import { createContextAssemblyManager } from '../server/context-assembly-manager.mjs';
import { createRunManager } from '../server/run-manager.mjs';
import { createApp } from '../server/app.mjs';
import { AppError } from '../server/errors.mjs';

let serial = 0;
const requestId = () => `assembly-test-${++serial}`;
const result = { summary: '列表错误恢复建议', findings: [], nextSteps: ['核实重试后的列表结果'], limitations: ['尚未执行业务测试'] };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-context-'));
  await mkdir(join(directory, 'src'));
  await mkdir(join(directory, 'tests'));
  await writeFile(join(directory, 'src/list.ts'), 'export async function reloadList() { try { return await fetch("/list"); } catch (error) { return { error, retry: true }; } }\n');
  await writeFile(join(directory, 'tests/list.test.ts'), 'import { reloadList } from "../src/list";\n// 列表失败后重试保留筛选条件。\nreloadList();\n');
  await writeFile(join(directory, 'AGENTS.md'), '列表失败后重试应保留筛选条件；修改后核实已有测试。\n');
  await writeFile(join(directory, 'brief.md'), '手工登记资料及模板约束。\n');
  await writeFile(join(directory, 'package.json'), '{"scripts":{"test":"node --test tests/list.test.ts","build":"echo build"}}\n');
  const state = { directory, dbPath: join(directory, 'workbench.sqlite'), calls: 0, hold: null, started: null };
  state.store = openStore({ dbPath: state.dbPath, projectRoot: directory });
  state.sources = createContextSources({ projectRoot: directory,
    catalog: [{ id: 'brief', root: directory, path: 'brief.md', title: '固定规范', origin: 'project' }] });
  state.target = { id: 'sample', name: '测试业务项目', rootPath: directory,
    includePaths: ['src', 'tests', 'AGENTS.md', 'package.json'] };
  state.retrieval = createContextRetrieval({ targets: [state.target] });
  state.manager = createContextAssemblyManager({ store: state.store, retrieval: state.retrieval, contextSources: state.sources });
  state.adapter = {
    capabilities: async () => ({ host: { version: 'fixture-host', executionEnabled: true },
      roles: ['analyst', 'reviewer'].map(id => ({ id, skillVersion: 'fixture-skill' })) }),
    async run({ bundle }) {
      state.calls += 1;
      state.lastBundle = bundle;
      state.started?.resolve();
      if (state.hold) await state.hold.promise;
      return { result, skillVersion: 'fixture-skill', hostVersion: 'fixture-host' };
    },
  };
  state.runner = createRunManager({ store: state.store, adapter: state.adapter,
    beforeRun: (run, bundle) => state.manager.assertBundleFresh(bundle) });
  state.server = createApp({ store: state.store, distDir: directory, contextSources: state.sources,
    contextAssemblyManager: state.manager, runManager: state.runner });
  state.server.listen(0, '127.0.0.1');
  await once(state.server, 'listening');
  state.url = `http://127.0.0.1:${state.server.address().port}`;
  state.request = async (path, payload, method = payload === undefined ? 'GET' : 'POST') => {
    const response = await fetch(state.url + path, { method,
      headers: payload === undefined ? {} : { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
      body: payload === undefined ? undefined : JSON.stringify(payload) });
    return { status: response.status, data: await response.json() };
  };
  state.task = state.store.createTask({ projectId: state.store.project.id, title: '列表失败后重试',
    goal: '列表请求失败后可以重试并保留筛选条件', acceptance: '第一次错误后重试成功，不清空原有筛选和分页' });
  state.create = () => state.manager.create(state.task.id, {
    version: state.store.getTask(state.task.id).version, targetId: 'sample', requestId: requestId(),
  });
  state.apply = assembly => state.manager.apply(state.task.id, assembly.id, {
    version: state.store.getTask(state.task.id).version, requestId: requestId(),
  });
  t.after(async () => {
    state.hold?.resolve();
    await state.runner.close();
    state.server.closeAllConnections();
    await new Promise(done => state.server.close(done));
    state.store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return state;
}

test('装配继承项目目标，越界选择和执行期间停用不产生可用资料包', async t => {
  const f = await fixture(t);
  let enabled = true;
  const assertTaskCurrent = async (_taskId, { targetId }) => {
    if (!enabled) throw new AppError(409, 'project_disabled', '项目已停用');
    if (targetId && targetId !== 'sample') throw new AppError(409, 'project_target_mismatch', '目标不属于项目');
  };
  const setup = {
    assertTaskCurrent,
    async contextTarget(taskId, targetId) {
      await assertTaskCurrent(taskId, { targetId });
      return 'sample';
    },
  };
  f.manager = createContextAssemblyManager({ store: f.store, retrieval: f.retrieval, contextSources: f.sources, projectSetupManager: setup });
  await assert.rejects(f.manager.create(f.task.id, {
    version: 1, requestId: requestId(), targetId: 'other',
  }), error => error.code === 'project_target_mismatch');
  assert.equal(f.store.contextAssembly.list(f.task.id).length, 0);
  const first = await f.manager.create(f.task.id, { version: 1, requestId: requestId() });
  assert.equal(first.assembly.targetId, 'sample');
  assert.ok(first.assembly.sources.some(source => source.path === 'src/list.ts'));
  enabled = false;
  await assert.rejects(f.apply(first.assembly), error => error.code === 'project_disabled');
  assert.equal(f.store.listBundles(f.task.id).length, 0);
  const shown = await f.manager.get(f.task.id, first.assembly.id);
  assert.equal(shown.assembly.canApply, false);
  assert.equal(shown.assembly.staleReasons[0].code, 'project_disabled');
  enabled = true;
  f.manager = createContextAssemblyManager({
    store: f.store, contextSources: f.sources, projectSetupManager: setup,
    retrieval: { ...f.retrieval, async assemble(input) {
      const result = await f.retrieval.assemble(input);
      enabled = false;
      return result;
    } },
  });
  await assert.rejects(f.manager.create(f.task.id, { version: 1, requestId: requestId() }), error => error.code === 'project_disabled');
  assert.equal(f.store.contextAssembly.list(f.task.id).length, 1);
});

test('自动建议可经 HTTP 应用为真实 bundle；重试只读回同一包，重启后记录仍在', async t => {
  const f = await fixture(t);
  const path = `/api/tasks/${f.task.id}/context-assemblies`;
  const create = { version: 1, targetId: 'sample', requestId: requestId() };
  const first = await f.request(path, create);
  assert.equal(first.status, 201);
  const assembly = first.data.assembly;
  assert.ok(assembly.sources.some(source => source.path === 'src/list.ts'));
  assert.equal((await f.request(path, { requestId: create.requestId, targetId: 'sample', version: 1 })).data.assembly.id, assembly.id);
  assert.equal((await f.request(path, { ...create, targetId: 'other' })).status, 409);
  const apply = { version: 1, requestId: requestId() };
  const applied = await f.request(`${path}/${assembly.id}/apply`, apply);
  assert.equal(applied.status, 201);
  assert.equal(applied.data.bundle.assembly.id, assembly.id);
  assert.ok(applied.data.bundle.warnings.some(warning => warning.includes('装配覆盖')));
  assert.equal((await f.request(`${path}/${assembly.id}/apply`, apply)).data.bundle.id, applied.data.bundle.id);
  assert.equal((await f.request(`${path}/${assembly.id}/apply`, { ...apply, requestId: requestId() })).status, 409);
  assert.equal(f.store.listBundles(f.task.id).length, 1);
  const another = openStore({ dbPath: f.dbPath, projectRoot: f.directory });
  try {
    assert.equal(another.contextAssembly.get(f.task.id, assembly.id).bundleId, applied.data.bundle.id);
    assert.equal(another.getBundle(f.task.id, applied.data.bundle.id).digest, applied.data.bundle.digest);
  } finally { another.close(); }
  const exported = await f.request(`/api/tasks/${f.task.id}/export`);
  assert.equal(exported.data.schemaVersion, 8);
  assert.equal(exported.data.contextAssemblies[0].bundleId, applied.data.bundle.id);
});

test('应用事务写入关联失败时不留下包或任务修订；输入路径、跨任务及范围变化被拒绝', async t => {
  const f = await fixture(t);
  await assert.rejects(f.manager.create(f.task.id, { version: 1, targetId: 'sample', requestId: requestId(), path: '/etc/passwd' }), error => error.status === 400);
  const { assembly } = await f.create();
  const other = f.store.createTask({ projectId: f.store.project.id, title: '另一需求' });
  await assert.rejects(f.manager.get(other.id, assembly.id), error => error.status === 404);
  const original = f.store.contextAssembly.apply;
  f.store.contextAssembly.apply = () => { throw new Error('模拟关联写入失败'); };
  await assert.rejects(f.apply(assembly), /模拟关联写入失败/);
  assert.equal(f.store.getTask(f.task.id).version, 1);
  assert.equal(f.store.listBundles(f.task.id).length, 0);
  assert.equal(f.store.contextAssembly.get(f.task.id, assembly.id).bundleId, null);
  f.store.contextAssembly.apply = original;
  const renamed = f.store.patchTask(f.task.id, { version: 1, title: '另一项排序需求' });
  assert.equal(renamed.scopeVersion, 1);
  await assert.rejects(f.apply(assembly), error => error.code === 'assembly_task_changed');
});

test('检索期间改任务不保存建议；应用前改来源会显示过期并拒绝打包', async t => {
  const f = await fixture(t);
  const original = f.retrieval.assemble;
  f.retrieval.assemble = async input => {
    const output = await original(input);
    f.store.patchTask(f.task.id, { version: 1, acceptance: '修改后的验收条件' });
    return output;
  };
  await assert.rejects(f.create(), error => error.code === 'version_conflict');
  assert.equal(f.store.contextAssembly.list(f.task.id).length, 0);
  f.retrieval.assemble = original;
  const { assembly } = await f.create();
  await writeFile(join(f.directory, 'src/list.ts'), 'export function reloadList() { return "changed"; }\n');
  const shown = await f.manager.get(f.task.id, assembly.id);
  assert.equal(shown.assembly.stale, true);
  assert.equal(shown.assembly.canApply, false);
  await assert.rejects(f.apply(assembly), error => error.code === 'context_sources_changed');
  assert.equal(f.store.listBundles(f.task.id).length, 0);
});

test('固定包运行前与结果回读前均检查来源；已成功历史结果回读标为过期', async t => {
  const f = await fixture(t);
  const { assembly } = await f.create();
  const applied = await f.apply(assembly);
  const start = () => f.request(`/api/tasks/${f.task.id}/runs`, {
    version: f.store.getTask(f.task.id).version, bundleId: applied.bundle.id, role: 'analyst', requestId: requestId(),
  });
  const first = await start();
  assert.equal(first.status, 202);
  assert.equal((await f.runner.wait(first.data.run.id)).status, 'succeeded');
  assert.ok(f.lastBundle.sources.some(source => source.id === assembly.sources[0].id));
  f.hold = deferred(); f.started = deferred();
  const running = await start();
  await f.started.promise;
  await writeFile(join(f.directory, 'src/list.ts'), 'export function reloadList() { return "drift"; }\n');
  f.hold.resolve();
  const failed = await f.runner.wait(running.data.run.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.result, null);
  assert.match(failed.error, /变化/);
  const stale = await f.request(`/api/tasks/${f.task.id}/runs/${first.data.run.id}`);
  assert.equal(stale.data.run.status, 'succeeded');
  assert.equal(stale.data.run.stale, true);
  assert.equal((await start()).status, 409);
  assert.equal(f.calls, 2);
});

test('旧手工包仍可运行；运行中手工资料变化也不能写入成功结果', async t => {
  const f = await fixture(t);
  const created = f.store.createBundle(f.task.id, { version: 1, sourceIds: ['brief'] }, await f.sources.snapshot(['brief']));
  assert.equal(created.bundle.assembly, undefined);
  f.hold = deferred(); f.started = deferred();
  const run = f.store.createRun(f.task.id, { version: created.task.version, bundleId: created.bundle.id, role: 'analyst', requestId: requestId() },
    { hostVersion: 'fixture-host', skillVersion: 'fixture-skill' }).run;
  f.runner.start(run.id);
  await f.started.promise;
  await writeFile(join(f.directory, 'brief.md'), '手工规范已变化。\n');
  f.hold.resolve();
  assert.equal((await f.runner.wait(run.id)).status, 'failed');
});

test('模板固定知识自动加入新包；提交事务内治理状态失效会回滚', async t => {
  const f = await fixture(t);
  const pins = await f.sources.snapshot(['brief']);
  f.store.reuse.instanceForTask = () => ({ knowledgeBindings: [{ sourceId: 'brief', path: pins[0].path, sha256: pins[0].sha256 }] });
  let withdrawn = false;
  const reuseManager = {
    async assertTaskRunnable(taskId, { bundle }) {
      assert.ok(bundle.sources.some(source => source.id === 'brief' && source.sha256 === pins[0].sha256));
    },
    assertTaskPinnedState() {
      if (withdrawn) throw new AppError(409, 'knowledge_binding_changed', '知识评审已经撤回。');
    },
  };
  f.manager = createContextAssemblyManager({ store: f.store, retrieval: f.retrieval, contextSources: f.sources, reuseManager });
  const { assembly } = await f.create();
  withdrawn = true;
  await assert.rejects(f.apply(assembly), error => error.code === 'knowledge_binding_changed');
  assert.equal(f.store.listBundles(f.task.id).length, 0);
  withdrawn = false;
  const applied = await f.apply(assembly);
  assert.ok(applied.bundle.sources.some(source => source.id === 'brief'));
});

test('schema 6 升级保留原任务与手工包，并迁移到当前装配和项目接入结构', async t => {
  const f = await fixture(t);
  const created = f.store.createBundle(f.task.id, { version: 1, sourceIds: ['brief'] }, await f.sources.snapshot(['brief']));
  const legacy = new DatabaseSync(f.dbPath);
  legacy.exec('DROP TABLE context_assembly_requests; DROP TABLE context_assemblies; PRAGMA user_version=6;');
  legacy.close();
  const upgraded = openStore({ dbPath: f.dbPath, projectRoot: f.directory });
  try {
    assert.equal(upgraded.getTask(f.task.id).title, f.task.title);
    assert.equal(upgraded.getBundle(f.task.id, created.bundle.id).digest, created.bundle.digest);
    assert.deepEqual(upgraded.contextAssembly.list(f.task.id), []);
    const probe = new DatabaseSync(f.dbPath);
    assert.equal(probe.prepare('PRAGMA user_version').get().user_version, 10);
    probe.close();
  } finally { upgraded.close(); }
});

test('未应用建议的检索范围变化需重新装配；固定包只因选源或登记配置变化失效', async t => {
  const f = await fixture(t);
  const first = await f.create();
  const applied = await f.apply(first.assembly);
  const pending = await f.create();
  await writeFile(join(f.directory, 'src/unrelated.ts'), 'export const accountAvatar = "new";\n');
  assert.equal((await f.manager.get(f.task.id, pending.assembly.id)).assembly.canApply, false);
  await assert.rejects(f.apply(pending.assembly), error => error.code === 'context_index_changed');
  assert.equal(await f.manager.assertBundleFresh(applied.bundle), true);
  const changedRegistry = createContextRetrieval({ targets: [{ ...f.target, aliases: { '@/': 'src/' } }] });
  const changed = createContextAssemblyManager({ store: f.store, retrieval: changedRegistry, contextSources: f.sources });
  await assert.rejects(changed.assertBundleFresh(applied.bundle), error => error.code === 'context_catalog_changed');
});

test('同请求并发应用只生成一个包；请求字段顺序改变不破坏幂等', async t => {
  const f = await fixture(t);
  const { assembly } = await f.create();
  const input = { version: 1, requestId: requestId() };
  const [left, right] = await Promise.all([
    f.manager.apply(f.task.id, assembly.id, input),
    f.manager.apply(f.task.id, assembly.id, { requestId: input.requestId, version: 1 }),
  ]);
  assert.equal(left.bundle.id, right.bundle.id);
  assert.equal(f.store.listBundles(f.task.id).length, 1);
  assert.equal(f.store.getTask(f.task.id).version, 2);
});

test('模板知识与自动候选合计超出预算时不生成不完整包', async t => {
  const f = await fixture(t);
  const catalog = [];
  for (let index = 0; index < 3; index += 1) {
    await writeFile(join(f.directory, `pin-${index}.md`), 'a'.repeat(65536));
    catalog.push({ id: `pin-${index}`, root: f.directory, path: `pin-${index}.md`, title: '必需规范', origin: 'project' });
  }
  const contextSources = createContextSources({ projectRoot: f.directory, catalog });
  f.store.reuse.instanceForTask = () => ({ knowledgeBindings: catalog.map(source => ({ sourceId: source.id })) });
  f.manager = createContextAssemblyManager({ store: f.store, retrieval: f.retrieval, contextSources });
  const { assembly } = await f.create();
  await assert.rejects(f.apply(assembly), error => error.code === 'bundle_too_large');
  assert.equal(f.store.getTask(f.task.id).version, 1);
  assert.equal(f.store.listBundles(f.task.id).length, 0);
});
