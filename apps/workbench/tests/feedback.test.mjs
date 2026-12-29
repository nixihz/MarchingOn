import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { openStore } from '../server/store.mjs';
import { createEngineeringManager } from '../server/engineering-manager.mjs';
import { defaultEngineeringTargets, snapshotEngineeringTarget } from '../server/engineering-targets.mjs';
import { createReleaseManager } from '../server/release-manager.mjs';
import { createFeedbackManager } from '../server/feedback-manager.mjs';
import { createApp } from '../server/app.mjs';
import { AppError } from '../server/errors.mjs';

const reportEvidence = [{ reference: '独立浏览器报告：实际视口与截图', sha256: 'c'.repeat(64) }];

async function fixture(t, { managerOptions = {} } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-feedback-'));
  const rootPath = join(directory, 'code'); await mkdir(join(rootPath, 'frontend'), { recursive: true });
  const git = args => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['config', 'user.name', '反馈检查']); git(['config', 'user.email', 'feedback@example.invalid']);
  await writeFile(join(rootPath, '.gitignore'), 'frontend/dist/\n');
  await writeFile(join(rootPath, 'frontend/main.js'), 'export const width = 1010;');
  git(['add', '.']); git(['commit', '-qm', '真实复现场景']); git(['checkout', '-qb', 'feature/feedback']);
  const target = { ...defaultEngineeringTargets()[0], rootPath, expectedBranch: 'feature/feedback', baseHead: git(['rev-parse', 'HEAD']),
    includePaths: ['frontend'], commands: {
      verify: [{ executable: process.execPath, args: ['-e', "const fs=require('fs');if(!fs.readFileSync('frontend/main.js','utf8').includes('width'))process.exit(1);"], cwd: '.' }],
      build: [{ executable: process.execPath, args: ['-e', "const fs=require('fs');fs.mkdirSync('frontend/dist',{recursive:true});fs.writeFileSync('frontend/dist/index.html','<title>固定版本</title>');fs.copyFileSync('frontend/main.js','frontend/dist/main.js');"], cwd: '.' }],
    } };
  const artifactRoot = join(directory, 'artifacts'); const dbPath = join(directory, 'workbench.sqlite');
  const store = openStore({ dbPath, projectRoot: directory });
  const engineering = createEngineeringManager({ store, targets: [target], artifactRoot });
  const createTask = title => store.createTask({ projectId: store.project.id, title, goal: title, acceptance: '固定场景符合预期' });
  const task = createTask('原列表恢复目标');
  const version = id => store.getTask(id).version;
  async function revision(taskId) {
    const bundle = store.createBundle(taskId, { version: version(taskId), sourceIds: ['brief'] }, [{ id: 'brief', content: '明确验收', sha256: 'brief' }]).bundle;
    return (await engineering.revision(taskId, { version: version(taskId), targetId: target.id, bundleId: bundle.id, implementationRef: '实际源码版本与独立报告' })).revision;
  }
  async function operation(taskId, rev, actionId) {
    const started = await engineering.start(taskId, { version: version(taskId), targetId: target.id, revisionId: rev.id,
      actionId, requestId: `${actionId}-${Math.random().toString(36).slice(2)}-${Date.now()}` });
    return engineering.wait(started.operation.id);
  }
  const old = await revision(task.id); const oldBuild = await operation(task.id, old, 'build');
  const release = createReleaseManager({ store, artifactRoot, targets: [target] });
  const manifest = (await release.manifest(task.id, { version: version(task.id), revisionId: old.id, buildOperationId: oldBuild.id,
    title: '原固定版本', changeSummary: '列表恢复范围', rollbackPlan: '停止本机实例' })).manifest;
  const hint = { taskId: task.id, manifestId: manifest.id, manifestDigest: manifest.digest,
    revisionId: old.id, sourceDigest: old.digest, artifactDigest: manifest.artifactDigest };
  const telemetryState = { calls: 0, state: 'ok', versionMatches: true, hint };
  const telemetry = {
    sources: () => [
      { id: 'workbench-health', name: '工作台', kind: 'health', environment: 'local', readOnly: true },
      { id: 'local-release-health', name: '演练', kind: 'health', environment: 'local-rehearsal', requiresManifest: true },
      { id: 'engineering-preview-health', name: '工程预览', kind: 'health', environment: 'local', internalOnly: true },
    ],
    async collect(sourceId, payload) {
      telemetryState.calls++;
      await telemetryState.onCollect?.();
      if (sourceId === 'workbench-health') assert.deepEqual(payload, {});
      return { sourceId, kind: 'health', environment: 'local-rehearsal', classification: 'machine-observation', state: telemetryState.state,
        title: '当前实例版本回读', summary: '有限范围HTTP检查', severity: 'info', observedAt: new Date().toISOString(),
        facts: { versionMatches: telemetryState.versionMatches, mode: 'local-rehearsal' }, versionHint: telemetryState.hint, evidence: [], limitations: [] };
    },
  };
  const manager = createFeedbackManager({ store, artifactRoot, targets: [target], telemetry, ...managerOptions });
  const manual = (overrides = {}) => manager.signal({
    sourceId: 'manual-feedback', sourceEventId: 'real-mobile-overflow-001', requestId: 'feedback-observation-001',
    occurredAt: '2026-11-14T13:00:00.000Z', title: '390px 页面横溢', summary: '独立浏览器在旧固定制品观察页面宽度超出视口',
    severity: 'warning', scenario: '390px 打开业务列表', expected: '根页面不横向滚动', actual: '根页面宽度1010px',
    evidence: reportEvidence, versionHint: hint, ...overrides,
  });
  const route = async (signalId, overrides = {}) => manager.route(signalId, {
    requestId: 'feedback-route-0001', route: 'new-task', taskId: task.id, version: version(task.id),
    newTask: { projectId: store.project.id, title: '移动页面适配', goal: '390px无根横溢', acceptance: '390px根页面宽度不超过390', owner: '独立检查', source: '原固定发布的实际浏览器反馈' }, ...overrides,
  });
  const s = { directory, rootPath, dbPath, artifactRoot, target, store, engineering, manager, task, version, revision, operation,
    old, oldBuild, manifest, hint, telemetryState, manual, route };
  t.after(async () => { await engineering.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return s;
}
const report = (s, incident, overrides = {}) => ({
  version: s.version(incident.taskId), requestId: 'reproduction-report-001', kind: 'reproduction',
  revisionId: s.old.id, buildOperationId: s.oldBuild.id, recipeId: 'demo-mobile-390',
  outcome: 'reproduced', facts: { viewportWidth: 390, clientWidth: 390, scrollWidth: 1010 }, evidence: reportEvidence,
  limitations: ['固定前端，不代表生产'], ...overrides,
});

test('反馈回读与问题关闭在异步期间停用，不写入通过依据或关闭问题', async t => {
  let enabled = true;
  let disableDuringSnapshot = false;
  const s = await fixture(t, { managerOptions: {
    beforeAction: async () => { if (!enabled) throw new AppError(409, 'project_setup_disabled', '项目已停用'); },
    snapshotTarget: async target => {
      const result = await snapshotEngineeringTarget(target);
      if (disableDuringSnapshot) enabled = false;
      return result;
    },
  } });
  const { signal } = await s.manual();
  const { incident } = await s.route(signal.id);
  const baseline = (await s.manager.investigate(incident.taskId, incident.id, report(s, incident))).investigation;
  await writeFile(join(s.rootPath, 'frontend/main.js'), 'export const width = 390;');
  const revision = await s.revision(incident.taskId);
  const build = await s.operation(incident.taskId, revision, 'build');
  const verify = await s.operation(incident.taskId, revision, 'verify');
  const validation = (await s.manager.investigate(incident.taskId, incident.id, report(s, incident, {
    requestId: 'guard-repair-validation', kind: 'repair-validation', revisionId: revision.id,
    buildOperationId: build.id, baselineEvidenceId: baseline.id, outcome: 'passed',
    facts: { viewportWidth: 390, clientWidth: 390, scrollWidth: 390 },
  }))).investigation;
  s.telemetryState.hint = { taskId: incident.taskId, revisionId: revision.id,
    sourceDigest: revision.digest, artifactDigest: build.result.artifactDigest };
  s.telemetryState.onCollect = () => { enabled = false; };
  const before = s.store.feedback.list(incident.taskId).investigations.length;
  await assert.rejects(s.manager.investigate(incident.taskId, incident.id, {
    version: s.version(incident.taskId), requestId: 'guard-effect-readback', kind: 'effect-readback',
    revisionId: revision.id, buildOperationId: build.id, recipeId: 'demo-mobile-390',
  }), error => error.code === 'project_setup_disabled');
  assert.equal(s.store.feedback.list(incident.taskId).investigations.length, before);
  enabled = true;
  disableDuringSnapshot = true;
  await assert.rejects(s.manager.resolve(incident.taskId, incident.id, {
    version: s.version(incident.taskId), resolutionRevisionId: revision.id,
    verificationId: verify.id, repairValidationId: validation.id,
  }), error => error.code === 'project_setup_disabled');
  assert.equal(s.store.feedback.getIncident(incident.taskId, incident.id).status, 'open');
  assert.equal(s.manager.list(incident.taskId).investigations.length, before);
});

test('发布关联的采集在期间停用时不保存新观测，历史信号仍可读取', async t => {
  let enabled = true;
  const s = await fixture(t, { managerOptions: {
    beforeAction: async () => { if (!enabled) throw new AppError(409, 'project_setup_disabled', '项目已停用'); },
  } });
  const previous = await s.manual();
  const before = s.manager.signals().signals.length;
  s.telemetryState.onCollect = () => { enabled = false; };
  await assert.rejects(s.manager.collect('local-release-health', {
    requestId: 'guard-signal-collect', manifestId: s.manifest.id,
  }), error => error.code === 'project_setup_disabled');
  assert.equal(s.telemetryState.calls, 1);
  assert.equal(s.manager.signals().signals.length, before);
  assert.equal(s.store.feedback.getSignal(previous.signal.id).id, previous.signal.id);
});

test('人工观测幂等、版本关系由服务器核实，同事件异内容拒绝且不读取证据路径', async t => {
  const s = await fixture(t); const first = await s.manual();
  assert.equal(first.association.status, 'exact'); assert.equal(first.signal.origin, 'external-report');
  const repeat = await s.manual({ requestId: 'different-request-same-event' });
  assert.equal(repeat.signal.id, first.signal.id); assert.equal(repeat.reused, true);
  await assert.rejects(s.manual({ requestId: 'different-request-same-event', sourceEventId: 'other-event-with-reused-alias' }), error => error.code === 'request_id_conflict');
  await assert.rejects(s.manual({ requestId: 'different-request-other-body', actual: '另一份结果' }), error => error.code === 'source_event_conflict');
  await assert.rejects(s.manual({ actual: '同请求不同结果' }), error => error.code === 'request_id_conflict');
  const wrong = await s.manual({ sourceEventId: 'wrong-version', requestId: 'wrong-version-001',
    versionHint: { ...s.hint, artifactDigest: '0'.repeat(64) }, evidence: [{ reference: '/definitely-not-read/secrets', sha256: 'd'.repeat(64) }] });
  assert.equal(wrong.association.status, 'candidate');
  await assert.rejects(s.route(wrong.signal.id), error => error.code === 'signal_unassociated');
  const reopened = openStore({ dbPath: s.dbPath, projectRoot: s.directory });
  assert.equal(reopened.feedback.getSignal(first.signal.id).digest, first.signal.digest); reopened.close();
});

test('采集空参数保持空对象、同请求不再次探测，失配版本不能精确关联', async t => {
  const s = await fixture(t);
  const first = await s.manager.collect('workbench-health', { requestId: 'collect-workbench-001' });
  await s.manager.collect('workbench-health', { requestId: 'collect-workbench-001' });
  assert.equal(s.telemetryState.calls, 1); assert.equal(first.signal.origin, 'collector');
  s.telemetryState.state = 'mismatch'; s.telemetryState.versionMatches = false;
  const mismatch = await s.manager.collect('local-release-health', { requestId: 'collect-release-002', manifestId: s.manifest.id });
  assert.equal(mismatch.association.status, 'candidate');
  await assert.rejects(s.manager.collect('engineering-preview-health', { requestId: 'collect-internal-001' }), error => error.code === 'invalid_input');
  await assert.rejects(s.manager.collect('workbench-health', { requestId: 'collect-unsafe-001', url: 'http://outside.invalid' }), error => error.code === 'invalid_input');
  assert.equal(s.manager.sources().sources.some(source => source.internalOnly), false);
});

test('新目标原子建关联任务，旧任务成果保留；重复路由不产生第二任务', async t => {
  const s = await fixture(t); const { signal } = await s.manual();
  const first = await s.route(signal.id); const repeat = await s.route(signal.id, { version: 1 });
  assert.equal(repeat.task.id, first.task.id); assert.equal(repeat.reused, true); assert.equal(s.store.listTasks().length, 2);
  assert.equal(first.incident.originTaskId, s.task.id); assert.equal(first.incident.originRevisionId, s.old.id);
  assert.equal(s.store.engineering.getRevision(s.task.id, s.old.id).id, s.old.id);
  assert.throws(() => s.store.engineering.getRevision(first.task.id, s.old.id), error => error.code === 'revision_not_found');
  assert.equal(s.store.getTask(s.task.id).goal, '原列表恢复目标');
});

test('原任务范围漂移不能当原缺口回流，新任务创建字段错误不留半个关联', async t => {
  const s = await fixture(t); const { signal } = await s.manual();
  s.store.patchTask(s.task.id, { version: s.version(s.task.id), goal: '另一个目标范围' });
  await assert.rejects(s.route(signal.id, { route: 'original-task', newTask: undefined }), error => error.code === 'signal_scope_changed');
  await assert.rejects(s.route(signal.id, { newTask: { projectId: 'foreign', title: '不应创建', goal: 'g', acceptance: 'a' } }), error => error.code === 'invalid_input');
  assert.equal(s.store.listTasks().length, 1); assert.equal(s.store.feedback.list(s.task.id).incidents.length, 0);
});

test('未关闭问题只阻断实际处理任务发布，新目标不污染原任务的发布资格', async t => {
  const s = await fixture(t);
  const verified = await s.operation(s.task.id, s.old, 'verify');
  assert.equal(verified.status, 'succeeded');
  const release = createReleaseManager({ store: s.store, artifactRoot: s.artifactRoot, targets: [s.target] });
  const { signal } = await s.manual(); await s.route(signal.id);
  let result = await release.resolveManifest(s.manifest.id, s.manifest.digest);
  assert.equal(result.checks.find(item => item.key === 'feedback.open').state, 'pass');
  const another = await s.manual({ sourceEventId: 'original-gap-002', requestId: 'original-gap-observation' });
  await s.route(another.signal.id, { requestId: 'original-gap-route-001', route: 'original-task', newTask: undefined });
  result = await release.resolveManifest(s.manifest.id, s.manifest.digest);
  assert.equal(result.checks.find(item => item.key === 'feedback.open').state, 'fail');
});

test('旧版复现只读跨任务，报告结论与尺寸不符、错误构建及归档变化被拒绝', async t => {
  const s = await fixture(t); const { signal } = await s.manual(); const { incident } = await s.route(signal.id);
  await assert.rejects(s.manager.investigate(incident.taskId, incident.id, report(s, incident, { outcome: 'not-reproduced' })), error => error.code === 'invalid_input');
  await assert.rejects(s.manager.investigate(incident.taskId, incident.id, report(s, incident, { facts: { viewportWidth: 390, clientWidth: 400, scrollWidth: 1010 } })), error => error.code === 'invalid_input');
  const result = await s.manager.investigate(incident.taskId, incident.id, report(s, incident));
  assert.equal(result.investigation.origin, 'external-report'); assert.equal(result.investigation.revisionId, s.old.id);
  assert.equal(result.investigation.artifactDigest, s.oldBuild.result.artifactDigest);
  const secondBuild = await s.operation(s.task.id, s.old, 'build');
  await assert.rejects(s.manager.investigate(incident.taskId, incident.id, report(s, incident, {
    requestId: 'report-wrong-origin-build', buildOperationId: secondBuild.id,
  })), error => error.code === 'reproduction_artifact_mismatch');
  const file = join(s.artifactRoot, s.oldBuild.id, 'index.html'); const bytes = await readFile(file);
  await writeFile(file, '被替换制品');
  await assert.rejects(s.manager.investigate(incident.taskId, incident.id, report(s, incident, { requestId: 'report-replaced-001' })), error => error.code === 'investigation_artifact_changed');
  await writeFile(file, bytes);
});

test('真实新成果、固定回归和同场景复验共同关闭问题，旧版或漂移不能冒充修复', async t => {
  const s = await fixture(t); const { signal } = await s.manual(); const { incident } = await s.route(signal.id);
  const baseline = (await s.manager.investigate(incident.taskId, incident.id, report(s, incident))).investigation;
  await writeFile(join(s.rootPath, 'frontend/main.js'), 'export const width = 390;');
  const revision = await s.revision(incident.taskId); const build = await s.operation(incident.taskId, revision, 'build');
  const verify = await s.operation(incident.taskId, revision, 'verify');
  const validationInput = report(s, incident, { requestId: 'repair-validation-001', kind: 'repair-validation',
    revisionId: revision.id, buildOperationId: build.id, baselineEvidenceId: baseline.id,
    outcome: 'passed', facts: { viewportWidth: 390, clientWidth: 390, scrollWidth: 390 } });
  await assert.rejects(s.manager.investigate(incident.taskId, incident.id, { ...validationInput, baselineEvidenceId: 'missing' }), error => error.code === 'investigation_not_found');
  const validation = (await s.manager.investigate(incident.taskId, incident.id, validationInput)).investigation;
  const solve = () => s.manager.resolve(incident.taskId, incident.id, { version: s.version(incident.taskId),
    resolutionRevisionId: revision.id, verificationId: verify.id, repairValidationId: validation.id });
  await writeFile(join(s.rootPath, 'frontend/main.js'), 'export const width = 800;');
  await assert.rejects(solve(), error => error.code === 'source_changed');
  await writeFile(join(s.rootPath, 'frontend/main.js'), 'export const width = 390;');
  const resolved = await solve();
  assert.equal(resolved.incident.status, 'resolved'); assert.equal(resolved.incident.originRevisionId, s.old.id);
  s.telemetryState.hint = { taskId: incident.taskId, revisionId: revision.id, sourceDigest: revision.digest, artifactDigest: build.result.artifactDigest };
  const effect = await s.manager.investigate(incident.taskId, incident.id, {
    version: s.version(incident.taskId), requestId: 'effect-readback-001', kind: 'effect-readback',
    revisionId: revision.id, buildOperationId: build.id, recipeId: 'demo-mobile-390',
  });
  assert.equal(effect.investigation.origin, 'collector'); assert.equal(effect.investigation.outcome, 'passed');
  assert.match(effect.investigation.limitations.join(' '), /不代替390px/);
  const before = s.store.feedback.list(incident.taskId).investigations.length;
  s.telemetryState.onCollect = () => writeFile(join(s.rootPath, 'frontend/main.js'), 'export const width = 900;');
  await assert.rejects(s.manager.investigate(incident.taskId, incident.id, {
    version: s.version(incident.taskId), requestId: 'effect-readback-race', kind: 'effect-readback',
    revisionId: revision.id, buildOperationId: build.id, recipeId: 'demo-mobile-390',
  }), error => error.code === 'source_changed');
  assert.equal(s.store.feedback.list(incident.taskId).investigations.length, before);
});

test('调查范围或归档变化不能关闭；自报效果成功不进入采集器', async t => {
  const s = await fixture(t); const { signal } = await s.manual(); const { incident } = await s.route(signal.id);
  await s.manager.investigate(incident.taskId, incident.id, report(s, incident));
  s.store.patchTask(incident.taskId, { version: s.version(incident.taskId), acceptance: '改变目标范围' });
  await assert.rejects(s.manager.investigate(incident.taskId, incident.id, report(s, incident, { requestId: 'new-report-stale-001' })), error => error.code === 'incident_not_current');
  assert.equal(s.store.feedback.getIncident(incident.taskId, incident.id).stale, true);
});

test('范围变化后的问题可追加重新核实，旧证据保留且当前发布直到新复验关闭才放行', async t => {
  const s = await fixture(t);
  const verifyOriginal = await s.operation(s.task.id, s.old, 'verify');
  assert.equal(verifyOriginal.status, 'succeeded');
  const release = createReleaseManager({ store: s.store, artifactRoot: s.artifactRoot, targets: [s.target] });
  const { signal } = await s.manual();
  const { incident } = await s.route(signal.id, {
    requestId: 'reverify-route-original', route: 'original-task', newTask: undefined,
  });
  const original = (await s.manager.investigate(incident.taskId, incident.id, report(s, incident, {
    requestId: 'reverify-original-reproduction',
  }))).investigation;
  s.store.patchTask(incident.taskId, { version: s.version(incident.taskId), acceptance: '当前范围下固定场景不得横溢' });
  await writeFile(join(s.rootPath, 'frontend/main.js'), 'export const width = 390;');
  const revision = await s.revision(incident.taskId);
  const build = await s.operation(incident.taskId, revision, 'build');
  const verify = await s.operation(incident.taskId, revision, 'verify');
  const manifest = (await release.manifest(incident.taskId, { version: s.version(incident.taskId), revisionId: revision.id,
    buildOperationId: build.id, title: '当前范围固定版本', changeSummary: '满足新验收范围', rollbackPlan: '恢复固定本机版本' })).manifest;
  assert.equal((await release.resolveManifest(manifest.id, manifest.digest)).checks.find(item => item.key === 'feedback.open').state, 'fail');
  await assert.rejects(s.manager.investigate(incident.taskId, incident.id, report(s, incident, {
    requestId: 'reverify-before-open',
  })), error => error.code === 'incident_not_current');

  const input = { version: s.version(incident.taskId), requestId: 'incident-reverify-001',
    actor: '当前范围负责人', reason: '原问题仍影响本次验收中的同一移动端场景。' };
  const reopened = await s.manager.reverify(incident.taskId, incident.id, input);
  assert.equal(reopened.incident.stale, false);
  assert.equal(reopened.incident.scopeVersion, s.store.getTask(incident.taskId).scopeVersion);
  assert.equal(reopened.reverification.previousScopeVersion, 1);
  assert.equal(s.manager.list(incident.taskId).investigations.some(item => item.id === original.id), true);
  const replay = await s.manager.reverify(incident.taskId, incident.id, { ...input, version: 1 });
  assert.equal(replay.reused, true);
  assert.equal(replay.reverification.id, reopened.reverification.id);
  await assert.rejects(s.manager.reverify(incident.taskId, incident.id, { ...input, reason: '不同输入' }),
    error => error.code === 'request_id_conflict');
  assert.equal((await release.resolveManifest(manifest.id, manifest.digest)).checks.find(item => item.key === 'feedback.open').state, 'fail');

  await assert.rejects(s.manager.investigate(incident.taskId, incident.id, report(s, incident, {
    requestId: 'reverify-reject-original-baseline', kind: 'repair-validation', revisionId: revision.id,
    buildOperationId: build.id, baselineEvidenceId: original.id,
    outcome: 'passed', facts: { viewportWidth: 390, clientWidth: 390, scrollWidth: 390 },
  })), { code: 'reproduction_required' });
  const baseline = (await s.manager.investigate(incident.taskId, incident.id, report(s, incident, {
    requestId: 'reverify-current-reproduction',
  }))).investigation;
  const validation = (await s.manager.investigate(incident.taskId, incident.id, report(s, incident, {
    requestId: 'reverify-current-validation', kind: 'repair-validation',
    revisionId: revision.id, buildOperationId: build.id, baselineEvidenceId: baseline.id,
    outcome: 'passed', facts: { viewportWidth: 390, clientWidth: 390, scrollWidth: 390 },
  }))).investigation;
  const closed = await s.manager.resolve(incident.taskId, incident.id, { version: s.version(incident.taskId),
    resolutionRevisionId: revision.id, verificationId: verify.id, repairValidationId: validation.id });
  assert.equal(closed.incident.status, 'resolved');
  assert.equal((await release.resolveManifest(manifest.id, manifest.digest)).checks.find(item => item.key === 'feedback.open').state, 'pass');
  s.store.patchTask(incident.taskId, { version: s.version(incident.taskId), acceptance: '后续范围仍需重新确认旧问题' });
  const originalReplay = await s.manager.reverify(incident.taskId, incident.id, input);
  assert.equal(originalReplay.reused, true);
  assert.equal(originalReplay.reverification.id, reopened.reverification.id);
  assert.equal(originalReplay.incident.status, 'resolved');
  assert.equal(originalReplay.incident.stale, true);
  assert.equal(s.manager.list(incident.taskId).reverifications.length, 1);
});

test('范围连续变更时按登记顺序取最新核实，系统时钟回拨也能重放第一次请求', async t => {
  const s = await fixture(t);
  const { signal } = await s.manual();
  const { incident } = await s.route(signal.id);
  const taskId = incident.taskId;
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-19T04:10:00Z') });
  s.store.patchTask(taskId, { version: s.version(taskId), goal: '第一次更新范围' });
  const firstInput = { version: s.version(taskId), requestId: 'incident-reverify-first', actor: 'Builder', reason: '仍覆盖原场景' };
  const first = await s.manager.reverify(taskId, incident.id, firstInput);
  t.mock.timers.setTime(Date.parse('2026-11-19T04:00:00Z'));
  s.store.patchTask(taskId, { version: s.version(taskId), goal: '再次更新范围' });
  const second = await s.manager.reverify(taskId, incident.id, { ...firstInput, version: s.version(taskId), requestId: 'incident-reverify-second' });
  assert.equal(second.reverification.previousScopeVersion, first.reverification.scopeVersion);
  assert.equal(second.incident.scopeVersion, s.store.getTask(taskId).scopeVersion);
  assert.equal(second.incident.stale, false);
  const replay = await s.manager.reverify(taskId, incident.id, firstInput);
  assert.equal(replay.reverification.id, first.reverification.id);
  assert.equal(replay.incident.scopeVersion, second.reverification.scopeVersion);
  assert.deepEqual(s.manager.list(taskId).reverifications.map(record => record.id), [second.reverification.id, first.reverification.id]);
});

test('反馈 HTTP 保持写入授权和版本边界，schema8 导出保留原任务与新关联', async t => {
  const s = await fixture(t); const { signal } = await s.manual(); const { incident } = await s.route(signal.id);
  const server = createApp({ store: s.store, distDir: s.directory, feedbackManager: s.manager });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const write = (path, payload, headers = {}) => fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-marchingon-client': 'workbench', ...headers }, body: JSON.stringify(payload) });
  assert.equal((await write('/api/observation-sources/workbench-health/collect', { requestId: 'cross-origin-001' }, { origin: 'https://outside.invalid' })).status, 403);
  const result = await write(`/api/tasks/${incident.taskId}/incidents/${incident.id}/investigations`, report(s, incident));
  assert.equal(result.status, 201); assert.equal((await result.json()).investigation.origin, 'external-report');
  s.store.patchTask(incident.taskId, { version: s.version(incident.taskId), acceptance: '新增范围后仍要重新核实这项反馈' });
  const reverified = await write(`/api/tasks/${incident.taskId}/incidents/${incident.id}/reverify`, {
    version: s.version(incident.taskId), requestId: 'feedback-reverify-http', actor: 'Builder', reason: '原场景仍属于当前目标。',
  });
  assert.equal(reverified.status, 201);
  assert.equal((await reverified.json()).incident.stale, false);
  assert.equal((await fetch(`${base}/api/tasks/${incident.taskId}/incidents`).then(response => response.json())).reverifications.length, 1);
  const exported = await fetch(`${base}/api/tasks/${incident.taskId}/export`).then(response => response.json());
  assert.equal(exported.schemaVersion, 8); assert.equal(exported.incidents[0].originTaskId, s.task.id);
  assert.equal(exported.signals[0].id, signal.id); assert.equal(exported.investigations.length, 1);
  assert.equal(exported.reverifications.length, 1);
  assert.deepEqual(exported.plans, []); assert.deepEqual(exported.claims, []);
});
