import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { headersFor, hostedOrigin, issuer, start } from '../hosted-identity-fixture.mjs';

const button = (root, name) => root.getByRole('button', { name, exact: true });
const heading = (root, name) => root.getByRole('heading', { name, exact: true });
const trigger = (page, name) => button(page, `切换项目：${name}`);
const projectId = page => new URL(page.url()).searchParams.get('project');

async function workspace(t, { width = 1440, accessConfig, hosted = false } = {}) {
  const distDir = process.env.MARCHINGON_WORKSPACE_DIST || fileURLToPath(new URL('../../dist/', import.meta.url));
  const f = await start(t, { hosted, enableProjectImports: true, distDir, accessConfig });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 850 } });
  page.setDefaultTimeout(8500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  function gateway(path, method) {
    return { origin: hostedOrigin, ...headersFor(f.signed(path, { htm: method, avatar_url: undefined })) };
  }
  if (hosted) await page.route('**/*', async route => {
    const request = route.request();
    const { origin, pathname, search } = new URL(request.url());
    if (origin !== new URL(f.url('/')).origin) return route.abort();
    const headers = { ...request.headers(), ...gateway(pathname + search, request.method()) };
    await route.fulfill({ response: await route.fetch({ headers }) });
  });
  async function api(path, input) {
    const method = input === undefined ? 'GET' : 'POST';
    const response = await fetch(f.url(path), {
      method, headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench', ...(hosted ? gateway(path, method) : {}) },
      body: JSON.stringify(input),
    });
    const result = await response.json();
    assert.ok(response.ok, `${path}: ${JSON.stringify(result.error)}`);
    return result;
  }
  return { ...f, page, api, errors };
}

for (const width of [1440, 390]) test(`我的任务按编号定位（${width}px）`, async t => {
  const { page, api, url, projectId, errors } = await workspace(t, { width });
  await api('/api/tasks', { projectId, title: '第一条' });
  await api('/api/tasks', { projectId, title: '引用 #100' });
  await page.goto(url('/tasks'));
  const rows = page.locator('.task-row');
  await rows.nth(1).waitFor();
  assert.match(await rows.filter({ hasText: '第一条' }).innerText(), /#100 ·/);
  const search = page.getByLabel('搜索 Issue');
  await search.fill('#100');
  assert.deepEqual(await rows.locator('strong').allTextContents(), ['第一条']);
  await search.fill('101');
  assert.deepEqual(await rows.locator('strong').allTextContents(), ['引用 #100']);
  await search.fill('#999');
  assert.equal(await rows.count(), 0);
  assert.deepEqual(errors, []);
});

async function choose(page, name) {
  const toggle = page.getByRole('button', { name: /^切换项目：/ });
  const menu = page.getByRole('dialog', { name: '切换项目', exact: true });
  await toggle.click();
  await menu.waitFor();
  const [anchor, popup] = await Promise.all([toggle.boundingBox(), menu.boundingBox()]);
  const gap = popup.y - anchor.y - anchor.height;
  assert.ok(gap >= 0 && gap <= 12 && Math.abs(popup.x - anchor.x) <= 6, '菜单应贴合触发按钮下沿');
  assert.ok(popup.x >= 0 && popup.x + popup.width <= page.viewportSize().width);
  await button(menu, name).click();
}

async function createDialog(page, name) {
  await choose(page, '创建项目');
  const dialog = page.getByRole('dialog', { name: '创建项目', exact: true });
  await dialog.getByLabel('项目名称').fill(name);
  return dialog;
}

test('从旧任务创建并进入独立项目：仅关联所选资料，刷新、切换与历史导航隔离任务和手册', async t => {
  const { page, api, url, projectId: original, errors } = await workspace(t);
  const { task: old } = await api('/api/tasks', { projectId: original, title: '原工作台的待办' });
  await api(`/api/mono/${original}`, {
    base: 0, manual: [{ id: 'rules', summary: '原项目规则', scope: '开发', content: '只用于原工作台。' }],
    workflows: [{ id: 'develop', title: '原项目开发', appliesTo: '原工作台', keywords: ['开发'], inputs: [],
      steps: [{ id: 'check', entries: ['rules'], instruction: '核对旧规则', outputs: ['结果'] }], completion: '已核对' }],
  });
  const upload = (name, content) => api('/api/project-imports', { requestId: randomUUID(), name,
    source: '合成的历史快照', shared: true, files: [{ path: 'AGENTS.md', content }] });
  const { project: snapshot } = await upload('platform-admin', '# 示例开发规范\n使用已登记的权限规则。');
  await upload('未关联的资料', '# 其他项目规范');
  const writes = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === 'POST' && ['/api/project-imports', '/api/projects'].includes(path))
      writes.push({ path, input: request.postDataJSON() });
  });

  const oldLink = url(`/#task=${old.id}`);
  await page.goto(oldLink);
  await heading(page, old.title).waitFor();
  await page.getByLabel('搜索 Issue').fill('原工作台');
  const dialog = await createDialog(page, 'platform-admin');
  await dialog.getByLabel('关联已有资料').selectOption(snapshot.id);
  await button(dialog, '创建并进入').click();
  await trigger(page, 'platform-admin').waitFor();
  await button(page, '创建第一个 Issue').waitFor();
  const target = projectId(page);
  assert.ok(target && target !== original && target !== snapshot.id);
  assert.equal(new URL(page.url()).hash, '');
  assert.match(await page.locator('.breadcrumb').innerText(), /platform-admin/);
  assert.equal(await page.getByLabel('搜索 Issue').inputValue(), '');
  assert.equal(await page.getByText(old.title, { exact: true }).count(), 0);
  assert.deepEqual(writes.map(entry => entry.path), ['/api/projects'], '关联现有资料无需重复上传');
  assert.equal(writes[0].input.importId, snapshot.id);
  assert.equal(writes[0].input.importDigest, snapshot.digest);

  const title = '核对示例权限';
  await button(page, '新建 Issue').click();
  const create = page.getByRole('dialog', { name: '新建 Issue' });
  await create.getByLabel('Issue 名称').fill(title);
  await button(create, '创建 Issue').click();
  await heading(page, title).waitFor();
  await page.locator('.workflow-body[aria-busy="false"]').waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await page.getByText('检查代码环境', { exact: true }).count(), 0);
  assert.match(await page.locator('[data-workflow-step="context"]').innerText(), /待选资料/);
  await page.getByRole('tab', { name: '上下文' }).click();
  await page.getByRole('option', { name: /platform-admin/ }).waitFor({ state: 'attached' });
  assert.equal(await page.getByRole('combobox', { name: '只读资料版本' }).inputValue(), '');
  const { tasks } = await api(`/api/tasks?project=${target}`);
  assert.deepEqual(tasks.map(task => [task.projectId, task.title]), [[target, title]]);
  assert.equal(new URL(page.url()).hash, `#task=${tasks[0].id}`);
  assert.deepEqual((await api(`/api/tasks?project=${original}`)).tasks.map(task => task.id), [old.id]);
  await page.reload();
  await heading(page, title).waitFor();
  assert.equal(projectId(page), target);

  await button(page, '项目接入').click();
  await heading(page, 'platform-admin').waitFor();
  assert.equal(await heading(page, '未关联的资料').count(), 0);
  await page.getByText(/资料范围 · 1 项/).click();
  await page.getByText(snapshot.digest, { exact: true }).waitFor();
  await button(page, '复用中心').click();
  await page.locator('.reuse-facts dd').filter({ hasText: 'AGENTS.md' }).waitFor();
  await button(page, '采集当前来源').click();
  await page.getByText(/^当前采集 /).waitFor();
  await button(page, '工作流程').click();
  await heading(page, '功能开发').waitFor();
  await button(page, 'Agent 接入').click();
  await page.getByText(`MarchingOn 项目：${target}`, { exact: true }).waitFor();
  await page.getByLabel('工作目标').fill('开发权限功能');
  await button(page, '验证读取').click();
  await page.getByRole('status').filter({ hasText: /功能开发 v1.*手册 v1/ }).waitFor();
  await button(page, '项目手册').click();
  await heading(page, '示例开发规范').waitFor();
  await button(page, '新建文档').click();
  const draft = page.locator('.mo-editor [name="title"]');
  await draft.fill('尚未发布的修改');
  page.once('dialog', prompt => prompt.dismiss());
  await choose(page, 'MarchingOn');
  assert.equal(await draft.inputValue(), '尚未发布的修改');
  assert.equal(projectId(page), target);
  await page.keyboard.press('Escape');
  page.once('dialog', prompt => prompt.accept());
  await button(page, '取消').click();
  await choose(page, 'MarchingOn');
  await heading(page, '原项目规则').waitFor();
  assert.equal(new URL(page.url()).pathname, '/mono');
  assert.equal(await heading(page, '示例开发规范').count(), 0);
  await page.goBack();
  await heading(page, '示例开发规范').waitFor();
  await page.goForward();
  await heading(page, '原项目规则').waitFor();
  await button(page, '工作流程').click();
  await heading(page, '原项目开发').waitFor();

  await page.goto(oldLink);
  await heading(page, old.title).waitFor();
  await trigger(page, 'MarchingOn').waitFor();
  await page.locator('.task-rows[aria-busy="false"]').waitFor();
  // 留住原项目的一次焦点刷新，直到目标项目已经可用。旧请求允许被取消，不能再改写当前列表。
  const gate = Promise.withResolvers();
  await page.route(u => u.pathname === '/api/tasks', async route => {
    const response = await route.fetch();
    await gate.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  try {
    const refreshing = page.waitForRequest(request => new URL(request.url()).pathname === '/api/tasks');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await refreshing;
    await choose(page, 'platform-admin');
    await heading(page, title).waitFor();
  } finally {
    gate.resolve();
    await page.unrouteAll({ behavior: 'wait' });
  }
  assert.equal(new URL(page.url()).hash, '');
  assert.deepEqual(await page.locator('.task-row strong').allTextContents(), [title]);
  assert.deepEqual(errors, []);
});

test('320px 窄屏可指定负责人组，新项目不继承原项目的其他组和审计', async t => {
  const { page, api, url, projectId: original, errors } = await workspace(t, { width: 320,
    accessConfig: { issuer: 'local', localGroupIds: ['ops'], bootstrapOwner: 'ops', groups: [
      { id: 'ops', name: '管理组', claim: 'ops' }, { id: 'qa', name: '质量组', claim: 'qa' },
    ] },
  });
  await api('/api/project-access', { projectId: original, version: 1, requestId: randomUUID(), groupId: 'qa', role: 'Member' });
  await page.goto(url('/tasks#members'));
  await button(page, '调整质量组').waitFor();
  const name = '新的独立项目空间与窄屏布局核对';
  const dialog = await createDialog(page, name);
  await dialog.getByLabel('负责人组').selectOption('ops');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await button(dialog, '创建并进入').click();
  await trigger(page, name).waitFor();
  await button(page, '成员与权限').click();
  await button(page, '调整管理组').waitFor();
  assert.equal(await button(page, '调整质量组').count(), 0);
  assert.equal(await page.getByText(/^v2 · /).count(), 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await choose(page, 'MarchingOn');
  await button(page, '调整质量组').click();
  assert.equal(await page.getByRole('combobox', { name: '项目角色', exact: true }).inputValue(), 'Member');
  await page.getByText(/^v2 · /).waitFor();
  assert.equal(new URL(page.url()).hash, '#members');
  assert.deepEqual(errors, []);
});

test('撤权后立即清空当前项目，两种响应顺序都能切回仍有权的项目', async t => {
  const { page, api, url, projectId: original, errors } = await workspace(t, { hosted: true,
    accessConfig: { issuer, bootstrapOwner: 'ops', groups: [
      { id: 'ops', name: '管理组', claim: 'fixture-group' }, { id: 'qa', name: '质量组', claim: 'testing' },
    ] },
  });
  await api('/api/tasks', { projectId: original, title: '原项目任务' });
  for (const delayed of ['projects', 'tasks', 'manual']) {
    const { project } = await api(`/api/projects?project=${original}`, {
      ownerGroupId: 'ops', requestId: randomUUID(), name: `临时项目-${delayed}`,
    });
    const { task } = await api('/api/tasks', { projectId: project.id, title: '即将撤权的任务' });
    await page.goto(url(`/?project=${project.id}#task=${task.id}`));
    await heading(page, task.title).waitFor();
    await page.locator('.workflow-body[aria-busy="false"]').waitFor();
    if (delayed === 'manual') {
      await button(page, '项目手册').click();
      await button(page, '新建知识分支').click();
      await page.getByLabel('知识分支名称').fill('旧权限下的草稿');
    }
    const role = (version, groupId, role) => api('/api/project-access', {
      projectId: project.id, requestId: randomUUID(), version, groupId, role,
    });
    await role(1, 'qa', 'Owner');
    await role(2, 'ops', null);
    if (delayed === 'manual') {
      await button(page, '创建分支').click();
      await trigger(page, '选择项目').waitFor();
      assert.equal(await page.getByLabel('知识分支名称').count(), 0);
      continue;
    }
    const gate = Promise.withResolvers();
    await page.route(`**/api/${delayed}`, async route => { await gate.promise; await route.fallback(); }, { times: 1 });
    const denied = page.waitForResponse(response => response.url().endsWith('/api/tasks') && response.status() === 403);
    try {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await heading(page, task.title).waitFor({ state: 'detached' });
      assert.equal(await page.getByText(task.title, { exact: true }).count(), 0);
    } finally { gate.resolve(); }
    await denied;
    await trigger(page, '选择项目').waitFor();
    await choose(page, 'MarchingOn');
    await heading(page, '原项目任务').waitFor();
    assert.equal(projectId(page), original);
    assert.deepEqual((await api('/api/projects')).projects.map(item => item.id), [original]);
  }
  await page.unrouteAll({ behavior: 'wait' });
  assert.deepEqual(errors, []);
});

test('关联到已有项目丢失回执后，刷新仍展示原目标，同一次重放不上传或新建', async t => {
  const { page, api, url, projectId: original, errors } = await workspace(t, { width: 320 });
  const { project: source } = await api('/api/project-imports', { name: '管理台资料', requestId: randomUUID(),
    shared: true, source: '合成的历史快照', files: [{ path: 'PROJECT.md', content: '# 项目范围' }] });
  const { project } = await api(`/api/projects?project=${original}`, { name: 'platform-admin', requestId: randomUUID() });
  const writes = [];
  page.on('request', request => {
    if (request.method() === 'POST') writes.push({ path: new URL(request.url()).pathname, input: request.postDataJSON() });
  });
  await page.route('**/api/project-links', async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    await route.fulfill({ response, body: '{' });
  }, { times: 1 });
  await page.goto(url(`/?project=${original}#projects`));
  await button(page, '关联到项目').click();
  const target = page.getByRole('combobox', { name: '目标项目' });
  await target.selectOption(project.id);
  await button(page, '关联并进入').click();
  await button(page, '核对同一次请求').waitFor();
  await page.reload();
  await button(page, '关联到项目').click();
  assert.equal(await target.inputValue(), project.id);
  assert.equal(await target.isDisabled(), true);
  await button(page, '核对同一次请求').click();
  await trigger(page, project.name).waitFor();
  await heading(page, source.name).waitFor();
  assert.equal(projectId(page), project.id);
  assert.equal(await button(page, '关联到项目').count(), 0);
  assert.deepEqual(writes.map(item => item.path), ['/api/project-links', '/api/project-links']);
  assert.deepEqual(writes[0].input, writes[1].input);
  assert.equal(writes[1].input.importDigest, source.digest);
  assert.equal((await api('/api/projects')).projects.length, 2);
  assert.deepEqual(errors, []);
});

test('切换工作区、设置短码、复制与刷新短链接，窄屏移动草稿后原链接保持可用', async t => {
  const { page, api, url, errors } = await workspace(t, { hosted: true });
  async function setup(name, names) {
    const change = input => api('/api/teams', { requestId: randomUUID(), ...input }).then(data => data.teams.find(item => item.name === name));
    let team = await change({ action: 'create', name });
    for (const project of names) team = await change({ action: 'createProject', teamId: team.id, version: team.version, name: project });
    return team;
  }
  const demo = await setup('示例团队', ['搜索', '订单']);
  const [a, b] = demo.projects;
  const content = await setup('内容', ['阅读']);
  const [other] = content.projects;
  const create = async (project, title) => (await api('/api/tasks?project=' + project.id, { projectId: project.id, title })).task;
  const first = await create(a, '定位本条任务');
  await create(a, '同项目的另一条任务');
  await create(other, '阅读任务');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(url('/?project=' + other.id));
  await page.locator('.task-row').filter({ hasText: '阅读任务' }).waitFor();
  await trigger(page, '阅读').click();
  await page.getByRole('combobox', { name: '切换工作区' }).selectOption(demo.id);
  await page.locator('.task-row').filter({ hasText: '定位本条任务' }).waitFor();
  assert.equal(await page.getByText('阅读任务').count(), 0);
  await trigger(page, '搜索').click();
  const menu = page.getByRole('dialog', { name: '切换项目' });
  await button(menu, '工作区设置').click();
  const settings = page.getByRole('dialog', { name: '工作区设置' });
  await settings.getByLabel('路径标识').fill('API');
  await settings.getByLabel('Issue 编号前缀').fill('DEMO');
  await button(settings, '保存设置').click();
  assert.match(await settings.innerText(), /路径标识「api」是系统保留名称/);
  await settings.getByLabel('路径标识').fill('Demo');
  await settings.getByLabel('Issue 编号前缀').fill('1demo');
  await button(settings, '保存设置').click();
  assert.equal(await settings.getByLabel('Issue 编号前缀').getAttribute('aria-invalid'), 'true');
  await settings.getByLabel('路径标识').fill(content.slug.toUpperCase());
  await settings.getByLabel('Issue 编号前缀').fill('demo');
  await button(settings, '保存设置').click();
  await settings.getByText(/路径标识已被其他工作区使用/).waitFor();
  assert.equal(await settings.getByLabel('路径标识').inputValue(), content.slug);
  assert.equal((await api('/api/teams')).teams.find(team => team.id === demo.id).slug, demo.slug);
  await settings.getByLabel('路径标识').fill('Demo');
  assert.equal(await settings.locator('code').innerText(), '/demo/DEMO-100');
  await button(settings, '保存设置').click();
  await settings.waitFor({ state: 'hidden' });
  await page.reload();
  assert.equal(await settings.getByLabel('路径标识').inputValue(), 'demo');
  assert.equal(await settings.getByLabel('Issue 编号前缀').inputValue(), 'DEMO');
  await button(settings, '取消').click();
  await trigger(page, '搜索').click();
  await button(menu, '工作区设置').click();
  await button(settings, '取消').click();
  await button(page, '返回 Issues').click();
  await page.getByLabel('搜索 Issue').fill('demo-100');
  await page.locator('.task-row').click();
  const link = url('/demo/DEMO-100');
  assert.equal(page.url(), link);
  if (process.env.MARCHINGON_LINK_SCREENSHOTS) {
    await button(page, '刷新进度').waitFor();
    await page.screenshot({ path: process.env.MARCHINGON_LINK_SCREENSHOTS + '/task.png' });
  }
  await button(page, '复制 Issue 链接 DEMO-100').click();
  await page.getByText('已复制 Issue 链接').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), link);
  await page.reload();
  await heading(page, '定位本条任务').waitFor();
  assert.equal(page.url(), link);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(url('/?project=' + other.id));
  await trigger(page, '阅读').waitFor();
  await page.goto(link);
  await heading(page, '定位本条任务').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  if (process.env.MARCHINGON_LINK_SCREENSHOTS) await page.screenshot({ path: process.env.MARCHINGON_LINK_SCREENSHOTS + '/mobile.png' });
  await button(page, '移动到项目').click();
  const dialog = page.getByRole('dialog', { name: '移动到项目' });
  await dialog.getByLabel('目标项目').selectOption(b.id);
  await button(dialog, '确认移动').click();
  await trigger(page, '订单').waitFor();
  await heading(page, '定位本条任务').waitFor();
  assert.equal(page.url(), link);
  await button(page, '返回 Issue 列表').click();
  assert.equal(projectId(page), b.id);
  for (const base of ['/', '/?project=' + b.id]) {
    await page.goto(url(base + '#task=' + first.id));
    await page.getByText(/工作区 Issue 仅支持短链接/).waitFor();
    assert.equal(await page.locator('#task-title').count(), 0);
  }
  await page.goto(url(first.taskPath));
  await page.getByRole('alert').waitFor();
  assert.equal(await page.locator('.task-row, #task-title').count(), 0);
  await page.goto(url('/demo/XYZ-100'));
  await page.getByRole('alert').waitFor();
  assert.equal(await page.locator('.task-row, #task-title').count(), 0);
  assert.deepEqual(errors, []);
});
