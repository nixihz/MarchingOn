import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { loadQuiverAdapter } from '../server/quiver-adapter.mjs';
import { nativeRun, quiverReadbackFixture } from './quiver-readback-fixture.mjs';

async function command(fixture, runId = 71) {
  const { data } = await fixture.request();
  return { version: data.taskVersion, targetFingerprint: data.target.fingerprint, requestId: randomUUID(), runId };
}

test('指定靶场运行按原任务持久回读，执行失败仍是有效观测', async t => {
  const fixture = await quiverReadbackFixture(t);
  const input = await command(fixture);
  assert.deepEqual(await fixture.calls(), []);
  const bound = await fixture.request('/quiver-readback', input);
  assert.equal(bound.status, 201);
  const { record, task } = bound.data;
  assert.equal(task.version, fixture.task.version + 1);
  assert.equal(task.scopeVersion, fixture.task.scopeVersion);
  assert.equal(record.requestVersion, input.version);
  assert.equal(record.run.state, 'failed');
  assert.equal(record.run.configRevision, 6);
  assert.deepEqual(record.run.jobs, [{ key: 'regression', state: 'failed' }]);
  assert.deepEqual(await fixture.calls(), [['--server', 'http://127.0.0.1:8787', 'run', 'show',
    '--workspace', '7', '--workflow', '19', '--run', '71']]);
  assert.doesNotMatch(JSON.stringify(bound.data), /test-only-sensitive|registry\.example/);

  await fixture.restart();
  const reopened = await fixture.request();
  assert.equal(reopened.data.target, null);
  assert.deepEqual(reopened.data.record, record);
  assert.equal(reopened.data.readOnly, true);
  const receipt = await fixture.request(`/quiver-readback/requests/${input.requestId}`);
  assert.deepEqual(receipt.data.record, record);
  const replayed = await fixture.request('/quiver-readback', input);
  assert.equal(replayed.status, 201);
  assert.equal(replayed.data.reused, true);
  assert.deepEqual(replayed.data.record, record);
  const exported = await fixture.request('/export');
  assert.deepEqual(exported.data.quiverReadback, record);
  assert.deepEqual(exported.data.task.evidence, []);
  assert.deepEqual(exported.data.manualRelease.handoffs, []);
  assert.deepEqual(exported.data.deliveryOutcomes.outcomes, []);
  assert.equal((await fixture.calls()).length, 1);
});

test('未登记、目标变化、错属、查询不可用和非终态均不保存运行', async t => {
  const fixture = await quiverReadbackFixture(t);
  const input = await command(fixture);
  assert.notEqual((await fixture.request('/quiver-readback', input, fixture.otherTask.id)).status, 201);
  assert.notEqual((await fixture.request('/quiver-readback', { ...input, server: 'https://unexpected.invalid' })).status, 201);
  await fixture.restart(fixture.adapter(20));
  assert.equal((await fixture.request('/quiver-readback', input)).status, 409);
  assert.deepEqual(await fixture.calls(), []);
  await fixture.restart(fixture.adapter());
  for (const runId of [72, 73]) {
    const result = await fixture.request('/quiver-readback', { ...input, runId });
    assert.equal(result.status, 502);
    assert.equal(result.data.error.code, 'quiver_read_unavailable');
    assert.match(result.data.error.message, /不代表运行失败/);
    assert.doesNotMatch(JSON.stringify(result.data), /test-only-sensitive/);
  }
  const unfinished = await fixture.request('/quiver-readback', { ...input, runId: 74 });
  assert.equal(unfinished.status, 409);
  assert.equal(unfinished.data.error.code, 'quiver_run_not_terminal');
  const view = await fixture.request();
  assert.equal(view.data.record, null);
  assert.equal(view.data.taskVersion, fixture.task.version);
  assert.equal((await fixture.request(`/quiver-readback/requests/${input.requestId}`)).data.record, null);
});

test('同键并发只写一条观测，其后拒绝换运行及同键异输入', async t => {
  const fixture = await quiverReadbackFixture(t);
  const input = await command(fixture);
  const [first, second] = await Promise.all([fixture.request('/quiver-readback', input), fixture.request('/quiver-readback', input)]);
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual(first.data.record, second.data.record);
  assert.equal((await fixture.request()).data.taskVersion, fixture.task.version + 1);
  assert.equal((await fixture.calls()).length, 1);
  assert.equal((await fixture.request('/quiver-readback', { ...input, runId: 75 })).status, 409);
  assert.equal((await fixture.request('/quiver-readback', { ...input, version: fixture.task.version + 1,
    runId: 75, requestId: randomUUID() })).status, 409);
  assert.equal((await fixture.calls()).length, 1);
});

test('查询期间只读原请求，任务范围变动后不保存迟到的运行', async t => {
  const fixture = await quiverReadbackFixture(t);
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const adapter = fixture.adapter();
  await fixture.restart({ ...adapter, async inspectRun(taskId, runId) {
    ready.resolve();
    await resume.promise;
    return adapter.inspectRun(taskId, runId);
  } });
  const input = await command(fixture);
  const original = fixture.request('/quiver-readback', input);
  try {
    await ready.promise;
    const competing = await fixture.request('/quiver-readback', { ...input, requestId: randomUUID(), runId: 75 });
    assert.equal(competing.status, 409);
    assert.equal(competing.data.error.code, 'quiver_readback_pending');
    fixture.store.patchTask(fixture.task.id, { version: input.version, goal: '变更后的验收范围' });
  } finally {
    resume.resolve();
  }
  const result = await original;
  assert.equal(result.status, 409);
  assert.equal(result.data.error.code, 'version_conflict');
  assert.equal((await fixture.request()).data.record, null);
  assert.deepEqual((await fixture.calls()).map(args => args.at(-1)), ['71']);
});

const nativeCli = process.env.MARCHINGON_TEST_QUIVER_BIN;
test('真实靶场 CLI 只向指定工作流发出 GET，工作台收录白名单字段', { skip: !nativeCli }, async t => {
  const calls = [];
  const server = createServer((request, response) => {
    calls.push([request.method, request.url]);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ...nativeRun, id: 75, state: 'succeeded', jobs: [{ job_key: 'regression', state: 'succeeded' }] }));
  });
  t.after(() => new Promise(done => server.close(done)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fixture = await quiverReadbackFixture(t);
  const configPath = join(fixture.directory, 'quiver-target.json');
  await writeFile(configPath, JSON.stringify({
    taskId: fixture.task.id, server: origin, workspaceId: 7, workflowId: 19, environment: 'non-production',
  }));
  const env = { MARCHINGON_QUIVER_TARGET_FILE: configPath, MARCHINGON_QUIVER_BIN: nativeCli,
    QUIVER_SERVER: origin, QUIVER_PAT: `wj_pat_${'A'.repeat(43)}` };
  await assert.rejects(loadQuiverAdapter({ ...env, QUIVER_SERVER: 'https://other.example.invalid' }), /靶场只读登记无效/);
  assert.deepEqual(calls, []);
  await fixture.restart(await loadQuiverAdapter(env));
  const result = await fixture.request('/quiver-readback', await command(fixture, 75));
  assert.equal(result.status, 201, JSON.stringify(result.data.error));
  assert.equal(result.data.record.run.state, 'succeeded');
  assert.deepEqual(calls, [['GET', '/api/workspaces/7/workflows/19/runs/75']]);
});
