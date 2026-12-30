import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { createApp } from '../../server/app.mjs';
import { createEngineeringManager } from '../../server/engineering-manager.mjs';
import { createImplementationManager } from '../../server/implementation-manager.mjs';
import { openStore } from '../../server/store.mjs';
import { fakeSnapshotTarget } from '../helpers/fake-snapshot.mjs';

const source = 'export const preserveFilter = false;\n';
const selectedRecord = page => page.getByRole('complementary', { name: '代码实现记录' }).locator('[aria-pressed="true"]');
const resumeAction = (page, name) => page.getByRole('button', { name, exact: true });

// 整文件复用同一次 Vite 构建产物，减少重复构建耗时。
let cachedDist;
test.after(async () => {
  if (!cachedDist) return;
  await cachedDist.ready.catch(() => {});
  await rm(cachedDist.directory, { recursive: true, force: true });
  cachedDist = undefined;
});

async function resolveDistDir(root) {
  if (!cachedDist) {
    const directory = await mkdtemp(join(tmpdir(), 'marchingon-task-resume-dist-'));
    const distDir = join(directory, 'dist');
    cachedDist = {
      directory,
      distDir,
      ready: build({ root, configFile: join(root, 'vite.config.ts'), logLevel: 'error', build: { outDir: distDir } }),
    };
  }
  await cachedDist.ready;
  return cachedDist.distDir;
}

async function fixture(context) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-task-resume-'));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const distDir = await resolveDistDir(root);
  const rootPath = join(directory, 'code');
  const sourcePath = join(rootPath, 'list.js');
  await mkdir(rootPath);
  await writeFile(sourcePath, source);
  const target = {
    id: 'resume-fixture', name: '任务接续演练现场', rootPath, expectedBranch: 'fixture',
    baseHead: 'fixture-base-head', origin: 'registered-rehearsal-copy', includePaths: ['list.js'],
    implementation: { enabled: true, rehearsalOnly: true, files: ['list.js'] },
    artifactPath: 'dist', actions: [{ id: 'build', label: '归档构建' }],
    commands: { build: [{ executable: process.execPath, cwd: '.', args: ['-e',
      "const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.writeFileSync('dist/index.html','<!doctype html><title>固定成果</title>')"] }] },
  };
  const store = openStore({ projectRoot: directory, dbPath: join(directory, 'workbench.sqlite') });
  const task = store.createTask({ projectId: store.project.id, title: '保留任务的筛选项', goal: '失败后可重试', acceptance: '仍使用原筛选条件' });
  const version = () => store.getTask(task.id).version;
  const bundle = store.createBundle(task.id, { version: version(), sourceIds: ['brief'] },
    [{ id: 'brief', title: '固定资料', content: '重试保留筛选', sha256: 'fixture' }]).bundle;
  const engineering = createEngineeringManager({
    store, targets: [target], artifactRoot: join(directory, 'artifacts'), snapshotTarget: fakeSnapshotTarget,
  });
  const managerConfig = { store, targets: [target], recordRoot: join(directory, 'implementations'),
    snapshotTarget: fakeSnapshotTarget,
    inspectTarget: async item => ({ root: item.rootPath, branch: item.expectedBranch, head: item.baseHead }),
    adapter: { async run({ files }) {
      return { result: { summary: '保留原筛选。', limitations: [], files: files.map(file => ({
        path: file.path, beforeSha256: file.sha256, afterContent: `${file.content.replace('false', 'true')}\n`, rationale: '按验收条件保留筛选。',
      })) } };
    } },
  };
  const manager = createImplementationManager(managerConfig);
  const server = createApp({ store, distDir, engineeringManager: engineering, implementationManager: manager,
    browserVerificationManager: { list: () => ({ reports: [] }), taskReports: () => [] } });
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
  return { browserContext, open, start, wait, updateTask, recoverInterruptedApplication, sourcePath, pageErrors };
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

