import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build as viteBuild } from 'vite';
import { chromium } from 'playwright';
import { api, ApiError } from '../src/api.ts';
import { openStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { createAcceptanceManager } from '../server/acceptance-manager.mjs';
import { createProjectSetupManager } from '../server/project-setup-manager.mjs';
import { ContractError } from '../contracts/codec.ts';
import {
  acceptanceCommandSchema, acceptanceDataSchema, matchAcceptanceReceipt, matchAcceptanceWrite,
  matchRepairReceipt, repairCommandSchema, matchProjectCheckReceipt, matchProjectCheckWrite,
  projectCheckCommandSchema, projectCheckRequestIdInputSchema, normalizedStartRepairInputSchema,
  normalizedActivateProjectSetupInputSchema, requestIdInputSchema,
} from '../contracts/workbench.ts';

async function acceptanceFixture(t, { distDir, panel = false, setupFactory } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-api-contract-'));
  const store = openStore({ dbPath: join(directory, 'workbench.sqlite'), projectRoot: directory });
  store.engineering.replaceTargets([{ id: 'target', name: '固定现场', actions: [{ id: 'verify', label: '检查' }] }]);
  const task = store.createTask({ projectId: store.project.id, title: '列表恢复', goal: '失败后可恢复',
    acceptance: '失败后清空旧记录', owner: 'Builder', source: '契约行为测试' });
  const manager = createAcceptanceManager({ store });
  const setupManager = setupFactory?.(store);
  const server = createApp({ store, acceptanceManager: manager, distDir: distDir ?? directory,
    projectSetupManager: setupManager,
    ...(panel ? {
      acceptanceRepairManager: {
        async options(taskId) { const view = await manager.view(taskId); return { taskVersion: view.taskVersion,
          checklistId: view.checklist?.id ?? null, revisionId: null, bundleId: null, target: null, evidence: [], reasons: [], activeRepair: null }; },
        list: () => ({ repairs: [] }), assertManualAllowed() {},
      },
      projectCheckManager: { taskView: () => ({ required: false, checks: [], binding: null, runs: [], current: null, blockedReasons: [] }) },
    } : {}),
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const fetchOriginal = globalThis.fetch;
  const origin = `http://127.0.0.1:${server.address().port}`;
  globalThis.fetch = (path, init) => fetchOriginal(new URL(path, origin), init);
  t.after(async () => {
    globalThis.fetch = fetchOriginal; server.closeAllConnections(); await new Promise(done => server.close(done));
    store.close(); await rm(directory, { recursive: true, force: true });
  });
  const command = { kind: 'checklist', input: { version: task.version, requestId: randomUUID(), confirmedBy: 'Builder', items: ['失败后清空旧记录'] } };
  return { store, task, manager, command, origin, setupManager };
}

test('验收 API 实际响应与原请求回执经过同源契约核对', async t => {
  const s = await acceptanceFixture(t);
  const initial = await api.getAcceptance(s.task.id);
  assert.equal(initial.checklist, null); assert.equal(initial.summary.total, 0);
  const confirmed = await api.confirmAcceptance(s.task.id, s.command.input);
  assert.equal(confirmed.receipt.requestId, s.command.input.requestId);
  assert.equal(confirmed.acceptance.items[0].text, '失败后清空旧记录');
  const { bundle } = s.store.createBundle(s.task.id, { version: confirmed.task.version, sourceIds: ['brief'] },
    [{ id: 'brief', title: '目标', content: '失败后清空', sha256: 'known', bytes: 15 }]);
  const revision = s.store.engineering.createRevision(s.task.id, { version: s.store.getTask(s.task.id).version,
    targetId: 'target', bundleId: bundle.id, implementationRef: '固定成果' },
  { targetId: 'target', digest: 'source-digest', files: [] }).revision;
  const current = await api.getAcceptance(s.task.id);
  assert.equal(current.currentRevision.id, revision.id);
  const judgment = { kind: 'judgment', input: { version: current.taskVersion, requestId: randomUUID(),
    checklistId: current.checklist.id, itemId: current.items[0].id, revisionId: revision.id,
    verdict: 'needs_judgment', judgedBy: 'Builder', rationale: '先核对当前成果，再进行业务判断', evidence: [] } };
  const saved = await api.judgeAcceptance(s.task.id, judgment.input);
  assert.equal(saved.acceptance.items[0].status, 'needs_judgment');
  const receipt = matchAcceptanceReceipt(s.task.id, judgment, await api.getAcceptanceReceipt(s.task.id, judgment.input.requestId));
  const recovered = matchAcceptanceWrite(s.task.id, judgment, { ...receipt, acceptance: await api.getAcceptance(s.task.id), reused: true });
  assert.equal(recovered.receipt.recordId, saved.receipt.recordId);
  assert.equal(recovered.acceptance.judgments.find(row => row.id === saved.receipt.recordId).revisionId, revision.id);
  assert.equal(matchAcceptanceReceipt(s.task.id, judgment,
    await api.getAcceptanceReceipt(s.task.id, randomUUID())).receipt, null);
});

test('非法响应、伪回执与错误身份不能成为 API 成功结果', async t => {
  const s = await acceptanceFixture(t);
  const saved = await api.confirmAcceptance(s.task.id, s.command.input);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  for (const value of [
    '<!doctype html>',
    JSON.stringify({ receipt: saved.receipt }),
    JSON.stringify({ ...saved, task: { ...saved.task, id: 'other-task' } }),
    JSON.stringify({ ...saved, receipt: { ...saved.receipt, requestId: randomUUID() } }),
    JSON.stringify({ ...saved, receipt: { ...saved.receipt, kind: 'judgment' } }),
    JSON.stringify({ ...saved, receipt: { ...saved.receipt, recordId: 'invented-record' } }),
    JSON.stringify({ ...saved, acceptance: { ...saved.acceptance, items: [{ ...saved.acceptance.items[0], status: 'approved' }] } }),
    JSON.stringify({ ...saved, acceptance: { ...saved.acceptance, summary: { total: 1 } } }),
  ]) {
    globalThis.fetch = async () => new Response(value, { status: 200, headers: { 'Content-Type': 'application/json' } });
    assert.throws(() => acceptanceCommandSchema.parse({ ...s.command, input: { ...s.command.input, version: -1 } }), ContractError);
    await assert.rejects(async () => api.confirmAcceptance(s.task.id, s.command.input), error => error instanceof ApiError && error.code === 'INVALID_RESPONSE');
  }
  assert.throws(() => matchAcceptanceWrite(s.task.id, s.command, {
    ...saved, acceptance: { ...saved.acceptance, checklists: [{ ...saved.acceptance.checklist, items: [{ id: 'different', text: '伪造条件' }] }] },
  }), ContractError);
  assert.throws(() => matchAcceptanceReceipt(s.task.id, s.command, { task: saved.task,
    receipt: { ...saved.receipt, kind: 'judgment' } }), ContractError);
  assert.throws(() => acceptanceDataSchema.parse({ ...saved.acceptance, evidence: [{ id: 'partial-evidence' }] }), ContractError);
});

const build = { taskId: 'task-1', targetId: 'target-1', revisionId: 'revision-1', buildOperationId: 'build-1', sourceDigest: 'source', artifactDigest: 'artifact' };
const run = { id: 'run-1', taskId: 'task-1', requestId: 'run-request', version: 1, status: 'running', outcome: 'unknown',
  binding: null, scopeVersion: 1, build, checks: [], reportIds: [], reportDigests: {}, reason: null, createdAt: '2026-11-18', finishedAt: null };

test('项目检查回执同时绑定请求、命令、任务与原对象，空回执保留原请求', () => {
  const command = { kind: 'run', taskId: 'task-1', input: { requestId: 'run-request', revisionId: 'revision-1' } };
  const receipt = { requestId: 'run-request', action: 'run', subjectId: 'run-1', result: run };
  assert.equal(matchProjectCheckReceipt(command, { receipt }).subjectId, 'run-1');
  assert.equal(matchProjectCheckReceipt(command, { receipt: null }), null);
  for (const invalid of [
    { ...receipt, requestId: 'wrong-request' }, { ...receipt, action: 'stop-run' }, { ...receipt, subjectId: 'wrong-run' },
    { ...receipt, result: { ...run, taskId: 'wrong-task' } }, { ...receipt, result: { ...run, status: 'approved' } },
    { ...receipt, result: { id: 'run-1' } }, { ...receipt, result: { ...run, build: { ...build, revisionId: 'old-revision' } } },
  ]) assert.throws(() => matchProjectCheckReceipt(command, { receipt: invalid }), ContractError);
  const stop = { kind: 'stop-run', taskId: 'task-1', runId: 'run-1', input: { requestId: 'stop-request' } };
  assert.equal(matchProjectCheckWrite(stop, { run, reused: false }).run.id, 'run-1');
  assert.throws(() => matchProjectCheckWrite({ ...stop, runId: 'other-run' }, { run, reused: false }), ContractError);
});

test('返修回执拒绝错误任务、伪运行和被替换的授权', async t => {
  const s = await acceptanceFixture(t);
  const accepted = await api.confirmAcceptance(s.task.id, s.command.input);
  const start = { kind: 'start', input: { version: accepted.task.version, requestId: randomUUID(), checklistId: accepted.acceptance.checklist.id,
    itemId: accepted.acceptance.items[0].id, revisionId: 'revision-1', evidence: { kind: 'engineering', id: 'failure-1' }, authorizedBy: 'Builder', maxRounds: 2 } };
  const evidence = { ...start.input.evidence, title: '固定回归', summary: '失败后仍有旧结果', result: 'fail', origin: 'recorded',
    revisionId: 'revision-1', scopeVersion: 1, available: true, reason: null };
  const auth = { authorizedBy: 'Builder', authorizedAt: '2026-11-18', maxRounds: 2, instruction: '',
    checklistId: start.input.checklistId, itemId: start.input.itemId, itemText: '失败后清空旧记录', seedRevisionId: 'revision-1', seedSourceDigest: 'source',
    scopeVersion: 1, targetId: 'target', bundleId: 'bundle-1', bundleDigest: 'bundle', targetFingerprint: 'target', projectBindingDigest: 'binding',
    files: ['src/list.ts'], readFiles: [], scenarios: [], failure: { ...start.input.evidence, record: { errorCode: 'command_failed' }, evidence } };
  const repair = s.store.acceptanceRepairs.create(s.task.id, start.input, auth, 'source', 'evidence').record;
  const response = s.store.acceptanceRepairs.receipt(s.task.id, start.input.requestId);
  const restored = repairCommandSchema.parse(JSON.parse(JSON.stringify(start)));
  assert.equal(matchRepairReceipt(s.task.id, restored, response).id, repair.id);
  assert.equal(restored.input.requestId, start.input.requestId);
  assert.equal(matchRepairReceipt(s.task.id, restored, { receipt: null, repair: null }), null);
  for (const invalid of [
    { ...response, repair: { ...repair, taskId: 'other-task' } },
    { ...response, receipt: { ...response.receipt, requestId: randomUUID() } },
    { ...response, receipt: { ...response.receipt, repairId: 'different-run' } },
    { ...response, repair: { ...repair, authorization: { ...auth, maxRounds: 3 } } },
    { ...response, repair: { ...repair, state: { kind: 'finished', outcome: 'approved' } } },
    { ...response, repair: { id: repair.id } }, { receipt: response.receipt, repair: null },
  ]) assert.throws(() => matchRepairReceipt(s.task.id, restored, invalid), ContractError);
});

test('共享请求契约保留已有标识格式与可选输入', () => {
  assert.equal(projectCheckRequestIdInputSchema.parse({ requestId: 'check:v1.alpha-1' }).requestId, 'check:v1.alpha-1');
  assert.throws(() => requestIdInputSchema.parse({ requestId: 'check:v1.alpha-1' }), ContractError);
  const activation = normalizedActivateProjectSetupInputSchema.parse({ requestId: ' a ', expectedConfigDigest: 'digest', maintainer: { name: ' Builder ' } });
  assert.equal(activation.requestId, 'a'); assert.equal(activation.maintainer.note, ''); assert.equal(activation.checkAdoption, null);
  const start = { version: 1, requestId: 'repair-start', checklistId: 'checklist', itemId: 'item', revisionId: 'revision',
    evidence: { kind: 'engineering', id: 'failure' }, authorizedBy: 'Builder', maxRounds: 2 };
  assert.equal(normalizedStartRepairInputSchema.parse(start).instruction, '');
  const command = { kind: 'activate', setupId: 'setup', input: { requestId: 'activate-original', expectedConfigDigest: 'digest', maintainer: { name: 'Builder' } } };
  assert.deepEqual(projectCheckCommandSchema.parse(JSON.parse(JSON.stringify(command))), command);
  assert.throws(() => repairCommandSchema.parse({ kind: 'start', input: { ...start, version: 1.5 } }), ContractError);
  assert.throws(() => projectCheckCommandSchema.parse({ kind: 'run', taskId: 'task', input: { requestId: 'run-request' } }), ContractError);
});

test('项目启用原请求在停用或换版后仍按持久修订恢复', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-contract-setup-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'README.md'), '固定项目接入现场');
  const git = args => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q', '-b', 'contract-setup']); git(['config', 'user.name', '契约测试']); git(['config', 'user.email', 'contract@example.invalid']);
  git(['add', '.']); git(['commit', '-qm', '固定项目基线']);
  const descriptor = { id: 'setup', name: '项目接入', rootPath: directory, repository: 'https://example.invalid/repo',
    registryVersion: 'test', fingerprint: 'test', context: { targetId: 'target', includePaths: ['README.md'] },
    engineering: { targetId: 'target', expectedBranch: 'contract-setup', baseHead: git(['rev-parse', 'HEAD']), actions: [] },
    release: { local: null, shipyard: [] }, observation: { kubernetes: [] }, provenance: [] };
  let model = 'model-1';
  const s = await acceptanceFixture(t, { setupFactory: store => createProjectSetupManager({ store, methods: [],
    registry: { list: () => [descriptor], describe: () => descriptor, tools: () => [] },
    adapter: { async profile() { return { available: true, host: { id: 'host', version: '1' }, model,
      roles: ['analyst', 'reviewer'].map(id => ({ id, skillVersion: '1' })), fingerprint: model }; } },
  }) });
  const checked = await s.setupManager.get('setup');
  assert.equal(checked.setup.check.ready, true);
  const input = { requestId: 'activate-original', expectedConfigDigest: checked.setup.check.configDigest, maintainer: { name: 'Builder' } };
  const first = await api.activateProjectSetup('setup', input);
  await api.disableProjectSetup('setup', { requestId: 'disable-next', expectedRevisionId: first.setup.revision.id, reason: '维护期间停用' });
  const afterDisable = await api.activateProjectSetup('setup', input);
  assert.equal(afterDisable.reused, true); assert.equal(afterDisable.setup.status, 'disabled');
  assert.equal(afterDisable.revision.id, first.revision.id);
  model = 'model-2';
  const next = await s.setupManager.get('setup');
  const changed = await api.activateProjectSetup('setup', { ...input, requestId: 'activate-next', expectedConfigDigest: next.setup.check.configDigest });
  assert.notEqual(changed.revision.id, first.revision.id);
  const afterChange = await api.activateProjectSetup('setup', input);
  assert.equal(afterChange.reused, true); assert.equal(afterChange.setup.revision.id, changed.revision.id);
  assert.equal(afterChange.revision.id, first.revision.id);
  assert.equal(afterChange.revision.configDigest, input.expectedConfigDigest);
});

test('真实验收界面保留可纠正草稿，截断响应后刷新并回读同一次请求', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'marchingon-contract-panel-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workbench = fileURLToPath(new URL('..', import.meta.url));
  const distDir = join(directory, 'dist');
  const entry = join(directory, 'panel.ts');
  await writeFile(join(directory, 'index.html'), '<!doctype html><meta charset="utf-8"><title>验收契约恢复</title><div id="root"></div><script type="module" src="./panel.ts"></script>');
  await writeFile(entry, `import React from ${JSON.stringify(join(workbench, 'node_modules/react/index.js'))};
import { createRoot } from ${JSON.stringify(join(workbench, 'node_modules/react-dom/client.js'))};
import { AcceptancePanel } from ${JSON.stringify(join(workbench, 'src/components/AcceptancePanel.tsx'))};
import { api } from ${JSON.stringify(join(workbench, 'src/api.ts'))};
function Panel() {
  const [task, setTask] = React.useState(null);
  React.useEffect(() => { api.listTasks().then(tasks => setTask(tasks[0])); }, []);
  return task ? React.createElement(AcceptancePanel, { task, onTaskUpdated: setTask }) : '正在读取任务';
}
createRoot(document.getElementById('root')).render(React.createElement(Panel));`);
  await viteBuild({ root: directory, configFile: false, logLevel: 'error', esbuild: { jsx: 'automatic' },
    resolve: { alias: { react: join(workbench, 'node_modules/react'), 'react-dom': join(workbench, 'node_modules/react-dom') } },
    build: { outDir: distDir, emptyOutDir: true } });
  const s = await acceptanceFixture(t, { distDir, panel: true });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  let posts = 0; let requestId;
  await page.route('**/acceptance/checklists', async route => {
    posts += 1; requestId = route.request().postDataJSON().requestId;
    const response = await route.fetch();
    await route.fulfill({ response, body: '{"task":' });
  });
  await page.goto(s.origin);
  assert.equal(await page.title(), '验收契约恢复');
  await page.getByRole('button', { name: '从任务验收文字整理', exact: true }).click();
  await page.getByLabel('清单确认人').fill('Builder');
  await page.getByRole('textbox', { name: /^条目 1/ }).fill('第一条\n第二条');
  await page.getByRole('button', { name: '确认这份验收清单', exact: true }).click();
  await page.getByText('不符合任一有效结构', { exact: false }).waitFor();
  assert.equal(posts, 0);
  const key = `marchingon:acceptance:v1:${s.task.id}`;
  const invalidDraft = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  assert.equal(invalidDraft.pending, null);
  assert.equal(invalidDraft.checklist.items[0].text, '第一条\n第二条');
  await page.getByRole('textbox', { name: /^条目 1/ }).fill('失败后清空旧记录');
  await page.getByRole('button', { name: '确认这份验收清单', exact: true }).click();
  await page.getByText('这次保存的回执尚未确认', { exact: false }).waitFor();
  assert.equal(posts, 1);
  assert.equal(s.store.acceptance.receipt(s.task.id, requestId).requestId, requestId);
  const pending = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).pending, key);
  assert.equal(pending.input.requestId, requestId);
  await page.screenshot({ path: '/tmp/marchingon-api-contract-pending.png', fullPage: true });
  await page.reload();
  await page.getByRole('button', { name: '核对同一次保存请求', exact: true }).waitFor();
  assert.equal(await page.evaluate(key => JSON.parse(localStorage.getItem(key)).pending.input.requestId, key), requestId);
  await page.getByRole('button', { name: '核对同一次保存请求', exact: true }).click();
  await page.getByText('已核对回执，本次验收记录已保存。', { exact: true }).waitFor();
  const recovered = await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  assert.equal(recovered.pending, null); assert.equal(recovered.checklist, null); assert.equal(posts, 1);
  assert.equal(s.store.acceptance.records(s.task.id).checklists.length, 1);
  assert.equal(await page.locator('vite-error-overlay').count(), 0); assert.deepEqual(errors, []);
  await page.screenshot({ path: '/tmp/marchingon-api-contract-recovered.png', fullPage: true });
});
