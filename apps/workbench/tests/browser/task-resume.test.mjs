import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { chromium } from 'playwright';
import { build } from 'vite';
import { createApp } from '../../server/app.mjs';
import { createContextAssemblyManager } from '../../server/context-assembly-manager.mjs';
import { createContextSources } from '../../server/context-sources.mjs';
import { createContextRetrieval } from '../../server/project-context.mjs';
import { createEngineeringManager } from '../../server/engineering-manager.mjs';
import { createImplementationManager } from '../../server/implementation-manager.mjs';
import { openStore } from '../../server/store.mjs';

const source = 'export const preserveFilter = false;\n';
const primary = page => page.locator('.workflow-primary-action');
const selectedRecord = page => page.getByRole('complementary', { name: '代码实现记录' }).locator('[aria-pressed="true"]');
const resumeAction = (page, name) => page.getByRole('button', { name, exact: true });

async function fixture(context, { beforeResult, contextOnly = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-task-resume-'));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const distDir = join(directory, 'dist');
  await build({ root, configFile: join(root, 'vite.config.ts'), logLevel: 'error', build: { outDir: distDir } });
  const rootPath = join(directory, 'code');
  const sourcePath = join(rootPath, 'list.js');
  await mkdir(rootPath);
  await writeFile(sourcePath, source);
  if (contextOnly) await writeFile(join(rootPath, 'AGENTS.md'), '列表失败后重试保留筛选条件。\n');
  await writeFile(join(rootPath, '.gitignore'), 'dist/\n');
  const git = (...args) => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git('init', '-qb', 'fixture');
  git('add', '.');
  git('-c', 'user.name=演练', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', '隔离基线');
  const target = {
    id: 'resume-fixture', name: '任务接续演练现场', rootPath, expectedBranch: 'fixture',
    baseHead: git('rev-parse', 'HEAD'), origin: 'registered-rehearsal-copy', includePaths: ['list.js'],
    implementation: { enabled: true, rehearsalOnly: true, files: ['list.js'] },
    artifactPath: 'dist', actions: [{ id: 'build', label: '归档构建' }],
    commands: { build: [{ executable: process.execPath, cwd: '.', args: ['-e',
      "const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.html','<!doctype html><title>固定成果</title>')"] }] },
  };
  const store = openStore({ projectRoot: directory, dbPath: join(directory, 'workbench.sqlite') });
  const task = store.createTask({ projectId: store.project.id, title: '保留任务的筛选项', goal: '失败后可重试', acceptance: '仍使用原筛选条件' });
  const version = () => store.getTask(task.id).version;
  const bundle = contextOnly ? null : store.createBundle(task.id, { version: version(), sourceIds: ['brief'] },
    [{ id: 'brief', title: '固定资料', content: '重试保留筛选', sha256: 'fixture' }]).bundle;
  const engineering = createEngineeringManager({ store, targets: [target], artifactRoot: join(directory, 'artifacts') });
  const managerConfig = { store, targets: [target], recordRoot: join(directory, 'implementations'),
    adapter: { async run({ files }) {
      await beforeResult?.();
      return { result: { summary: '保留原筛选。', limitations: [], files: files.map(file => ({
        path: file.path, beforeSha256: file.sha256, afterContent: `${file.content.replace('false', 'true')}\n`, rationale: '按验收条件保留筛选。',
      })) } };
    } },
  };
  const manager = createImplementationManager(managerConfig);
  const reports = [];
  const contextSources = contextOnly ? createContextSources({ projectRoot: directory, catalog: [] }) : undefined;
  const contextAssemblyManager = contextOnly ? createContextAssemblyManager({ store, contextSources, retrieval:
    createContextRetrieval({ targets: [{ ...target, includePaths: [...target.includePaths, 'AGENTS.md'] }] }),
  }) : null;
  const server = createApp({ store, distDir, engineeringManager: engineering, implementationManager: manager,
    contextSources, contextAssemblyManager, browserVerificationManager: { list: () => ({ reports }), taskReports: () => reports } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await manager.close();
    await engineering.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const browserContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function connectProgress() {
    const client = new Client({ name: 'browser-parity', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } });
    context.after(() => client.close());
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [join(root, 'scripts/harness-mcp.mjs'), '--port', String(server.address().port)] }), { timeout: 10000 });
    return async () => {
      const result = await client.callTool({ name: 'get_task_progress', arguments: { taskId: task.id } });
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.structuredContent;
    };
  }
  const pageErrors = [];
  const open = async () => {
    const page = await browserContext.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => pageErrors.push(error.message));
    assert.equal((await page.goto(`${origin}/#task=${task.id}`))?.status(), 200);
    assert.match(await page.title(), /MarchingOn/);
    return page;
  };
  const start = async () => (await manager.start(task.id, { bundleId: bundle.id, targetId: target.id, requestId: randomUUID() })).run;
  const wait = async run => (await manager.wait(task.id, run.id)).run;
  const updateTask = fields => store.patchTask(task.id, { ...fields, version: version() });
  const recoverInterruptedApplication = async (runId, requestId) => {
    await manager.close();
    const recordPath = join(managerConfig.recordRoot, `${runId}.json`);
    const recorded = JSON.parse(await readFile(recordPath, 'utf8'));
    await writeFile(recordPath, JSON.stringify({ ...recorded, applyStatus: 'applying', applyRequestId: requestId }));
    Object.assign(manager, createImplementationManager(managerConfig));
  };
  const snapshot = async () => {
    const { revision } = await engineering.revision(task.id, { version: version(), targetId: target.id,
      bundleId: bundle.id, implementationRef: '隔离成果' });
    const { operation } = await engineering.start(task.id, { version: version(), targetId: target.id,
      revisionId: revision.id, actionId: 'build', requestId: randomUUID() });
    const result = await engineering.wait(operation.id);
    assert.equal(result.status, 'succeeded', result.error);
    return { revision, build: result };
  };
  return { browserContext, open, start, wait, updateTask, recoverInterruptedApplication, snapshot, rootPath, sourcePath, reports, pageErrors,
    connectProgress };
}

async function assertFirstScreen(page, locator, screenshot) {
  await locator.waitFor();
  assert.equal(await locator.evaluate(control => {
    const bounds = control.getBoundingClientRect();
    return bounds.top >= 0 && bounds.bottom <= innerHeight
      && control.closest('.detail-wrap')?.scrollTop === 0 && scrollY === 0;
  }), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (process.env.MARCHINGON_UI_EVIDENCE_DIR) {
    await page.screenshot({ path: join(process.env.MARCHINGON_UI_EVIDENCE_DIR, screenshot) });
  }
}

async function openImplementation(page) {
  await page.getByRole('tab', { name: '实现', exact: true }).click();
  await page.getByRole('heading', { name: '代码实现', exact: true }).waitFor();
}

test('Chromium：上下文目录不可用时提示阻断，恢复后不预选唯一目标', async context => {
  const state = await fixture(context, { contextOnly: true });
  const offline = `${state.rootPath}-offline`;
  await rename(state.rootPath, offline);
  const page = await state.open();
  await page.setViewportSize({ width: 390, height: 844 });
  const nextStep = resumeAction(page, '查看上下文阻塞');
  await nextStep.waitFor();
  const readProgress = await state.connectProgress();
  const initial = await readProgress();
  assert.equal(initial.nextStep.state, 'blocked');
  await page.getByText(initial.nextStep.summary, { exact: true }).waitFor();
  await nextStep.click();
  await page.getByText(initial.nextStep.summary, { exact: true }).waitFor();
  await resumeAction(page, '查看项目接入').waitFor();
  const project = page.getByRole('combobox', { name: '资料所在项目' });
  const prepare = resumeAction(page, '为此需求准备上下文');
  assert.equal(await project.isDisabled(), true);
  assert.equal(await prepare.isDisabled(), true);

  await rename(offline, state.rootPath);
  const refresh = resumeAction(page, '刷新资料');
  await refresh.click();
  await page.waitForFunction(() => document.querySelector('.context-prepare select')?.disabled === false);
  assert.equal(await project.inputValue(), '');
  assert.equal(await prepare.isDisabled(), true);
  await project.selectOption('resume-fixture');
  assert.equal(await prepare.isEnabled(), true);

  await page.route('**/context-targets', route => route.fulfill({ status: 503,
    json: { error: { message: '登记列表暂时无法读取。' } } }));
  await refresh.click();
  await page.getByRole('alert').filter({ hasText: '登记列表暂时无法读取' }).waitFor();
  assert.equal(await prepare.isDisabled(), true);
  assert.equal(await project.inputValue(), '');
  await page.getByRole('tab', { name: '推进', exact: true }).click();
  await resumeAction(page, '核对上下文项目').waitFor();

  await page.unroute('**/context-targets');
  await resumeAction(page, '刷新进度').click();
  await resumeAction(page, '选择上下文项目').click();
  await project.selectOption('resume-fixture');
  await prepare.click();
  await page.getByText('已为当前需求准备资料。请核对命中依据和缺口，再保存为上下文包。').waitFor();
  assert.equal((await readProgress()).references.bundleId, null);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(state.pageErrors, []);
});

test('Chromium：推进首屏直达正在生成或待审阅的实现记录', async context => {
  const gate = Promise.withResolvers();
  context.after(gate.resolve);
  const state = await fixture(context, { beforeResult: () => gate.promise });
  const run = await state.start();
  const page = await state.open();
  await assertFirstScreen(page, resumeAction(page, '查看生成进度'), 'task-generating-desktop.png');
  const readProgress = await state.connectProgress();
  const generating = await readProgress();
  assert.equal(generating.nextStep.action, await primary(page).innerText());
  assert.deepEqual(generating.nextStep.implementationEntry, { kind: 'run', runId: run.id });
  const progress = resumeAction(page, '查看生成进度');
  await progress.focus();
  await page.keyboard.press('Enter');
  const heading = page.getByRole('heading', { name: /等待执行|Agent 正在生成/ });
  await heading.waitFor();
  await page.waitForFunction(() => document.activeElement?.matches('h3') && /等待执行|Agent 正在生成/.test(document.activeElement.textContent));
  await selectedRecord(page).getByText(run.id.slice(0, 8), { exact: false }).waitFor();
  await page.getByRole('tab', { name: '推进', exact: true }).click();
  await progress.waitFor();
  gate.resolve();
  assert.equal((await state.wait(run)).status, 'succeeded');
  await resumeAction(page, '审阅这次变更').waitFor();
  const reviewProgress = await readProgress();
  assert.equal(reviewProgress.nextStep.action, await primary(page).innerText());
  assert.notEqual(reviewProgress.observation, generating.observation);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const review = resumeAction(page, '审阅这次变更');
  await assertFirstScreen(page, review, 'task-review-mobile.png');
  await review.click();
  await page.getByRole('heading', { name: '变更待审阅', exact: true }).waitFor();
  await selectedRecord(page).getByText(run.id.slice(0, 8), { exact: false }).waitFor();
  assert.equal(await readFile(state.sourcePath, 'utf8'), source);
  assert.deepEqual(state.pageErrors, []);
});

test('Chromium：核对未送达的应用只读，重新提交沿用原请求标识', async context => {
  const state = await fixture(context);
  const run = await state.wait(await state.start());
  const posts = [];
  await state.browserContext.route(`**/implementations/${run.id}/apply`, async route => {
    posts.push(route.request().postDataJSON().requestId);
    if (posts.length === 1) await route.abort('failed');
    else await route.continue();
  });
  const page = await state.open();
  await openImplementation(page);
  await resumeAction(page, '应用这次变更').click();
  const check = resumeAction(page, '核对同一次请求');
  await check.waitFor();
  assert.equal(posts.length, 1);
  assert.equal(await resumeAction(page, '重新提交').count(), 0);
  await check.click();
  await page.waitForFunction(() => document.querySelector('.uncertain-request')?.textContent.includes('未找到原请求')
    || document.querySelector('.implementation-result-header')?.textContent.includes('变更已应用'));
  assert.equal(posts.length, 1, '核对只读，不发送第二次应用请求');
  await page.getByText('未找到原请求', { exact: true }).waitFor();
  await page.getByText(posts[0], { exact: true }).waitFor();
  assert.equal(await readFile(state.sourcePath, 'utf8'), source);
  await resumeAction(page, '重新提交').click();
  await page.getByRole('heading', { name: '变更已应用', exact: true }).waitFor();
  assert.deepEqual(posts, [posts[0], posts[0]]);
  assert.equal(await readFile(state.sourcePath, 'utf8'), `${source.replace('false', 'true')}\n`);
  assert.deepEqual(state.pageErrors, []);
});

test('Chromium：应用回执丢失后关页重开仍优先定位原操作', async context => {
  const state = await fixture(context);
  const run = await state.wait(await state.start());
  const posts = [];
  await state.browserContext.route('**/implementations/*/apply', async route => {
    posts.push(route.request().postDataJSON().requestId);
    const response = await route.fetch();
    assert.equal(response.status(), 200, await response.text());
    await route.fulfill({ response, body: '{' });
  });
  const page = await state.open();
  await openImplementation(page);
  await resumeAction(page, '应用这次变更').click();
  await resumeAction(page, '核对同一次请求').waitFor();
  assert.equal((await state.wait(run)).applyStatus, 'applied');
  const newer = await state.wait(await state.start());
  assert.equal(newer.applyStatus, 'pending');
  await page.close();
  const reopened = await state.open();
  const readback = resumeAction(reopened, '核对原应用请求');
  await assertFirstScreen(reopened, readback, 'task-apply-receipt-desktop.png');
  await readback.click();
  await reopened.getByRole('heading', { name: '变更已应用', exact: true }).waitFor();
  await selectedRecord(reopened).getByText(run.id.slice(0, 8), { exact: false }).waitFor();
  await reopened.waitForFunction(() => document.activeElement?.textContent === '变更已应用');
  assert.equal(await resumeAction(reopened, '重新提交').count(), 0);
  assert.equal(await readFile(state.sourcePath, 'utf8'), `${source.replace('false', 'true')}\n`);
  assert.equal(posts.length, 1);
  assert.deepEqual(state.pageErrors, []);
});

test('Chromium：记录不可读、已缺失、旧范围或归档时不重提原应用', async context => {
  const state = await fixture(context);
  const run = await state.wait(await state.start());
  let originalRequestId;
  let posts = 0;
  await state.browserContext.route(`**/implementations/${run.id}/apply`, async route => {
    posts++;
    originalRequestId = route.request().postDataJSON().requestId;
    await route.abort('failed');
  });
  const page = await state.open();
  await openImplementation(page);
  await resumeAction(page, '应用这次变更').click();
  const check = resumeAction(page, '核对同一次请求');
  const missing = page.getByText('未找到原请求', { exact: true });
  await check.waitFor();
  const runUrl = `**/implementations/${run.id}`;
  await page.route(runUrl, route => route.fulfill({ status: 503, json: { error: { message: '存储暂不可用。' } } }));
  await check.click();
  await page.getByRole('alert').filter({ hasText: '暂时无法核对原请求' }).waitFor();
  assert.equal(await resumeAction(page, '重新提交').count(), 0);
  await page.unroute(runUrl);
  await page.route(runUrl, route => route.fulfill({ status: 404, json: { error: { code: 'implementation_not_found' } } }));
  await check.click();
  await missing.waitFor();
  assert.equal(await resumeAction(page, '重新提交').count(), 0);
  await page.unroute(runUrl);
  for (const [fields, reason] of [
    [{ status: 'archived' }, '任务已归档，只能核对原请求。'],
    [{ status: 'active', goal: '在新范围中保留筛选' }, '任务范围已变化'],
  ]) {
    state.updateTask(fields);
    await page.reload();
    await resumeAction(page, '核对原应用请求').click();
    await check.click();
    await missing.waitFor();
    await page.getByText(reason, { exact: true }).waitFor();
    await page.getByText(originalRequestId, { exact: true }).waitFor();
    assert.equal(await resumeAction(page, '重新提交').count(), 0);
  }
  assert.equal(posts, 1);
  assert.equal(await readFile(state.sourcePath, 'utf8'), source);
  assert.deepEqual(state.pageErrors, []);
});

test('Chromium：服务恢复的未知应用只读，即使已有更新建议', async context => {
  const state = await fixture(context);
  const original = await state.wait(await state.start());
  await state.wait(await state.start());
  const requestId = randomUUID();
  await state.recoverInterruptedApplication(original.id, requestId);
  assert.equal((await state.wait(original)).applyStatus, 'unknown');
  const page = await state.open();
  await resumeAction(page, '核对原应用请求').click();
  await page.getByRole('heading', { name: '应用结果待核对', exact: true }).waitFor();
  await selectedRecord(page).getByText(original.id.slice(0, 8), { exact: false }).waitFor();
  await page.getByText(`请求标识 ${requestId}`, { exact: true }).waitFor();
  await page.getByText('应用结果未知，不能重新提交', { exact: true }).waitFor();
  assert.equal(await resumeAction(page, '重新提交').count(), 0);
  assert.equal(await resumeAction(page, '应用这次变更').count(), 0);
  assert.equal(await readFile(state.sourcePath, 'utf8'), source);
  assert.deepEqual(state.pageErrors, []);
});

test('Chromium：未知验证待核实，明确的场景失败才提示返修', async context => {
  const state = await fixture(context);
  const { revision, build: built } = await state.snapshot();
  const report = {
    id: randomUUID(), taskId: revision.taskId, scopeVersion: revision.scopeVersion, revisionId: revision.id,
    sourceDigest: revision.digest, artifactDigest: built.result.artifactDigest, scenarioId: 'demo-mobile-layout',
    buildOperationId: built.id, targetId: revision.targetId, screenshots: [], limitations: [],
    stale: false, evidenceUse: { kind: 'task', source: 'manual-current' }, createdAt: new Date().toISOString(),
    status: 'interrupted', outcome: 'unknown', checks: [],
  };
  state.reports.push(report, { ...report, id: randomUUID(), scenarioId: 'demo-list-recovery', status: 'succeeded', outcome: 'passed' });
  const page = await state.open();
  const stage = page.getByRole('region', { name: '验证与返修' });
  await resumeAction(page, '刷新进度').waitFor();
  await page.getByRole('button', { name: /验证与返修/ }).click();
  await stage.getByText('待核实', { exact: true }).waitFor();
  assert.equal(await stage.getByText('待返修', { exact: true }).count(), 0);
  await resumeAction(page, '核对验证报告').click();
  await page.getByRole('heading', { name: '390px 手机布局', exact: true }).waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent === '390px 手机布局');
  await page.getByRole('heading', { name: '本次结果尚未确认' }).waitFor();
  assert.equal(await resumeAction(page, '带着发现继续返修').count(), 0);
  await page.getByRole('tab', { name: '推进', exact: true }).click();
  await page.getByRole('button', { name: /验证与返修/ }).click();
  state.reports[0] = { ...report, status: 'failed', outcome: 'unknown' };
  await resumeAction(page, '刷新进度').click();
  await resumeAction(page, '刷新进度').waitFor();
  await stage.getByText('待核实', { exact: true }).waitFor();
  assert.equal(await stage.getByText('待返修', { exact: true }).count(), 0);
  state.reports[0] = { ...report, status: 'succeeded', outcome: 'failed', checks: [{ id: 'retry', label: '重试后保留筛选', passed: false }] };
  await resumeAction(page, '刷新进度').click();
  await stage.getByText('待返修', { exact: true }).waitFor();
  await stage.getByText('重试后保留筛选', { exact: true }).waitFor();
  assert.equal(await primary(page).innerText(), '打开浏览器验证');
  assert.deepEqual(state.pageErrors, []);
});
