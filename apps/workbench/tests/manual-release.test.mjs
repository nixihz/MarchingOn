import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { manualReleaseFixture } from './manual-release-fixture.mjs';

const path = '/manual-release';
const view = async fixture => {
  const { status, data } = await fixture.request(path);
  assert.equal(status, 200, JSON.stringify(data));
  return data;
};
const receipt = (fixture, requestId) => fixture.request(`${path}/requests/${requestId}`);

test('业务交接独立于 Conduit，必须固定当前逐项验收、最新回归及实际构建归档', async t => {
  const fixture = await manualReleaseFixture(t);
  const before = await view(fixture);
  assert.equal(before.gate.kind, 'blocked');
  assert.match(before.gate.reasons.join(''), /业务验收/);
  assert.equal((await fixture.request(path, fixture.handoff(before))).status, 409);
  const judgment = await fixture.accept();
  const ready = await view(fixture);
  assert.equal(ready.gate.kind, 'ready');
  const input = fixture.handoff(ready);
  const invalid = await fixture.request(path, { ...input, expectedBasisDigest: '1'.repeat(64) });
  assert.equal(invalid.data.error.code, 'handoff_basis_changed');
  const refused = await fixture.request(path, input, { headers: { Origin: 'https://untrusted.example.invalid' } });
  assert.equal(refused.status, 403);
  const [first, same] = await Promise.all([fixture.request(path, input), fixture.request(path, input)]);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(same.status, 201);
  assert.deepEqual(first.data.record, same.data.record);
  const record = first.data.record;
  assert.equal(record.basisDigest, ready.gate.basisDigest);
  assert.equal(record.basis.verifyOperationId, fixture.verify.id);
  assert.equal(record.basis.buildOperationId, fixture.build.id);
  assert.equal(record.basis.artifactDigest, fixture.build.result.artifactDigest);
  assert.equal(record.basis.sourceDigest, fixture.revision.digest);
  assert.equal(record.basis.binding.revisionId, fixture.activation.id);
  assert.deepEqual(record.basis.judgments.map(value => [value.id, value.evidence[0].id]), [[judgment.id, fixture.manualEvidence.id]]);
  assert.equal(first.data.task.events.filter(event => event.type === 'manual-release.handoff').length, 1);
  assert.equal((await view(fixture)).currentHandoffId, record.id);
  assert.equal((await fixture.request(path, { ...input, releaseContact: '其他声明' })).data.error.code, 'request_id_conflict');
  assert.deepEqual(await fixture.calls(), []);
});

test('更新失败的回归和变化的归档使旧交接只保留历史，不能复用旧成功', async t => {
  const fixture = await manualReleaseFixture(t);
  await fixture.accept();
  const ready = await view(fixture);
  const input = fixture.handoff(ready);
  const { data: { record } } = await fixture.request(path, input);
  await writeFile(join(fixture.artifactRoot, fixture.build.id, 'index.html'), '<title>变更后的归档</title>');
  const changed = await view(fixture);
  assert.equal(changed.currentHandoffId, null);
  assert.equal(changed.handoffs.length, 1);
  assert.match(changed.gate.reasons.join(''), /归档产物无法核对/);
  assert.equal((await fixture.request(path, fixture.handoff(changed))).status, 409);
  await fixture.operation('build');
  await writeFile(join(fixture.rootPath, 'fail-regression'), '执行新失败');
  assert.equal((await fixture.operation('verify')).status, 'failed');
  const failed = await view(fixture);
  assert.equal(failed.currentHandoffId, null);
  assert.match(failed.gate.reasons.join(''), /最新固定回归尚未通过/);
  assert.deepEqual(failed.handoffs, [record]);
  assert.deepEqual((await receipt(fixture, input.requestId)).data.record, record);
});

test('核对期间停用配置时既不保存交接，也不调用发布系统', async t => {
  const fixture = await manualReleaseFixture(t);
  await fixture.accept();
  const input = fixture.handoff(await view(fixture));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  fixture.profileHook = () => { entered.resolve(); return release.promise; };
  const request = fixture.request(path, input);
  await Promise.race([entered.promise, request.then(result => assert.fail(JSON.stringify(result)))]);
  fixture.profileHook = null;
  try {
    await fixture.setup.disable(fixture.activation.setupId, { expectedRevisionId: fixture.activation.id,
      reason: '核对期间停用', requestId: randomUUID() });
  } finally { release.resolve(); }
  const result = await request;
  assert.equal(result.status, 409);
  assert.match(result.data.error.message, /停用/);
  assert.equal((await receipt(fixture, input.requestId)).data.record, null);
  assert.deepEqual(await fixture.calls(), []);
});

test('配置异步核对期间归档字节变化，不保存先前展示的交接依据', async t => {
  const fixture = await manualReleaseFixture(t);
  await fixture.accept();
  const input = fixture.handoff(await view(fixture));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  fixture.profileHook = () => { entered.resolve(); return release.promise; };
  const request = fixture.request(path, input);
  await Promise.race([entered.promise, request.then(result => assert.fail(JSON.stringify(result)))]);
  fixture.profileHook = null;
  try {
    await writeFile(join(fixture.artifactRoot, fixture.build.id, 'index.html'), '<title>核对期间变化</title>');
  } finally { release.resolve(); }
  const result = await request;
  assert.equal(result.status, 409);
  assert.match(result.data.error.message, /归档产物无法核对/);
  assert.equal((await receipt(fixture, input.requestId)).data.record, null);
});

test('外部回读绑定原交接，并发和重启后只留一条记录且不再查云', async t => {
  const fixture = await manualReleaseFixture(t);
  await fixture.accept();
  const input = fixture.handoff(await view(fixture));
  const { data: { record: handoff } } = await fixture.request(path, input);
  const command = fixture.readback(handoff.id);
  const other = await fixture.newTask();
  assert.equal((await fixture.request(path, { ...command, version: other.version }, { taskId: other.id })).status, 404);
  assert.equal((await fixture.request(path, { ...command, targetId: 'client-target' })).status, 400);
  assert.equal((await fixture.request(path, { ...command, executionNumber: 'latest' })).status, 400);
  assert.deepEqual(await fixture.calls(), []);
  const [first, second] = await Promise.all([fixture.request(path, command), fixture.request(path, command)]);
  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.deepEqual(first.data.record, second.data.record);
  const record = first.data.record;
  assert.equal(record.handoffId, handoff.id);
  assert.equal(record.observation.kind, 'observed');
  assert.equal(record.observation.facts.nativeStatus, 'SUCCESS');
  assert.deepEqual(record.observation.facts.sources[0].commitCandidates, ['d'.repeat(40)]);
  assert.equal(record.observation.facts.deployments[0].artifacts[0].immutable, false);
  assert.doesNotMatch(JSON.stringify(record), /private-|business_release|approved|released/);
  const calls = await fixture.calls();
  assert.deepEqual(calls.map(args => args.slice(0, 2)), [
    ['version'], ['rdc', 'version'], ['rdc', 'app-stack-get-release-workflow-stage'],
    ['rdc', 'app-stack-get-release-stage-pipeline-run'], ['rdc', 'app-stack-list-change-orders'],
  ]);
  assert.deepEqual(calls[3].slice(-2), ['--execution-number', '14']);
  assert.ok(calls[3].includes(fixture.appTarget.stageSn));
  fixture.store.patchTask(fixture.taskId, { version: fixture.version(), goal: '改变原交接的任务范围' });
  await fixture.close();
  await fixture.open();
  assert.equal((await view(fixture)).currentHandoffId, null);
  assert.deepEqual((await receipt(fixture, command.requestId)).data.record, record);
  assert.deepEqual((await fixture.request(path, command)).data.record, record);
  assert.deepEqual((await fixture.request(path, input)).data.record, handoff);
  const exported = await fixture.request('/export');
  assert.deepEqual(exported.data.manualRelease, { handoffs: [handoff], readbacks: [record] });
  assert.deepEqual(await fixture.calls(), calls);
});

test('错误运行、查询失败和未知状态不会生成成功事实，换流水线也不改查原交接', async t => {
  const fixture = await manualReleaseFixture(t);
  await fixture.accept();
  const { data: { record: handoff } } = await fixture.request(path, fixture.handoff(await view(fixture)));
  fixture.store.patchTask(fixture.taskId, { version: fixture.version(), goal: '使原交接进入历史' });
  for (const executionNumber of ['15', '19', '18']) {
    const command = fixture.readback(handoff.id, { executionNumber });
    const result = await fixture.request(path, command);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    const observation = result.data.record.observation;
    if (executionNumber === '18') {
      assert.equal(observation.kind, 'observed');
      assert.equal(observation.facts.state, 'unknown');
      assert.equal(observation.facts.nativeStatus, 'NEW_NATIVE_STATE');
    } else {
      assert.equal(observation.kind, 'unavailable');
      assert.equal(Object.hasOwn(observation, 'facts'), false);
    }
    assert.deepEqual((await receipt(fixture, command.requestId)).data.record, result.data.record);
  }
  const calls = await fixture.calls();
  await fixture.close();
  fixture.adapterTarget = { ...fixture.appTarget, pipelineId: '418' };
  await fixture.open();
  const result = await fixture.request(path, fixture.readback(handoff.id));
  assert.equal(result.data.error.code, 'handoff_target_changed');
  fixture.store.patchTask(fixture.taskId, { version: fixture.version(), status: 'archived' });
  assert.equal((await fixture.request(path, fixture.readback(handoff.id))).data.error.code, 'task_archived');
  assert.deepEqual((await view(fixture)).readableHandoffIds, []);
  assert.deepEqual(await fixture.calls(), calls);
});

test('登记演练现场的已验收成果不能固定为业务发布交接', async t => {
  const fixture = await manualReleaseFixture(t, { rehearsal: true });
  await fixture.accept();
  const current = await view(fixture);
  assert.equal(current.gate.kind, 'blocked');
  assert.match(current.gate.reasons.join(''), /演练现场/);
  assert.equal((await fixture.request(path, fixture.handoff(current))).status, 409);
  assert.deepEqual(await fixture.calls(), []);
});
