import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { openStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { createContextSources } from '../server/context-sources.mjs';
import { createKnowledgeManager } from '../server/knowledge-manager.mjs';
import { createEvaluationManager } from '../server/evaluation-manager.mjs';
import { createReuseManager } from '../server/reuse-manager.mjs';
import { createRunManager } from '../server/run-manager.mjs';
import { evaluationSuite } from '../server/evaluation-cases.mjs';
import { evaluationDefinitions } from '../server/evaluation-catalog.mjs';
import { AppError } from '../server/errors.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const output = { summary: '本测试仅核对记录关联、评分门槛和运行生命周期。', findings: [], nextSteps: ['检查来源并保留未知事实。'], limitations: ['替身宿主不证明真实 Agent 质量。'] };
const skillVersion = role => `${role}@sha256:${hash(role)}`;

async function fixture(t, { http = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-stage6-integration-'));
  const projectRoot = join(directory, 'project');
  await mkdir(projectRoot);
  await writeFile(join(projectRoot, 'source.md'), '项目已有任务登记，发布能力仍需实际运行证据。');
  await writeFile(join(projectRoot, 'other.md'), '另一项未被本任务使用的资料。');
  const state = { directory, projectRoot, dbPath: join(directory, 'workbench.sqlite'), server: null, hold: null, calls: 0 };
  state.store = openStore({ dbPath: state.dbPath, projectRoot });
  state.sources = createContextSources({ projectRoot, knowledge: state.store.knowledge, catalog: ['source', 'other'].map(id =>
    ({ id, title: id, root: projectRoot, path: `${id}.md`, origin: 'project' })) });
  state.adapter = {
    capabilities: async () => ({ host: { id: 'fixture', version: 'fixture-host', executionEnabled: true, message: '自动测试替身' },
      roles: ['analyst', 'reviewer'].map(id => ({ id, skillVersion: skillVersion(id) })) }),
    run: async ({ role, signal }) => {
      state.calls += 1;
      if (state.hold) await Promise.race([state.hold.promise, new Promise((resolve, reject) => {
        if (signal.aborted) reject(new Error('已取消'));
        else signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
      })]);
      return { result: output, hostVersion: 'fixture-host', skillVersion: skillVersion(role), usage: { input_tokens: 3, output_tokens: 2 } };
    },
  };
  state.profileReader = async capabilityId => {
    const capability = evaluationDefinitions().find(item => item.id === capabilityId);
    if (!capability) throw new AppError(404, 'capability_not_found', '没有登记能力。');
    return { capability, skill: { content: '自动测试方法替身', sha256: hash(capabilityId), version: skillVersion(capability.role) },
      suite: evaluationSuite(capability.role), available: capability.executionMode === 'analysis-only', availabilityMessage: '自动测试替身',
      profile: { profileDigest: hash(capabilityId), skillVersion: skillVersion(capability.role), hostVersion: 'fixture-host', model: 'fixture-model' } };
  };
  state.knowledge = createKnowledgeManager({ store: state.store, contextSources: state.sources });
  state.evaluation = createEvaluationManager({ store: state.store, adapter: state.adapter, profileReader: state.profileReader });
  state.reuse = createReuseManager({ store: state.store, contextSources: state.sources, knowledgeManager: state.knowledge, evaluationManager: state.evaluation });
  state.runner = createRunManager({ store: state.store, adapter: state.adapter,
    beforeRun: (run, bundle) => state.reuse.assertTaskRunnable(run.taskId, { bundle, role: run.role }) });
  if (http) {
    state.server = createApp({ store: state.store, distDir: projectRoot, contextSources: state.sources,
      runManager: state.runner, knowledgeManager: state.knowledge, evaluationManager: state.evaluation, reuseManager: state.reuse });
    state.server.listen(0, '127.0.0.1');
    await once(state.server, 'listening');
    state.url = `http://127.0.0.1:${state.server.address().port}`;
    state.request = async (path, payload, extra = {}) => {
      const response = await fetch(state.url + path, payload === undefined ? extra : {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench', ...extra.headers },
        body: JSON.stringify(payload),
      });
      return { status: response.status, headers: response.headers, data: await response.json() };
    };
    state.post = async (path, payload, status = 201) => {
      const response = await state.request(path, payload);
      assert.equal(response.status, status, JSON.stringify(response.data));
      return response.data;
    };
  }
  t.after(async () => {
    await state.runner.close();
    await state.evaluation.close();
    if (state.server) {
      state.server.closeAllConnections();
      await new Promise(resolve => state.server.close(resolve));
    }
    state.store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return state;
}

async function approveSource(state, sourceId = 'source') {
  const captured = await state.post(`/api/knowledge/${sourceId}/capture`, { version: 1, requestId: `capture-${sourceId}` });
  const payload = { version: captured.source.version, requestId: `review-${sourceId}`, observationId: captured.observation.id,
    decision: 'approved', reason: '测试资料适用范围已确认。', maintainer: '测试维护者声明', reviewer: '测试评审声明',
    expiresAt: new Date(Date.now() + 86400000).toISOString() };
  const reviewed = await state.post(`/api/knowledge/${sourceId}/reviews`, payload);
  const retried = await state.post(`/api/knowledge/${sourceId}/reviews`, payload);
  assert.equal(retried.review.id, reviewed.review.id);
  assert.equal(retried.reused, true);
}

async function enableCapability(state, capabilityId) {
  const captured = await state.post('/api/capability-versions', { capabilityId, maintainer: '测试能力维护声明' });
  const id = captured.capabilityVersion.id;
  const started = await state.post(`/api/capability-versions/${id}/evaluations`, { requestId: `evaluate-${capabilityId}` }, 202);
  let evaluation = await state.evaluation.wait(started.evaluation.id);
  assert.equal(evaluation.status, 'succeeded');
  assert.equal(evaluation.verdict, 'unknown');
  assert.equal((await state.request(`/api/capability-versions/${id}/enable`, {
    version: captured.capabilityVersion.version, reason: '未评分不能启用', actor: '测试操作者',
  })).status, 409);
  const graded = await state.post(`/api/evaluations/${evaluation.id}/grade`, { version: evaluation.version,
    grades: evaluation.cases.flatMap(sample => sample.criteria.map(criterion => ({
      caseId: sample.id, criterionId: criterion.id, verdict: 'passed', evidenceQuote: output.summary,
      reason: '测试评分写入协议与门槛；不作为真实能力语义质量证据。',
      reviewer: '自动测试替身', reviewMethod: 'model-assisted',
    }))) }, 200);
  assert.equal(graded.evaluation.verdict, 'passed');
  return (await state.post(`/api/capability-versions/${id}/enable`, {
    version: captured.capabilityVersion.version, reason: '测试状态流转', actor: '测试操作者',
  }, 200)).capabilityVersion;
}

async function readyTemplate(state) {
  await approveSource(state);
  const abilities = [await enableCapability(state, 'task-analysis'), await enableCapability(state, 'plan-review')];
  const draft = await state.post('/api/templates', { requestId: 'template-create', key: 'test-delivery',
    name: '测试交付模板', description: '验证真实服务间的版本绑定', intendedRole: '测试 Builder',
    sourceIds: ['source'], capabilityVersionIds: abilities.map(item => item.id),
    taskDefaults: { title: '分析资料缺口', goal: '找到可实施范围', acceptance: '缺口与事实分别列出' } });
  const ready = await state.post(`/api/templates/${draft.template.id}/transition`, {
    requestId: 'template-ready', version: draft.template.version, action: 'ready', reason: '冻结已核实版本',
  }, 200);
  return { template: ready.template, abilities };
}

test('HTTP 串通知识复核、替身评测门槛、原子模板与证据上手，停用不能绕过', async t => {
  const state = await fixture(t);
  const { template, abilities } = await readyTemplate(state);
  await approveSource(state, 'other');
  const payload = { requestId: 'instance-create', version: template.version, builderName: '测试参与者声明',
    builderRole: '产品声明', title: '核实发布能力', goal: '找出当前发布能力缺口', acceptance: '引用来源并明确尚未验证的条件' };
  const created = await state.post(`/api/templates/${template.id}/instantiate`, payload);
  const repeated = await state.post(`/api/templates/${template.id}/instantiate`, payload);
  assert.equal(repeated.task.id, created.task.id);
  assert.equal(repeated.bundle.id, created.bundle.id);
  assert.equal(state.store.listTasks().length, 1);
  const mismatch = await state.request(`/api/templates/${template.id}/instantiate`, { ...payload, goal: '改变输入' });
  assert.equal(mismatch.data.error.code, 'request_id_conflict');
  const instancePath = `/api/onboarding/${created.instance.id}`;
  let progress = (await state.request(instancePath)).data.progress;
  assert.equal(progress.find(item => item.key === 'analysis').status, 'pending');
  const taskPath = `/api/tasks/${created.task.id}`;
  const analyst = await state.post(taskPath + '/runs', { version: created.task.version, bundleId: created.bundle.id,
    role: 'analyst', requestId: 'analysis-template' }, 202);
  await state.runner.wait(analyst.run.id);
  const reviewer = await state.post(taskPath + '/runs', { version: analyst.task.version, bundleId: created.bundle.id,
    role: 'reviewer', parentRunId: analyst.run.id, requestId: 'review-template' }, 202);
  await state.runner.wait(reviewer.run.id);
  progress = (await state.request(instancePath)).data.progress;
  assert.equal(progress.find(item => item.key === 'analysis').status, 'done');
  assert.equal(progress.find(item => item.key === 'review').status, 'done');
  assert.equal(progress.find(item => item.key === 'adoption').status, 'unknown');
  const exported = (await state.request(taskPath + '/export')).data;
  assert.equal(exported.schemaVersion, 8);
  assert.equal(exported.runs.length, 2);
  assert.equal(exported.stage6.reuse.instances[0].taskId, created.task.id);
  assert.equal(exported.stage6.evaluation.capabilityVersions.length, 2);
  assert.ok(exported.stage6.knowledge.records.every(item => item.sourceId === 'source'));
  const governance = (await state.request('/api/governance/export')).data;
  assert.equal(governance.knowledge.sources.length, 2);
  assert.ok(!JSON.stringify(governance).includes('requestFingerprint'));
  assert.ok(!JSON.stringify(governance).includes('ownerPid'));
  await state.post(`/api/capability-versions/${abilities[0].id}/disable`, {
    version: abilities[0].version, reason: '撤回测试版本', actor: '测试操作者',
  }, 200);
  const blockedRun = await state.request(taskPath + '/runs', { version: reviewer.task.version, bundleId: created.bundle.id,
    role: 'analyst', requestId: 'analysis-after-disable' });
  assert.equal(blockedRun.status, 409);
  assert.equal(blockedRun.data.error.code, 'capability_disabled');
  const blockedInstance = await state.request(`/api/templates/${template.id}/instantiate`, { ...payload, requestId: 'another-instance' });
  assert.equal(blockedInstance.status, 409);
  assert.equal(state.store.listTasks().length, 1);
  assert.equal((await state.request(taskPath + '/runs')).data.runs.length, 2);
  const impact = (await state.request(`/api/capability-versions/${abilities[0].id}/impact`)).data;
  assert.equal(impact.instances[0].taskId, created.task.id);
  assert.equal((await state.request('/api/health')).data.version, '0.8.0');
});

test('stdio 实际调度固定评测并回读评分、启停、取消和候选删除限制', async context => {
  const state = await fixture(context);
  const client = new Client({ name: 'evaluation-test', version: '1' });
  context.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [
    fileURLToPath(new URL('../scripts/harness-mcp.mjs', import.meta.url)), '--port', new URL(state.url).port,
  ] }));
  async function call(name, input, expected) {
    const result = await client.callTool({ name, arguments: { project: state.store.project.id, ...input } });
    assert.equal(Boolean(result.isError), Boolean(expected), `${name}: ${JSON.stringify(result.content).slice(0, 300)}`);
    if (expected) assert.equal(result.structuredContent.code, expected);
    return result.structuredContent;
  }
  const { capabilityVersion } = await call('register_capability_version', { capabilityId: 'task-analysis', maintainer: '测试维护者' });
  const versionId = capabilityVersion.id;
  const input = { versionId, requestId: 'mcp-evaluation-1' };
  const { evaluation } = await call('start_evaluation', input);
  const evaluationId = evaluation.id;
  await state.evaluation.wait(evaluationId);
  assert.equal((await call('start_evaluation', input)).evaluation.id, evaluationId);
  const read = await call('get_evaluation', { evaluationId });
  assert.equal(read.evaluation.verdict, 'unknown');
  assert.equal(state.calls, read.evaluation.cases.length);
  const ref = { versionId, version: capabilityVersion.version };
  const transition = { ...ref, reason: '试点验证', actor: '测试成员', action: 'enable' };
  await call('delete_capability_version', ref, 'capability_in_use');
  await call('set_capability_status', transition, 'evaluation_not_passed');
  const grades = read.evaluation.cases.flatMap(sample => sample.criteria.map(criterion => ({
    caseId: sample.id, criterionId: criterion.id, verdict: 'passed', evidenceQuote: output.summary,
    reason: '仅验证固定测试宿主的引文核对与流转。', reviewer: '测试声明', reviewMethod: 'model-assisted',
  })));
  const grade = { evaluationId, version: read.evaluation.version, grades };
  await call('grade_evaluation', { ...grade, grades: [{ ...grades[0], evidenceQuote: '伪造不存在的评测引文' }] }, 'invalid_input');
  const assessed = await call('grade_evaluation', grade);
  assert.equal(assessed.evaluation.verdict, 'passed');
  const enabled = await call('set_capability_status', transition);
  assert.equal(enabled.capabilityVersion.enabledEvalId, evaluationId);
  const disabled = await call('set_capability_status', { ...transition, version: enabled.capabilityVersion.version, action: 'disable' });
  assert.equal(disabled.capabilityVersion.status, 'disabled');
  await call('grade_evaluation', { ...grade, version: assessed.evaluation.version, grades: [{ ...grades[0], verdict: 'failed' }] });
  const corrected = await call('get_evaluation', { evaluationId });
  assert.equal(corrected.evaluation.verdict, 'failed');
  assert.equal(corrected.evaluation.cases[0].gradeHistory.at(-1).verdict, 'failed');
  state.hold = Promise.withResolvers();
  const running = await call('start_evaluation', { versionId, requestId: 'mcp-evaluation-2' });
  const cancelled = await call('cancel_evaluation', { evaluationId: running.evaluation.id });
  assert.equal(cancelled.evaluation.status, 'cancelled');
  assert.deepEqual((await call('get_capability_version', { versionId })).evaluations.map(item => item.status), ['cancelled', 'succeeded']);
});

test('普通分析与评测在两个连接间双向互斥，重启只中断失去 owner 的评测', async t => {
  const state = await fixture(t, { http: false });
  const task = state.store.createTask({ projectId: state.store.project.id, title: '普通分析', goal: '确认事实', acceptance: '证据明确' });
  const built = state.store.createBundle(task.id, { version: task.version, sourceIds: ['source'] }, await state.sources.snapshot(['source']));
  const version = (await state.evaluation.capture({ capabilityId: 'task-analysis', maintainer: '测试维护声明' })).capabilityVersion;
  const second = openStore({ dbPath: state.dbPath, projectRoot: state.projectRoot });
  t.after(() => second.close());
  const run = state.store.createRun(task.id, { version: built.task.version, bundleId: built.bundle.id, role: 'analyst', requestId: 'resource-analysis' });
  assert.throws(() => second.evaluation.createRun(version.id, { requestId: 'resource-eval-blocked' }), error => error.code === 'run_active');
  state.store.updateRun(run.run.id, { status: 'cancelled' });
  const evaluation = second.evaluation.createRun(version.id, { requestId: 'resource-evaluation' }, 1234567).evaluation;
  assert.throws(() => state.store.createRun(task.id, { version: run.task.version, bundleId: built.bundle.id,
    role: 'analyst', requestId: 'resource-analysis-blocked' }), error => error.code === 'evaluation_active');
  assert.deepEqual(state.evaluation.recover({ isAlive: () => true }), []);
  assert.equal(second.evaluation.getRun(evaluation.id).status, 'queued');
  const recovered = state.evaluation.recover({ isAlive: () => false });
  assert.equal(recovered[0].status, 'interrupted');
  assert.equal(second.evaluation.getRun(evaluation.id).status, 'interrupted');
  assert.equal(state.calls, 0);
});

test('运行前和写回前都核对治理绑定，撤回不会留下伪成功分析', async t => {
  const state = await fixture(t, { http: false });
  const task = state.store.createTask({ projectId: state.store.project.id, title: '边界检查', goal: '保持绑定', acceptance: '变化后拒绝成功' });
  const built = state.store.createBundle(task.id, { version: task.version, sourceIds: ['source'] }, await state.sources.snapshot(['source']));
  let allowed = false;
  const runner = createRunManager({ store: state.store, adapter: state.adapter, beforeRun: () => {
    if (!allowed) throw new AppError(409, 'capability_disabled', '测试能力已停用。');
  } });
  t.after(() => runner.close());
  const first = state.store.createRun(task.id, { version: built.task.version, bundleId: built.bundle.id,
    role: 'analyst', requestId: 'guard-before' }, { skillVersion: skillVersion('analyst') });
  runner.start(first.run.id);
  assert.equal((await runner.wait(first.run.id)).status, 'failed');
  assert.equal(state.calls, 0);
  allowed = true;
  let release;
  state.hold = { promise: new Promise(resolve => { release = resolve; }) };
  const second = state.store.createRun(task.id, { version: first.task.version, bundleId: built.bundle.id,
    role: 'analyst', requestId: 'guard-after' }, { skillVersion: skillVersion('analyst') });
  runner.start(second.run.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.calls, 1);
  allowed = false;
  release();
  const finished = await runner.wait(second.run.id);
  assert.equal(finished.status, 'failed');
  assert.equal(finished.result, null);
  assert.match(finished.error, /停用/);
});

test('schema5 升级保留任务、历史运行、工程、发布和反馈原始记录，新增表可重开', async t => {
  const state = await fixture(t, { http: false });
  const task = state.store.createTask({ projectId: state.store.project.id, title: '旧项目任务', goal: '保留交付记录', acceptance: '全部历史字节保留' });
  const built = state.store.createBundle(task.id, { version: task.version, sourceIds: ['source'] }, await state.sources.snapshot(['source']));
  const analysis = state.store.createRun(task.id, { version: built.task.version, bundleId: built.bundle.id,
    role: 'analyst', requestId: 'legacy-analysis' });
  state.store.updateRun(analysis.run.id, { status: 'succeeded', result: output });
  await state.runner.close();
  await state.evaluation.close();
  state.store.close();
  const legacy = new DatabaseSync(state.dbPath);
  const createdAt = '2026-11-14T00:00:00.000Z';
  for (const [table, id] of [['engineering_revisions', 'legacy-revision'], ['release_manifests', 'legacy-manifest']]) {
    legacy.prepare(`INSERT INTO ${table}(id,task_id,created_at,data) VALUES(?,?,?,?)`)
      .run(id, task.id, createdAt, JSON.stringify({ id, taskId: task.id, scopeVersion: 1, marker: '旧成果与发布原记录' }));
  }
  legacy.prepare('INSERT INTO feedback_signals(id,source_id,source_event_id,request_id,fingerprint,created_at,data) VALUES(?,?,?,?,?,?,?)')
    .run('legacy-signal', 'manual-feedback', 'legacy-event', 'legacy-signal-request', 'legacy-fingerprint', createdAt, '{"id":"legacy-signal","origin":"external-report"}');
  legacy.prepare('INSERT INTO feedback_signal_requests(request_id,signal_id,fingerprint) VALUES(?,?,?)')
    .run('legacy-signal-request', 'legacy-signal', 'legacy-fingerprint');
  legacy.prepare('INSERT INTO execution_plans(id,task_id,request_id,fingerprint,created_at,data) VALUES(?,?,?,?,?,?)')
    .run('legacy-plan', task.id, 'legacy-plan-request', 'legacy-plan-fingerprint', createdAt, '{"id":"legacy-plan","status":"failed"}');
  const addedTables = ['knowledge_requests', 'knowledge_records', 'knowledge_sources', 'evaluation_runs', 'capability_versions', 'reuse_requests', 'reuse_instances', 'reuse_templates'];
  for (const table of addedTables) legacy.exec(`DROP TABLE ${table}`);
  legacy.exec('PRAGMA user_version=5;');
  const tables = legacy.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  const snapshot = connection => Object.fromEntries(tables.map(table => [table, connection.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]));
  const before = snapshot(legacy);
  legacy.close();
  state.store = openStore({ dbPath: state.dbPath, projectRoot: state.projectRoot });
  const migrated = new DatabaseSync(state.dbPath);
  assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 10);
  assert.deepEqual(snapshot(migrated), before);
  for (const table of addedTables) assert.equal(migrated.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0);
  migrated.close();
  assert.equal(state.store.getBundle(task.id, built.bundle.id).sources[0].content, '项目已有任务登记，发布能力仍需实际运行证据。');
  assert.equal(state.store.getRunById(analysis.run.id).status, 'succeeded');
});
