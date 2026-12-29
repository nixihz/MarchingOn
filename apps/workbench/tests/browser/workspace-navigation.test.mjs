import assert from 'node:assert/strict';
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

async function startWorkbench(t, { hosted = false, initialTask } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-workspace-ui-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const externalDist = hosted ? '' : process.env.MARCHINGON_WORKSPACE_DIST;
  const distDir = externalDist || join(directory, 'dist');
  if (!externalDist) {
    await build({ root, configFile: join(root, 'vite.config.ts'), mode: hosted ? 'hosted' : undefined,
      logLevel: 'error', build: { outDir: distDir } });
  }
  const store = openStore({ projectRoot: directory, dbPath: join(directory, 'workbench.sqlite') });
  const addTask = title => store.createTask({ projectId: store.project.id, title, goal: '让任务可继续推进', acceptance: '原任务仍可访问' });
  addTask('验证列表返回位置');
  addTask('检查另一项工作');
  for (let index = 1; index <= 16; index++) addTask(`额外任务 ${index}`);
  const selected = initialTask ? store.createTask({ projectId: store.project.id, ...initialTask }) : store.listTasks().at(-1);
  const projectSetupManager = createProjectSetupManager({ store, registry: { list: () => [] } });
  const server = createApp({ store, distDir, projectSetupManager });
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

test('已归档筛选可叠加编号搜索、打开详情并切回全部', async t => {
  const { browser, selected, url, store } = await startWorkbench(t);
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const filter = name => page.getByRole('button', { name, exact: true });
  const search = page.getByRole('searchbox', { name: '搜索 Issue' });
  const rows = page.locator('.task-row');
  await page.goto(`${url}/tasks`);
  await filter('已归档').click();
  await page.getByText('暂无已归档 Issue。').waitFor();
  store.patchTask(selected.id, { version: selected.version, status: 'archived' });
  const tasks = store.listTasks();
  const unarchived = tasks.find(task => task.status !== 'archived');
  await page.reload();
  await filter('已归档').click();
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1);
  assert.equal(await rows.locator('.status').innerText(), '已归档');
  await search.fill(`#${unarchived.taskNumber}`);
  await page.getByText('没有符合条件的 Issue。').waitFor();
  await search.fill(`#${selected.taskNumber}`);
  await rows.click();
  await page.getByRole('heading', { name: selected.title, exact: true }).waitFor();
  await search.fill('');
  await page.setViewportSize({ width: 320, height: 800 });
  await page.getByRole('button', { name: '返回 Issue 列表', exact: true }).click();
  assert.equal(await filter('已归档').getAttribute('aria-pressed'), 'true');
  assert.ok(await page.locator('.filters').evaluate(el => el.scrollWidth <= el.clientWidth));
  assert.ok(await rows.locator('.status').evaluate(el => {
    const style = getComputedStyle(el);
    return parseFloat(style.borderRadius) >= el.offsetHeight / 2 && style.whiteSpace === 'nowrap'
      && el.parentElement.scrollWidth <= el.parentElement.clientWidth;
  }));
  await filter('全部').click();
  assert.equal(await rows.count(), tasks.length);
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
