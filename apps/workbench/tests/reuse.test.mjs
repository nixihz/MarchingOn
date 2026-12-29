import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../server/store.mjs';
import { createContextSources } from '../server/context-sources.mjs';
import { createKnowledgeManager } from '../server/knowledge-manager.mjs';
import { createReuseManager } from '../server/reuse-manager.mjs';
import { AppError } from '../server/errors.mjs';

let requestCounter = 0;
const requestId = () => `reuse-check-${++requestCounter}`;
const output = { summary: '基于固定资料的分析', findings: [], nextSteps: ['核实真实验收'], limitations: ['本结果不代表实际采用'] };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-reuse-'));
  const dbPath = join(directory, 'workbench.sqlite');
  const sourcePath = join(directory, 'brief.md');
  await writeFile(sourcePath, '已核实的业务范围和验收方法。');
  const store = openStore({ dbPath, projectRoot: directory });
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const contextSources = createContextSources({ projectRoot: directory,
    catalog: [{ id: 'brief', title: '任务资料', root: directory, path: 'brief.md', origin: 'project' }] });
  const knowledgeManager = createKnowledgeManager({ store, contextSources });
  const capabilityState = new Map(['analyst', 'reviewer'].map(role => [role, { status: 'enabled', enabledEvalId: `eval-${role}`, profile: { profileDigest: `profile-${role}` } }]));
  const bindings = ['analyst', 'reviewer'].map(role => ({
    id: role, capabilityVersionId: role, capabilityId: role, role, skillVersion: `${role}@sha256:original`,
    hostVersion: '0.167.1', model: 'test-model', profileDigest: `profile-${role}`, evalId: `eval-${role}`, status: 'enabled',
  }));
  // 评测引擎另有专属测试；这里控制其已验证边界，检验模板在状态变化时是否拒绝新任务。
  store.evaluation.getVersion = id => {
    if (!capabilityState.has(id)) throw new AppError(404, 'capability_version_not_found', '测试能力不存在。');
    return { id, ...capabilityState.get(id) };
  };
  store.evaluation.getRun = id => ({ id, verdict: 'passed', status: 'succeeded' });
  const evaluationManager = {
    async assertReusable(ids) {
      return ids.map(id => {
        if (capabilityState.get(id)?.status !== 'enabled') throw new AppError(409, 'capability_disabled', '此能力已停用。');
        return structuredClone(bindings.find(item => item.id === id));
      });
    },
  };
  const manager = createReuseManager({ store, contextSources, knowledgeManager, evaluationManager });
  async function review() {
    const source = (await knowledgeManager.list()).sources[0];
    const capture = await knowledgeManager.capture('brief', { version: source.version, requestId: requestId() });
    return knowledgeManager.review('brief', {
      version: capture.source.version, requestId: requestId(), observationId: capture.observation.id,
      decision: 'approved', reason: '核对固定范围和验收说明，限定于本机工程验证。', maintainer: '测试维护声明', reviewer: '测试独立审查声明',
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    });
  }
  async function draft() {
    return (await manager.createTemplate({
      requestId: requestId(), key: 'delivery-analysis', name: '任务分析与交付', intendedRole: '产品 Builder',
      description: '用于本机边界验证', sourceIds: ['brief'], capabilityVersionIds: ['analyst', 'reviewer'],
      taskDefaults: { title: '复核一个问题', goal: '减少用户失败次数', acceptance: '固定场景前后对比，并取得实际采用证据' },
    })).template;
  }
  async function ready() {
    await review();
    const template = await draft();
    return (await manager.transitionTemplate(template.id, { version: template.version, requestId: requestId(), action: 'ready', reason: '知识和能力均具备限定证据。' })).template;
  }
  const input = template => ({
    requestId: requestId(), version: template.version, builderName: '会话 Agent（工程验证）', builderRole: 'agent-assisted',
    title: '减少列表恢复失败', goal: '固定场景下恢复上次列表位置', acceptance: '恢复成功且不改变其他列表行为',
  });
  return { directory, dbPath, sourcePath, store, contextSources, knowledgeManager, evaluationManager, capabilityState, bindings, manager, review, draft, ready, input };
}

test('未评审知识不能冻结模板；实例请求幂等且不同输入不能借用原请求', async t => {
  const f = await fixture(t);
  const draft = await f.draft();
  await assert.rejects(f.manager.transitionTemplate(draft.id, { version: draft.version, requestId: requestId(), action: 'ready', reason: '尝试冻结' }),
    error => error.code === 'knowledge_not_reusable');
  assert.equal(f.store.reuse.getTemplate(draft.id).state, 'draft');
  assert.equal(f.store.listTasks().length, 0);
  await f.review();
  const ready = (await f.manager.transitionTemplate(draft.id, { version: draft.version, requestId: requestId(), action: 'ready', reason: '已核实限定范围' })).template;
  const input = f.input(ready);
  const first = await f.manager.instantiate(ready.id, input);
  const retry = await f.manager.instantiate(ready.id, input);
  assert.equal(retry.instance.id, first.instance.id);
  assert.equal(retry.task.id, first.task.id);
  assert.equal(retry.reused, true);
  assert.equal(f.store.listTasks().length, 1);
  assert.equal(f.store.listBundles(first.task.id).length, 1);
  await assert.rejects(f.manager.instantiate(ready.id, { ...input, title: '不同任务' }), error => error.code === 'request_id_conflict');
  const retired = await f.manager.transitionTemplate(ready.id, { version: ready.version, requestId: requestId(), action: 'retire', reason: '停用此模板版本' });
  assert.equal(retired.template.usable, false);
  assert.equal((await f.manager.instantiate(ready.id, input)).instance.id, first.instance.id);
  await assert.rejects(f.manager.instantiate(ready.id, { ...input, requestId: requestId(), version: retired.template.version }), error => error.code === 'template_not_ready');
});

test('实例关联失败会回滚新任务和上下文包，保留既有任务', async t => {
  const f = await fixture(t);
  const existing = f.store.createTask({ projectId: f.store.project.id, title: '既有任务', goal: '旧目标', acceptance: '旧验收' });
  const ready = await f.ready();
  const addInstance = f.store.reuse.addInstance;
  f.store.reuse.addInstance = () => { throw new Error('模拟关联写入失败'); };
  const input = f.input(ready);
  await assert.rejects(f.manager.instantiate(ready.id, input), /模拟关联写入失败/);
  assert.deepEqual(f.store.listTasks().map(item => item.id), [existing.id]);
  assert.equal(f.store.listProjectBundles().length, 0);
  assert.equal(f.store.reuse.listInstances().length, 0);
  f.store.reuse.addInstance = addInstance;
  const success = await f.manager.instantiate(ready.id, input);
  assert.equal(success.reused, false);
  assert.equal(f.store.listTasks().length, 2);
});

test('知识漂移拒绝新实例和模板任务的新运行，并保留原快照及影响记录', async t => {
  const f = await fixture(t);
  const ready = await f.ready();
  const first = await f.manager.instantiate(ready.id, f.input(ready));
  const original = f.store.getBundle(first.task.id, first.bundle.id).sources[0].content;
  await writeFile(f.sourcePath, '修订后需要重新核实的业务范围。');
  await assert.rejects(f.manager.instantiate(ready.id, f.input(ready)), error => error.code === 'knowledge_not_reusable');
  await assert.rejects(f.manager.assertTaskRunnable(first.task.id, { bundle: first.bundle, role: 'analyst' }), error => error.code === 'knowledge_not_reusable');
  assert.equal(f.store.getBundle(first.task.id, first.bundle.id).sources[0].content, original);
  assert.equal(f.store.listTasks().length, 1);
  assert.equal((await f.manager.listTemplates()).templates[0].usable, false);
  assert.deepEqual(f.store.reuse.impactKnowledge('brief').instances.map(item => item.taskId), [first.task.id]);
  const progress = await f.manager.getOnboarding(first.instance.id);
  assert.equal(progress.progress.find(item => item.key === 'context').status, 'blocked');
});

test('异步来源核对期间能力停用，事务前最终检查仍拒绝创建', async t => {
  const f = await fixture(t);
  const ready = await f.ready();
  const realPinned = f.knowledgeManager.assertPinned.bind(f.knowledgeManager);
  const realReusable = f.evaluationManager.assertReusable.bind(f.evaluationManager);
  let calls = 0;
  f.evaluationManager.assertReusable = async ids => {
    const result = await realReusable(ids);
    if (++calls === 2) f.capabilityState.get('analyst').status = 'disabled';
    return result;
  };
  f.knowledgeManager.assertPinned = realPinned;
  await assert.rejects(f.manager.instantiate(ready.id, f.input(ready)), error => error.code === 'template_capability_changed');
  assert.equal(f.store.listTasks().length, 0);
  assert.equal(f.store.reuse.listInstances().length, 0);
});

test('异步能力核对期间知识撤回，不会留下带失效知识的新任务', async t => {
  const f = await fixture(t);
  const ready = await f.ready();
  const realReusable = f.evaluationManager.assertReusable.bind(f.evaluationManager);
  let calls = 0;
  f.evaluationManager.assertReusable = async ids => {
    const result = await realReusable(ids);
    if (++calls === 2) {
      const source = (await f.knowledgeManager.list()).sources[0];
      await f.knowledgeManager.review('brief', {
        version: source.version, requestId: requestId(), observationId: source.currentObservation.id,
        decision: 'withdrawn', reason: '核对发现资料已不适用', maintainer: '测试维护声明', reviewer: '测试独立审查声明',
      });
    }
    return result;
  };
  await assert.rejects(f.manager.instantiate(ready.id, f.input(ready)), error => error.code === 'knowledge_not_reusable');
  assert.equal(f.store.listTasks().length, 0);
  assert.equal(f.store.reuse.listInstances().length, 0);
});

test('上手进度只接受同实例、同范围和绑定版本的运行，手工证据不能替代独立检查', async t => {
  const f = await fixture(t);
  const ready = await f.ready();
  const instance = await f.manager.instantiate(ready.id, f.input(ready));
  const taskId = instance.task.id;
  function succeeded(role, skillVersion, parentRunId) {
    const result = f.store.createRun(taskId, { version: f.store.getTask(taskId).version, bundleId: instance.bundle.id, role, requestId: requestId(), ...(parentRunId ? { parentRunId } : {}) },
      { hostVersion: '0.167.1', skillVersion });
    return f.store.updateRun(result.run.id, { status: 'succeeded', result: output });
  }
  const wrong = succeeded('analyst', 'old-skill');
  succeeded('reviewer', f.bindings[1].skillVersion, wrong.id);
  f.store.addEvidence(taskId, { version: f.store.getTask(taskId).version, title: '自述已通过', source: '人工说明',
    artifactVersion: '任意', result: 'pass', notes: '缺少运行关联' });
  let progress = (await f.manager.getOnboarding(instance.instance.id)).progress;
  assert.equal(progress.find(item => item.key === 'analysis').status, 'pending');
  assert.equal(progress.find(item => item.key === 'review').status, 'pending');
  assert.equal(progress.find(item => item.key === 'independent').status, 'unknown');
  const analysis = succeeded('analyst', f.bindings[0].skillVersion);
  const review = succeeded('reviewer', f.bindings[1].skillVersion, analysis.id);
  progress = (await f.manager.getOnboarding(instance.instance.id)).progress;
  assert.deepEqual(progress.find(item => item.key === 'review').evidenceIds, [review.id]);
  assert.equal(progress.find(item => item.key === 'adoption').status, 'unknown');
  f.store.patchTask(taskId, { version: f.store.getTask(taskId).version, acceptance: '改变范围后的新验收' });
  progress = (await f.manager.getOnboarding(instance.instance.id)).progress;
  assert.equal(progress.find(item => item.key === 'analysis').status, 'blocked');
  assert.equal(progress.find(item => item.key === 'context').status, 'blocked');
});

test('发布与反馈的最新未知回读不能沿用过去成功，且新成果使旧检查失效', async t => {
  const f = await fixture(t);
  const ready = await f.ready();
  const result = await f.manager.instantiate(ready.id, f.input(ready));
  const scopeVersion = result.task.scopeVersion;
  const revision = { id: 'revision-current', stale: false, bundleId: result.bundle.id };
  const engineering = { revisions: [revision], operations: [
    { id: 'build-current', revisionId: revision.id, actionId: 'build', stale: false, status: 'succeeded' },
    { id: 'verify-current', revisionId: revision.id, actionId: 'verify', stale: false, status: 'succeeded' },
  ], feedback: [] };
  const detail = { id: 'delivery-current', revision: { no: 3, flow_sha256: 'flow-current',
    steps: ['preflight', 'activate', 'verify'].map(key => ({ key, effective_state: 'succeeded' })) } };
  const release = {
    manifests: [{ id: 'manifest-current', revisionId: revision.id, stale: false }],
    links: [{ id: 'link-current', manifestId: 'manifest-current', deliveryId: detail.id, revisionNo: 3, flowSha: 'flow-current' }],
    observations: [{ id: 'readback-passed', linkId: 'link-current', detail, error: null, currentAvailability: { available: true } }],
  };
  const feedback = { incidents: [{ id: 'incident-current', taskId: result.task.id, status: 'resolved', stale: false, resolutionRevisionId: revision.id }],
    investigations: [{ id: 'effect-passed', incidentId: 'incident-current', scopeVersion, revisionId: revision.id, kind: 'effect-readback', outcome: 'passed' }] };
  f.store.engineering.list = () => engineering;
  f.store.release.list = () => release;
  f.store.feedback.list = () => feedback;
  const statuses = async () => Object.fromEntries((await f.manager.getOnboarding(result.instance.id)).progress.map(item => [item.key, item.status]));
  assert.equal((await statuses()).release, 'done');
  assert.equal((await statuses()).feedback, 'done');
  release.observations.unshift({ id: 'readback-unknown', linkId: 'link-current', detail: null, error: '当前不可确认', currentAvailability: null });
  feedback.investigations.unshift({ ...feedback.investigations[0], id: 'effect-unknown', outcome: 'unknown' });
  assert.equal((await statuses()).release, 'pending');
  assert.equal((await statuses()).feedback, 'pending');
  engineering.revisions.unshift({ ...revision, id: 'revision-newer' });
  assert.equal((await statuses()).engineering, 'pending');
});
