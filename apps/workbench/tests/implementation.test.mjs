import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, unlink, cp } from 'node:fs/promises';
import { renameSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createApp } from '../server/app.mjs';
import { openStore } from '../server/store.mjs';
import { createImplementationManager } from '../server/implementation-manager.mjs';
import { createImplementationAdapter, validateImplementationResult, executeImplementationProcess, buildImplementationPrompt } from '../server/implementation-adapter.mjs';
import { AppError } from '../server/errors.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const patch = files => ({
  summary: '失败后清空旧结果。', limitations: ['尚未运行独立验证。'],
  files: files.map(file => ({ path: file.path, beforeSha256: file.sha256, afterContent: file.content.replace('false', 'true'), rationale: '失败状态不能保留旧结果。' })),
});
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-implementation-'));
  const rootPath = join(directory, 'copy'); await mkdir(join(rootPath, 'src'), { recursive: true });
  const git = args => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['config', 'user.name', '代码工具测试']); git(['config', 'user.email', 'implementation@example.invalid']);
  await writeFile(join(rootPath, 'src/list.js'), 'export const clearOnFailure = false;\n');
  await writeFile(join(rootPath, 'src/request.js'), 'export const cancelOnLeave = false;\n');
  if (options.readFiles) await writeFile(join(rootPath, 'src/list.test.js'), options.readOnlyContent ?? 'assert.equal(requestCount, 2);\nassert.equal(rows.length, 0);\n');
  git(['add', '.']); git(['commit', '-qm', '演练副本基线']); git(['checkout', '-qb', 'codex/implementation-test']);
  const target = {
    id: 'rehearsal', name: '演练副本', rootPath, origin: 'registered-rehearsal-copy',
    baseHead: git(['rev-parse', 'HEAD']), expectedBranch: 'codex/implementation-test',
    includePaths: ['src'], implementation: { enabled: true, rehearsalOnly: true, files: ['src/list.js', 'src/request.js'] },
    actions: [],
  };
  if (options.readFiles) target.implementation.readFiles = ['src/list.test.js'];
  const store = openStore({ dbPath: join(directory, 'workbench.sqlite'), projectRoot: directory });
  const task = store.createTask({ projectId: store.project.id, title: '列表失败恢复', goal: '失败清空旧结果', acceptance: '失败无旧记录且可重试', owner: '测试', source: '本机行为验证' });
  const bundle = store.createBundle(task.id, { version: task.version, sourceIds: ['brief'] }, [
    { id: 'brief', title: '需求', sha256: hash('失败清空'), content: '失败清空', bytes: 12 },
  ]).bundle;
  let calls = 0;
  const adapter = options.adapter || { async run({ files }) { calls += 1; return { result: patch(files), model: 'test-double', hostVersion: 'test', skillVersion: 'test' }; } };
  const config = { store, targets: [target], recordRoot: join(directory, 'records'), adapter, ...options.manager };
  const manager = createImplementationManager(config);
  const start = async (requestId = 'proposal-request-01') => manager.start(task.id, { bundleId: bundle.id, targetId: target.id, requestId });
  t.after(async () => { await manager.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, rootPath, target, store, task, bundle, manager, start, config, calls: () => calls };
}

const planResult = (summary, detail) => ({
  summary, findings: [{ severity: 'warning', detail, sourceIds: ['brief'] }],
  nextSteps: ['先保留错误状态，再核对重试。'], limitations: ['尚未检查实际成果。'],
});

function agentResult(state, result, { taskId = state.task.id, bundleId = state.bundle.id, parentRunId, status = 'succeeded' } = {}) {
  const { run } = state.store.createRun(taskId, { version: state.store.getTask(taskId).version, bundleId,
    requestId: randomUUID(), role: parentRunId ? 'reviewer' : 'analyst', parentRunId });
  return state.store.updateRun(run.id, { status, ...(status === 'succeeded' ? { result } : { error: '隔离失败记录' }) });
}

function reviewedRequest(state, { parent = planResult('原分析', '失败时先清空结果。'),
  finding = planResult('指定独立检查', '重试应保留原筛选条件。') } = {}) {
  const analysis = agentResult(state, parent);
  const review = agentResult(state, finding, { parentRunId: analysis.id });
  return { analysis, review, input: { bundleId: state.bundle.id, targetId: state.target.id, reviewRunId: review.id, requestId: randomUUID() } };
}

function decide(state, question, answer) {
  const { store, task } = state;
  const updated = store.addDecision(task.id, { version: store.getTask(task.id).version, question });
  const decision = updated.decisions.at(-1);
  if (!answer) return decision;
  return store.resolveDecision(task.id, decision.id, { version: updated.version, answer, resolvedBy: '隔离 Builder' }).decisions.at(-1);
}

async function implementationHttp(t, state, options = {}) {
  const server = createApp({ store: state.store, implementationManager: state.manager, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return async (path, payload, status = 200, taskId = state.task.id) => {
    const response = await fetch(`${origin}/api/tasks/${taskId}/${path}`, payload ? {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench', Origin: origin },
      body: JSON.stringify(payload),
    } : {});
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
}

test('按指定检查生成，实际模型输入与任务导出能追溯到原分析、原包和决定', async t => {
  const prompts = [];
  const state = await fixture(t, { adapter: { async run(input) {
    prompts.push(JSON.parse(buildImplementationPrompt({ ...input, skill: '只生成建议' }).split('\n\n').at(-1)));
    return { result: patch(input.files) };
  } } });
  decide(state, '旧范围先做什么？', '旧决定不适用于新的重试目标。');
  const { store, task, bundle } = state;
  const revised = store.patchTask(task.id, { version: store.getTask(task.id).version, goal: '清理旧结果且保留筛选' });
  state.bundle = store.createBundle(task.id, { version: revised.version, sourceIds: ['brief'] }, bundle.sources).bundle;
  const { analysis, review, input } = reviewedRequest(state);
  const otherAnalysis = agentResult(state, planResult('不能改选的较晚分析', '不允许自动换依据。'));
  const decision = decide(state, '重试是否重置筛选？', '重试不重置，清空旧结果即可。');
  const request = await implementationHttp(t, state);
  const { run: pending } = await request('implementations', input, 202);
  const { run } = await state.manager.wait(state.task.id, pending.id);
  assert.equal(run.status, 'succeeded');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].bundleId, state.bundle.id);
  assert.deepEqual(prompts[0].reviewedPlan.analysis, { runId: analysis.id, result: analysis.result });
  assert.deepEqual(prompts[0].reviewedPlan.review, { runId: review.id, result: review.result });
  assert.deepEqual(prompts[0].reviewedPlan.decisions.map(({ id, answer, resolvedBy }) => ({ id, answer, resolvedBy })), [{
    id: decision.id, answer: '重试不重置，清空旧结果即可。', resolvedBy: '隔离 Builder',
  }]);
  assert.ok(!JSON.stringify(prompts[0]).includes(otherAnalysis.id));
  assert.match(await readFile(join(state.rootPath, 'src/list.js'), 'utf8'), /false/);

  const applyRequestId = randomUUID();
  await request(`implementations/${run.id}/apply`, { requestId: applyRequestId });
  assert.match(await readFile(join(state.rootPath, 'src/list.js'), 'utf8'), /true/);
  const exported = await request('export');
  const [included] = exported.implementations;
  assert.equal(included.id, run.id);
  assert.equal(included.bundleDigest, state.bundle.digest);
  assert.equal(included.bundleId, exported.bundles.find(bundle => bundle.digest === state.bundle.digest).id);
  assert.equal(included.applyStatus, 'applied');
  assert.equal(included.applyRequestId, applyRequestId);
  const proof = included.reviewedPlan;
  assert.deepEqual(proof.decisionIds, [decision.id]);
  assert.equal(exported.runs.find(record => record.id === proof.reviewRunId).parentRunId, analysis.id);
  assert.equal(proof.analysisRunId, analysis.id);
  assert.equal(proof.analysisResultDigest, hash(JSON.stringify(analysis.result)));
  assert.equal(proof.reviewResultDigest, hash(JSON.stringify(review.result)));
  assert.equal(proof.decisionsDigest, hash(JSON.stringify(prompts[0].reviewedPlan.decisions)));
  assert.equal(exported.task.decisions.find(record => record.id === proof.decisionIds[0]).answer, '重试不重置，清空旧结果即可。');
  assert.ok(included.appliedFiles.some(file => file.path === 'src/list.js'));
  assert.ok(!Object.hasOwn(included, 'files'));
});

test('导出过程中登记新的代码建议时拒绝混合记录', async t => {
  const state = await fixture(t);
  const { input } = reviewedRequest(state);
  const reading = Promise.withResolvers(); const release = Promise.withResolvers();
  const request = await implementationHttp(t, state, { contextAssemblyManager: {
    presentBundle: bundle => bundle,
    async presentRun(run) { reading.resolve(); await release.promise; return run; },
  } });
  const exporting = request('export', undefined, 409);
  try {
    await reading.promise;
    const { run: pending } = await request('implementations', input, 202);
    await state.manager.wait(state.task.id, pending.id);
  } finally { release.resolve(); }
  assert.equal((await exporting).error.code, 'export_changed');
  const refreshed = await request('export');
  assert.equal(refreshed.implementations.length, 1);
  assert.ok(refreshed.runs.some(run => run.id === refreshed.implementations[0].reviewedPlan.reviewRunId && run.status === 'succeeded'));
});

test('HTTP 拒绝错误任务、同指纹的错包、未成功检查、伪造正文和未回答的决定', async t => {
  const state = await fixture(t);
  const { analysis, input } = reviewedRequest(state);
  const failed = agentResult(state, null, { parentRunId: analysis.id, status: 'failed' });
  const { store, task, bundle } = state;
  const sameContent = store.createBundle(task.id, { version: store.getTask(task.id).version, sourceIds: ['brief'] }, bundle.sources).bundle;
  assert.equal(sameContent.digest, bundle.digest);
  assert.notEqual(sameContent.id, bundle.id);
  const foreign = store.createTask({ projectId: store.project.id, title: '另一个任务', goal: '不同目标', acceptance: '不共享检查' });
  const foreignBundle = store.createBundle(foreign.id, { version: foreign.version, sourceIds: ['brief'] }, bundle.sources).bundle;
  const request = await implementationHttp(t, state);
  const denied = await request('implementations', { ...input, bundleId: foreignBundle.id }, 404, foreign.id);
  assert.equal(denied.error.code, 'run_not_found');
  for (const change of [{ bundleId: sameContent.id }, { reviewRunId: analysis.id }, { reviewRunId: failed.id }])
    assert.equal((await request('implementations', { ...input, ...change }, 409)).error.code, 'implementation_review_invalid');
  assert.equal((await request('implementations', { ...input, reviewedPlan: { review: '伪造检查' } }, 400)).error.code, 'invalid_input');
  decide(state, '失败时是否还显示原筛选？');
  assert.equal((await request('implementations', input, 409)).error.code, 'implementation_decisions_pending');
  assert.equal(state.calls(), 0);
  assert.deepEqual((await request('implementations')).runs, []);
});

test('方案依据过期禁止新生成和应用，原请求仍回读同一个建议', async t => {
  let fresh = true;
  const state = await fixture(t, { manager: { async beforePropose() {
    if (!fresh) throw new AppError(409, 'bundle_source_changed', '固定资料版本已变化。');
  } } });
  const { analysis, input } = reviewedRequest(state);
  const alternate = agentResult(state, planResult('另一条检查', '该次没有被用户选中。'), { parentRunId: analysis.id });
  const request = await implementationHttp(t, state);
  const { run: pending } = await request('implementations', input, 202);
  const { run } = await state.manager.wait(state.task.id, pending.id);
  assert.equal(run.status, 'succeeded');
  fresh = false;
  const applyPath = `implementations/${run.id}/apply`;
  assert.equal((await request(applyPath, { requestId: randomUUID() }, 409)).error.code, 'bundle_source_changed');
  assert.equal((await request('implementations', { ...input, requestId: randomUUID() }, 409)).error.code, 'bundle_source_changed');
  fresh = true;
  decide(state, '无结果时是否保留筛选？', '保留筛选。');
  assert.equal((await request(applyPath, { requestId: randomUUID() }, 409)).error.code, 'implementation_review_changed');
  const task = state.store.getTask(state.task.id);
  state.store.patchTask(task.id, { version: task.version, goal: '改为分页失败恢复' });
  assert.equal((await request('implementations', { ...input, requestId: randomUUID() }, 409)).error.code, 'implementation_stale');
  assert.equal((await request('implementations', input, 202)).run.id, run.id);
  assert.equal((await request('implementations', { ...input, reviewRunId: alternate.id }, 409)).error.code, 'request_conflict');
  await state.manager.close();
  const recovered = createImplementationManager(state.config);
  t.after(() => recovered.close());
  assert.equal((await recovered.start(state.task.id, input)).run.id, run.id);
  assert.equal(state.calls(), 1);
  assert.equal(state.store.engineering.claims.blocking(), null);
  assert.match(await readFile(join(state.rootPath, 'src/list.js'), 'utf8'), /false/);
});

test('生成尚在准备时重放同请求共用原回执，换来源仍报冲突', async t => {
  const reading = Promise.withResolvers(); const release = Promise.withResolvers();
  let pausing = false;
  const state = await fixture(t, { manager: { async beforeAction() {
    if (pausing) { reading.resolve(); await release.promise; }
  } } });
  const { input, analysis } = reviewedRequest(state);
  const alternate = agentResult(state, planResult('另一份检查', '不属于这次提交。'), { parentRunId: analysis.id });
  const { run: earlier } = await state.start();
  await state.manager.wait(state.task.id, earlier.id);
  pausing = true;
  const first = state.manager.start(state.task.id, input);
  await reading.promise;
  const repeated = state.manager.start(state.task.id, input);
  const conflict = assert.rejects(state.manager.start(state.task.id, { ...input, reviewRunId: alternate.id }), { code: 'request_conflict' });
  const crossAction = assert.rejects(state.manager.apply(state.task.id, earlier.id, { requestId: input.requestId }), { code: 'request_conflict' });
  release.resolve();
  const [started, replayed] = await Promise.all([first, repeated, conflict, crossAction]);
  assert.equal(replayed.run.id, started.run.id);
  assert.equal((await state.manager.wait(state.task.id, started.run.id)).run.status, 'succeeded');
  assert.equal(state.calls(), 2);
  assert.match(await readFile(join(state.rootPath, 'src/list.js'), 'utf8'), /false/);
});

test('准备、送模和结果回写期间新增决定，不会接受混用依据的建议', async t => {
  for (const phase of ['准备', '送模', '回写']) await t.test(phase, async child => {
    const entered = Promise.withResolvers(); const release = Promise.withResolvers();
    const pause = async () => { entered.resolve(); await release.promise; };
    let modelCalls = 0;
    const state = await fixture(child, {
      manager: phase === '准备' ? { beforePropose: pause } : {},
      adapter: { async run(execution) {
        if (phase === '送模') await pause();
        await execution.assertInputCurrent();
        modelCalls += 1;
        if (phase === '回写') await pause();
        return { result: patch(execution.files) };
      } },
    });
    const { input } = reviewedRequest(state);
    const starting = state.manager.start(state.task.id, input);
    const outcome = phase === '准备' ? assert.rejects(starting, { code: 'implementation_review_changed' }) : starting;
    try {
      await entered.promise;
      decide(state, '固定输入后的新取舍？', '仍用相同任务范围，但不允许旧方案代替此决定。');
    } finally { release.resolve(); }
    const receipt = await outcome;
    if (phase === '准备') assert.deepEqual(state.manager.list(state.task.id).runs, []);
    else {
      const { run } = await state.manager.wait(state.task.id, receipt.run.id);
      assert.equal(run.status, 'failed');
      assert.equal(run.error.code, 'implementation_review_changed');
      assert.deepEqual(run.files, []);
    }
    assert.equal(modelCalls, phase === '回写' ? 1 : 0);
  });
});

test('实际实现适配器在启动宿主前复核方案，不会向模型发送已变化的依据', async t => {
  const environment = { MARCHINGON_CODEX_MODEL: 'fixture', CODEX_API_KEY: 'fixture', OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' };
  const original = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  let adapter;
  let changeDecision = false;
  const invocations = [];
  const state = await fixture(t, { adapter: { run(input) {
    return adapter.run({ ...input, onEvent: event => {
      input.onEvent(event);
      if (changeDecision && event.type === 'host.profile') decide(state, '宿主准备期间发现什么？', '不要沿用生成前的决定集合。');
    } });
  } } });
  const executable = join(state.directory, 'codex-fixture');
  await writeFile(executable, '#!/bin/sh\nprintf "codex-cli 0.167.1\\n"\n', { mode: 0o700 });
  adapter = createImplementationAdapter({ executable, async execute({ input }) {
    invocations.push(input);
    return { result: { summary: '固定替身未修改文件', files: [], limitations: [] } };
  } });
  const { input, review } = reviewedRequest(state);
  const { run: first } = await state.manager.start(state.task.id, input);
  assert.equal((await state.manager.wait(state.task.id, first.id)).run.status, 'succeeded');
  assert.ok(invocations[0].includes(review.id));
  changeDecision = true;
  const { run: blocked } = await state.manager.start(state.task.id, { ...input, requestId: randomUUID() });
  const { run } = await state.manager.wait(state.task.id, blocked.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.error.code, 'implementation_review_changed');
  assert.equal(invocations.length, 1);
});

test('真实文件只在应用后修改，重放请求不再次调用模型或写入', async t => {
  const s = await fixture(t);
  const first = await s.start();
  const second = await s.start();
  assert.equal(second.run.id, first.run.id);
  const { run } = await s.manager.wait(s.task.id, first.run.id);
  assert.equal(run.status, 'succeeded'); assert.equal(run.files.length, 2);
  assert.equal(s.calls(), 1);
  assert.match(await readFile(join(s.rootPath, 'src/list.js'), 'utf8'), /false/);
  const applied = await s.manager.apply(s.task.id, run.id, { requestId: 'apply-request-01' });
  assert.equal(applied.run.applyStatus, 'applied');
  assert.match(await readFile(join(s.rootPath, 'src/list.js'), 'utf8'), /true/);
  const replay = await s.manager.apply(s.task.id, run.id, { requestId: 'apply-request-01' });
  assert.equal(replay.run.appliedAt, applied.run.appliedAt);
  assert.equal(s.store.engineering.claims.blocking(), null);
  await assert.rejects(s.manager.apply(s.task.id, run.id, { requestId: 'apply-request-02' }), { code: 'implementation_not_applicable' });
  await assert.rejects(s.manager.start(s.task.id, { bundleId: s.bundle.id, targetId: s.target.id, requestId: 'proposal-request-01', instruction: '另一目标' }), { code: 'request_conflict' });
});

test('任务推进的实现摘要保留状态和身份，不读取差异正文', async t => {
  const state = await fixture(t);
  const { run: started } = await state.start();
  const { run } = await state.manager.wait(state.task.id, started.id);
  const request = await implementationHttp(t, state);
  const { runs: [progress] } = await request('implementations?view=progress');
  assert.deepEqual(progress, { id: run.id, targetId: run.targetId, scopeVersion: run.scopeVersion,
    status: 'succeeded', applyStatus: 'pending', createdAt: run.createdAt, finishedAt: run.finishedAt,
    appliedAt: null, fileCount: 2, stale: false });
  const { run: detail } = await request(`implementations/${progress.id}`);
  assert.deepEqual(detail.files, run.files);
});

test('源码漂移与任务范围变化均拒绝应用，不覆盖现场', async t => {
  const s = await fixture(t);
  const { run: pending } = await s.start();
  const { run } = await s.manager.wait(s.task.id, pending.id);
  const changed = 'export const clearOnFailure = "user edit";\n';
  await writeFile(join(s.rootPath, 'src/list.js'), changed);
  await assert.rejects(s.manager.apply(s.task.id, run.id, { requestId: 'apply-source-drift' }), { code: 'source_changed' });
  assert.equal(await readFile(join(s.rootPath, 'src/list.js'), 'utf8'), changed);
  const task = s.store.getTask(s.task.id);
  s.store.patchTask(task.id, { version: task.version, goal: '新的目标' });
  await assert.rejects(s.manager.apply(s.task.id, run.id, { requestId: 'apply-scope-drift' }), { code: 'implementation_stale' });
  assert.equal(s.manager.get(s.task.id, run.id).run.stale, true);
  assert.equal(s.store.engineering.claims.blocking(), null);
});

test('非演练目标和符号链接不会进入生成，越界输出不会变成建议', async t => {
  const s = await fixture(t);
  const unregistered = createImplementationManager({ ...s.config, recordRoot: join(s.directory, 'other-records'), targets: [{ ...s.target, origin: 'registered-existing-checkout' }] });
  t.after(() => unregistered.close());
  assert.deepEqual((await unregistered.targets()).targets, []);
  await assert.rejects(unregistered.start(s.task.id, { bundleId: s.bundle.id, targetId: s.target.id, requestId: 'not-a-copy-01' }), { code: 'implementation_target' });
  const outside = join(s.directory, 'outside.js'); await writeFile(outside, 'private outside');
  await unlink(join(s.rootPath, 'src/list.js')); await symlink(outside, join(s.rootPath, 'src/list.js'));
  await assert.rejects(s.start(), error => ['source_boundary', 'implementation_path'].includes(error.code));
  assert.equal(s.calls(), 0); assert.equal(await readFile(outside, 'utf8'), 'private outside');
  assert.throws(() => validateImplementationResult({
    summary: '越界', limitations: [], files: [{ path: '../outside.js', beforeSha256: hash('private outside'), afterContent: 'changed', rationale: '越界' }],
  }, [{ path: 'src/list.js', sha256: hash('before'), content: 'before' }]), { code: 'invalid_result' });
});

test('第二个文件写入失败会恢复第一个文件，并释放已核清占用', async t => {
  let renames = 0;
  const s = await fixture(t, { manager: { renameFile(from, to) { renames += 1; if (renames === 2) throw new Error('模拟磁盘写入失败'); renameSync(from, to); } } });
  const { run: pending } = await s.start();
  const { run } = await s.manager.wait(s.task.id, pending.id);
  await assert.rejects(s.manager.apply(s.task.id, run.id, { requestId: 'apply-rollback-01' }));
  assert.match(await readFile(join(s.rootPath, 'src/list.js'), 'utf8'), /false/);
  assert.match(await readFile(join(s.rootPath, 'src/request.js'), 'utf8'), /false/);
  assert.equal(s.manager.get(s.task.id, run.id).run.applyStatus, 'failed');
  assert.equal(s.store.engineering.claims.blocking(), null);
});

test('已有工程占用时不能应用；重启遇到未完成应用保留未知并禁止重写', async t => {
  const s = await fixture(t);
  const { run: pending } = await s.start();
  const { run } = await s.manager.wait(s.task.id, pending.id);
  const claim = s.store.engineering.claims.acquire({ taskId: s.task.id, operationId: 'another-operation' });
  await assert.rejects(s.manager.apply(s.task.id, run.id, { requestId: 'apply-conflict-01' }), { code: 'execution_claim_blocked' });
  s.store.engineering.claims.release(claim.id);
  const held = s.store.engineering.claims.acquire({ taskId: s.task.id, operationId: run.id, kind: 'implementation-apply' });
  const recordFile = join(s.directory, 'records', `${run.id}.json`);
  const record = JSON.parse(await readFile(recordFile, 'utf8'));
  Object.assign(record, { applyStatus: 'applying', applyRequestId: 'interrupted-apply', claimId: held.id });
  await writeFile(recordFile, JSON.stringify(record));
  const recovered = createImplementationManager(s.config);
  t.after(() => recovered.close());
  assert.equal(recovered.get(s.task.id, run.id).run.applyStatus, 'unknown');
  assert.equal(s.store.engineering.claims.get(held.id).state, 'unknown');
  await assert.rejects(recovered.apply(s.task.id, run.id, { requestId: 'new-after-crash' }), { code: 'implementation_not_applicable' });
  assert.equal((await recovered.apply(s.task.id, run.id, { requestId: 'interrupted-apply' })).run.applyStatus, 'unknown');
  assert.match(await readFile(join(s.rootPath, 'src/list.js'), 'utf8'), /false/);
});

test('JSONL 宿主只有完整结构化回复才能成功，工具调用直接失败', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'implementation-protocol-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const result = { summary: '真实协议测试', files: [], limitations: ['协议替身，不是模型证据'] };
  const script = events => `for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e));`;
  const successful = await executeImplementationProcess({
    executable: process.execPath, args: ['-e', script([
      { type: 'thread.started', thread_id: 'test-thread' }, { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(result) } },
      { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 10, secret: 'not retained' } },
    ])], cwd: directory, input: '', environment: { PATH: process.env.PATH }, timeoutMs: 3000,
  });
  assert.deepEqual(successful.result, result);
  assert.deepEqual(successful.usage, { input_tokens: 5, output_tokens: 10 });
  await assert.rejects(executeImplementationProcess({
    executable: process.execPath, args: ['-e', script([{ type: 'item.started', item: { type: 'command_execution', command: 'unexpected command' } }])],
    cwd: directory, input: '', environment: { PATH: process.env.PATH }, timeoutMs: 3000,
  }), { code: 'unexpected_tool' });
});

test('同 ID 目标重指向相同内容的另一副本也不能应用旧建议', async t => {
  const s = await fixture(t);
  const { run: pending } = await s.start();
  const { run } = await s.manager.wait(s.task.id, pending.id);
  const otherRoot = join(s.directory, 'other-copy');
  await cp(s.rootPath, otherRoot, { recursive: true });
  s.target.rootPath = otherRoot;
  await assert.rejects(s.manager.apply(s.task.id, run.id, { requestId: 'apply-retarget-01' }), { code: 'implementation_target_changed' });
  assert.match(await readFile(join(otherRoot, 'src/list.js'), 'utf8'), /false/);
  assert.match(await readFile(join(s.rootPath, 'src/list.js'), 'utf8'), /false/);
});

test('目标只读资料范围变化后不能直接应用旧建议，原输入依据仍可回读', async t => {
  const s = await fixture(t, { readFiles: true });
  const { run: pending } = await s.start();
  const { run } = await s.manager.wait(s.task.id, pending.id);
  const original = JSON.stringify(run);
  s.target.implementation.readFiles = [];
  await assert.rejects(s.manager.apply(s.task.id, run.id, { requestId: 'apply-changed-read-scope' }),
    { code: 'implementation_target_changed' });
  assert.equal(JSON.stringify(s.manager.get(s.task.id, run.id).run), original);
  assert.match(await readFile(join(s.rootPath, 'src/list.js'), 'utf8'), /false/);
  assert.equal(s.store.engineering.claims.blocking(), null);
});

test('准备期间关闭服务会等待准备结束，且不再启动模型', async t => {
  let enter; let release;
  const entered = new Promise(done => { enter = done; });
  const gate = new Promise(done => { release = done; });
  const s = await fixture(t, { manager: { beforeAction: async () => { enter(); await gate; } } });
  const starting = s.start();
  const rejected = assert.rejects(starting, { code: 'implementation_closed' });
  await entered;
  assert.equal(s.manager.activity(s.task.id).length, 1);
  const stopping = s.manager.close();
  release();
  await Promise.all([rejected, stopping]);
  assert.equal(s.calls(), 0);
  assert.equal(s.manager.list(s.task.id).runs.length, 0);
  assert.deepEqual(s.manager.activity(s.task.id), []);
});

test('恢复与事件落盘同时失败时，未知文件现场保持全局写入阻塞', async t => {
  let state; let renames = 0;
  const s = await fixture(t, { manager: { renameFile(from, to) {
    renames += 1;
    if (renames === 2) {
      writeFileSync(join(state.rootPath, 'src/list.js'), 'external edit after first replacement');
      rmSync(join(state.directory, 'records'), { recursive: true });
      writeFileSync(join(state.directory, 'records'), 'record directory unavailable');
      throw new Error('模拟文件替换与记录落盘同时失败');
    }
    renameSync(from, to);
  } } });
  state = s;
  const { run: pending } = await s.start();
  const { run } = await s.manager.wait(s.task.id, pending.id);
  await assert.rejects(s.manager.apply(s.task.id, run.id, { requestId: 'apply-unknown-01' }));
  assert.equal(s.manager.get(s.task.id, run.id).run.applyStatus, 'unknown');
  assert.equal(s.store.engineering.claims.blocking().state, 'unknown');
  assert.equal(await readFile(join(s.rootPath, 'src/list.js'), 'utf8'), 'external edit after first replacement');
  assert.throws(() => s.store.engineering.claims.acquire({ taskId: s.task.id, operationId: 'other-write' }), { code: 'execution_claim_blocked' });
});

test('新建议拒绝过时来源，但来源后续变化不抹去已生成建议的输入依据', async t => {
  let fresh = false; let checkedBundle;
  const s = await fixture(t, { manager: { beforePropose: async bundle => {
    checkedBundle = bundle.id;
    if (!fresh) throw new AppError(409, 'bundle_source_changed', '来源文件已变化');
  } } });
  await assert.rejects(s.start('stale-source-start'), { code: 'bundle_source_changed' });
  assert.equal(s.calls(), 0); assert.equal(s.manager.list(s.task.id).runs.length, 0);
  fresh = true;
  const { run: pending } = await s.start('fresh-source-start');
  const { run } = await s.manager.wait(s.task.id, pending.id);
  assert.equal(checkedBundle, s.bundle.id);
  assert.equal(run.status, 'succeeded');
  fresh = false;
  const { run: applied } = await s.manager.apply(s.task.id, run.id, { requestId: 'apply-historical-input' });
  assert.equal(applied.applyStatus, 'applied');
  assert.equal(applied.bundleId, s.bundle.id);
});

test('排队后来源变化会在模型开始前拒绝，不生成来自过时资料的替换稿', async t => {
  let checks = 0;
  const s = await fixture(t, { manager: { beforePropose: async () => {
    checks += 1;
    if (checks > 1) throw new AppError(409, 'bundle_source_changed', '来源在排队期间变化');
  } } });
  const { run: pending } = await s.start();
  const { run } = await s.manager.wait(s.task.id, pending.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.error.code, 'bundle_source_changed');
  assert.equal(s.calls(), 0);
  assert.match(await readFile(join(s.rootPath, 'src/list.js'), 'utf8'), /false/);
});

test('固定只读测试完整进入模型输入并保留指纹，应用不改变测试文件', async t => {
  let captured;
  const s = await fixture(t, { readFiles: true, adapter: { async run(input) {
    captured = input;
    return { result: patch(input.files) };
  } } });
  const original = await readFile(join(s.rootPath, 'src/list.test.js'), 'utf8');
  const { run: pending } = await s.start();
  const { run } = await s.manager.wait(s.task.id, pending.id);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(captured.readFiles, [{ path: 'src/list.test.js', sha256: hash(original), content: original }]);
  assert.ok(!captured.files.some(file => file.path.endsWith('.test.js')));
  const input = buildImplementationPrompt({ ...captured, skill: '仅生成变更建议' });
  const data = JSON.parse(input.slice(input.indexOf('\n\n{') + 2));
  assert.equal(data.readFiles[0].content, original);
  assert.equal(data.readFiles[0].sha256, hash(original));
  assert.ok(run.inputFiles.some(file => file.path === 'src/list.test.js' && file.access === 'read' && file.sha256 === hash(original)));
  assert.equal(run.readOnlyFiles, undefined);
  const stored = JSON.parse(await readFile(join(s.directory, 'records', `${run.id}.json`), 'utf8'));
  assert.equal(stored.readOnlyFiles[0].content, original);
  await s.manager.apply(s.task.id, run.id, { requestId: 'apply-with-readonly-context' });
  assert.equal(await readFile(join(s.rootPath, 'src/list.test.js'), 'utf8'), original);
  assert.match(await readFile(join(s.rootPath, 'src/list.js'), 'utf8'), /true/);
});

test('模型返回只读文件变更时整份建议失败，不能弱化检查', async t => {
  const s = await fixture(t, { readFiles: true, adapter: { async run(input) {
    const result = patch(input.files);
    const readonly = input.readFiles[0];
    result.files.push({ path: readonly.path, beforeSha256: readonly.sha256, afterContent: '// 检查被删除\n', rationale: '错误建议' });
    return { result };
  } } });
  const original = await readFile(join(s.rootPath, 'src/list.test.js'), 'utf8');
  const { run: pending } = await s.start();
  const { run } = await s.manager.wait(s.task.id, pending.id);
  assert.equal(run.status, 'failed');
  assert.equal(run.error.code, 'invalid_result');
  assert.deepEqual(run.files, []);
  await assert.rejects(s.manager.apply(s.task.id, run.id, { requestId: 'cannot-apply-readonly-edit' }), { code: 'implementation_not_applicable' });
  assert.equal(await readFile(join(s.rootPath, 'src/list.test.js'), 'utf8'), original);
});

test('只读资料沿用符号链接与合计大小边界，拒绝API追加读取文件', async t => {
  const s = await fixture(t, { readFiles: true, readOnlyContent: 'a'.repeat(131072) });
  await assert.rejects(s.start('oversized-combined-input'), { code: 'implementation_file' });
  assert.equal(s.calls(), 0);
  await unlink(join(s.rootPath, 'src/list.test.js'));
  const outside = join(s.directory, 'outside-test.js');
  await writeFile(outside, 'outside private source');
  await symlink(outside, join(s.rootPath, 'src/list.test.js'));
  await assert.rejects(s.start('symlink-readonly-input'), error => ['source_boundary', 'implementation_path'].includes(error.code));
  await assert.rejects(s.manager.start(s.task.id, {
    bundleId: s.bundle.id, targetId: s.target.id, requestId: 'extra-readonly-input',
    readFiles: ['../outside-test.js'],
  }), { code: 'invalid_input' });
  assert.equal(s.calls(), 0);
});
