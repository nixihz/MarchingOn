import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkFixture } from './project-check-fixture.mjs';
import { fakeSnapshotTarget } from './helpers/fake-snapshot.mjs';
import { createProjectCheckManager } from '../server/project-check-manager.mjs';
import { createAcceptanceManager } from '../server/acceptance-manager.mjs';
import { checkDigest } from '../server/project-check-store.mjs';
import { setupState } from '../server/project-setup-store.mjs';
import { authorizeProjectSetupCommit } from '../server/project-setup-commit.mjs';
async function source(t) {
  const s = await checkFixture(t, { broken: true });
  const started = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-list-recovery' });
  s.broken = await s.manager.wait(started.report.id);
  const file = join(s.rootPath, 'frontend/main.js'); const old = await readFile(file, 'utf8');
  await writeFile(file, old.replace('}catch{}', '}catch{rows=[];count=0;}'));
  s.fixed = (await s.engineering.revision(s.taskId, { version: s.store.getTask(s.taskId).version, targetId: s.target.id, bundleId: s.bundle.id, implementationRef: '固定缺陷修复' })).revision;
  await s.operation('build', s.fixed); await s.operation('preview', s.fixed);
  s.fixedReport = await s.manager.wait((await s.manager.start(s.taskId, { revisionId: s.fixed.id, scenarioId: 'demo-list-recovery' })).report.id);
  assert.equal(s.fixedReport.outcome, 'passed');
  const auth = { failure: { kind: 'browser', id: s.broken.id, record: s.broken }, checklistId: 'fixed-checklist', itemId: 'clear-results', itemText: '错误后清空旧列表' };
  const repair = s.store.acceptanceRepairs.create(s.taskId, { version: s.store.getTask(s.taskId).version, requestId: randomUUID(), revisionId: s.revision.id }, auth, s.fixed.digest, 'fixed').record;
  s.store.acceptanceRepairs.update(repair.id, item => { item.state = { kind: 'finished', outcome: 'ready_for_acceptance' }; item.finishedAt = new Date().toISOString(); item.rounds = [{ revisionId: s.fixed.id, browserReportIds: [s.fixedReport.id] }]; });
  s.checks = createProjectCheckManager({ store: s.store, targets: [s.target], engineeringManager: s.engineering, browserVerificationManager: s.manager, snapshotTarget: fakeSnapshotTarget });
  s.repairId = repair.id;
  s.propose = () => s.checks.propose(s.taskId, { repairId: s.repairId, requestId: randomUUID() });
  s.prove = async candidate => s.checks.waitProof((await s.checks.prove(candidate.id, { requestId: randomUUID() })).proof.id);
  s.activate = async candidate => {
    const adoption = await s.checks.adoption('checks-test', candidate.id);
    const current = s.store.projectSetups.get('checks-test'); const previous = s.store.projectSetups.revision(current.activeRevisionId);
    const config = { ...previous.config, engineering: { ...previous.config.engineering, projectChecks: [adoption.checkRef] } };
    const values = { config, configDigest: checkDigest(config) }; const requestId = randomUUID(); const fingerprint = randomUUID();
    const expectedState = setupState(current);
    const commit = authorizeProjectSetupCommit({ id: 'checks-test', values, requestId, fingerprint, expectedState,
      expectedActiveRevisionId: expectedState.activeRevisionId, review: adoption });
    const revision = s.store.projectSetups.activate('checks-test', values, requestId, fingerprint, {
      expectedState, review: adoption, commit,
    });
    const value = s.store.projectSetups.revision(revision.revisionId);
    const task = s.store.getTask(s.taskId);
    const input = { version: task.version, revisionId: value.id, requestId: randomUUID(), reason: '采用固定项目检查' };
    const adoptionState = s.store.projectSetups.state('checks-test');
    const adoptionCurrent = { ready: true, configDigest: value.configDigest, checks: value.checks };
    const blockedReasons = [];
    const adoptionFingerprint = checkDigest({ action: 'adopt-task-config', taskId: s.taskId, ...input });
    const adoptionCommit = authorizeProjectSetupCommit({ action: 'adopt-task-config', taskId: s.taskId, input,
      previousBinding: task.projectBinding, expectedState: adoptionState, current: adoptionCurrent, blockedReasons, fingerprint: adoptionFingerprint });
    s.store.adoptProjectBinding(s.taskId, input, task.projectBinding,
      { expectedState: adoptionState, current: adoptionCurrent, blockedReasons, commit: adoptionCommit });
  };
  return s;
}
test('归档双向证明真实重现原断言且不改当前源码、不污染验收', async t => {
  const s = await source(t); const before = await readFile(join(s.rootPath, 'frontend/main.js'), 'utf8'); const requestId = randomUUID();
  const pair = await Promise.all([s.checks.propose(s.taskId, { repairId: s.repairId, requestId }), s.checks.propose(s.taskId, { repairId: s.repairId, requestId })]);
  assert.equal(pair[0].candidate.id, pair[1].candidate.id); assert.equal((await s.checks.list('checks-test')).candidates.length, 1);
  const candidate = pair[0].candidate; const proofRequest = randomUUID();
  const proofs = await Promise.all([s.checks.prove(candidate.id, { requestId: proofRequest }), s.checks.prove(candidate.id, { requestId: proofRequest })]);
  assert.equal(proofs[0].proof.id, proofs[1].proof.id);
  const proof = await s.checks.waitProof(proofs[0].proof.id); assert.equal(proof.outcome, 'proved'); assert.equal(proof.reportIds.length, 2);
  assert.equal(s.manager.get(s.taskId, proof.brokenReportId).report.checks.find(check => check.id === 'business-error').passed, false);
  assert.equal(await readFile(join(s.rootPath, 'frontend/main.js'), 'utf8'), before);
  const view = await createAcceptanceManager({ store: s.store, engineeringManager: s.engineering, browserVerificationManager: s.manager, projectCheckManager: s.checks }).view(s.taskId);
  assert.ok(view.evidence.some(item => item.id === s.fixedReport.id && item.available)); assert.ok(view.evidence.every(item => !proof.reportIds.includes(item.id)));
  assert.equal(s.checks.receipt(proofRequest).receipt.subjectId, proof.id);
  const proofPath = join(s.reportRoot, proof.fixedReportId, 'report.json');
  const downgraded = JSON.parse(await readFile(proofPath, 'utf8'));
  downgraded.schemaVersion = 1; delete downgraded.purpose; downgraded.checks[0].label = '降级后的伪造报告';
  await writeFile(proofPath, JSON.stringify(downgraded));
  await assert.rejects(s.reopen(), error => error.code === 'verification_report_changed');
});
test('原断言未复现、错误版通过与环境未知均不能采纳', async t => {
  const s = await source(t); const { candidate } = await s.propose(); const originalWait = s.manager.wait; const originalStart = s.manager.startArchivedCheck;
  for (const mode of ['old-pass', 'wrong-assertion', 'unknown']) {
    s.manager.startArchivedCheck = async function(args, controls) { if (mode === 'unknown') throw new Error('环境不可用'); return originalStart.call(this, args, controls); };
    s.manager.wait = async id => { const report = await originalWait.call(s.manager, id); if (report.purpose.side === 'broken') { report.checks = report.checks.map(check => ({ ...check, passed: mode === 'wrong-assertion' ? check.id !== 'initial-list' : true })); report.outcome = mode === 'old-pass' ? 'passed' : 'failed'; } return report; };
    const proof = await s.prove(candidate); assert.equal(proof.outcome, mode === 'unknown' ? 'unknown' : 'not-proved');
    await assert.rejects(s.checks.adoption('checks-test', candidate.id), error => error.code === 'check_review_changed');
  }
  s.manager.wait = originalWait; s.manager.startArchivedCheck = originalStart;
});
test('任务完整检查并发同键只启动一批，更新批次和篡改报告使既有通过失效', async t => {
  const s = await source(t); const { candidate } = await s.propose(); assert.equal((await s.prove(candidate)).outcome, 'proved');
  const previousScope = s.store.getTask(s.taskId).scopeVersion; await s.activate(candidate); assert.equal(s.store.getTask(s.taskId).scopeVersion, previousScope + 1);
  await t.test('已采纳候选拒绝新证明和拒绝记录，固定绑定继续有效', async () => {
    const binding = s.store.getTask(s.taskId).projectBinding;
    const refs = s.store.projectSetups.revision(binding.revisionId).config.engineering.projectChecks;
    await assert.rejects(s.checks.prove(candidate.id, { requestId: randomUUID() }), error => error.code === 'check_already_adopted');
    await assert.rejects(s.checks.reject(candidate.id, { requestId: randomUUID(), reason: '采纳后再次拒绝' }), error => error.code === 'check_already_adopted');
    await s.checks.validateRefs(refs);
    assert.deepEqual(s.store.getTask(s.taskId).projectBinding, binding);
  });
  const bundle = s.store.createBundle(s.taskId, { version: s.store.getTask(s.taskId).version, sourceIds: ['brief'] }, [{ id: 'brief', title: '目标', content: '列表行为', sha256: 'fixed', bytes: 12 }]).bundle;
  const fixed = (await s.engineering.revision(s.taskId, { version: s.store.getTask(s.taskId).version, targetId: s.target.id, bundleId: bundle.id, implementationRef: '新范围成果' })).revision;
  await s.operation('build', fixed); const before = s.manager.list(s.taskId).reports.length; const requestId = randomUUID();
  const pair = await Promise.all([s.checks.runTaskChecks(s.taskId, { revisionId: fixed.id, requestId }), s.checks.runTaskChecks(s.taskId, { revisionId: fixed.id, requestId })]);
  assert.equal(pair[0].run.id, pair[1].run.id); assert.equal(pair.filter(value => value.reused).length, 1);
  let run = await s.checks.waitTaskRun(s.taskId, pair[0].run.id); assert.equal(run.outcome, 'passed'); assert.equal(s.manager.list(s.taskId).reports.length, before + 1);
  assert.ok(await s.checks.assertTaskPassed(s.taskId));
  await t.test('核验旧通过期间出现更新批次，旧通过不能继续作为当前通过', async () => {
    let release; let entered;
    const gate = new Promise(done => { release = done; }); const ready = new Promise(done => { entered = done; });
    const original = s.manager.taskEvidence; let held = false; const reportId = run.reportIds[0];
    s.manager.taskEvidence = async function(taskId, id) {
      const value = await original.call(this, taskId, id);
      if (id === reportId && !held) { held = true; entered(); await gate; }
      return value;
    };
    const verifying = assert.rejects(s.checks.assertTaskPassed(s.taskId), error => error.code === 'project_checks_changed');
    try {
      await ready;
      const latest = await s.checks.waitTaskRun(s.taskId, (await s.checks.runTaskChecks(s.taskId, { revisionId: fixed.id, requestId: randomUUID() })).run.id);
      assert.equal(latest.outcome, 'passed'); assert.notEqual(latest.id, run.id); run = latest;
    } finally { release(); s.manager.taskEvidence = original; }
    await verifying;
    assert.ok(await s.checks.assertTaskPassed(s.taskId));
    assert.equal((await s.checks.taskView(s.taskId)).current.id, run.id);
  });
  const acceptance = createAcceptanceManager({ store: s.store, engineeringManager: s.engineering, browserVerificationManager: s.manager, projectCheckManager: s.checks });
  await acceptance.confirm(s.taskId, { version: s.store.getTask(s.taskId).version, requestId: randomUUID(), confirmedBy: 'Builder', items: [s.store.getTask(s.taskId).acceptance] });
  const view = await acceptance.view(s.taskId);
  const judgment = { version: view.taskVersion, requestId: randomUUID(), checklistId: view.checklist.id, itemId: view.items[0].id,
    revisionId: fixed.id, verdict: 'pass', judgedBy: 'Builder', rationale: '实际整组检查与列表行为符合条件', evidence: [{ kind: 'browser', id: run.reportIds[0] }] };
  await assert.rejects(createAcceptanceManager({ store: s.store, engineeringManager: s.engineering, browserVerificationManager: s.manager }).judge(s.taskId, judgment), error => error.code === 'project_checks_unavailable');
  await acceptance.judge(s.taskId, judgment); assert.equal((await acceptance.view(s.taskId)).items[0].status, 'pass');
  const path = join(s.reportRoot, run.reportIds[0], 'report.json'); const report = JSON.parse(await readFile(path, 'utf8')); report.checks[0].label = '被修改'; await writeFile(path, JSON.stringify(report));
  await assert.rejects(s.checks.assertTaskPassed(s.taskId), error => error.code === 'verification_report_changed');
  const invalidated = await acceptance.view(s.taskId); assert.equal(invalidated.items[0].status, 'unverified');
  assert.equal(invalidated.judgments.at(-1).verdict, 'pass'); assert.equal(invalidated.judgments.at(-1).effective, false);
  await t.test('关闭等待未登记批次的异步准备，释放后不再启动浏览器', async () => {
    let release; let entered;
    const gate = new Promise(done => { release = done; }); const ready = new Promise(done => { entered = done; });
    const original = s.manager.proofEvidence; let held = false;
    s.manager.proofEvidence = async function(...args) { const value = await original.apply(this, args); if (!held) { held = true; entered(); await gate; } return value; };
    const count = s.manager.list(s.taskId).reports.length;
    const starting = assert.rejects(s.checks.runTaskChecks(s.taskId, { revisionId: fixed.id, requestId: randomUUID() }), error => error.code === 'host_interrupted');
    await ready;
    let closed = false;
    const closing = s.checks.close().then(() => { closed = true; });
    try { await new Promise(done => setImmediate(done)); assert.equal(closed, false); }
    finally { release(); s.manager.proofEvidence = original; }
    await starting; await closing;
    assert.equal(s.manager.list(s.taskId).reports.length, count);
  });
});
test('证明准备期间停止或宿主恢复均不启动浏览器，原请求可回读', async t => {
  for (const mode of ['stop', 'restart']) await t.test(mode, async t => {
    const s = await source(t); const { candidate } = await s.propose();
    let release; let entered;
    const gate = new Promise(done => { release = done; }); const ready = new Promise(done => { entered = done; });
    const original = s.engineering.evidence; let held = false;
    s.engineering.evidence = async function(...args) { const value = await original.apply(this, args); if (!held) { held = true; entered(); await gate; } return value; };
    const count = s.manager.list(s.taskId).reports.length; const requestId = randomUUID();
    const started = await s.checks.prove(candidate.id, { requestId }); await ready;
    let stopping; let recovered;
    if (mode === 'stop') {
      stopping = s.checks.stopProof(candidate.id, started.proof.id, { requestId: randomUUID() });
      assert.equal(s.store.projectChecks.get(started.proof.id).status, 'stopping');
    } else {
      recovered = createProjectCheckManager({ store: s.store, targets: [s.target], engineeringManager: s.engineering, browserVerificationManager: s.manager, snapshotTarget: fakeSnapshotTarget });
      assert.equal(recovered.receipt(requestId).receipt.result.outcome, 'unknown');
    }
    release(); if (stopping) await stopping;
    const proof = await s.checks.waitProof(started.proof.id); assert.equal(proof.outcome, 'unknown');
    assert.equal(s.manager.list(s.taskId).reports.length, count);
    assert.equal(s.checks.receipt(requestId).receipt.subjectId, started.proof.id);
    if (recovered) await recovered.close(); s.engineering.evidence = original;
  });
});


test('项目检查候选拒绝证明或未知用途作为失败来源和修复来源', async t => {
  const s = await source(t);
  const badReports = [];
  for (const [side, source] of [['broken', s.broken], ['fixed', s.fixedReport]]) {
    for (const purpose of [{ kind: 'future-use' }, { kind: 'check-proof', candidateId: 'other-candidate', proofId: 'other-proof', side }]) {
      const report = JSON.parse(await readFile(join(s.reportRoot, source.id, 'report.json'), 'utf8'));
      report.id = randomUUID(); report.schemaVersion = 1; report.purpose = purpose;
      const directory = join(s.reportRoot, report.id); await mkdir(directory);
      await writeFile(join(directory, 'report.json'), JSON.stringify(report));
      badReports.push({ side, report });
    }
  }
  await s.checks.close(); await s.reopen();
  s.checks = createProjectCheckManager({ store: s.store, targets: [s.target], engineeringManager: s.engineering, browserVerificationManager: s.manager, snapshotTarget: fakeSnapshotTarget });
  for (const { side, report } of badReports) {
    const authorization = { failure: { kind: 'browser', id: side === 'broken' ? report.id : s.broken.id, record: s.broken },
      checklistId: 'fixed-checklist', itemId: 'clear-results', itemText: '错误后清空旧列表' };
    const repair = s.store.acceptanceRepairs.create(s.taskId, { version: s.store.getTask(s.taskId).version, requestId: randomUUID(), revisionId: s.revision.id }, authorization, s.fixed.digest, 'fixed').record;
    s.store.acceptanceRepairs.update(repair.id, item => { item.state = { kind: 'finished', outcome: 'ready_for_acceptance' };
      item.rounds = [{ revisionId: s.fixed.id, browserReportIds: [side === 'fixed' ? report.id : s.fixedReport.id] }]; });
    await assert.rejects(s.checks.propose(s.taskId, { repairId: repair.id, requestId: randomUUID() }),
      error => ['verification_evidence_use_invalid', 'check_source_invalid'].includes(error.code));
  }
  assert.equal((await s.checks.list('checks-test')).candidates.length, 0);
  assert.ok((await s.propose()).candidate.id);
});
