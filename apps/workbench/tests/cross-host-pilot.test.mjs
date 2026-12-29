import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';
import { openStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { createContextSources } from '../server/context-sources.mjs';
import { createRunManager } from '../server/run-manager.mjs';
import { createEvaluationManager } from '../server/evaluation-manager.mjs';
import { loadRole } from '../server/codex-adapter.mjs';

const analysis = { summary: '只需核对正常返回。', findings: [], nextSteps: ['打开正常列表。'], limitations: [] };
const finding = { severity: 'warning', detail: '原分析漏掉了失败后保留筛选条件的验收要求。', sourceIds: ['task', 'analysis'] };
const review = { summary: '方案漏掉一个验收场景。', findings: [finding], nextSteps: ['增加错误后重试的同条件检查。'], limitations: ['尚未运行代码。'] };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function fixture(t, { enabled = true, distDir } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-cross-host-'));
  const file = join(directory, 'brief.md');
  await writeFile(file, '列表失败后保留筛选条件。');
  const store = openStore({ dbPath: ':memory:', projectRoot: directory });
  const contextSources = createContextSources({ projectRoot: directory,
    catalog: [{ id: 'brief', root: directory, path: 'brief.md', title: '已登记资料', origin: 'project' }] });
  const calls = [];
  const analystRole = await loadRole('analyst');
  const reviewerRole = await loadRole('reviewer');
  const codexVersion = '0.167.1';
  const claudeVersion = '2.1.327';
  const state = { store, calls, file, available: true, fingerprint: 'pilot-runtime-1', override: null, entered: null, hold: null };
  const adapter = {
    capabilities: async () => ({ host: { id: 'codex', version: codexVersion, executionEnabled: true }, roles: [analystRole, reviewerRole] }),
    async run(input) {
      calls.push({ host: 'codex', input });
      return { result: analysis, hostVersion: codexVersion, skillVersion: input.expectedSkillVersion };
    },
  };
  const reviewAdapter = enabled ? {
    capabilities: async () => ({ host: { id: 'claude-code', installed: true, version: claudeVersion, executionEnabled: state.available }, roles: [reviewerRole] }),
    profile: async () => ({ host: { id: 'claude-code', version: claudeVersion }, hostProfile: 'claude-review-v1',
      available: state.available, model: 'fixed-claude-model', fingerprint: state.fingerprint, adapterFingerprint: 'fixed-adapter',
      message: state.available ? '已配置' : '缺少 Claude Code API 凭据。', roles: [reviewerRole] }),
    async run(input) {
      const fingerprint = state.fingerprint;
      calls.push({ host: 'claude-code', input });
      state.entered?.resolve();
      if (state.hold) await state.hold.promise;
      return { result: review, hostVersion: claudeVersion, skillVersion: input.expectedSkillVersion,
        runtimeFingerprint: state.override ?? fingerprint };
    },
  } : null;
  const manager = createRunManager({ store, adapter, reviewAdapter, beforeRun: (_run, bundle) => contextSources.assertFresh(bundle) });
  const evaluation = createEvaluationManager({ store, adapter, reviewAdapter });
  const server = createApp({ store, contextSources, distDir: distDir ?? directory, runManager: manager, evaluationManager: evaluation });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const task = store.createTask({ projectId: store.project.id, title: '列表恢复', goal: '请求失败后可重试', acceptance: '保留原筛选条件' });
  const route = `/api/tasks/${task.id}`;
  async function request(path, payload, method = payload ? 'POST' : 'GET') {
    const response = await fetch(origin + path, { method, headers: payload && { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
      body: payload && JSON.stringify(payload) });
    return { status: response.status, data: await response.json() };
  }
  const current = () => store.getTask(task.id);
  async function bundle() {
    const response = await request(`${route}/bundles`, { version: current().version, sourceIds: ['brief'] });
    assert.equal(response.status, 201);
    return response.data.bundle;
  }
  async function start(b, extra = {}) {
    const response = await request(`${route}/runs`, { version: current().version, bundleId: b.id,
      role: 'analyst', requestId: randomUUID(), ...extra });
    assert.equal(response.status, 202, JSON.stringify(response.data));
    return manager.wait(response.data.run.id);
  }
  t.after(async () => {
    state.hold?.resolve();
    await Promise.all([manager.close(), evaluation.close()]);
    server.closeAllConnections(); await new Promise(done => server.close(done));
    store.close(); await rm(directory, { recursive: true, force: true });
  });
  return Object.assign(state, { task, request, route, current, bundle, start, evaluation, manager, origin });
}

const pilot = parentRunId => ({ role: 'reviewer', hostId: 'claude-code', parentRunId });

test('Codex 与 Claude Code 交接同一冻结包和指定分析，不改变任务验收', async t => {
  const s = await fixture(t);
  const b = await s.bundle();
  const a = await s.start(b);
  const opts = { version: s.current().version, bundleId: b.id, requestId: randomUUID(), ...pilot(a.id) };
  const pending = await s.request(`${s.route}/runs`, opts);
  assert.equal(pending.status, 202);
  const r = await s.manager.wait(pending.data.run.id);
  assert.equal(r.status, 'succeeded');
  assert.equal(a.hostId, 'codex');
  assert.equal(r.hostId, 'claude-code');
  assert.equal(r.runtimeFingerprint, 'pilot-runtime-1');
  assert.equal(r.parentRunId, a.id);
  assert.equal(r.bundleDigest, a.bundleDigest);
  assert.deepEqual(s.calls.map(call => call.host), ['codex', 'claude-code']);
  assert.deepEqual(s.calls[1].input.bundle, s.calls[0].input.bundle);
  assert.deepEqual(s.calls[1].input.parentResult, a.result);
  assert.deepEqual(r.result.findings, [finding]);
  assert.equal(s.current().acceptance, '保留原筛选条件');
  assert.deepEqual(s.current().evidence, []);
  assert.equal((await s.request(`${s.route}/runs`, opts)).data.run.id, r.id);
  assert.equal((await s.request(`${s.route}/runs`, { ...opts, hostId: undefined })).data.error.code, 'request_id_conflict');
  assert.equal(s.calls.length, 2);
  const exported = await s.request(`${s.route}/export`);
  assert.equal(exported.data.runs.find(run => run.id === r.id).hostId, 'claude-code');
});

test('不同包和过期范围不能启动检查，历史结果不能替新版过关', async t => {
  const s = await fixture(t);
  const b = await s.bundle();
  const a = await s.start(b);
  const r = await s.start(b, pilot(a.id));
  const other = await s.bundle();
  const send = (bundle, options = {}) => s.request(`${s.route}/runs`, { version: s.current().version, bundleId: bundle.id,
    requestId: randomUUID(), ...pilot(a.id), ...options });
  assert.equal((await send(other)).status, 400);
  s.store.patchTask(s.task.id, { version: s.current().version, acceptance: '失败后保留筛选与分页' });
  assert.equal((await send(b)).data.error.code, 'bundle_stale');
  const current = await s.bundle();
  assert.equal((await send(current)).status, 400);
  assert.equal((await s.request(`${s.route}/runs/${r.id}`)).data.run.stale, true);
  assert.equal(s.calls.length, 2);
});

test('检查写回时原范围、资料或宿主指纹变化均不得保存成功', async t => {
  for (const change of ['scope', 'source', 'host']) {
    await t.test(change, async st => {
      const s = await fixture(st);
      const b = await s.bundle(); const a = await s.start(b);
      s.entered = deferred(); s.hold = deferred();
      const result = s.start(b, pilot(a.id));
      try {
        await s.entered.promise;
        if (change === 'scope') s.store.patchTask(s.task.id, { version: s.current().version, goal: '切换目标' });
        if (change === 'source') await writeFile(s.file, '来源已变化');
        if (change === 'host') s.override = 'not-the-registered-runtime';
      } finally { s.hold.resolve(); }
      const done = await result;
      assert.equal(done.status, 'failed');
      assert.equal(done.result, null);
      assert.equal(s.calls.length, 2);
    });
  }
});

test('试点关闭或缺少凭据时拒绝明确试点请求，不回退 Codex', async t => {
  for (const enabled of [true, false]) {
    await t.test(enabled ? '缺凭据' : '关闭', async st => {
      const s = await fixture(st, { enabled });
      s.available = false;
      const caps = (await s.request(`/api/capabilities?taskId=${s.task.id}`)).data;
      assert.equal(Boolean(caps.reviewHost), enabled);
      if (enabled) assert.equal(caps.reviewHost.executionEnabled, false);
      const b = await s.bundle(); const a = await s.start(b);
      const send = extra => s.request(`${s.route}/runs`, { version: s.current().version, bundleId: b.id, requestId: randomUUID(), ...extra });
      assert.equal((await send(pilot(a.id))).data.error.code, enabled ? 'pilot_unavailable' : 'pilot_disabled');
      assert.equal((await send({ role: 'analyst', hostId: 'claude-code' })).status, 400);
      assert.equal(s.calls.length, 1);
      const baseline = await s.start(b, { role: 'reviewer', parentRunId: a.id });
      assert.equal(baseline.hostId, 'codex');
    });
  }
});

test('Claude Code 评测沿用相同套件但绑定不同宿主，旧评测不能启用试点能力', async t => {
  const s = await fixture(t);
  const capture = async capabilityId => (await s.evaluation.capture({ capabilityId, maintainer: '试点工程测试' })).capabilityVersion;
  const base = await capture('plan-review');
  const candidate = await capture('plan-review-claude');
  assert.equal(candidate.suiteDigest, base.suiteDigest);
  assert.equal(candidate.profile.skillVersion, base.profile.skillVersion);
  assert.equal(candidate.profile.hostId, 'claude-code');
  assert.equal(candidate.profile.hostVersion, '2.1.327');
  assert.notEqual(candidate.profile.profileDigest, base.profile.profileDigest);
  const started = await s.evaluation.start(candidate.id, { requestId: randomUUID() });
  const done = await s.evaluation.wait(started.evaluation.id);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.verdict, 'unknown');
  assert.equal(s.calls.length, 2);
  for (const [index, call] of s.calls.entries()) {
    assert.equal(call.host, 'claude-code');
    assert.equal(call.input.expectedRuntimeProfile.fingerprint, 'pilot-runtime-1');
    assert.deepEqual(call.input.parentResult, candidate.suite.cases[index].parentResult);
  }
  await assert.rejects(s.evaluation.enable(candidate.id, { version: candidate.version }), { code: 'pilot_evaluation_only' });
  s.fingerprint = 'pilot-runtime-2';
  await assert.rejects(s.evaluation.start(candidate.id, { requestId: randomUUID() }), { code: 'capability_changed' });
  assert.notEqual((await capture('plan-review-claude')).id, candidate.id);
  const disabled = createEvaluationManager({ store: s.store });
  try {
    assert.equal((await disabled.getVersion(candidate.id)).evaluations[0].id, done.id);
    await assert.rejects(disabled.start(candidate.id, { requestId: randomUUID() }), { code: 'pilot_disabled' });
  } finally { await disabled.close(); }
});

test('模板任务不受试点宿主覆盖，仍按既有 Codex 路径运行', async t => {
  const s = await fixture(t);
  const b = await s.bundle();
  const a = await s.start(b);
  const template = s.store.reuse.createTemplate({ key: 'pilot-regression', name: '原模板', capabilityVersionIds: [] }, 'template-fixture', 'fixture-template').template;
  s.store.reuse.atomic(() => s.store.reuse.addInstance(template, { builderName: 'Builder', builderRole: 'engineering', requestId: 'fixture-instance' }, s.current(), b, 'fixture-instance-fingerprint'));
  assert.equal((await s.request(`/api/capabilities?taskId=${s.task.id}`)).data.reviewHost, undefined);
  const response = await s.request(`${s.route}/runs`, { version: s.current().version, bundleId: b.id, requestId: randomUUID(), ...pilot(a.id) });
  assert.equal(response.status, 409);
  assert.equal(response.data.error.code, 'pilot_task_pinned');
  assert.equal((await s.start(b, { role: 'reviewer', parentRunId: a.id })).hostId, 'codex');
  assert.deepEqual(s.calls.map(call => call.host), ['codex', 'codex']);
});

test('Chromium：从同一个任务显式选用 Claude Code，核对失败和运行依据', async t => {
  const workbench = fileURLToPath(new URL('..', import.meta.url));
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'marchingon-pilot-panel-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const distDir = join(directory, 'dist');
  await writeFile(join(directory, 'index.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="./panel.tsx"></script>');
  await writeFile(join(directory, 'panel.tsx'), `import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { AgentRuns } from ${JSON.stringify(join(workbench, 'src/components/AgentRuns.tsx'))};
    import { api } from ${JSON.stringify(join(workbench, 'src/api.ts'))};
    function Panel() {
      const [task, setTask] = React.useState(null);
      React.useEffect(() => { api.listTasks().then(tasks => setTask(tasks[0])); }, []);
      return task ? <AgentRuns task={task} onTaskUpdated={setTask} /> : '正在读取任务';
    }
    createRoot(document.getElementById('root')).render(<Panel />);`);
  await build({ root: directory, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
    resolve: { alias: { react: join(workbench, 'node_modules/react'), 'react-dom': join(workbench, 'node_modules/react-dom') } },
    build: { outDir: distDir, emptyOutDir: true } });
  const s = await fixture(t, { distDir });
  s.available = false;
  await s.bundle();
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(s.origin);
  await page.getByRole('button', { name: '启动任务分析' }).click();
  await page.getByText(analysis.summary, { exact: true }).waitFor();
  await page.getByLabel('Agent 职责').selectOption('reviewer');
  await page.getByRole('checkbox', { name: '使用 Claude Code 试点' }).check();
  await page.getByText('Claude Code · 独立方案检查', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '启动独立检查' }).isDisabled(), true);
  assert.equal(s.calls.length, 1);
  s.available = true;
  await page.getByRole('button', { name: '刷新记录' }).click();
  await page.getByRole('button', { name: '启动独立检查' }).click();
  await page.getByText(finding.detail, { exact: true }).waitFor();
  const record = page.locator('.run-record').filter({ hasText: finding.detail });
  await record.getByText('运行依据与事件').click();
  await record.getByText('Claude Code · 2.1.327', { exact: true }).waitFor();
  await record.getByText(s.store.listRuns(s.task.id).find(run => run.role === 'analyst').id, { exact: true }).waitFor();
  assert.deepEqual(s.calls.map(call => call.host), ['codex', 'claude-code']);
  assert.deepEqual(errors, []);
});
