import test from 'node:test';
import assert from 'node:assert/strict';
import { manualReleaseFixture } from './manual-release-fixture.mjs';

const path = '/delivery-outcomes';
const releasePath = '/manual-release';

const view = async fixture => {
  const result = await fixture.request(path);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data;
};

async function createHandoffAndReadback(fixture) {
  await fixture.accept();
  const release = (await fixture.request(releasePath)).data;
  const handoffInput = fixture.handoff(release);
  const handoff = (await fixture.request(releasePath, handoffInput)).data.record;
  const readbackInput = fixture.readback(handoff.id);
  const readback = (await fixture.request(releasePath, readbackInput)).data.record;
  return { handoff, readback };
}

function outcomeInput(fixture, handoff, readback, overrides = {}) {
  return {
    version: fixture.version(), requestId: 'delivery-success-01',
    handoffId: handoff.id, readbackId: readback?.id ?? null, recordedBy: 'Builder',
    execution: {
      status: 'succeeded', operator: '发布负责人', executedAt: '2026-11-19 10:00 +08:00',
      systemRef: '变更单 delivery-14', note: '外部历史运行显示成功。',
    },
    versionMatch: {
      status: 'matched', source: '生产发布记录', object: '生产服务 service',
      version: 'image@sha256:immutable-version', observedAt: '2026-11-19 10:30 +08:00',
      evidence: '发布记录和线上对象均指向本次交接固定的成果版本。',
    },
    onlineAcceptance: {
      status: 'passed', verifiedBy: '业务验收人', observedAt: '2026-11-19 11:00 +08:00',
      evidence: '实际用户按任务场景完成操作，结果符合当前验收条件。',
    },
    adoption: {
      status: 'adopted', owner: '业务负责人', observedAt: '2026-11-19 12:00 +08:00',
      evidence: '业务负责人确认已在实际工作中采用该版本。',
    },
    feedback: { kind: 'none', incidentId: null, note: '' },
    ...overrides,
  };
}

test('交付结果独立保存执行、线上验收和采用，成功必须绑定可读外部记录', async t => {
  const fixture = await manualReleaseFixture(t);
  const { handoff, readback } = await createHandoffAndReadback(fixture);
  const before = await view(fixture);
  assert.equal(before.currentHandoffId, handoff.id);
  assert.equal(before.currentOutcomeId, null);
  const input = outcomeInput(fixture, handoff, readback);
  const [first, same] = await Promise.all([
    fixture.request(path, input),
    fixture.request(path, input),
  ]);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(same.status, 201);
  assert.deepEqual(first.data.outcome, same.data.outcome);
  assert.equal((await view(fixture)).currentOutcomeId, first.data.outcome.id);
  assert.equal(first.data.outcome.execution.status, 'succeeded');
  assert.equal(first.data.outcome.onlineAcceptance.status, 'passed');
  assert.equal(first.data.outcome.adoption.status, 'adopted');
  assert.equal(first.data.task.events.filter(event => event.type === 'delivery-outcome.recorded').length, 1);
  assert.equal((await fixture.request(path, { ...input, recordedBy: '其他人' })).data.error.code, 'request_id_conflict');
  const exported = await fixture.request('/export');
  assert.deepEqual(exported.data.deliveryOutcomes.outcomes, [first.data.outcome]);
});

test('历史运行成功与齐全的人工声明不能核实生产交付', async t => {
  const fixture = await manualReleaseFixture(t);
  const { handoff, readback } = await createHandoffAndReadback(fixture);
  assert.equal((await view(fixture)).progress.kind, 'results-required');

  const { versionMatch, ...legacyInput } = outcomeInput(fixture, handoff, readback);
  const legacy = await fixture.request(path, legacyInput);
  assert.equal(legacy.status, 201, JSON.stringify(legacy.data));
  assert.equal((await view(fixture)).progress.kind, 'results-required');

  const input = { ...legacyInput, version: fixture.version(), requestId: 'delivery-version-reported',
    versionMatch: { ...versionMatch, version: 'registry.example.invalid/service:mutable-tag' } };
  const saved = await fixture.request(path, input);
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(saved.data.outcome.versionMatch.status, 'matched');
  const result = await view(fixture);
  assert.equal(result.currentOutcomeId, saved.data.outcome.id);
  assert.equal(result.progress.kind, 'production-unverified');
  assert.ok(result.progress.reasons.some(reason => reason.includes('不可变制品')));

  const immutableReference = `registry.example.invalid/service@sha256:${'a'.repeat(64)}`;
  await fixture.setArtifactReference(immutableReference);
  const latest = (await fixture.request(releasePath, fixture.readback(handoff.id))).data.record;
  assert.equal((await view(fixture)).progress.kind, 'results-required');
  const updated = await fixture.request(path, { ...input, version: fixture.version(), requestId: 'delivery-immutable-reported',
    readbackId: latest.id, versionMatch: { ...versionMatch, version: immutableReference } });
  assert.equal(updated.status, 201, JSON.stringify(updated.data));
  const withDigest = (await view(fixture)).progress;
  assert.equal(withDigest.kind, 'production-unverified');
  assert.ok(withDigest.reasons.some(reason => reason.includes('交接源码')));
  assert.ok(withDigest.reasons.every(reason => !reason.includes('未提供带不可变制品摘要')));

  await fixture.close();
  await fixture.open();
  const replay = await fixture.request(path, legacyInput);
  assert.equal(replay.data.reused, true);
  assert.deepEqual(replay.data.outcome, legacy.data.outcome);
  assert.equal((await view(fixture)).progress.kind, 'production-unverified');
});

test('同一次运行的新回读不可用时保留旧结果，但不同运行不覆盖其状态', async t => {
  const fixture = await manualReleaseFixture(t);
  const { handoff, readback } = await createHandoffAndReadback(fixture);
  const input = outcomeInput(fixture, handoff, readback);
  const saved = await fixture.request(path, input);
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  const unrelated = await fixture.request(releasePath, fixture.readback(handoff.id, { executionNumber: '19' }));
  assert.equal(unrelated.data.record.observation.kind, 'unavailable');
  assert.equal((await view(fixture)).progress.kind, 'production-unverified');

  await fixture.setRunState('unavailable');
  const latest = await fixture.request(releasePath, fixture.readback(handoff.id));
  assert.equal(latest.data.record.observation.kind, 'unavailable');
  const result = await view(fixture);
  assert.equal(result.progress.kind, 'readback-required');
  assert.equal(result.progress.readbackId, latest.data.record.id);
  assert.equal(result.currentOutcomeId, saved.data.outcome.id);
  assert.deepEqual((await fixture.request(`${path}/requests/${input.requestId}`)).data.outcome, saved.data.outcome);
  const stale = await fixture.request(path, { ...input, version: fixture.version(), requestId: 'delivery-stale-readback' });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.error.code, 'delivery_readback_superseded');

  await fixture.setRunState('NEW_NATIVE_STATE');
  const unknown = await fixture.request(releasePath, fixture.readback(handoff.id));
  const retry = (await view(fixture)).progress;
  assert.equal(retry.kind, 'readback-required');
  assert.equal(retry.readbackId, unknown.data.record.id);
  await fixture.setRunState('FAILED');
  await fixture.request(releasePath, fixture.readback(handoff.id));
  assert.equal((await view(fixture)).progress.kind, 'results-blocked');
});

test('未知执行可以保留，但没有外部成功记录不能声明成功', async t => {
  const fixture = await manualReleaseFixture(t);
  const { handoff, readback } = await createHandoffAndReadback(fixture);
  const missingReadback = outcomeInput(fixture, handoff, null);
  assert.equal((await fixture.request(path, missingReadback)).data.error.code, 'delivery_readback_required');
  const unknown = outcomeInput(fixture, handoff, null, {
    requestId: 'delivery-unknown-01',
    execution: { status: 'unknown', note: '外部系统没有返回可核实的运行事实。' },
    versionMatch: { status: 'unknown', evidence: '线上版本尚未核对，等待发布负责人提供对应记录。' },
    onlineAcceptance: { status: 'unknown', evidence: '线上验收尚未执行，等待负责人核对。' },
    adoption: { status: 'unknown', evidence: '暂时没有实际采用记录。' },
  });
  const saved = await fixture.request(path, unknown);
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  assert.equal(saved.data.outcome.execution.status, 'unknown');
  assert.equal((await view(fixture)).currentOutcomeId, saved.data.outcome.id);
  const mismatch = outcomeInput(fixture, handoff, readback, {
    requestId: 'delivery-mismatch-01',
    execution: { status: 'failed', operator: '发布负责人', executedAt: '2026-11-19 10:00 +08:00',
      systemRef: '变更单 delivery-14', note: '人工声明失败。' },
  });
  const mismatchResult = await fixture.request(path, mismatch);
  assert.equal(mismatchResult.status, 409);
  assert.equal(mismatchResult.data.error.code, 'delivery_readback_mismatch');
});

test('交付结果回执在重启后可读取，范围变化后当前投影不冒认旧版本', async t => {
  const fixture = await manualReleaseFixture(t);
  const { handoff, readback } = await createHandoffAndReadback(fixture);
  const saved = await fixture.request(path, outcomeInput(fixture, handoff, readback));
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  await fixture.close();
  await fixture.open();
  const restored = await view(fixture);
  assert.equal(restored.outcomes.length, 1);
  assert.equal(restored.currentOutcomeId, saved.data.outcome.id);
  fixture.store.patchTask(fixture.taskId, { version: fixture.version(), goal: '新的线上反馈目标' });
  const historical = await view(fixture);
  assert.equal(historical.currentHandoffId, null);
  assert.equal(historical.currentOutcomeId, null);
  assert.equal(historical.outcomes[0].current, false);
  assert.deepEqual((await fixture.request(`${path}/requests/${saved.data.outcome.requestId}`)).data.outcome, saved.data.outcome);
});
