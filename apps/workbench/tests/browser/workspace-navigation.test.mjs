import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { createApp } from '../../server/app.mjs';
import { createProjectSetupManager } from '../../server/project-setup-manager.mjs';
import { openStore } from '../../server/store.mjs';
import { withActor } from '../../server/task-access.mjs';
import { headersFor, hostedOrigin, start } from '../hosted-identity-fixture.mjs';

// 按是否托管缓存构建产物，避免同一文件内反复执行 Vite 构建（hosted 使用 hosted 模式）。
const distCache = new Map();
test.after(async () => {
  for (const entry of distCache.values()) {
    await entry.ready.catch(() => {});
    await rm(entry.directory, { recursive: true, force: true });
  }
  distCache.clear();
});

async function resolveDistDir(root, hosted) {
  const externalDist = hosted ? '' : process.env.MARCHINGON_WORKSPACE_DIST;
  if (externalDist) return externalDist;
  const key = hosted ? 'hosted' : 'local';
  if (!distCache.has(key)) {
    const directory = await mkdtemp(join(tmpdir(), `marchingon-workspace-dist-${key}-`));
    const distDir = join(directory, 'dist');
    distCache.set(key, {
      directory,
      distDir,
      ready: build({
        root, configFile: join(root, 'vite.config.ts'), mode: hosted ? 'hosted' : undefined,
        logLevel: 'error', build: { outDir: distDir },
      }),
    });
  }
  const cached = distCache.get(key);
  await cached.ready;
  return cached.distDir;
}

async function startWorkbench(t, { hosted = false, initialTask, runManager } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-workspace-ui-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const distDir = await resolveDistDir(root, hosted);
  const store = openStore({ projectRoot: directory, dbPath: join(directory, 'workbench.sqlite') });
  const addTask = title => store.createTask({ projectId: store.project.id, title, goal: '让任务可继续推进', acceptance: '原任务仍可访问' });
  addTask('验证列表返回位置');
  addTask('检查另一项工作');
  for (let index = 1; index <= 16; index++) addTask(`额外任务 ${index}`);
  const selected = initialTask ? store.createTask({ projectId: store.project.id, ...initialTask }) : store.listTasks().at(-1);
  const projectSetupManager = createProjectSetupManager({ store, registry: { list: () => [] } });
  const server = createApp({ store, distDir, projectSetupManager, runManager });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    store.close();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  return { browser, selected, url, store };
}

test('编辑 Issue 标为已完成，刷新后可单独筛选并重新推进', async t => {
  const { browser, selected, url } = await startWorkbench(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const button = name => page.getByRole('button', { name, exact: true });
  const row = page.locator('.task-row').filter({ hasText: selected.title });
  const changeStatus = async label => {
    await button('编辑 Issue').click();
    const dialog = page.getByRole('dialog', { name: '编辑 Issue' });
    await dialog.getByLabel('Issue 状态').selectOption({ label });
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
  };
  await page.goto(`${url}/tasks`);
  await row.click();
  await changeStatus('已完成');
  await page.reload();
  await button('已完成').click();
  await row.waitFor();
  assert.deepEqual(await row.locator('.status').allTextContents(), ['已完成', '待验收']);
  await button('进行中').click();
  assert.equal(await row.count(), 0);
  await button('已完成').click();
  await row.click();
  await changeStatus('进行中');
  await button('进行中').click();
  assert.equal(await row.locator('.status').innerText(), '进行中');
});

test('工作记录在收起时展示最新成果与待跟进，展开后补充其余原记录', async t => {
  const { browser, url, store } = await startWorkbench(t);
  const record = payload => withActor('local-operator', () => store.work.record({ project: store.project.id, ...payload }));
  const { task } = await record({
    requestId: 'history-first', title: '验证工作记录阅读体验', goal: '核对发布条件',
    kind: 'artifact', text: '已核对手册中的发布条件。', reference: 'docs/release.md',
  });
  const scope = { taskId: task.id, scopeVersion: task.scopeVersion };
  await record({ ...scope, requestId: 'history-progress', kind: 'progress', text: '已准备构建环境，见 [日志](./build.log)。' });
  await record({ ...scope, requestId: 'history-second', kind: 'artifact',
    text: '已完成测试构建。', reference: 'commit ' + 'a'.repeat(120) });
  await record({ ...scope, requestId: 'history-third', kind: 'next_step', text: '等待业务验收。', attention: 'acceptance' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(`${url}/#task=${task.id}`);
  const section = page.getByRole('region', { name: '工作记录' });
  await section.waitFor();
  assert.equal(await section.getByText('已完成测试构建。', { exact: true }).isVisible(), true);
  assert.equal(await section.getByText('等待业务验收。', { exact: true }).isVisible(), true);
  const toggle = section.locator('summary');
  assert.equal(await section.getByText('已核对手册中的发布条件。', { exact: true }).isVisible(), false);
  await toggle.focus();
  await toggle.press('Enter');
  assert.equal(await section.getByText('已完成测试构建。', { exact: true }).isVisible(), true);
  assert.equal(await section.getByText('已完成测试构建。', { exact: true }).count(), 1);
  assert.equal(await section.getByText('已核对手册中的发布条件。', { exact: true }).isVisible(), true);
  assert.equal(await section.getByText('等待业务验收。', { exact: true }).count(), 1);
  assert.deepEqual(await section.locator('.work-record-timeline .work-record-text').allTextContents(),
    ['已准备构建环境，见 [日志](./build.log)。', '已核对手册中的发布条件。']);
  await page.setViewportSize({ width: 320, height: 850 });
  assert.equal(await section.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  await toggle.press('Enter');
  assert.equal(await section.getByText('已核对手册中的发布条件。', { exact: true }).isVisible(), false);
});

test('仅个人任务可删除，取消或版本冲突保留任务，窄屏确认后返回列表', async t => {
  const { browser, selected, url, store } = await startWorkbench(t, { hosted: true });
  const task = withActor('local-operator', () => store.createTask({ projectId: store.project.id, title: '清理示例任务', goal: '验证删除' }, { workOnly: true }));
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const button = name => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog', { name: '删除 Issue' });
  const requests = [];
  page.on('request', request => { if (request.method() === 'DELETE') requests.push(request.postDataJSON()); });
  await page.goto(`${url}/tasks?project=${store.project.id}#task=${selected.id}`);
  await page.getByRole('heading', { name: selected.title, exact: true }).waitFor();
  assert.equal(await button('删除 Issue').count(), 0);
  await page.getByRole('button', { name: /清理示例任务/ }).click();
  await button('删除 Issue').click();
  await dialog.getByText(/确定删除「清理示例任务」/).waitFor();
  await button('取消').click();
  assert.deepEqual(requests, []);
  await page.setViewportSize({ width: 320, height: 850 });
  await button('删除 Issue').click();
  const updated = store.patchTask(task.id, { version: task.version, title: '更新后的示例任务' });
  await button('确认删除').click();
  await dialog.getByRole('alert').waitFor();
  assert.equal(await button('确认删除').isDisabled(), true);
  await button('读取最新 Issue').click();
  await dialog.getByText(/确定删除「更新后的示例任务」/).waitFor();
  await button('确认删除').click();
  await page.getByText('Issue 已删除。', { exact: true }).waitFor();
  assert.deepEqual(requests, [{ version: task.version }, { version: updated.version }]);
  assert.equal(page.url(), `${url}/tasks?project=${store.project.id}`);
  await page.getByRole('heading', { name: '我的 Issue' }).waitFor();
  assert.equal(await page.getByText(/示例任务/).count(), 0);
  await page.reload();
  await page.getByRole('button', { name: /验证列表返回位置/ }).waitFor();
  assert.equal(await page.getByText(/示例任务/).count(), 0);
});

test('工作台导航保留所选任务、阶段位置与移动端键盘焦点', async t => {
  const { browser, selected, url } = await startWorkbench(t);
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const mobile = await browser.newPage({ viewport: { width: 320, height: 850 } });
  const pageErrors = [];
  for (const page of [desktop, mobile]) page.on('pageerror', error => pageErrors.push(error.message));

  const response = await desktop.goto(`${url}/#task=${selected.id}`);
  assert.equal(response?.status(), 200);
  assert.match(await desktop.title(), /MarchingOn/);
  await desktop.getByRole('button', { name: '项目手册', exact: true }).click();
  await desktop.getByRole('button', { name: '返回 Issues', exact: true }).click();
  const title = { name: selected.title, exact: true };
  await desktop.getByRole('heading', title).waitFor();
  await desktop.getByRole('heading', { name: 'Issue 推进', exact: true }).waitFor();
  assert.equal(await desktop.getByRole('status', { name: '当前用户' }).count(), 0);
  const start = desktop.getByRole('tab', { name: '推进', exact: true });
  await start.press('ArrowRight');
  const preparation = desktop.getByRole('tab', { name: '准备', exact: true });
  assert.equal(await preparation.getAttribute('aria-selected'), 'true');
  assert.equal(await preparation.evaluate(control => control === document.activeElement), true);
  const agent = desktop.getByRole('button', { name: 'Agent', exact: true });
  await agent.click();
  await start.click();
  await preparation.click();
  assert.equal(await agent.getAttribute('aria-current'), 'page');

  const edit = desktop.getByRole('button', { name: '编辑 Issue', exact: true });
  await edit.click();
  const dialog = desktop.getByRole('dialog', { name: '编辑 Issue', exact: true });
  await dialog.waitFor();
  await desktop.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await edit.evaluate(control => control === document.activeElement), true);

  const sidebar = desktop.getByRole('complementary', { name: '项目导航' });
  await sidebar.getByRole('button', { name: '项目接入', exact: true }).click();
  await desktop.getByRole('heading', { name: '项目接入', exact: true }).waitFor();
  assert.equal(new URL(desktop.url()).hash, '#projects');
  await sidebar.getByRole('button', { name: '复用中心', exact: true }).click();
  await desktop.getByRole('tab', { name: '项目模板', exact: true }).click();
  await desktop.getByRole('heading', { name: '项目模板', exact: true }).waitFor();
  assert.equal(new URL(desktop.url()).hash, '#reuse=templates');
  await sidebar.getByRole('button', { name: 'Issues', exact: true }).click();
  await desktop.getByRole('heading', title).waitFor();
  assert.equal(new URL(desktop.url()).hash, '');
  await sidebar.getByRole('button', { name: '复用中心', exact: true }).click();
  assert.equal(await desktop.getByRole('tab', { name: '项目模板', exact: true }).getAttribute('aria-selected'), 'true');

  await mobile.goto(`${url}/tasks?origin=workspace`);
  const row = mobile.getByRole('button').filter({ has: mobile.getByText(selected.title, { exact: true }) });
  await row.scrollIntoViewIfNeeded();
  const listScrollTop = await mobile.evaluate(() => scrollY);
  assert.ok(listScrollTop > 0, '需要从已滚动的列表切换到详情');
  await row.click();
  await mobile.getByRole('heading', title).waitFor();
  await mobile.waitForFunction(() => document.activeElement?.id === 'task-title');
  assert.equal(new URL(mobile.url()).hash, `#task=${selected.id}`);
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await mobile.getByRole('button', { name: '返回 Issue 列表', exact: true }).click();
  await row.waitFor();
  assert.equal(await row.evaluate(control => control === document.activeElement), true);
  assert.equal(await mobile.getByRole('heading', title).isVisible(), false);
  assert.equal(new URL(mobile.url()).hash, '');
  assert.equal(new URL(mobile.url()).search, '?origin=workspace');
  await mobile.waitForFunction(expected => scrollY === expected, listScrollTop);

  await row.click();
  const mobileNav = mobile.getByRole('navigation', { name: '工作台导航' });
  await mobileNav.getByRole('button', { name: '复用中心', exact: true }).click();
  await mobile.getByRole('heading', { name: '项目复用中心', exact: true }).waitFor();
  await mobile.getByRole('button', { name: '返回 Issues', exact: true }).click();
  await row.waitFor();
  assert.equal(await row.getAttribute('aria-current'), 'true');

  await mobile.getByRole('button', { name: '新建 Issue', exact: true }).click();
  const create = mobile.getByRole('dialog', { name: '新建 Issue', exact: true });
  const newTitle = '手机创建后进入新任务';
  await create.getByLabel('Issue 名称').fill(newTitle);
  await create.getByRole('button', { name: '创建 Issue', exact: true }).click();
  await create.waitFor({ state: 'hidden' });
  const newHeading = mobile.getByRole('heading', { name: newTitle, exact: true });
  await newHeading.waitFor();
  await mobile.getByRole('status').filter({ hasText: 'Issue 已创建。' }).waitFor();
  await mobile.waitForFunction(() => document.activeElement?.id === 'task-title', undefined, { timeout: 3000 });
  assert.deepEqual(pageErrors, []);
});

test('目标与验收可切换阅读 Markdown，窄屏不横向溢出且编辑仍使用原文', async t => {
  const goal = [
    '## 背景',
    '同事需要**按来源**查看同步结果。',
    '失败时要保留原因。',
    '',
    '## 变更范围',
    '- 展示 `sourceId`',
    '- [同步说明](https://example.com/sync)',
    '',
    '![同步流程图](https://example.com/diagram.png)',
  ].join('\n');
  const acceptance = [
    '## 验收场景',
    '### 同步成功',
    '1. **当**同步结束',
    '2. **则**展示来源与结果',
    '',
    '| 状态 | 结果 |',
    '| --- | ---: |',
    '| 已同步 | 已验证 |',
    '',
    '```text',
    'sourceId=' + 'abc123'.repeat(100),
    '```',
    '',
    '<em>原始 HTML 只显示为文字</em>',
    '[非网页引用](data:text/plain,fixture)',
  ].join('\n');
  const source = 'https://example.com/request';
  const { browser, selected, url } = await startWorkbench(t, { initialTask: { title: '核对同步结果', goal, acceptance, source } });
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const taskUrl = `${url}/#task=${selected.id}`;
  await desktop.goto(taskUrl);
  const brief = desktop.locator('.task-context-details');
  const summary = brief.locator('summary');
  await summary.waitFor();
  assert.match(await summary.innerText(), /同事需要按来源查看同步结果。/);
  assert.doesNotMatch(await summary.innerText(), /##|\*\*/);
  assert.equal(await brief.getByRole('heading', { name: '背景', exact: true }).isVisible(), false);

  await summary.press('Enter');
  const goalTab = brief.getByRole('tab', { name: '目标', exact: true });
  const acceptanceTab = brief.getByRole('tab', { name: '验收条件', exact: true });
  const goalPanel = brief.getByRole('tabpanel', { name: '目标', exact: true });
  const acceptancePanel = brief.getByRole('tabpanel', { name: '验收条件', exact: true });
  await goalPanel.getByRole('heading', { name: '背景', exact: true }).waitFor();
  assert.equal(await goalPanel.getByRole('strong').first().textContent(), '按来源');
  assert.match(await goalPanel.getByRole('paragraph').first().innerText(), /结果。\n失败时/);
  assert.equal(await goalPanel.getByRole('listitem').filter({ hasText: 'sourceId' }).locator('code').textContent(), 'sourceId');
  const description = goalPanel.getByRole('link', { name: '同步说明' });
  assert.equal(await description.getAttribute('href'), 'https://example.com/sync');
  assert.equal(await description.getAttribute('target'), '_blank');
  assert.match(await description.getAttribute('rel'), /noreferrer/);
  await goalPanel.getByText('同步流程图', { exact: true }).waitFor();
  assert.equal(await goalPanel.getByRole('img').count(), 0);
  await brief.getByRole('link', { name: source }).waitFor();

  await goalTab.press('ArrowRight');
  await acceptancePanel.getByRole('heading', { name: '同步成功', exact: true }).waitFor();
  assert.equal(await acceptanceTab.getAttribute('aria-selected'), 'true');
  assert.equal(await acceptanceTab.evaluate(element => element === document.activeElement), true);
  assert.equal(await goalPanel.isVisible(), false);
  assert.equal(await acceptancePanel.getByRole('listitem').count(), 2);
  await acceptancePanel.getByRole('cell', { name: '已验证', exact: true }).waitFor();
  await acceptancePanel.getByText('<em>原始 HTML 只显示为文字</em>', { exact: false }).waitFor();
  assert.equal(await acceptancePanel.getByRole('link', { name: '非网页引用' }).count(), 0);
  await summary.press('Space');
  await brief.locator('.task-document').waitFor({ state: 'detached' });
  await summary.press('Enter');
  await acceptancePanel.getByRole('heading', { name: '同步成功', exact: true }).waitFor();
  await acceptanceTab.press('Home');
  await goalPanel.getByRole('heading', { name: '变更范围', exact: true }).waitFor();
  await brief.getByRole('button', { name: '编辑目标与验收' }).click();
  const editor = desktop.getByRole('dialog', { name: '编辑 Issue' });
  assert.equal(await editor.getByLabel('目标', { exact: false }).inputValue(), goal);
  assert.equal(await editor.getByLabel('验收条件', { exact: false }).inputValue(), acceptance);
  await desktop.keyboard.press('Escape');
  const downloaded = desktop.waitForEvent('download');
  await desktop.getByRole('button', { name: '导出 Issue', exact: true }).click();
  const chunks = [];
  for await (const chunk of await (await downloaded).createReadStream()) chunks.push(chunk);
  const exported = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  assert.deepEqual({ goal: exported.task.goal, acceptance: exported.task.acceptance }, { goal, acceptance });

  const mobile = await browser.newPage({ viewport: { width: 320, height: 850 }, isMobile: true, hasTouch: true });
  await mobile.goto(taskUrl);
  await mobile.locator('.task-context-details summary').tap();
  await mobile.getByRole('tab', { name: '验收条件', exact: true }).tap();
  const mobilePanel = mobile.getByRole('tabpanel', { name: '验收条件', exact: true });
  const code = mobilePanel.getByRole('region', { name: '代码块' });
  assert.equal(await code.evaluate(element => element.scrollWidth > element.clientWidth), true);
  assert.equal(await mobilePanel.evaluate(element => element.scrollWidth <= element.clientWidth), true);
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
});

test('托管顶栏显示当前用户，手机头像失败时回退且不挤出操作按钮', async t => {
  const { browser, url } = await startWorkbench(t, { hosted: true });
  const displayName = '平台测试用户（用于核对超长昵称在手机顶栏的展示）';
  const avatarUrl = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><path d="M0 0h1v1H0z"/></svg>');
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await desktop.route('**/api/me', route => route.fulfill({ json: { displayName, avatarUrl } }));
  await desktop.goto(url + '/tasks');
  const desktopBadge = desktop.getByRole('status', { name: '当前用户' });
  await desktopBadge.getByText(displayName, { exact: true }).waitFor();
  await desktop.waitForFunction(() => document.querySelector('.current-user img')?.naturalWidth === 1);

  const mobile = await browser.newPage({ viewport: { width: 320, height: 850 } });
  let status = 200;
  await mobile.route('**/api/me', route => route.fulfill({ status, json: { displayName, avatarUrl: 'data:image/png;base64,AA==' } }));
  await mobile.goto(`${url}/#projects`);
  const mobileBadge = mobile.getByRole('status', { name: '当前用户' });
  await mobileBadge.getByText(displayName, { exact: true }).waitFor();
  await mobileBadge.locator('svg').waitFor();
  const bounds = await mobile.getByRole('button', { name: '返回 Issues', exact: true }).boundingBox();
  assert.ok(bounds && bounds.x + bounds.width <= 320);
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  status = 503;
  await mobile.reload();
  await mobileBadge.getByText('用户资料不可用', { exact: true }).waitFor();
  assert.equal(await mobileBadge.getByText(displayName, { exact: true }).count(), 0);
});

test('使用手册按职责展示步骤，章节链接可刷新，窄屏导航不溢出', async context => {
  const { browser, selected, url } = await startWorkbench(context);
  const desktop = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const mobile = await browser.newPage({ viewport: { width: 320, height: 850 } });
  const pageErrors = [];
  for (const page of [desktop, mobile]) page.on('pageerror', error => pageErrors.push(error.message));

  await desktop.goto(`${url}/#task=${selected.id}`);
  await desktop.getByRole('heading', { name: selected.title, exact: true }).waitFor();
  await desktop.getByRole('complementary', { name: '项目导航' }).getByRole('button', { name: '使用手册' }).click();
  const userGuide = desktop.getByRole('article', { name: '普通用户手册' });
  await userGuide.getByRole('heading', { name: '在对话里接续 Issue' }).waitFor();
  await userGuide.getByRole('heading', { name: '验证成果并逐项验收' }).waitFor();
  const roles = desktop.getByRole('navigation', { name: '手册角色' });
  assert.equal(await roles.getByRole('link', { name: '普通用户' }).getAttribute('aria-current'), 'page');

  await roles.getByRole('link', { name: '管理员' }).press('Enter');
  const adminGuide = desktop.getByRole('article', { name: '管理员手册' });
  await adminGuide.getByRole('heading', { name: '核对并启用项目配置' }).waitFor();
  await adminGuide.getByText('为对话接入 MCP。', { exact: true }).waitFor();
  await desktop.waitForFunction(() => document.activeElement?.id === 'manual-title');
  assert.equal(await userGuide.count(), 0);
  assert.equal(await roles.getByRole('link', { name: '管理员' }).getAttribute('aria-current'), 'page');
  await desktop.getByText('切换手册不会改变操作权限。', { exact: false }).waitFor();

  const backupTitle = '运行和备份本机工作台';
  const backupHeading = adminGuide.getByRole('heading', { name: backupTitle });
  await desktop.getByRole('navigation', { name: '本页目录' }).getByRole('link', { name: backupTitle }).press('Enter');
  assert.match(new URL(desktop.url()).hash, /^#manual=admin\/maintain-service$/);
  await desktop.waitForFunction(() => document.activeElement?.textContent === '运行和备份本机工作台');

  await desktop.route('**/api/{projects,tasks}', route => route.abort());
  const blockedProjects = desktop.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/projects');
  await desktop.reload();
  await blockedProjects;
  await backupHeading.waitFor();
  await desktop.waitForFunction(() => document.activeElement?.textContent === '运行和备份本机工作台');
  const backupBounds = await backupHeading.boundingBox();
  assert.ok(backupBounds && backupBounds.y >= 0 && backupBounds.y < 900, '刷新章节链接应定位到正文');
  assert.equal(await desktop.getByRole('alert').count(), 0);
  await desktop.goBack();
  await desktop.goBack();
  await userGuide.getByRole('heading', { name: '新建 Issue' }).waitFor();

  await mobile.goto(`${url}/#task=${selected.id}`);
  await mobile.getByRole('heading', { name: selected.title, exact: true }).waitFor();
  await mobile.getByRole('navigation', { name: '工作台导航' }).getByRole('button', { name: '使用手册' }).click();
  await mobile.getByRole('article', { name: '普通用户手册' }).waitFor();
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await mobile.getByRole('button', { name: '返回 Issues', exact: true }).click();
  const row = mobile.getByRole('button').filter({ has: mobile.getByText(selected.title, { exact: true }) });
  await row.waitFor();
  assert.equal(await row.getAttribute('aria-current'), 'true');
  assert.deepEqual(pageErrors, []);
});

test('重型面板首次打开才加载脚本，加载失败后仍可切换阶段', async t => {
  const { browser, selected, url } = await startWorkbench(t);
  const page = await browser.newPage();
  await page.goto(`${url}/#task=${selected.id}`);
  const overview = page.getByRole('heading', { name: 'Issue 推进', exact: true });
  await overview.waitFor();

  const release = Promise.withResolvers();
  t.after(release.resolve);
  const requests = [];
  await page.route('**/assets/*.js', async route => {
    requests.push(route.request().url());
    await release.promise;
    await route.abort();
  });
  await page.getByRole('tab', { name: '实现', exact: true }).click();
  await page.getByText('正在加载当前面板…', { exact: true }).waitFor();
  assert.ok(requests.length > 0, '打开实现阶段才请求面板脚本');
  assert.equal(await page.getByRole('heading', { name: selected.title, exact: true }).isVisible(), true);
  release.resolve();
  await page.getByRole('alert').filter({ hasText: '暂时无法显示这里的内容' }).waitFor();
  await page.getByRole('tab', { name: '推进', exact: true }).click();
  await overview.waitFor();
});

test('人工完成前显示具体待验收项，刷新仍可从待处理找到并核对原状态', async t => {
  const { browser, url, store } = await startWorkbench(t);
  const record = payload => withActor('local-operator', () => store.work.record({
    project: store.project.id, requestId: crypto.randomUUID(), ...payload }));
  const first = await record({ title: '渠道筛选复核', goal: '验证状态与验收', kind: 'next_step', attention: 'acceptance', text: '核对停用渠道' });
  const { task } = first;
  const ref = { taskId: task.id, scopeVersion: task.scopeVersion };
  const page = await browser.newPage();
  page.setDefaultTimeout(8500);
  const button = name => page.getByRole('button', { name, exact: true });
  const row = page.locator('.task-row').filter({ hasText: task.title });
  await page.goto(url + '/#task=' + task.id);
  await button('编辑 Issue').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Issue 状态').selectOption('completed');
  await dialog.getByRole('alert').filter({ hasText: '核对停用渠道' }).waitFor();
  await button('保存').click();
  await dialog.waitFor({ state: 'hidden' });
  await page.reload();
  await button('待处理').click();
  await row.click();
  assert.deepEqual(await row.locator('.status').allTextContents(), ['已完成', '待验收']);
  const section = page.getByRole('region', { name: '工作记录' });
  await section.getByText('核对停用渠道', { exact: true }).waitFor();
  if (process.env.MO_ACCEPTANCE_SCREENSHOT) await page.screenshot({ path: process.env.MO_ACCEPTANCE_SCREENSHOT });
  const failed = await record({ ...ref, kind: 'correction', replaces: first.recordId, resolved: true, reason: '负责人反馈',
    text: '停用渠道仍然可选', acceptanceResult: 'failed' });
  await page.reload();
  await section.getByText(/验收未通过 · 停用渠道仍然可选/).waitFor();
  const retry = await record({ ...ref, kind: 'next_step', attention: 'acceptance', recheckOf: failed.recordId, text: '复核停用渠道' });
  await record({ ...ref, kind: 'correction', replaces: retry.recordId, resolved: true,
    text: '已隐藏', reason: '负责人确认', acceptanceResult: 'passed' });
  await page.reload();
  await button('待处理').click();
  assert.equal(await row.count(), 0);
  await button('已完成').click();
  assert.deepEqual(await row.locator('.status').allTextContents(), ['已完成']);
});

test('空项目到试读按角色给入口，390 像素下读取失败可重试且切项目不继承资料', async t => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const distDir = await resolveDistDir(root, true);
  const f = await start(t, { distDir });
  const peer = 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72';
  const api = async (path, data) => {
    const method = data ? 'POST' : 'GET';
    const response = await fetch(f.url(path), { method, headers: { ...headersFor(f.signed(path, { htm: method })),
      Origin: hostedOrigin, 'X-MarchingOn-Client': 'workbench', 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const result = await response.json();
    assert.equal(response.ok, true, JSON.stringify(result.error));
    return result;
  };
  let { teams: [team] } = await api('/api/teams', { action: 'create', name: '首次接入', requestId: randomUUID() });
  async function change(command) {
    team = (await api('/api/teams', { ...command, teamId: team.id, version: team.version, requestId: randomUUID() })).teams[0];
  }
  await change({ action: 'addMember', subject: peer, name: '成员乙' });
  await change({ action: 'saveGroup', name: '复核组', subjects: [peer] });
  await change({ action: 'createProject', name: '待补充项目' });
  await change({ action: 'createProject', name: '资料已就绪' });
  const [empty, ready] = team.projects;
  await change({ action: 'grant', projectId: ready.id, kind: 'member', target: peer, role: 'Viewer' });
  await change({ action: 'grant', projectId: ready.id, kind: 'group', target: team.groups[0].id, role: 'Viewer' });
  await api(`/api/mono/${ready.id}?project=${ready.id}`, { base: 1, manual: [{ id: 'overview', summary: '可读规则', scope: '订单', content: '保留历史渠道编号。' }] });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  for (const page of [desktop, phone]) page.setDefaultTimeout(8500);
  let fail = true;
  let retries = 0;
  let writes = 0;
  async function gateway(page, sub) {
    await page.route('**/*', async route => {
      const request = route.request();
      const { origin, pathname, search } = new URL(request.url());
      if (origin !== new URL(f.url('/')).origin) return route.abort();
      const isApi = pathname.startsWith('/api/');
      if (isApi && request.method() !== 'GET') writes++;
      if (sub && pathname === `/api/mono/${ready.id}`) {
        retries++;
        if (fail) return route.fulfill({ status: 503, json: { error: { message: '隔离实例暂不可读' } } });
      }
      const signed = isApi ? headersFor(f.signed(pathname + search, { htm: request.method(), ...(sub && { sub }), avatar_url: undefined })) : {};
      const headers = { ...request.headers(), ...signed, origin: hostedOrigin };
      await route.fulfill({ response: await route.fetch({ headers }) });
    });
  }
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  await gateway(desktop);
  const responses = [];
  desktop.on('response', response => {
    const path = new URL(response.url()).pathname;
    responses.push(`${response.status()} ${path}`);
  });
  desktop.on('pageerror', error => responses.push(error.message));
  await desktop.goto(f.url(`/tasks?project=${empty.id}`));
  await desktop.getByRole('heading', { name: '先准备项目资料' }).waitFor().catch(async error => {
    throw new Error([error.message, ...responses, await desktop.locator('body').innerText()].join('\n'));
  });
  if (process.env.MO_GUIDANCE_DESKTOP) await desktop.screenshot({ path: process.env.MO_GUIDANCE_DESKTOP });
  await button(desktop, '前往补充资料').press('Enter');
  await button(desktop, '补充项目规则').waitFor();
  await desktop.goto(f.url(`/agents?project=${empty.id}`));
  await desktop.getByText('当前项目使用已发布资料。可以接入外部 Agent，本工作台未为此项目配置执行宿主。').waitFor();
  await desktop.reload();
  await desktop.getByRole('heading', { name: 'Agent 接入', exact: true }).waitFor();
  await gateway(phone, peer);
  await phone.goto(f.url(`/tasks?project=${ready.id}`));
  await phone.getByText('隔离实例暂不可读').waitFor();
  await button(phone, '核对当前角色').press('Enter');
  const sources = phone.getByRole('list', { name: '我的授权来源' });
  await sources.getByText('用户组授权 · 复核组 · 观察者').waitFor();
  assert.deepEqual((await sources.getByRole('listitem').allTextContents()).map(item => item.trim()).sort(),
    ['个人授权 · 成员乙 · 观察者', '用户组授权 · 复核组 · 观察者']);
  await phone.goBack();
  await phone.getByText('隔离实例暂不可读').waitFor();
  assert.equal(await phone.locator(':focus').innerText(), '核对当前角色');
  fail = false;
  const before = retries;
  await button(phone, '重新读取项目资料').press('Enter');
  await phone.getByText('隔离实例暂不可读').waitFor({ state: 'hidden' });
  await phone.getByText('可以先读资料或在已连接的外部 Agent 中提问，无需创建 Issue。').waitFor();
  assert.equal(retries, before + 1);
  assert.equal(await button(phone, '新建 Issue').isDisabled(), true);
  if (process.env.MO_GUIDANCE_MOBILE) await phone.screenshot({ path: process.env.MO_GUIDANCE_MOBILE });
  await button(phone, '查阅项目手册').press('Enter');
  await phone.getByRole('button', { name: /^可读规则/ }).press('Enter');
  await phone.getByText('保留历史渠道编号。').waitFor();
  assert.equal(await button(phone, '编辑').count(), 0);
  await phone.reload();
  await phone.getByRole('button', { name: /^可读规则/ }).press('Enter');
  await phone.getByText('保留历史渠道编号。').waitFor();
  await desktop.goto(f.url(`/mono?project=${ready.id}`));
  await desktop.getByText('保留历史渠道编号。').waitFor();
  await desktop.goto(f.url(`/mono?project=${empty.id}`));
  await button(desktop, '补充项目规则').waitFor();
  assert.equal(await desktop.getByText('保留历史渠道编号。').count(), 0);
  assert.equal(writes, 0);
});


test('本机接入按宿主检查结果指路，工程设置未就绪时仍保留手册和外部 Agent', async t => {
  let installed = true;
  const runManager = { capabilities: async () => ({ host: { id: 'codex', installed, mode: 'analysis-only' }, roles: [] }) };
  const { browser, url, store } = await startWorkbench(t, { runManager });
  const saved = await fetch(`${url}/api/mono/${store.project.id}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
    body: JSON.stringify({ base: 0, manual: [{ id: 'overview', summary: '本机项目规则', scope: '核对接入', content: '查看已发布的分析依据。' }],
      workflows: [{ id: 'analysis', title: '项目分析', appliesTo: '核对本机项目', keywords: ['分析'], inputs: ['工作目标'], completion: '保存分析依据',
        steps: [{ id: 'read', instruction: '阅读项目规则', entries: ['overview'], outputs: ['分析记录'] }] }] }) });
  assert.equal(saved.status, 201, await saved.text());
  const page = await browser.newPage();
  page.setDefaultTimeout(8500);
  await page.goto(`${url}/agents`);
  await page.getByText('检测到本机分析宿主。工程操作还需核对项目绑定和当前权限。', { exact: true }).waitFor();
  await page.getByRole('combobox', { name: '接入模式' }).selectOption('mono');
  await page.locator('.mo-command code').filter({ hasText: '--mono' }).waitFor();
  installed = false;
  await page.reload();
  await page.getByText('本机分析宿主尚未就绪或未能核实。仍可用外部 Agent 读取已发布资料。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '项目手册', exact: true }).click();
  await page.getByRole('heading', { name: '手册目录' }).waitFor();
});
