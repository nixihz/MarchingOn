import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { chromium } from 'playwright';
import { createApp } from '../../server/app.mjs';
import { buildImplementationPrompt } from '../../server/implementation-adapter.mjs';
import { createImplementationManager } from '../../server/implementation-manager.mjs';
import { openStore } from '../../server/store.mjs';

test('Chromium：从指定独立检查接续实现，刷新及回执丢失不换依据或重发模型', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-reviewed-plan-ui-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const distDir = join(directory, 'dist');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  await build({ root, configFile: join(root, 'vite.config.ts'), logLevel: 'error', build: { outDir: distDir } });
  const rootPath = join(directory, 'code');
  await mkdir(rootPath);
  const source = 'export const preserveFilter = false;\n';
  await writeFile(join(rootPath, 'list.js'), source);
  const git = (...args) => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git('init', '-qb', 'fixture'); git('add', '.');
  git('-c', 'user.name=演练', '-c', 'user.email=example@example.invalid', 'commit', '-qm', '隔离基线');
  const target = {
    id: 'reviewed-fixture', name: '方案接续演练现场', rootPath, expectedBranch: 'fixture',
    baseHead: git('rev-parse', 'HEAD'), origin: 'registered-rehearsal-copy', includePaths: ['list.js'], actions: [],
    implementation: { enabled: true, rehearsalOnly: true, files: ['list.js'] },
  };
  const store = openStore({ projectRoot: directory, dbPath: join(directory, 'workbench.sqlite') });
  const task = store.createTask({ projectId: store.project.id, title: '保留任务的筛选项', goal: '失败后可重试', acceptance: '仍使用原筛选条件' });
  const version = () => store.getTask(task.id).version;
  const bundle = note => store.createBundle(task.id, { version: version(), sourceIds: ['brief'] },
    [{ id: 'brief', title: '登记资料', content: note, sha256: 'fixture' }]).bundle;
  const run = (bundleId, summary, parentRunId) => {
    const { run } = store.createRun(task.id, { version: version(), bundleId, requestId: randomUUID(),
      role: parentRunId ? 'reviewer' : 'analyst', parentRunId });
    return store.updateRun(run.id, { status: 'succeeded', finishedAt: new Date().toISOString(),
      result: { summary, findings: [], nextSteps: [], limitations: [] } });
  };
  const originalBundle = bundle('本次原固定资料：错误后重试要保留筛选。');
  const analysis = run(originalBundle.id, '原分析：普通重试从同一查询开始。');
  const review = run(originalBundle.id, '指定检查：失败重试时不能清空筛选。', analysis.id);
  const otherBundle = bundle('其他快照：不作为本次实现资料。');
  const otherAnalysis = run(otherBundle.id, '另一个分析。');
  const otherReview = run(otherBundle.id, '另一个检查，不应发给代码模型。', otherAnalysis.id);
  const question = store.addDecision(task.id, { version: version(), question: '是否清空原筛选？' }).decisions.at(-1);
  store.resolveDecision(task.id, question.id, { version: version(), answer: '保留原筛选，只重试当前查询。', resolvedBy: '演练 Builder' });

  const modelInputs = [];
  const manager = createImplementationManager({ store, targets: [target], recordRoot: join(directory, 'implementations'),
    adapter: { async run(input) {
      modelInputs.push(buildImplementationPrompt({ ...input, skill: '只提交结构化代码建议。' }));
      return { result: { summary: '保留原筛选。', limitations: ['未运行检查。'], files: input.files.map(file => ({
        path: file.path, beforeSha256: file.sha256, afterContent: source.replace('false', 'true'), rationale: '按固定验收条件保留原筛选。',
      })) } };
    } },
  });
  const server = createApp({ store, distDir, implementationManager: manager });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await manager.close();
    store.close();
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 850 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const url = `http://127.0.0.1:${server.address().port}`;
  let proposalPosts = 0;
  let originalRunId;
  await page.route('**/implementations', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    proposalPosts++;
    const response = await route.fetch();
    assert.equal(response.status(), 202, await response.text());
    originalRunId = (await response.json()).run.id;
    await route.fulfill({ response, body: '{' });
  });
  await page.goto(`${url}/#task=${task.id}`);
  await page.getByRole('tab', { name: '实现', exact: true }).click();
  const draft = '保留人工补充：不要修改独立验证用例。';
  await page.getByLabel('实现或返修补充说明').fill(draft);
  await page.getByRole('tab', { name: '准备', exact: true }).click();
  await page.getByRole('button', { name: 'Agent', exact: true }).click();
  const record = page.locator('.run-record').filter({ hasText: '指定检查：失败重试时不能清空筛选。' });
  await record.getByRole('button', { name: '带此方案继续实现' }).click({ timeout: 3500 });
  await page.getByRole('region', { name: '代码实现' }).waitFor();
  assert.equal(proposalPosts, 0);
  assert.equal(modelInputs.length, 0);
  await page.reload();
  await page.getByRole('tab', { name: '实现', exact: true }).click();
  const selected = page.getByRole('region', { name: '本次方案依据' });
  await selected.getByText('指定检查：失败重试时不能清空筛选。', { exact: true }).waitFor();
  await selected.getByText(review.id.slice(0, 8), { exact: true }).waitFor();
  assert.equal(await page.getByLabel('上下文包').inputValue(), originalBundle.id);
  assert.equal(await page.getByLabel('实现或返修补充说明').inputValue(), draft);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const evidenceDir = process.env.MARCHINGON_UI_EVIDENCE_DIR;
  const planNotes = selected.getByText('核对原分析与已记录答复', { exact: true });
  await planNotes.click();
  await selected.getByText('原分析：普通重试从同一查询开始。', { exact: false }).waitFor();
  await selected.getByText('保留原筛选，只重试当前查询。', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  if (evidenceDir) {
    await selected.screenshot({ path: join(evidenceDir, 'reviewed-plan-320.png') });
    await planNotes.click();
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.getByRole('region', { name: '代码实现' }).screenshot({ path: join(evidenceDir, 'reviewed-plan-desktop.png') });
    await page.setViewportSize({ width: 320, height: 850 });
  }

  await page.getByRole('button', { name: '生成代码变更' }).click();
  await page.getByText('这次生成的回执尚未确认。', { exact: false }).waitFor();
  assert.ok(originalRunId);
  await manager.wait(task.id, originalRunId);
  const { run: newer } = await manager.start(task.id, {
    bundleId: otherBundle.id, reviewRunId: otherReview.id, targetId: target.id, requestId: randomUUID(),
  });
  await manager.wait(task.id, newer.id);
  await page.reload();
  await page.getByRole('tab', { name: '实现', exact: true }).click();
  await page.getByRole('heading', { name: '变更待审阅', exact: true }).waitFor();
  const history = page.getByRole('complementary', { name: '代码实现记录' });
  const activeRecord = history.locator('button[aria-pressed="true"]');
  await activeRecord.getByText(originalRunId.slice(0, 8), { exact: false }).waitFor();
  assert.equal(await page.getByLabel('实现或返修补充说明').inputValue(), '');
  assert.equal(proposalPosts, 1);
  assert.equal(modelInputs.length, 2);
  assert.equal(modelInputs.filter(input => input.includes(review.id)).length, 1);
  for (const expected of [originalBundle.id, analysis.id, review.id, '原分析：普通重试从同一查询开始。',
    '指定检查：失败重试时不能清空筛选。', '保留原筛选，只重试当前查询。', draft]) assert.ok(modelInputs[0].includes(expected));
  assert.ok(!modelInputs[0].includes(otherReview.id));
  assert.ok(!modelInputs[0].includes(otherBundle.id));
  assert.equal(await readFile(join(rootPath, 'list.js'), 'utf8'), source);

  const updated = store.addDecision(task.id, { version: version(), question: '空结果是否清掉筛选？' });
  store.resolveDecision(task.id, updated.decisions.at(-1).id, { version: updated.version, answer: '空结果也保留。', resolvedBy: '演练 Builder' });
  await page.getByRole('button', { name: '刷新记录' }).click();
  await page.getByText('生成后的人工决定已变化', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '应用这次变更' }).isDisabled(), true);

  store.patchTask(task.id, { version: version(), goal: '范围更新后重新核对网络恢复' });
  const refreshedBundle = bundle('新范围的包不能自动替换已选择的原包。');
  await page.reload();
  await page.getByRole('tab', { name: '实现', exact: true }).click();
  await selected.getByText('已保留原选择，不能用于生成。', { exact: false }).waitFor();
  assert.equal(await page.getByLabel('上下文包').inputValue(), originalBundle.id);
  assert.equal(await page.getByRole('button', { name: '生成代码变更' }).isDisabled(), true);
  if (evidenceDir) await selected.screenshot({ path: join(evidenceDir, 'reviewed-plan-stale-320.png') });
  await selected.getByRole('button', { name: '移除方案依据' }).click();
  await page.getByLabel('上下文包').locator(`option[value="${refreshedBundle.id}"]`).waitFor({ state: 'attached' });
  assert.equal(await page.getByLabel('上下文包').inputValue(), refreshedBundle.id);
  assert.equal(proposalPosts, 1);
  assert.deepEqual(pageErrors, []);
});
