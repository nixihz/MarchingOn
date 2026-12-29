import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { createProjectSetupManager } from '../server/project-setup-manager.mjs';
import { currentEvaluationProfile } from '../server/evaluation-catalog.mjs';
import { createContextAssemblyManager } from '../server/context-assembly-manager.mjs';
import { createContextRetrieval } from '../server/project-context.mjs';
import { createContextSources } from '../server/context-sources.mjs';
import { createRunManager } from '../server/run-manager.mjs';
import { AppError } from '../server/errors.mjs';
import { setupDigest, setupState } from '../server/project-setup-store.mjs';
import { authorizeProjectSetupCommit } from '../server/project-setup-commit.mjs';
import { execFileSync } from 'node:child_process';

let serial = 0;
const key = () => `project-setup-${++serial}`;
const profile = (model = 'fixture-model', version = 'fixture-skill') => ({
  version: 'fixture-runtime', host: { id: 'codex', version: 'fixture', executableFingerprint: 'fixture-executable' },
  model, providerFingerprint: 'fixture-provider', adapterFingerprint: 'fixture-adapter',
  roles: ['analyst', 'reviewer'].map(id => ({ id, skillVersion: `${id}-${version}` })),
  fingerprint: `${model}-${version}`, available: true, message: '固定测试宿主。',
  sources: { model: 'host-config:model', executable: 'platform-default:codex-on-PATH', provider: 'platform-default:openai-route' },
});
const report = { summary: '列表错误重试方案', findings: [], nextSteps: ['核对同一筛选条件'], limitations: ['未执行业务测试'] };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function storeActivate(f, values, requestId, fingerprint, options = {}) {
  const expectedState = options.expectedState ?? setupState(null);
  const expectedActiveRevisionId = options.expectedActiveRevisionId ?? expectedState.activeRevisionId;
  const review = options.review ?? null;
  const id = 'sample';
  const commit = authorizeProjectSetupCommit({ id, values, requestId, fingerprint, expectedState, expectedActiveRevisionId, review });
  return f.store.projectSetups.activate(id, values, requestId, fingerprint, { ...options, expectedState, review, commit });
}
async function fixture(t, { useDefaultMethods = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-setup-'));
  const rootPath = join(directory, 'business');
  await mkdir(join(rootPath, 'src'), { recursive: true });
  await writeFile(join(rootPath, 'src/list.ts'), '// 列表失败后重试保持筛选条件，避免用户重新输入。\nexport function retryList() { return { filters: "keep", retry: true }; }\n');
  await writeFile(join(rootPath, 'AGENTS.md'), '列表失败重试保留筛选条件。\n');
  const git = args => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q', '-b', 'feature/setup']);
  git(['config', 'user.name', '项目接入测试']);
  git(['config', 'user.email', 'project-setup@example.invalid']);
  git(['add', '.']); git(['commit', '-qm', '接入基线']);
  const baseHead = git(['rev-parse', 'HEAD']);
  const methodPath = join(directory, 'workflow.md');
  await writeFile(methodPath, '固定方法：分析不代替工程测试与发布许可。\n');
  const state = { directory, rootPath, methodPath, dbPath: join(directory, 'workbench.sqlite'),
    runtime: profile(), profileHook: null, calls: 0, inputs: [], hold: null, started: null, projectIds: ['sample'], git, baseHead };
  state.store = openStore({ dbPath: state.dbPath, projectRoot: directory });
  state.legacy = state.store.createTask({ projectId: state.store.project.id, title: '保留的旧任务', goal: '原需求', acceptance: '原验收' });
  const descriptor = id => {
    if (!state.projectIds.includes(id)) throw new AppError(404, 'registered_project_not_found', '未登记。');
    return { id, name: '业务项目', rootPath, repository: 'https://example.invalid/business.git',
      registryVersion: 'fixture-v1', fingerprint: `fixture-${id}`,
      context: { targetId: id, includePaths: ['src', 'AGENTS.md'] },
      engineering: { targetId: id, expectedBranch: 'feature/setup', baseHead,
        actions: [{ id: 'verify', label: '固定回归' }, { id: 'build', label: '构建' }], commands: {} },
      release: { local: { targetId: 'local-demo', providerTargetId: 'local-release://demo-demand' }, shipyard: [{ id: 'sample-release' }] },
      observation: { kubernetes: [{ id: 'sample-observation' }] },
      provenance: [{ field: 'context.targetId', source: 'project-registry', reference: `fixture:${id}`, description: '测试登记' }],
    };
  };
  state.registry = { describe: descriptor, list: () => state.projectIds.map(descriptor),
    tools: () => [{ id: 'node', executable: process.execPath, source: 'platform-default' }] };
  state.adapter = {
    async profile() { await state.profileHook?.(); return structuredClone(state.runtime); },
    async capabilities() { return { host: { version: 'fixture', executionEnabled: true }, roles: state.runtime.roles }; },
    async run(input) {
      state.calls += 1; state.inputs.push(input); state.started?.resolve();
      if (state.hold) await state.hold.promise;
      return { result: report, skillVersion: input.expectedSkillVersion, hostVersion: 'fixture',
        runtimeFingerprint: input.expectedRuntimeProfile?.fingerprint };
    },
  };
  state.manager = createProjectSetupManager({ store: state.store, adapter: state.adapter, registry: state.registry,
    methods: useDefaultMethods ? undefined : [{ id: 'fixture-workflow', name: '固定工作方法', path: methodPath }],
    activity: taskId => state.activity?.(taskId) ?? [] });
  state.sources = createContextSources({ projectRoot: directory, catalog: [] });
  state.assembly = createContextAssemblyManager({ store: state.store, contextSources: state.sources, projectSetupManager: state.manager,
    retrieval: createContextRetrieval({ targets: [descriptor('sample')].map(project => ({
      id: project.id, name: project.name, rootPath: project.rootPath, includePaths: project.context.includePaths,
    })) }) });
  state.runner = createRunManager({ store: state.store, adapter: state.adapter,
    beforeRun: (run, bundle) => state.assembly.assertBundleFresh(bundle),
    runtimeBinding: async run => {
      const config = await state.manager.assertTaskCurrent(run.taskId, { kind: 'analysis', role: run.role });
      return config ? { runtimeProfile: config.runtime } : null;
    } });
  state.otherCalls = [];
  state.server = createApp({ store: state.store, distDir: directory, contextSources: state.sources,
    contextAssemblyManager: state.assembly, runManager: state.runner, projectSetupManager: state.manager,
    releaseManager: { manifest: () => { state.otherCalls.push('release'); return {}; } },
    feedbackManager: { investigate: () => { state.otherCalls.push('feedback'); return {}; } },
    executionManager: { create: () => { state.otherCalls.push('execution'); return {}; }, list: () => ({ plans: [] }) },
    inspectProject: async path => { state.inspectedRoot = path; return { branch: 'fixture' }; },
  });
  state.server.listen(0, '127.0.0.1'); await once(state.server, 'listening');
  state.request = async (path, payload, method = payload === undefined ? 'GET' : 'POST') => {
    const response = await fetch(`http://127.0.0.1:${state.server.address().port}${path}`, { method,
      headers: payload === undefined ? {} : { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
      body: payload === undefined ? undefined : JSON.stringify(payload) });
    return { status: response.status, data: await response.json() };
  };
  state.activate = async (id = 'sample') => {
    const { setup } = await state.manager.check(id);
    return state.manager.activate(id, { requestId: key(), expectedConfigDigest: setup.check.configDigest, maintainer: { name: '测试维护者' } });
  };
  state.create = (fields = {}) => state.manager.createTask({ projectId: state.store.project.id,
    title: '列表失败后重试', goal: '请求失败后重试并保留筛选', acceptance: '重试成功且筛选保持', ...fields });
  state.prepare = async task => {
    const created = await state.assembly.create(task.id, { version: task.version, requestId: key() });
    return state.assembly.apply(task.id, created.assembly.id, { version: task.version, requestId: key() });
  };
  t.after(async () => {
    state.hold?.resolve(); await state.runner.close();
    state.server.closeAllConnections(); await new Promise(done => state.server.close(done));
    state.store.close(); await rm(directory, { recursive: true, force: true });
  });
  return state;
}

test('个人记录独立于其他业务配置，显式绑定才允许使用核验后的配置', async t => {
  const f = await fixture(t);
  await f.activate();
  const input = { project: f.store.project.id, title: '自用评估', goal: '核对接续', kind: 'progress', text: '已有发现' };
  const save = fields => f.request('/api/work/records', { ...input, requestId: key(), ...fields });
  const bound = await save({ setupId: 'sample' });
  assert.equal(bound.data.task.projectBinding.setupId, 'sample');
  f.runtime = profile('changed-model');
  assert.equal((await save({ setupId: 'sample' })).data.error.code, 'project_config_drift');
  const personal = await save({});
  assert.equal(personal.status, 200);
  const task = personal.data.task;
  assert.equal(task.projectBinding, undefined);
  assert.notEqual(task.id, bound.data.task.id);
  const blocked = await f.request('/api/tasks/' + task.id + '/execution-plans', {});
  assert.equal(blocked.data.error.code, 'work_only');
  assert.deepEqual(f.otherCalls, []);
  assert.equal((await save({ text: '补充结果' })).data.task.records.length, 2);
  assert.equal((await f.request('/api/tasks', { projectId: f.store.project.id, title: '工程任务' })).data.error.code, 'project_config_drift');
});

test('统一 Skill 下的研发、发布和反馈仍能登记为原有的手工方法', async testContext => {
  const environment = await fixture(testContext, { useDefaultMethods: true });
  const response = await environment.request('/api/project-setups/sample/check', {});
  assert.equal(response.status, 200);
  assert.equal(response.data.setup.check.ready, true);
  const methods = response.data.setup.check.config.skills.filter(method => method.mode === 'manual-only');
  assert.deepEqual(methods.map(method => method.id),
    ['marchingon-engineering-loop', 'marchingon-release-delivery', 'marchingon-feedback-loop']);
  for (const method of methods) {
    const profile = await currentEvaluationProfile(method.id, environment.adapter);
    assert.match(method.version, /@sha256:[a-f0-9]{64}$/);
    assert.equal(profile.skill.version, method.version);
    assert.equal(profile.available, false);
    assert.equal(profile.suite, null);
  }
});

test('草稿同请求回读已继承的项目，不再次检查已变化的宿主', async testContext => {
  const environment = await fixture(testContext);
  await environment.activate();
  const input = { projectId: environment.store.project.id, setupId: 'sample', requestId: key(), title: '已继承项目的草稿' };
  const created = await environment.request('/api/tasks', input);
  assert.equal(created.status, 201);
  assert.equal(created.data.task.projectBinding.setupId, 'sample');
  environment.runtime = profile('另一宿主模型');
  const replayed = await environment.request('/api/tasks', input);
  assert.equal(replayed.status, 201);
  assert.equal(replayed.data.task.id, created.data.task.id);
  assert.equal((await environment.request('/api/tasks', { ...input, requestId: key() })).data.error.code, 'project_config_drift');
  assert.equal((await environment.request('/api/tasks', { ...input, title: '新输入' })).data.error.code, 'request_id_conflict');
  assert.equal((await environment.request('/api/tasks')).data.tasks.length, 2);
});

test('只读检查、一次启用和两个新任务自动继承经 HTTP 完整接通，旧任务与重启记录保留', async t => {
  const f = await fixture(t);
  const legacyBefore = JSON.stringify(f.store.getTask(f.legacy.id));
  const inspected = await f.request('/api/project-setups/sample/check', {});
  assert.equal(inspected.status, 200);
  assert.equal(inspected.data.setup.check.ready, true);
  assert.equal(inspected.data.setup.status, 'unconfigured');
  assert.deepEqual(f.otherCalls, []);
  assert.equal(f.calls, 0);
  const activated = await f.request('/api/project-setups/sample/activate', {
    requestId: key(), expectedConfigDigest: inspected.data.setup.check.configDigest, maintainer: { name: '维护者声明', note: '只接入此项目' },
  });
  assert.equal(activated.status, 200);
  assert.equal(activated.data.setup.revision.maintainer.declaration, 'local-operator');
  const fields = { projectId: f.store.project.id, title: '列表恢复', goal: '失败重试', acceptance: '筛选保持' };
  const one = await f.request('/api/tasks', fields);
  const two = await f.request('/api/tasks', { ...fields, title: '搜索后返回列表' });
  assert.equal(one.status, 201); assert.equal(two.status, 201);
  assert.deepEqual(one.data.task.projectBinding, two.data.task.projectBinding);
  assert.equal(one.data.task.projectId, f.store.project.id);
  assert.equal(one.data.task.projectBinding.setupId, 'sample');
  const effective = (await f.request(`/api/tasks/${one.data.task.id}/effective-config`)).data;
  assert.equal(effective.status, 'active');
  const inherited = await f.request(`/api/tasks/${one.data.task.id}/context-targets`);
  assert.equal(inherited.status, 200);
  assert.deepEqual(inherited.data.readiness, { kind: 'inherited', targetId: 'sample' });
  const prepared = await f.request(`/api/tasks/${one.data.task.id}/context-assemblies`, { version: one.data.task.version, requestId: key() });
  assert.equal(prepared.status, 201);
  assert.ok(prepared.data.assembly.sources.some(source => source.path === 'src/list.ts'));
  assert.equal(effective.config.runtime.model, 'fixture-model');
  assert.equal(effective.provenance.find(entry => entry.field === 'runtime.model').source, 'host-config:model');
  assert.equal(effective.config.skills.find(entry => entry.id === 'fixture-workflow').mode, 'manual-only');
  assert.equal(JSON.stringify(f.store.getTask(f.legacy.id)), legacyBefore);
  assert.equal((await f.request(`/api/tasks/${f.legacy.id}/effective-config`)).data.mode, 'legacy');
  const reopened = openStore({ dbPath: f.dbPath, projectRoot: f.directory });
  try {
    assert.deepEqual(reopened.getTask(one.data.task.id).projectBinding, one.data.task.projectBinding);
    assert.equal(reopened.projectSetups.revision(one.data.task.projectBinding.revisionId).maintainer.name, '维护者声明');
  } finally { reopened.close(); }
  const exported = (await f.request(`/api/tasks/${one.data.task.id}/export`)).data;
  assert.equal(exported.schemaVersion, 8);
  assert.equal(exported.effectiveConfig.projectBinding.configDigest, one.data.task.projectBinding.configDigest);
});

test('启用请求幂等、过期配置和任务覆盖字段均被拒绝', async t => {
  const f = await fixture(t);
  const checked = (await f.manager.get('sample')).setup.check;
  const payload = { requestId: key(), expectedConfigDigest: checked.configDigest, maintainer: { name: '维护者' } };
  const first = await f.manager.activate('sample', payload);
  const repeated = await f.manager.activate('sample', payload);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.revision.id, first.revision.id);
  assert.equal((await f.manager.activate('sample', { ...payload, requestId: key() })).revision.id, first.revision.id);
  assert.equal(f.store.projectSetups.revisions('sample').length, 1);
  await assert.rejects(f.manager.activate('sample', { ...payload, maintainer: { name: '另一人' } }), error => error.code === 'request_id_conflict');
  await assert.rejects(f.manager.activate('sample', { ...payload, requestId: key(), command: 'danger' }), error => error.status === 400);
  await assert.rejects(f.create({ model: 'override' }), error => error.status === 400);
  await assert.rejects(f.create({ setupId: 'other' }), error => error.code === 'project_setup_inactive');
  f.runtime = profile('changed-model');
  await assert.rejects(f.manager.activate('sample', { ...payload, requestId: key() }), error => error.code === 'project_config_drift');
  assert.equal(f.store.projectSetups.revisions('sample').length, 1);
  assert.equal(f.store.listTasks().length, 1);
});

test('新配置版本不静默覆盖旧任务，停用不能经省略项目创建绕回 legacy', async t => {
  const f = await fixture(t);
  await f.activate();
  const original = await f.create();
  f.runtime = profile('new-model');
  assert.equal((await f.manager.effective(original.id)).status, 'drifted');
  assert.ok((await f.manager.effective(original.id)).issues.some(value => value.includes('new-model')));
  await assert.rejects(f.manager.assertTaskCurrent(original.id), error => error.code === 'project_config_drift');
  const second = await f.activate();
  const fresh = await f.create();
  assert.equal(fresh.projectBinding.revision, 2);
  assert.equal(f.store.getTask(original.id).projectBinding.revision, 1);
  assert.equal((await f.manager.effective(original.id)).config.runtime.model, 'fixture-model');
  assert.equal((await f.manager.effective(original.id)).updateAvailable, true);
  await f.manager.disable('sample', { requestId: key(), expectedRevisionId: second.revision.id, reason: '暂停使用' });
  await assert.rejects(f.create(), error => error.code === 'project_setup_inactive');
  await assert.rejects(f.manager.assertTaskCurrent(fresh.id), error => error.code === 'project_setup_disabled');
  assert.equal((await f.manager.effective(fresh.id)).status, 'disabled');
  const blocked = await f.request(`/api/tasks/${fresh.id}/context-targets`);
  assert.equal(blocked.status, 200);
  assert.equal(blocked.data.readiness.kind, 'blocked');
  assert.equal(blocked.data.readiness.code, 'project_setup_disabled');
  assert.deepEqual(blocked.data.targets, []);
  assert.equal((await f.request(`/api/tasks/${fresh.id}`)).status, 200);
  assert.equal((await f.manager.effective(f.legacy.id)).mode, 'legacy');
});

test('显式采用已启用新版本后新运行继承新配置，原上下文、运行和绑定依据保持不变', async t => {
  const f = await fixture(t); const original = await f.activate();
  const task = await f.create(); const prepared = await f.prepare(task);
  const start = () => f.request(`/api/tasks/${task.id}/runs`, {
    version: f.store.getTask(task.id).version, requestId: key(), role: 'analyst', bundleId: prepared.bundle.id,
  });
  const first = await start(); assert.equal(first.status, 202);
  await f.runner.wait(first.data.run.id);
  const beforeTask = f.store.getTask(task.id);
  const beforeRun = JSON.stringify(f.store.getRun(task.id, first.data.run.id));
  const beforeBundle = JSON.stringify(f.store.getBundle(task.id, prepared.bundle.id));
  const beforeRevision = JSON.stringify(f.store.projectSetups.revision(original.revision.id));
  f.runtime = profile('adopted-model');
  const target = await f.activate();
  const available = (await f.request(`/api/tasks/${task.id}/effective-config`)).data.adoption;
  assert.equal(available.available, true);
  const payload = { version: beforeTask.version, revisionId: available.revisionId,
    reason: '核对并采用新的模型和辅助资料配置', requestId: key() };
  const adopted = await f.request(`/api/tasks/${task.id}/effective-config/adopt`, payload);
  assert.equal(adopted.status, 200);
  assert.equal(adopted.data.task.version, beforeTask.version + 1);
  assert.equal(adopted.data.task.scopeVersion, beforeTask.scopeVersion);
  assert.equal(adopted.data.config.config.runtime.model, 'adopted-model');
  assert.equal(adopted.data.task.projectBinding.revisionId, target.revision.id);
  const activity = adopted.data.task.events.at(-1);
  assert.equal(activity.type, 'project.config.adopted');
  assert.deepEqual(activity.previousBinding, beforeTask.projectBinding);
  assert.deepEqual(activity.nextBinding, adopted.data.task.projectBinding);
  assert.equal(activity.reason, payload.reason);
  assert.equal(activity.requestId, payload.requestId);
  assert.equal(JSON.stringify(f.store.getRun(task.id, first.data.run.id)), beforeRun);
  assert.equal(JSON.stringify(f.store.getBundle(task.id, prepared.bundle.id)), beforeBundle);
  assert.equal(JSON.stringify(f.store.projectSetups.revision(original.revision.id)), beforeRevision);
  const second = await start(); assert.equal(second.status, 202);
  assert.equal((await f.runner.wait(second.data.run.id)).status, 'succeeded');
  assert.equal(f.inputs[1].expectedRuntimeProfile.model, 'adopted-model');
  assert.equal(second.data.run.projectBinding.revisionId, target.revision.id);
  const replay = await f.request(`/api/tasks/${task.id}/effective-config/adopt`, payload);
  assert.equal(replay.status, 200); assert.equal(replay.data.reused, true);
  assert.equal(replay.data.task.version, f.store.getTask(task.id).version);
  assert.equal(replay.data.task.events.filter(event => event.type === 'project.config.adopted').length, 1);
  assert.equal((await f.request(`/api/tasks/${task.id}/effective-config/adopt`, { ...payload, reason: '不同输入' })).status, 409);
  const reopened = openStore({ dbPath: f.dbPath, projectRoot: f.directory });
  try {
    assert.equal(reopened.getTask(task.id).projectBinding.revisionId, target.revision.id);
    assert.deepEqual(reopened.getTask(task.id).events.find(event => event.type === 'project.config.adopted'), activity);
  } finally { reopened.close(); }
});

test('配置采用拒绝跨项目、legacy迁入、未启用漂移、未通过检查、停用和归档，不改原绑定', async t => {
  const f = await fixture(t); await f.activate();
  const task = await f.create();
  const original = JSON.stringify(f.store.getTask(task.id));
  f.projectIds.push('other');
  const other = await f.activate('other');
  const input = { version: task.version, revisionId: other.revision.id, reason: '更新资料', requestId: key() };
  await assert.rejects(f.manager.adopt(task.id, input), { code: 'setup_version_conflict' });
  await assert.rejects(f.manager.adopt(f.legacy.id, { ...input, version: f.legacy.version, requestId: key() }), { code: 'setup_binding_required' });
  assert.equal((await f.manager.effective(f.legacy.id)).adoption.revisionId, null);
  f.runtime = profile('not-activated');
  assert.equal((await f.manager.effective(task.id)).adoption.available, false);
  const target = await f.activate();
  input.revisionId = target.revision.id;
  f.runtime = profile('changed-after-activation');
  await assert.rejects(f.manager.adopt(task.id, { ...input, requestId: key() }), { code: 'setup_adoption_blocked' });
  f.runtime = profile('not-activated'); f.runtime.available = false;
  await assert.rejects(f.manager.adopt(task.id, { ...input, requestId: key() }), { code: 'setup_adoption_blocked' });
  f.runtime.available = true;
  await f.manager.disable('sample', { requestId: key(), expectedRevisionId: target.revision.id, reason: '暂停' });
  const disabled = (await f.manager.effective(task.id)).adoption;
  assert.equal(disabled.available, false); assert.equal(disabled.revisionId, target.revision.id);
  await assert.rejects(f.manager.adopt(task.id, { ...input, requestId: key() }), { code: 'setup_adoption_blocked' });
  assert.equal(JSON.stringify(f.store.getTask(task.id)), original);
  const next = await f.activate();
  const archived = f.store.patchTask(task.id, { version: task.version, status: 'archived' });
  await assert.rejects(f.manager.adopt(task.id, { ...input, revisionId: next.revision.id,
    version: archived.version, requestId: key() }), { code: 'setup_adoption_blocked' });
  assert.deepEqual(f.store.getTask(task.id).projectBinding, task.projectBinding);
});

test('核对期间任务版本或启用版本变化时拒绝采用，空原因与额外字段不能进入更新', async t => {
  const f = await fixture(t); await f.activate(); const task = await f.create();
  f.runtime = profile('updated'); const target = await f.activate();
  const payload = { version: task.version, revisionId: target.revision.id, reason: '主动核对更新', requestId: key() };
  await assert.rejects(f.manager.adopt(task.id, { ...payload, reason: ' ' }), error => error.status === 400);
  await assert.rejects(f.manager.adopt(task.id, { ...payload, configDigest: 'override' }), error => error.status === 400);
  f.profileHook = () => {
    f.profileHook = null;
    f.store.patchTask(task.id, { version: task.version, owner: '并发更新' });
  };
  await assert.rejects(f.manager.adopt(task.id, payload), { code: 'version_conflict' });
  payload.version = f.store.getTask(task.id).version;
  f.profileHook = () => {
    f.profileHook = null;
    storeActivate(f, { ...target.revision, maintainer: { name: '并发维护者' } }, key(), 'adopt-concurrent-activation', { expectedState: f.store.projectSetups.state('sample') });
  };
  await assert.rejects(f.manager.adopt(task.id, payload), { code: 'setup_version_conflict' });
  assert.deepEqual(f.store.getTask(task.id).projectBinding, task.projectBinding);
  assert.equal(f.store.getTask(task.id).events.some(event => event.type === 'project.config.adopted'), false);
});

test('活跃分析、工程占用和工具准备阻断采用，结束后原请求可以成功核对', async t => {
  const f = await fixture(t); await f.activate(); const task = await f.create();
  const prepared = await f.prepare(task);
  const queued = f.store.createRun(task.id, {
    version: f.store.getTask(task.id).version, requestId: key(), role: 'analyst', bundleId: prepared.bundle.id,
  }, { skillVersion: 'analyst-fixture-skill', hostVersion: 'fixture' });
  f.runtime = profile('new-config'); const target = await f.activate();
  const payload = { version: f.store.getTask(task.id).version, revisionId: target.revision.id, reason: '核对新配置', requestId: key() };
  const live = await f.manager.effective(task.id);
  assert.equal(live.adoption.available, false);
  assert.match(live.adoption.blockedReasons.join(' '), /Agent 分析/);
  await assert.rejects(f.manager.adopt(task.id, payload), { code: 'setup_adoption_blocked' });
  await f.runner.cancel(queued.run.id);
  const claim = f.store.engineering.claims.acquire({ taskId: task.id, operationId: 'in-flight-apply' });
  await assert.rejects(f.manager.adopt(task.id, payload), { code: 'setup_adoption_blocked' });
  f.store.engineering.claims.release(claim.id);
  f.activity = () => ['浏览器验证正在准备或执行。'];
  await assert.rejects(f.manager.adopt(task.id, payload), { code: 'setup_adoption_blocked' });
  f.activity = null;
  const adopted = await f.manager.adopt(task.id, payload);
  assert.equal(adopted.task.projectBinding.revisionId, target.revision.id);
  assert.equal(adopted.task.events.filter(event => event.type === 'project.config.adopted').length, 1);
});

test('采用请求回执保存失败会同时回滚任务绑定与活动记录', async t => {
  const f = await fixture(t); await f.activate(); const task = await f.create();
  f.runtime = profile('updated'); const target = await f.activate();
  const before = JSON.stringify(f.store.getTask(task.id));
  const probe = new DatabaseSync(f.dbPath);
  probe.exec("CREATE TRIGGER reject_adoption_receipt BEFORE INSERT ON project_setup_requests BEGIN SELECT RAISE(ABORT, 'adoption receipt failure'); END;");
  const payload = { version: task.version, revisionId: target.revision.id, reason: '检查事务', requestId: key() };
  await assert.rejects(f.manager.adopt(task.id, payload), /adoption receipt failure/);
  assert.equal(JSON.stringify(f.store.getTask(task.id)), before);
  probe.exec('DROP TRIGGER reject_adoption_receipt'); probe.close();
  assert.equal((await f.manager.adopt(task.id, payload)).task.projectBinding.revisionId, target.revision.id);
});

test('任务创建期间接入停用或切换版本，在写事务内拒绝旧绑定', async t => {
  const f = await fixture(t);
  const active = await f.activate();
  f.profileHook = () => {
    f.profileHook = null;
    f.store.projectSetups.disable('sample', { expectedRevisionId: active.revision.id, reason: '并发停用' }, key(), 'concurrent-disable');
  };
  await assert.rejects(f.create(), error => error.code === 'setup_version_conflict');
  assert.equal(f.store.listTasks().length, 1);
  await f.activate();
  f.profileHook = () => {
    f.profileHook = null;
    const old = f.store.projectSetups.revision(f.store.projectSetups.get('sample').activeRevisionId);
    storeActivate(f, { ...old, maintainer: { ...old.maintainer, name: '并发维护者' } }, key(), 'concurrent-activate', { expectedState: f.store.projectSetups.state('sample') });
  };
  await assert.rejects(f.create(), error => error.code === 'setup_version_conflict');
  assert.equal(f.store.listTasks().length, 1);
});

test('上下文自动选择绑定项目，实际分析使用冻结运行配置，运行期间漂移拒绝成功回写', async t => {
  const f = await fixture(t); await f.activate();
  const task = await f.create(); const prepared = await f.prepare(task);
  assert.equal(prepared.assembly.targetId, 'sample');
  assert.ok(prepared.bundle.sources.some(source => source.path === 'src/list.ts'));
  await assert.rejects(f.manager.contextTarget(task.id, 'other'), error => error.code === 'project_target_mismatch');
  await assert.rejects(f.manager.engineeringTarget(task.id, 'other'), error => error.code === 'project_target_mismatch');
  await assert.rejects(f.manager.assertTaskCurrent(task.id, { kind: 'engineering', actionId: 'shell' }), error => error.code === 'project_target_mismatch');
  const start = async () => f.request(`/api/tasks/${task.id}/runs`, {
    version: f.store.getTask(task.id).version, requestId: key(), role: 'analyst', bundleId: prepared.bundle.id,
  });
  const first = await start(); assert.equal(first.status, 202);
  assert.equal((await f.runner.wait(first.data.run.id)).status, 'succeeded');
  assert.equal(f.inputs[0].expectedRuntimeProfile.model, 'fixture-model');
  assert.deepEqual(f.store.getRun(task.id, first.data.run.id).projectBinding, task.projectBinding);
  f.started = deferred(); f.hold = deferred();
  const second = await start(); await f.started.promise;
  f.runtime = profile('changed-in-flight');
  f.hold.resolve();
  const failed = await f.runner.wait(second.data.run.id);
  assert.equal(failed.status, 'failed'); assert.equal(failed.result, null);
  assert.match(failed.error, /配置/);
  assert.equal((await start()).status, 409);
  assert.equal(f.calls, 2);
  const history = await f.request(`/api/tasks/${task.id}/runs/${first.data.run.id}`);
  assert.equal(history.data.run.status, 'succeeded'); assert.equal(history.data.run.stale, true);
});

test('Skill 变更或工具缺失会阻断继承，未固定模型不能启用', async t => {
  const f = await fixture(t); await f.activate(); const task = await f.create();
  await writeFile(f.methodPath, '已经改变的方法。\n');
  await assert.rejects(f.manager.assertTaskCurrent(task.id), error => error.code === 'project_config_drift');
  f.registry.tools = () => [{ id: 'missing', executable: join(f.directory, 'missing'), source: 'platform-default' }];
  const missing = (await f.manager.check('sample')).setup.check;
  assert.equal(missing.ready, false);
  assert.equal(missing.checks.find(check => check.id === 'tool:missing').status, 'blocked');
  await assert.rejects(f.activate(), error => error.code === 'project_setup_unavailable');
  f.runtime = profile(null);
  assert.match((await f.manager.check('sample')).setup.check.checks.find(check => check.id === 'runtime').message, /固定分析模型/);
});

test('多个启用项目要求选择；尚未接入时保留旧路径且 API 不接受虚构身份', async t => {
  const f = await fixture(t);
  const legacy = await f.create();
  assert.equal(legacy.projectBinding, undefined);
  f.projectIds.push('other'); await f.activate(); await f.activate('other');
  await assert.rejects(f.create(), error => error.code === 'project_setup_required');
  assert.equal((await f.create({ setupId: 'other' })).projectBinding.setupId, 'other');
  await assert.rejects(f.create({ setupId: 'sample', projectId: 'wrong-workbench' }), error => error.status === 400);
});

test('发布反馈新操作受接入状态守卫，跨项目配方在绑定未实现前明确拒绝', async t => {
  const f = await fixture(t); const activated = await f.activate(); const task = await f.create();
  const cross = await f.request(`/api/tasks/${task.id}/execution-plans`, {});
  assert.equal(cross.status, 409); assert.equal(cross.data.error.code, 'project_execution_unbound');
  assert.equal((await f.request(`/api/tasks/${task.id}/execution-plans`)).status, 200);
  await f.manager.disable('sample', { requestId: key(), expectedRevisionId: activated.revision.id, reason: '停用' });
  assert.equal((await f.request(`/api/tasks/${task.id}/release-manifests`, {})).status, 409);
  assert.equal((await f.request(`/api/tasks/${task.id}/incidents/example/investigations`, {})).status, 409);
  assert.deepEqual(f.otherCalls, []);
});

test('反馈分流新任务保留项目绑定，不能因内部创建入口丢失继承', async t => {
  const f = await fixture(t); await f.activate(); const origin = await f.create();
  const current = (await f.manager.get('sample')).setup.check;
  const changed = await f.manager.activate('sample', { requestId: key(), expectedConfigDigest: current.configDigest,
    maintainer: { name: '新的维护者声明' } });
  assert.equal((await f.manager.effective(origin.id)).status, 'active');
  const saved = f.store.feedback.addSignal({ sourceId: 'manual-feedback', sourceEventId: key(), requestId: key() },
    { status: 'exact', taskId: origin.id }, 'fixture-signal');
  const routed = f.store.feedback.route(saved.signal.id, { requestId: key(), route: 'new-task', taskId: origin.id,
    version: origin.version, newTask: { projectId: origin.projectId, title: '返修任务', goal: '修复原问题', acceptance: '原场景通过' } },
  { associationId: saved.association.id, originRevisionId: 'fixture-origin', originManifestId: 'fixture-manifest',
    title: '反馈', expected: '恢复', actual: '失败', scenario: '重试' });
  assert.equal(routed.task.projectBinding.setupId, origin.projectBinding.setupId);
  assert.equal(routed.task.projectBinding.configDigest, origin.projectBinding.configDigest);
  assert.equal(routed.task.projectBinding.revisionId, changed.revision.id);
  assert.equal(f.store.getTask(origin.id).projectBinding.revision, 1);
});

test('保存请求回执失败会回滚接入与修订，不留下半启用配置', async t => {
  const f = await fixture(t);
  const probe = new DatabaseSync(f.dbPath);
  probe.exec("CREATE TRIGGER reject_setup_receipt BEFORE INSERT ON project_setup_requests BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END;");
  probe.close();
  await assert.rejects(f.activate(), /fixture receipt failure/);
  assert.equal(f.store.projectSetups.get('sample'), null);
  assert.equal(f.store.projectSetups.revisions('sample').length, 0);
  assert.equal(f.store.listTasks().length, 1);
});

test('宿主可用性变化不会伪造配置版本，但会阻止已绑定任务继续', async t => {
  const f = await fixture(t); const activated = await f.activate(); const task = await f.create();
  f.runtime.available = false; f.runtime.message = '测试宿主暂不可用';
  const checked = (await f.manager.check('sample')).setup.check;
  assert.equal(checked.configDigest, activated.revision.configDigest);
  assert.equal(checked.ready, false);
  await assert.rejects(f.manager.assertTaskCurrent(task.id), error => error.code === 'project_setup_unavailable');
  assert.match((await f.manager.effective(task.id)).issues.join(' '), /暂不可用/);
});

test('真实 Git 分支失配在接入时阻断，不会把工具存在误报成工程现场可用', async t => {
  const f = await fixture(t);
  const original = (await f.manager.check('sample')).setup.check;
  assert.equal(original.checks.find(check => check.id === 'engineering-target').observed.branch, 'feature/setup');
  await f.activate(); const task = await f.create();
  f.git(['checkout', '-qb', 'other-work']);
  const before = f.git(['status', '--porcelain=v1']);
  const changed = (await f.manager.check('sample')).setup.check;
  assert.equal(changed.ready, false);
  assert.equal(changed.configDigest, original.configDigest);
  assert.equal(changed.checks.find(check => check.id === 'tool:node').status, 'ready');
  assert.equal(changed.checks.find(check => check.id === 'engineering-target').code, 'branch_changed');
  await assert.rejects(f.activate(), error => error.code === 'project_setup_unavailable');
  await assert.rejects(f.manager.assertTaskCurrent(task.id), error => error.code === 'project_setup_unavailable');
  assert.equal(f.git(['status', '--porcelain=v1']), before);
  assert.equal(f.calls, 0);
});

test('真实 Git 非祖先基线和仓库子目录均不能通过接入现场检查', async t => {
  const f = await fixture(t);
  const describe = f.registry.describe;
  const unrelated = f.git(['commit-tree', f.git(['rev-parse', 'HEAD^{tree}']), '-m', '无父提交的另一基线']);
  f.registry.describe = id => {
    const value = describe(id);
    value.engineering.baseHead = unrelated;
    return value;
  };
  const baseline = (await f.manager.check('sample')).setup.check;
  assert.equal(baseline.ready, false);
  assert.equal(baseline.checks.find(check => check.id === 'engineering-target').code, 'target_unavailable');
  f.registry.describe = id => ({ ...describe(id), rootPath: join(f.rootPath, 'src') });
  const subdirectory = (await f.manager.check('sample')).setup.check;
  assert.equal(subdirectory.checks.find(check => check.id === 'repository').status, 'ready');
  assert.equal(subdirectory.checks.find(check => check.id === 'engineering-target').status, 'blocked');
  await assert.rejects(f.activate(), error => error.code === 'project_setup_unavailable');
  assert.equal(f.store.projectSetups.revisions('sample').length, 0);
});

test('真实 Git 脏文件和同分支后继提交不改变配置指纹，现场观测保留当前 HEAD', async t => {
  const f = await fixture(t);
  const first = (await f.manager.check('sample')).setup.check;
  await writeFile(join(f.rootPath, 'src/list.ts'), '// 重试失败时仍保留原筛选，避免重新输入。\nexport function retryList() { return "changed"; }\n');
  const dirty = f.git(['status', '--porcelain=v1']);
  assert.notEqual(dirty, '');
  const second = (await f.manager.check('sample')).setup.check;
  assert.equal(second.ready, true); assert.equal(second.configDigest, first.configDigest);
  assert.equal(f.git(['status', '--porcelain=v1']), dirty);
  f.git(['add', 'src/list.ts']); f.git(['commit', '-qm', '正常后继成果']);
  const third = (await f.manager.check('sample')).setup.check;
  assert.equal(third.ready, true); assert.equal(third.configDigest, first.configDigest);
  assert.notEqual(third.checks.find(check => check.id === 'engineering-target').observed.head,
    first.checks.find(check => check.id === 'engineering-target').observed.head);
  assert.equal(third.config.engineering.baseHead, f.baseHead);
});

test('schema7 升级后补齐接入表，不改旧表记录字节', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-setup-migration-'));
  const dbPath = join(directory, 'state.sqlite');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const old = openStore({ dbPath, projectRoot: directory });
  old.createTask({ projectId: old.project.id, title: '原有需求', goal: '原有目标' }); old.close();
  const legacy = new DatabaseSync(dbPath);
  legacy.exec('DROP TABLE project_setup_requests; DROP TABLE project_setup_revisions; DROP TABLE project_setups; PRAGMA user_version=7;');
  const tableNames = legacy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  const before = Object.fromEntries(tableNames.map(name => [name, JSON.stringify(legacy.prepare(`SELECT * FROM "${name}"`).all())]));
  legacy.close();
  const reopened = openStore({ dbPath, projectRoot: directory }); reopened.close();
  const probe = new DatabaseSync(dbPath);
  try {
    assert.equal(probe.prepare('PRAGMA user_version').get().user_version, 10);
    for (const name of tableNames) assert.equal(JSON.stringify(probe.prepare(`SELECT * FROM "${name}"`).all()), before[name], name);
    assert.equal(probe.prepare('SELECT count(*) AS count FROM project_setup_revisions').get().count, 0);
  } finally { probe.close(); }
});


test('两路不同启用请求从同一状态准备，只能提交一个新版本', async t => {
  const f = await fixture(t);
  const checked = (await f.manager.check('sample')).setup.check;
  const ready = deferred(); const release = deferred(); let preparations = 0;
  f.profileHook = async () => {
    preparations++;
    if (preparations === 2) ready.resolve();
    await release.promise;
  };
  const payloads = ['甲维护者', '乙维护者'].map(name => ({ requestId: key(),
    expectedConfigDigest: checked.configDigest, maintainer: { name } }));
  const pending = payloads.map(payload => f.manager.activate('sample', payload));
  await ready.promise; f.profileHook = null; release.resolve();
  const results = await Promise.allSettled(pending);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'setup_version_conflict');
  assert.equal(f.store.projectSetups.revisions('sample').length, 1);
  assert.equal(f.store.projectSetups.get('sample').stateVersion, 1);
  const winningIndex = results.findIndex(result => result.status === 'fulfilled');
  const repeated = await f.manager.activate('sample', payloads[winningIndex]);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.revision.id, results[winningIndex].value.revision.id);
});

test('启用准备期间停用同一修订，也必须拒绝旧启用请求', async t => {
  const f = await fixture(t); const active = await f.activate();
  const before = f.store.projectSetups.get('sample');
  f.profileHook = () => {
    f.profileHook = null;
    f.store.projectSetups.disable('sample', { expectedRevisionId: active.revision.id, reason: '准备期间停用' }, key(), 'disable-during-activation');
  };
  await assert.rejects(f.manager.activate('sample', { requestId: key(), expectedConfigDigest: active.revision.configDigest,
    maintainer: { name: '另一维护者' } }), { code: 'setup_version_conflict' });
  const current = f.store.projectSetups.get('sample');
  assert.equal(current.status, 'disabled');
  assert.equal(current.activeRevisionId, active.revision.id);
  assert.equal(current.stateVersion, before.stateVersion + 1);
  assert.equal(f.store.projectSetups.revisions('sample').length, 1);
});

test('直接存储提交也拒绝旧状态，已提交回执优先于当前状态冲突', async t => {
  const f = await fixture(t); const initial = await f.activate();
  const oldState = f.store.projectSetups.state('sample');
  const requestId = key(); const fingerprint = 'direct-store-new-maintainer';
  const values = { ...initial.revision, maintainer: { name: '直接维护者' } };
  const next = storeActivate(f, values, requestId, fingerprint, { expectedState: oldState });
  assert.throws(() => storeActivate(f, values, key(), 'stale-input', { expectedState: oldState }),
    { code: 'setup_version_conflict' });
  assert.throws(() => storeActivate(f, values, key(), 'missing-state'), { code: 'setup_version_conflict' });
  f.store.projectSetups.disable('sample', { expectedRevisionId: next.revisionId, reason: '回执回读前停用' }, key(), 'disable-before-replay');
  const replay = f.store.projectSetups.activate('sample', values, requestId, fingerprint, { expectedState: oldState });
  assert.equal(replay.reused, true); assert.equal(replay.revisionId, next.revisionId);
  assert.equal(f.store.projectSetups.get('sample').status, 'disabled');
  assert.equal(f.store.projectSetups.revisions('sample').length, 2);
});

test('停用回执失败会回滚状态版本，原输入可以重试成功', async t => {
  const f = await fixture(t); const active = await f.activate();
  const before = f.store.projectSetups.get('sample');
  const probe = new DatabaseSync(f.dbPath);
  probe.exec("CREATE TRIGGER reject_disable_receipt BEFORE INSERT ON project_setup_requests BEGIN SELECT RAISE(ABORT, 'disable receipt failure'); END;");
  const payload = { requestId: key(), expectedRevisionId: active.revision.id, reason: '回滚测试' };
  await assert.rejects(f.manager.disable('sample', payload), /disable receipt failure/);
  assert.deepEqual(f.store.projectSetups.get('sample'), before);
  probe.exec('DROP TRIGGER reject_disable_receipt'); probe.close();
  const disabled = await f.manager.disable('sample', payload);
  assert.equal(disabled.setup.status, 'disabled');
  assert.equal(f.store.projectSetups.get('sample').stateVersion, before.stateVersion + 1);
});


test('同一启用请求并发重试只保存一个版本和一份回执', async t => {
  const f = await fixture(t);
  const checked = (await f.manager.check('sample')).setup.check;
  const payload = { requestId: key(), expectedConfigDigest: checked.configDigest, maintainer: { name: '并发重试维护者' } };
  const results = await Promise.all([f.manager.activate('sample', payload), f.manager.activate('sample', payload)]);
  assert.equal(results[0].revision.id, results[1].revision.id);
  assert.equal(results.filter(result => result.reused).length, 1);
  assert.equal(f.store.projectSetups.revisions('sample').length, 1);
  assert.equal(f.store.projectSetups.get('sample').stateVersion, 1);
});

test('直接配置存储不能绕过一次性提交凭据，过期证明令完整提交失败', async t => {
  const f = await fixture(t); const active = await f.activate();
  const records = f.store.projectChecks;
  const candidate = records.create('candidate', 'sample', { setupId: 'sample',
    definition: { scenarioId: 'fixed-scenario', fixtureId: 'fixed-fixture' }, source: { repairId: 'fixed-repair' } });
  const proof = records.create('proof', candidate.id, { candidateId: candidate.id, status: 'finished', outcome: 'proved', digest: 'fixed-proof' });
  const ref = { checkVersionId: setupDigest({ candidate: candidate.id, definition: candidate.definition, proof: proof.digest }),
    candidateId: candidate.id, proofId: proof.id, proofDigest: proof.digest, definition: candidate.definition };
  const review = { setupId: 'sample', baseRevisionId: active.revision.id, candidateId: candidate.id, proofId: proof.id,
    checkRef: ref, checkRefs: [ref], reviewToken: setupDigest({ value: candidate, proof, rejections: [] }) };
  const values = { ...active.revision, config: { ...active.revision.config,
    engineering: { ...active.revision.config.engineering, projectChecks: [ref] } }, configDigest: 'with-reviewed-check' };
  const expectedState = f.store.projectSetups.state('sample');
  assert.throws(() => f.store.projectSetups.activate('sample', values, key(), 'without-review', { expectedState }), { code: 'setup_commit_unverified' });
  const requestId = key(); const fingerprint = 'stale-reviewed-input';
  const commit = authorizeProjectSetupCommit({ id: 'sample', values, requestId, fingerprint, expectedState,
    expectedActiveRevisionId: expectedState.activeRevisionId, review });
  records.update(proof.id, value => { value.reason = '审阅后发生变化'; });
  assert.throws(() => f.store.projectSetups.activate('sample', values, requestId, fingerprint,
    { expectedState, review, commit }), { code: 'check_review_changed' });
  assert.equal(f.store.projectSetups.revisions('sample').length, 1);
  assert.deepEqual(f.store.projectSetups.state('sample'), expectedState);
});

test('任务采用配置只接受 manager 完成核验后的提交凭据', async t => {
  const f = await fixture(t); await f.activate(); const task = await f.create();
  f.runtime = profile('updated'); const target = await f.activate();
  const input = { version: f.store.getTask(task.id).version, revisionId: target.revision.id, reason: '直接提交绕过', requestId: key() };
  const before = f.store.getTask(task.id).projectBinding;
  assert.throws(() => f.store.adoptProjectBinding(task.id, input, before, {
    expectedState: f.store.projectSetups.state('sample'),
    current: { ready: true, configDigest: target.revision.configDigest }, blockedReasons: [],
  }), { code: 'setup_commit_unverified' });
  assert.deepEqual(f.store.getTask(task.id).projectBinding, before);
  const adopted = await f.manager.adopt(task.id, { ...input, reason: '经理核验后采用' });
  assert.equal(adopted.task.projectBinding.revisionId, target.revision.id);
});
