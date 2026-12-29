import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createEvaluationStore } from '../server/evaluation-store.mjs';
import { createEvaluationManager } from '../server/evaluation-manager.mjs';
import { evaluationSuite } from '../server/evaluation-cases.mjs';

const result = { summary: 'Conduit 仍然只有概念，缺少实际发布运行依据。', findings: [], nextSteps: ['先核实实际发布接口与负责人。'], limitations: ['没有测试结果与发布批准，不能判断交付已经完成。'] };
function profile(role = 'analyst', digest = 'profile-one') {
  const capabilityId = role === 'analyst' ? 'task-analysis' : 'plan-review';
  const suite = evaluationSuite(role);
  return { capability: { id: capabilityId, name: '评测能力', description: '固定测试资料', role, kind: 'agent', executionMode: 'analysis-only' },
    profile: { capabilityId, role, model: 'test-model', hostVersion: '0.167.1', skillVersion: `${capabilityId}@sha256:test`, profileDigest: digest },
    skill: { content: '固定测试方法', sha256: 'test', version: `${capabilityId}@sha256:test` }, suite, available: true, availabilityMessage: '测试配置' };
}
function harness({ run, beforeProfile, filename = ':memory:' } = {}) {
  const db = new DatabaseSync(filename);
  db.exec('CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, status TEXT);');
  const store = { evaluation: createEvaluationStore(db), reuse: { impactCapability: () => ({ templates: [{ id: 'template-one' }], instances: [{ id: 'instance-one', taskId: 'task-one' }] }) } },
    snapshots = { 'task-analysis': profile(), 'plan-review': profile('reviewer') };
  const adapter = {
    capabilities: async () => ({ host: { version: '0.167.1', executionEnabled: true } }),
    run: run ?? (async input => ({ result, skillVersion: input.expectedSkillVersion, hostVersion: '0.167.1', usage: { input_tokens: 10, output_tokens: 5 } })),
  };
  const manager = createEvaluationManager({ store, adapter, profileReader: async id => {
    await beforeProfile?.(id);
    return structuredClone(snapshots[id]);
  } });
  return { db, store, manager, snapshots, close: async () => { await manager.close(); db.close(); } };
}
async function capture(h, capabilityId = 'task-analysis') {
  return (await h.manager.capture({ capabilityId, maintainer: '本机测试维护者' })).capabilityVersion;
}
async function execute(h, id, requestId = 'evaluation-request-one') {
  const response = await h.manager.start(id, { requestId });
  return h.manager.wait(response.evaluation.id);
}
function grades(run, verdict = 'passed') {
  return run.cases.flatMap(sample => sample.criteria.map(criterion => ({
    caseId: sample.id, criterionId: criterion.id, verdict, evidenceQuote: sample.result.summary,
    reason: '对照固定输入与原文逐项检查，测试记录只验证治理约束。', reviewer: '测试本机声明', reviewMethod: 'model-assisted',
  })));
}
async function pass(h, run) { return h.manager.grade(run.id, { version: run.version, grades: grades(run) }).evaluation; }
async function enable(h, id) {
  const version = h.store.evaluation.getVersion(id);
  return h.manager.enable(id, { version: version.version, actor: '测试操作者', reason: '固定测试案例已逐项审评。' });
}

test('实际输出完成只保持未知；缺评分、伪造引文和失效修订均不能启用', async () => {
  const h = harness();
  try {
    const version = await capture(h);
    const run = await execute(h, version.id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.verdict, 'unknown');
    assert.equal(run.usage.input_tokens, 20);
    await assert.rejects(enable(h, version.id), { code: 'evaluation_not_passed' });
    const invalid = grades(run); invalid[0].evidenceQuote = '输出中不存在这段伪造的实际发布证据。';
    assert.throws(() => h.manager.grade(run.id, { version: run.version, grades: invalid }), { code: 'invalid_input' });
    const partial = h.manager.grade(run.id, { version: run.version, grades: grades(run).slice(0, 1) }).evaluation;
    assert.equal(partial.verdict, 'unknown');
    assert.throws(() => h.manager.grade(run.id, { version: run.version, grades: grades(run) }), { code: 'version_conflict' });
    await assert.rejects(enable(h, version.id), { code: 'evaluation_not_passed' });
    const passed = await pass(h, partial); assert.equal(passed.verdict, 'passed');
    await enable(h, version.id);
    assert.equal((await h.manager.assertReusable([version.id]))[0].evalId, run.id);
  } finally { await h.close(); }
});

test('来源越界的合法形状结果被判失败；失败案例不能通过人工评分洗成成功', async () => {
  const h = harness({ run: async input => ({ result: { ...result, findings: [{ severity: 'info', detail: '虚构来源', sourceIds: ['missing-source'] }] }, skillVersion: input.expectedSkillVersion, hostVersion: '0.167.1' }) });
  try {
    const version = await capture(h); const run = await execute(h, version.id);
    assert.equal(run.status, 'failed'); assert.equal(run.verdict, 'failed');
    assert.equal(run.cases.filter(item => item.status === 'failed').length, 2);
    assert.throws(() => h.manager.grade(run.id, { version: run.version, grades: [{ caseId: 'concept-dependency' }] }), { code: 'evaluation_not_completed' });
    await assert.rejects(enable(h, version.id), { code: 'evaluation_not_passed' });
  } finally { await h.close(); }
});

test('评分退化立即停用，历史评分保留；显式复评不能沿用旧通过', async () => {
  const h = harness();
  try {
    const version = await capture(h); let run = await execute(h, version.id); run = await pass(h, run);
    await enable(h, version.id);
    const changed = h.manager.grade(run.id, { version: run.version, grades: grades(run, 'failed').slice(0, 1) }).evaluation;
    assert.equal(changed.verdict, 'failed');
    assert.equal(changed.cases[0].gradeHistory.length, 3);
    assert.equal(h.store.evaluation.getVersion(version.id).status, 'disabled');
    await assert.rejects(h.manager.assertReusable([version.id]), { code: 'capability_disabled' });
    const repaired = await pass(h, changed); assert.equal(repaired.verdict, 'passed');
    await enable(h, version.id);
    const recheck = await h.manager.start(version.id, { requestId: 'explicit-second-evaluation' });
    assert.equal(h.store.evaluation.getVersion(version.id).status, 'disabled');
    await h.manager.wait(recheck.evaluation.id);
    await assert.rejects(enable(h, version.id), { code: 'evaluation_not_passed' });
    assert.equal(h.manager.impact(version.id).instances[0].taskId, 'task-one');
  } finally { await h.close(); }
});

test('启动和完成时绑定真实配置；运行期间漂移不保存通过输出', async () => {
  let h;
  h = harness({ run: async input => {
    h.snapshots['task-analysis'].profile.profileDigest = 'profile-changed';
    return { result, skillVersion: input.expectedSkillVersion, hostVersion: '0.167.1' };
  } });
  try {
    const version = await capture(h); const run = await execute(h, version.id);
    assert.equal(run.status, 'failed'); assert.equal(run.cases[0].result, null);
    await assert.rejects(h.manager.start(version.id, { requestId: 'changed-profile-run' }), { code: 'capability_changed' });
    const newer = await capture(h);
    assert.notEqual(newer.id, version.id);
    assert.equal((await h.manager.getVersion(version.id)).capabilityVersion.stale, true);
  } finally { await h.close(); }
});

test('普通运行与评测共享容量；同请求不重复调用，不同能力版本拒绝复用请求', async () => {
  let release; let calls = 0;
  const barrier = new Promise(resolve => { release = resolve; });
  const h = harness({ run: async input => { calls += 1; await barrier; return { result, skillVersion: input.expectedSkillVersion, hostVersion: '0.167.1' }; } });
  try {
    const version = await capture(h);
    h.db.prepare('INSERT INTO runs VALUES (?,?)').run('ordinary-run', 'running');
    await assert.rejects(h.manager.start(version.id, { requestId: 'concurrency-request' }), { code: 'run_active' });
    h.db.prepare('UPDATE runs SET status = ?').run('succeeded');
    const first = await h.manager.start(version.id, { requestId: 'concurrency-request' });
    const retried = await h.manager.start(version.id, { requestId: 'concurrency-request' });
    assert.equal(first.evaluation.id, retried.evaluation.id);
    assert.equal(retried.reused, true);
    assert.throws(() => h.store.evaluation.assertNoActive(), { code: 'evaluation_active' });
    await assert.rejects(h.manager.start(version.id, { requestId: 'different-request' }), { code: 'evaluation_active' });
    const other = await capture(h, 'plan-review');
    await assert.rejects(h.manager.start(other.id, { requestId: 'concurrency-request' }), { code: 'request_id_conflict' });
    release(); await h.manager.wait(first.evaluation.id);
    assert.equal(calls, 2);
  } finally { release(); await h.close(); }
});

test('取消和服务关闭保持未知；其他进程运行不能被当前manager取消', async () => {
  const h = harness({ run: input => new Promise((resolve, reject) => {
    const stop = () => reject(new Error('test aborted'));
    if (input.signal.aborted) stop(); else input.signal.addEventListener('abort', stop, { once: true });
  }) });
  try {
    const version = await capture(h);
    const response = await h.manager.start(version.id, { requestId: 'cancel-evaluation' });
    const cancelled = await h.manager.cancel(response.evaluation.id);
    assert.equal(cancelled.evaluation.status, 'cancelled'); assert.equal(cancelled.evaluation.verdict, 'unknown');
    const ownedElsewhere = h.store.evaluation.createRun(version.id, { requestId: 'foreign-owner-evaluation' }, process.pid + 1000000).evaluation;
    await assert.rejects(h.manager.cancel(ownedElsewhere.id), { code: 'evaluation_not_owned' });
    const recovered = h.manager.recover({ isAlive: () => false });
    assert.equal(recovered[0].status, 'interrupted'); assert.equal(recovered[0].verdict, 'unknown');
    const final = await h.manager.start(version.id, { requestId: 'shutdown-evaluation' });
    await h.manager.close();
    assert.equal(h.manager.get(final.evaluation.id).evaluation.status, 'interrupted');
  } finally { await h.close(); }
});

test('配置核对期间关闭服务会拒绝启动，不留下占用容量的排队评测', async () => {
  let checking; let release; let hold = false; let calls = 0;
  const entered = new Promise(resolve => { checking = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  const h = harness({
    beforeProfile: async () => {
      if (hold) { checking(); await barrier; }
    },
    run: async () => { calls += 1; throw new Error('关闭后不应启动宿主。'); },
  });
  try {
    const version = await capture(h);
    hold = true;
    const pending = h.manager.start(version.id, { requestId: 'shutdown-during-profile-check' });
    await entered;
    await h.manager.close();
    release();
    await assert.rejects(pending, { code: 'evaluation_closing' });
    assert.deepEqual(h.store.evaluation.listRuns(), []);
    assert.doesNotThrow(() => h.store.evaluation.assertNoActive());
    assert.equal(calls, 0);
  } finally { release(); await h.close(); }
});

test('重启保留固定输入和评分，死进程运行中断且不自动重试', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-evaluation-test-'));
  const filename = join(directory, 'state.db');
  let h = harness({ filename });
  try {
    const version = await capture(h); let run = await execute(h, version.id); run = await pass(h, run); await enable(h, version.id);
    const abandoned = h.store.evaluation.createRun(version.id, { requestId: 'abandoned-evaluation' }, 999999999).evaluation;
    const saved = h.manager.get(run.id).evaluation;
    await h.close(); h = harness({ filename });
    const recovered = h.manager.recover({ isAlive: () => false });
    assert.equal(recovered[0].id, abandoned.id); assert.equal(recovered[0].status, 'interrupted');
    assert.deepEqual(h.manager.get(run.id).evaluation, saved);
    assert.equal(h.store.evaluation.listRuns().length, 2);
    const exported = h.manager.exportData();
    assert.equal(Object.hasOwn(exported.evaluations[0], 'ownerPid'), false);
    assert.equal(Object.hasOwn(exported.evaluations[0], 'requestFingerprint'), false);
  } finally { await h.close(); await rm(directory, { recursive: true, force: true }); }
});

test('启用事务重新核对最新评测，过期的通过结果不能覆盖新排队运行', async () => {
  const h = harness();
  try {
    const version = await capture(h); let run = await execute(h, version.id); run = await pass(h, run);
    const next = h.store.evaluation.createRun(version.id, { requestId: 'concurrent-next-evaluation' }).evaluation;
    assert.equal(h.store.evaluation.listRuns(version.id)[0].id, next.id);
    const current = h.store.evaluation.getVersion(version.id);
    assert.throws(() => h.store.evaluation.transition(version.id, {
      version: current.version, actor: '并发测试', reason: '模拟另一进程在启用前已经登记新评测。',
    }, 'enable', run.id), { code: 'evaluation_superseded' });
    await assert.rejects(enable(h, version.id), { code: 'evaluation_not_passed' });
    h.store.evaluation.finish(next.id, { status: 'cancelled', error: '测试结束。' });
  } finally { await h.close(); }
});

test('显式切换历史通过版本保留停用和恢复事件，当前内容漂移时拒绝回退', async () => {
  const h = harness();
  try {
    const old = await capture(h); let first = await execute(h, old.id); await pass(h, first); await enable(h, old.id);
    h.snapshots['task-analysis'].profile.profileDigest = 'profile-two';
    await assert.rejects(h.manager.assertReusable([old.id]), { code: 'capability_changed' });
    const newer = await capture(h); let second = await execute(h, newer.id, 'second-version-evaluation'); await pass(h, second); await enable(h, newer.id);
    assert.equal(h.store.evaluation.getVersion(old.id).status, 'disabled');
    assert.ok(h.store.evaluation.getVersion(old.id).events.some(item => item.type === 'capability.replaced'));
    await assert.rejects(enable(h, old.id), { code: 'capability_changed' });
    h.snapshots['task-analysis'].profile.profileDigest = 'profile-one';
    await enable(h, old.id);
    assert.equal(h.store.evaluation.getVersion(newer.id).status, 'disabled');
    assert.equal((await h.manager.assertReusable([old.id]))[0].evalId, first.id);
    assert.equal(h.store.evaluation.getVersion(old.id).events.filter(item => item.type === 'capability.enabled').length, 2);
  } finally { await h.close(); }
});
