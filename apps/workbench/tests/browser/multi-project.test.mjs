import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { headersFor, hostedOrigin, issuer, start } from '../hosted-identity-fixture.mjs';

const button = (root, name) => root.getByRole('button', { name, exact: true });
const heading = (root, name) => root.getByRole('heading', { name, exact: true });
const trigger = (page, name) => button(page, `切换项目：${name}`);
const projectId = page => new URL(page.url()).searchParams.get('project');

async function workspace(t, { width = 1440, accessConfig, hosted = false, mcpGroups, webGroups } = {}) {
  const distDir = process.env.MARCHINGON_WORKSPACE_DIST || fileURLToPath(new URL('../../dist/', import.meta.url));
  const f = await start(t, { hosted, enableProjectImports: true, distDir, accessConfig, mcpGroups });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width, height: 850 } });
  page.setDefaultTimeout(8500);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  function gateway(path, method) {
    return { origin: hostedOrigin, ...headersFor(f.signed(path, { htm: method, avatar_url: undefined, ...(webGroups && { groups: webGroups() }) })) };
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

test('网页维护复用中心四个模块，校验版本、删除边界和归档恢复', async t => {
  const { page, api, url, projectId, errors } = await workspace(t);
  const { project } = await api('/api/projects?project=' + projectId, { name: '上线核对', requestId: randomUUID() });
  const endpoint = path => `/api/${path}?project=${project.id}`;
  const tab = name => page.getByRole('tab', { name, exact: true }).click();
  const click = name => button(page, name).click();
  const dialog = page.getByRole('dialog');
  const fill = (name, value) => dialog.getByLabel(name).fill(value);
  const submit = async name => {
    await button(dialog, name).click();
    await dialog.waitFor({ state: 'hidden' });
  };
  const confirm = async name => {
    await fill('操作原因', '核对本次上线准备情况');
    await submit(name);
  };
  await page.goto(url(`/?project=${project.id}#reuse=knowledge`));
  const writes = [];
  await page.route('**/api/knowledge', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push(route.request().postDataJSON());
    const response = await route.fetch();
    if (writes.length === 1) return route.abort();
    await route.fulfill({ response });
  });
  await click('新建项目文档');
  await fill('文档标题', '上线条件');
  await fill('文档正文', '核对备份时间。');
  await button(dialog, '保存文档').click();
  await button(dialog, '核对同一次请求').waitFor();
  await page.reload();
  await click('新建项目文档');
  await submit('核对同一次请求');
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0], writes[1]);
  assert.equal((await api(endpoint('knowledge'))).sources.length, 1);
  await page.unroute('**/api/knowledge');
  await heading(page, '上线条件').waitFor();
  await click('修订文档');
  await fill('文档正文', '核对备份和回滚方案。');
  await submit('保存新修订');
  await click('修订文档');
  assert.equal(await dialog.getByLabel('文档正文').inputValue(), '核对备份和回滚方案。');
  const { sources: [source] } = await api(endpoint('knowledge'));
  await api(endpoint(`knowledge/${source.id}/revise`), { title: source.title, content: '远端修订后的正文。', version: source.version, requestId: randomUUID() });
  await fill('文档正文', '本地待保存内容');
  await button(dialog, '保存新修订').click();
  await dialog.getByRole('alert').filter({ hasText: '刷新记录' }).waitFor();
  assert.equal(await dialog.getByLabel('文档正文').inputValue(), '本地待保存内容');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await click('刷新记录');
  await click('修订文档');
  assert.equal(await dialog.getByLabel('文档正文').inputValue(), '远端修订后的正文。');
  await submit('保存新修订');
  await click('删除文档');
  assert.equal(await button(dialog, '取消').evaluate(el => document.activeElement === el), true);
  await button(dialog, '取消').click();
  assert.equal(await button(page, '删除文档').evaluate(el => document.activeElement === el), true);
  assert.equal((await api(endpoint('knowledge'))).sources.length, 1);
  await click('新建项目文档');
  await fill('文档标题', '误建文档');
  await fill('文档正文', '临时内容');
  await submit('保存文档');
  await heading(page, '误建文档').waitFor();
  await click('删除文档');
  await confirm('确认删除文档');
  await heading(page, '上线条件').waitFor();
  await page.getByLabel('评审人声明').fill('值班人');
  await page.getByLabel('维护者声明').fill('发布组');
  await page.getByLabel('评审有效期').fill('2099-12-30T10:00');
  await page.getByLabel('适用范围与评审依据').fill('确认上线前检查项');
  await click('提交评审');
  await page.locator('.reuse-detail .result-pass').waitFor();
  assert.equal(await button(page, '删除文档').count(), 0);
  await tab('能力评测');
  await page.getByLabel('维护者声明').fill('运维');
  await click('登记当前固定版本');
  await click('编辑维护信息');
  await fill('维护者声明', '发布组');
  await fill('版本说明', '交付前检查');
  await submit('保存维护信息');
  await page.locator('.reuse-facts dd').filter({ hasText: '交付前检查' }).waitFor();
  await click('删除候选版本');
  await submit('确认删除候选');
  await page.getByText('该能力尚未登记固定版本。').waitFor();
  assert.equal((await api(endpoint('capability-versions'))).versions.length, 0);
  await tab('Builder 上手');
  await click('从模板开始上手');
  await click('新建模板草稿');
  await page.getByRole('checkbox', { name: /上线条件/ }).check();
  await click('保存模板草稿');
  await click('基于此模板创建新版本');
  await page.getByLabel('模板名称').fill('临时发布检查');
  await click('保存模板草稿');
  await heading(page, '临时发布检查').waitFor();
  assert.equal((await api(endpoint('templates'))).templates[0].revision, 2);
  await page.getByRole('button', { name: /项目资料与验收.*模板版本 1/ }).click();
  assert.equal(await button(page, '基于此模板创建新版本').count(), 0);
  await page.getByRole('button', { name: /临时发布检查.*模板版本 2/ }).click();
  await click('删除草稿');
  await confirm('确认删除草稿');
  await heading(page, '项目资料与验收').waitFor();
  await page.getByLabel('维护原因').fill('确认发布检查');
  await page.getByLabel('我已核对模板与所选来源，可以向项目成员共享').check();
  await click('核对并冻结模板');
  await page.getByLabel('Builder 声明').fill('原声明');
  await page.getByLabel('任务标题').fill('发布核对');
  await click('创建任务并开始上手');
  await heading(page, '发布核对').waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await click('复用中心');
  await tab('Builder 上手');
  await click('编辑 Builder 信息');
  await fill('Builder 声明', '值班成员');
  await fill('岗位声明', '研发');
  await confirm('保存 Builder 信息');
  await page.locator('.reuse-facts dd').filter({ hasText: '值班成员' }).waitFor();
  await click('归档上手记录');
  assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
  await confirm('确认归档');
  await heading(page, '暂无上手记录').waitFor();
  await page.getByLabel('包含已归档记录').check();
  await click('恢复上手记录');
  await confirm('确认恢复');
  await click('归档上手记录');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.getByLabel('包含已归档记录').uncheck();
  await heading(page, '发布核对').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await click('继续此 Issue');
  await heading(page, '模板资料快照').waitFor();
  await page.locator('.bundle-record > summary').waitFor();
  const { tasks } = await api(endpoint('tasks'));
  assert.deepEqual(tasks.map(task => task.owner), ['原声明']);
  assert.deepEqual(errors, []);
});

test('复用中心观察者只能阅读项目资料、模板和上手记录', async t => {
  let viewing = false;
  const { page, api, url, projectId, errors } = await workspace(t, { hosted: true,
    webGroups: () => viewing ? ['testing'] : ['fixture-group'],
    accessConfig: { issuer, bootstrapOwner: 'ops', groups: [
      { id: 'ops', name: '维护组', claim: 'fixture-group' }, { id: 'qa', name: '观察组', claim: 'testing' },
    ] },
  });
  const { project } = await api(`/api/projects?project=${projectId}`, { name: '试用项目', ownerGroupId: 'ops', requestId: randomUUID() });
  const post = (path, data) => api(`/api/${path}?project=${project.id}`, { ...data, requestId: randomUUID() });
  const { observation } = await post('knowledge', { title: '核对要求', content: '查看当前项目说明。' });
  await post('project-access', { projectId: project.id, groupId: 'qa', role: 'Viewer', version: 1 });
  const taskDefaults = { title: '核对资料', goal: '核对说明', acceptance: '提供记录' };
  await post(`knowledge/${observation.sourceId}/reviews`, { version: observation.sourceVersion, observationId: observation.id,
    decision: 'approved', reason: '核实资料', reviewer: '评审人', maintainer: '维护者', expiresAt: '2099-12-30T10:00:00Z' });
  const { template } = await post('templates', { mode: 'materials', key: 'read', name: '资料核对', intendedRole: '研发',
    taskDefaults, sourceIds: [observation.sourceId], capabilityVersionIds: [] });
  const { template: ready } = await post(`templates/${template.id}/transition`, { action: 'ready', version: template.version, reason: '核实范围' });
  await post(`templates/${template.id}/instantiate`, { ...taskDefaults, version: ready.version, builderName: '试用成员', builderRole: '研发' });
  viewing = true;
  await page.goto(url(`/?project=${project.id}#reuse=knowledge`));
  for (const [name, visible, hidden] of [
    ['知识维护', '核对要求', ['新建项目文档', '修订文档', '提交评审']],
    ['能力评测', '能力评测', ['登记当前固定版本']],
    ['项目模板', '资料核对', ['新建模板草稿', '基于此模板创建新版本', '创建任务并开始上手']],
    ['Builder 上手', '核对资料', ['从模板开始上手', '编辑 Builder 信息', '归档上手记录']],
  ]) {
    await page.getByRole('tab', { name, exact: true }).click();
    await heading(page, visible).waitFor();
    await button(page, '刷新记录').waitFor();
    for (const action of hidden) assert.equal(await button(page, action).count(), 0, action);
  }
  await button(page, '继续此 Issue').click();
  await heading(page, '模板资料快照').waitFor();
  await page.locator('.bundle-record > summary').waitFor();
  assert.deepEqual(errors, []);
});

test('复用中心用 MCP 已评审资料建立纯资料模板并进入新 Issue 和上手记录', async context => {
  const { page, api, url, projectId, errors } = await workspace(context);
  const created = await api(`/api/projects?project=${projectId}`, { name: '资料复用', requestId: randomUUID() });
  const project = created.project.id;
  const client = new Client({ name: 'reuse-browser', version: '1' });
  context.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [
    fileURLToPath(new URL('../../scripts/harness-mcp.mjs', import.meta.url)), '--port', new URL(url('/')).port,
  ] }));
  async function call(name, input) {
    const result = await client.callTool({ name, arguments: { project, ...input } });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  }
  const { observation } = await call('create_knowledge_source', { title: '预检条件', content: '检查数据库变更。', requestId: randomUUID() });
  await call('review_knowledge_source', { sourceId: observation.sourceId, version: observation.sourceVersion, observationId: observation.id,
    requestId: randomUUID(), decision: 'approved', reason: '核实预检范围', reviewer: '评审人', maintainer: '维护人',
    expiresAt: new Date(Date.now() + 86400000).toISOString() });
  await page.goto(url(`/?project=${project}#reuse=knowledge`));
  await heading(page, '预检条件').waitFor();
  await page.getByText('查看当前原文', { exact: true }).click();
  assert.equal(await page.getByRole('region', { name: '预检条件的当前原文' }).innerText(), '检查数据库变更。');
  await page.getByRole('tab', { name: '能力评测' }).click();
  await page.getByText('此项目未登记评测宿主，仅可登记人工方法。').waitFor();
  await page.getByRole('tab', { name: '项目模板' }).click();
  await page.locator('.reuse-create').click();
  await page.getByRole('checkbox', { name: /预检条件/ }).check();
  await button(page, '保存模板草稿').click();
  await page.getByLabel('维护原因').fill('按预检条件创建任务');
  const freeze = button(page, '核对并冻结模板');
  await freeze.click();
  assert.equal((await call('list_project_templates', {})).templates[0].state, 'draft');
  await page.getByLabel('我已核对模板与所选来源，可以向项目成员共享').check();
  await freeze.click();
  await page.getByLabel('Builder 声明').waitFor();
  const { templates: [frozen] } = await call('list_project_templates', {});
  const { template } = await call('get_project_template', { templateId: frozen.id });
  await api(`/api/mono/${project}?project=${project}`, { base: 1,
    workflows: [{ id: 'checks', title: '上线影响分析', appliesTo: '核对上线条件', keywords: ['分析'], inputs: ['变更范围'], templateId: template.id,
      steps: [{ id: 'inspect', instruction: '检查资料和执行条件', entries: [], capabilities: ['数据库影响检查'], outputs: ['风险清单'] }], completion: '保留证据' }] });
  await page.goto(url(`/workflows?project=${project}&workflow=checks`));
  await heading(page, '上线影响分析').waitFor();
  const methods = page.getByRole('region', { name: '流程引用的项目模板' });
  await methods.getByText('验收依据 ' + template.taskDefaults.acceptance, { exact: true }).waitFor();
  await page.getByText('数据库影响检查 · 当前项目未登记', { exact: true }).waitFor();
  await methods.getByRole('link', { name: '查看并选用此模板' }).click();
  await heading(page, template.name).waitFor();
  await page.getByLabel('Builder 声明').fill('试点成员');
  await page.getByLabel('任务标题').fill('本次预检');
  await button(page, '创建任务并开始上手').click();
  await heading(page, '本次预检').waitFor();
  await heading(page, '模板资料快照').waitFor();
  await page.locator('.bundle-record > summary').click();
  await page.locator('.source-snapshot > summary').filter({ hasText: '预检条件' }).click();
  assert.equal(await page.getByRole('region', { name: /预检条件 的固定资料/ }).innerText(), '检查数据库变更。');
  assert.equal(await page.getByRole('tablist', { name: 'Issue 阶段' }).count(), 0);
  const { instances } = await call('list_onboarding', {});
  assert.deepEqual(instances.map(item => item.title), ['本次预检']);
  await page.setViewportSize({ width: 390, height: 844 });
  await button(page, '复用中心').click();
  await page.getByRole('tab', { name: 'Builder 上手' }).click();
  await heading(page, '登记本次成果').waitFor();
  assert.equal(await heading(page, '运行任务分析').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await button(page, '继续此 Issue').click();
  await heading(page, '本次预检').waitFor();
  assert.deepEqual(errors, []);
});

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
  await page.getByRole('region', { name: '开始使用项目' }).waitFor();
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
  await page.getByText('仅创建者可打开，复制链接不会授予访问权。').waitFor();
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

test('维护者从空白手册补充规则，核对分析草稿，发布后网页与新会话复用渠道依据', async t => {
  const { page, api, url, projectId, errors } = await workspace(t);
  const { project: { id } } = await api('/api/projects?project=' + projectId, { name: '订单分析', requestId: randomUUID() });
  const open = path => page.goto(url('/' + path + '?project=' + id));
  const goal = '订单列表增加渠道筛选会影响哪些地方';
  const verify = async text => {
    await page.getByLabel('工作目标').fill(text);
    await button(page, '验证读取').click();
    return page.locator('.mo-agent pre[role=status]');
  };
  await open('agents');
  await (await verify(goal)).filter({ hasText: /项目规则待补充.*缺少适用的分析/s }).waitFor();
  await (await verify('开发渠道筛选')).filter({ hasText: '初始化提示' }).waitFor();
  await page.getByRole('link', { name: '查看项目手册' }).click();
  await button(page, '补充项目规则').click();
  await page.locator('[name=content]').fill('订单由 orders-web 展示，渠道状态由 channel-api 维护。');
  await button(page, '发布版本').click();
  await page.getByText(/已发布 v2/).waitFor();
  await page.getByRole('link', { name: '查看工作流程' }).click();
  await button(page, '使用分析流程草稿').click();
  assert.ok(await page.getByRole('checkbox', { name: '项目说明' }).isChecked());
  const current = () => api('/api/mono/' + id + '?project=' + id);
  assert.equal((await current()).revision, 2);
  await button(page, '发布版本').click();
  await heading(page, '需求分析').waitFor();
  await open('agents');
  await (await verify(goal)).filter({ hasText: /需求分析 v3.*手册 v2.*overview · 可读/s }).waitFor();
  await (await verify('实现渠道筛选')).filter({ hasText: /功能开发 v1.*overview · 可读/s }).waitFor();
  assert.equal((await api('/api/tasks?project=' + id)).tasks.length, 0);
  assert.deepEqual(errors, []);
});

test('桌面与窄屏核对指令复制失败可手动选择和重试，复制不宣称已连接', async t => {
  const { page, api, url, projectId, errors } = await workspace(t);
  const { project: { id } } = await api('/api/projects?project=' + projectId, { name: '接入验证', requestId: randomUUID() });
  const writes = [];
  page.on('request', req => { if (req.method() !== 'GET') writes.push(req.url()); });
  await page.addInitScript(() => {
    let fail = true;
    Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) {
      if (fail) { fail = false; throw new Error('拒绝'); }
      window.copied = text;
    } } });
  });
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 860 });
    await page.goto(url('/agents?project=' + id));
    await button(page, '复制核对指令').click();
    const prompt = page.getByLabel('只读核对指令');
    assert.ok(await prompt.evaluate(input => input.selectionStart === 0 && input.selectionEnd === input.value.length));
    await button(page, '重试复制').click();
    await page.getByText(/指令已复制/).waitFor();
    const copied = await page.evaluate(() => window.copied);
    assert.ok(copied.includes(id));
    assert.match(copied, /discover_workflows.*connection.instance/s);
    assert.doesNotMatch(copied, /Bearer |mo_mcp_|Authorization|http_headers/);
    assert.doesNotMatch(await page.locator('body').innerText(), /连接成功|已连接/);
    assert.ok(await page.locator('.mo-pane').evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.getByText('连接异常时如何恢复').click();
    await page.getByText(/401 表示/).waitFor();
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});

test('隔离端到端：空项目补齐依据，成员换客户端跨日接续，人工完成后按原记录验收', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-29T04:00:00Z') });
  let member = false;
  const { page, api, url, projectId, errors } = await workspace(t, { hosted: true,
    mcpGroups: () => ['analysts'], webGroups: () => member ? ['analysts'] : ['fixture-group'],
    accessConfig: { issuer, bootstrapOwner: 'ops', groups: [
      { id: 'ops', name: '维护组', claim: 'fixture-group' }, { id: 'qa', name: '分析组', claim: 'analysts' },
    ] },
  });
  const { project: { id: project } } = await api('/api/projects?project=' + projectId,
    { name: '隔离订单项目', ownerGroupId: 'ops', requestId: randomUUID() });
  await api('/api/project-access?project=' + project, { projectId: project, groupId: 'qa', role: 'Member',
    requestId: randomUUID(), version: 1 });
  const { token } = await api('/api/mcp-tokens', { name: '隔离演练', days: '7' });
  async function connect(name) {
    const client = new Client({ name, version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url('/api/mcp')), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    t.after(() => client.close());
    return async (tool, args = {}, expectedError) => {
      const result = await client.callTool({ name: tool, arguments: { project, ...args } });
      assert.equal(result.isError ? result.structuredContent.code : undefined, expectedError, tool);
      return result.structuredContent;
    };
  }
  const open = view => page.goto(url('/' + view + '?project=' + project));
  const goal = '订单列表增加渠道筛选会影响哪些地方';
  member = true;
  await open('mono');
  await page.getByText(/项目规则待补充/).waitFor();
  assert.equal(await button(page, '补充项目规则').count(), 0);
  const empty = await connect('first');
  const discovery = await empty('discover_workflows', { goal });
  assert.deepEqual(discovery.connection.roles, ['Member']);
  assert.deepEqual(discovery.gaps.map(item => item.status), ['unmaintained', 'missing_workflow']);
  assert.equal((await empty('get_context', { goal: '实现渠道筛选' })).gaps[0].status, 'unmaintained');
  member = false;
  await open('mono');
  await button(page, '补充项目规则').click();
  await page.locator('[name=content]').fill('orders-web 维护订单列表。channel-api 提供渠道状态。停用渠道的展示范围待运营确认。');
  await button(page, '发布版本').click();
  await page.getByText(/已发布 v2/).waitFor();
  await open('workflows');
  await button(page, '使用分析流程草稿').click();
  await button(page, '发布版本').click();
  await heading(page, '需求分析').waitFor();
  const first = await connect('analysis');
  const context = await first('get_context', { goal });
  const { basis } = context;
  assert.deepEqual(basis, { manualVersion: 2, workflowId: 'analysis', workflowVersion: 3 });
  const review = await first('get_context', { goal: '跑一遍刚才实现的流程，看看还有哪些问题，顺便规划下一阶段' });
  assert.equal(review.workflow.id, 'analysis');
  const develop = await first('get_context', { goal: '实现渠道筛选' });
  assert.equal(develop.workflow.id, 'develop');
  assert.deepEqual(develop.references, context.references);
  const [ref] = context.references;
  const entry = await first('get_mono_entry', { id: ref.id, version: ref.version });
  assert.match(entry.content, /orders-web.*channel-api.*待运营确认/);
  assert.equal(entry.sha256, ref.sha256);
  assert.equal((await first('list_my_work')).total, 0);
  assert.deepEqual((await first('project_options')).engineeringTargets, []);
  const resume = { query: '继续昨天的工作' };
  assert.equal((await first('resume_work', resume)).status, 'no_match');
  const analysis = 'orders-web 需增加筛选控件，并与 channel-api 核对状态。停用渠道是否可选待运营确认。';
  const saved = await first('record_progress', { basis, kind: 'artifact', title: '渠道筛选', goal, text: analysis,
    reference: ref.path + ' v' + ref.version + ' SHA-256 ' + ref.sha256, requestId: randomUUID() });
  const scope = { taskId: saved.task.id, scopeVersion: saved.task.scopeVersion, basis };
  const pending = await first('record_progress', { ...scope, kind: 'next_step', text: '验收渠道筛选范围',
    attention: 'acceptance', requestId: randomUUID() });
  t.mock.timers.setTime(Date.parse('2026-12-30T04:00:00Z'));
  const next = await connect('next-day');
  await next('record_progress', { title: '会员积分', goal: '核对积分', kind: 'progress', text: '今日新建', requestId: randomUUID() });
  const found = await next('resume_work', resume);
  assert.equal(found.task.id, scope.taskId);
  assert.deepEqual(found.basis, basis);
  assert.equal(found.artifacts[0].text, analysis);
  assert.equal(found.next[0].id, pending.recordId);
  assert.equal((await next('get_mono_entry', { id: ref.id, version: found.basis.manualVersion })).content, entry.content);
  await next('update_task', { taskId: scope.taskId, version: pending.task.version, status: 'completed' }, 'completion_pending');
  member = true;
  await open('tasks');
  const row = page.locator('.task-row').filter({ hasText: '渠道筛选' });
  await row.click();
  await button(page, '编辑 Issue').click();
  await page.getByLabel('Issue 状态').selectOption('completed');
  await page.getByRole('alert').filter({ hasText: '验收渠道筛选范围' }).waitFor();
  await button(page, '保存').click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.reload();
  await button(page, '待处理').click();
  await row.click();
  assert.deepEqual(await row.locator('.status').allTextContents(), ['已完成', '待验收']);
  const waiting = (await next('list_my_work')).items[0];
  assert.equal(waiting.status, 'completed');
  assert.equal(waiting.unresolved[0].id, pending.recordId);
  const close = { ...scope, requestId: randomUUID(), kind: 'correction', replaces: pending.recordId,
    resolved: true, reason: '隔离样本中负责人确认范围', text: '负责人通过', acceptanceResult: 'passed' };
  const result = await next('record_progress', close);
  assert.equal((await next('record_progress', close)).recordId, result.recordId);
  const done = await next('resume_work', { taskId: scope.taskId });
  assert.equal(done.group, '已完成');
  assert.equal(done.history.length, 3);
  await page.reload();
  await button(page, '已完成').click();
  await row.waitFor();
  assert.deepEqual(await row.locator('.status').allTextContents(), ['已完成']);
  t.mock.timers.setTime(Date.parse('2026-12-31T04:00:00Z'));
  const many = await next('resume_work', resume);
  assert.equal(many.status, 'ambiguous');
  assert.deepEqual(many.candidates.map(item => item.title).sort(), ['会员积分', '渠道筛选']);
  assert.deepEqual(errors, []);
});

test('流程缺口能跳到知识维护，Issue 经网页确认切换正式依据并保留原记录', async t => {
  const { page, api, url, projectId, errors } = await workspace(t);
  const { project } = await api('/api/projects?project=' + projectId, { name: '渠道复核浏览器试点', requestId: randomUUID() });
  const endpoint = path => `/api/${path}?project=${project.id}`;
  const title = '渠道筛选口径';
  const { observation: a } = await api(endpoint('knowledge'), { title, content: 'A 旧版原文', requestId: randomUUID() });
  const source = `knowledge/${a.sourceId}`;
  const review = (observation, decision) => api(endpoint(`${source}/reviews`), { version: observation.sourceVersion,
    observationId: observation.id, requestId: randomUUID(), decision, reviewer: '渠道维护者', reason: '浏览器核对',
    maintainer: '渠道负责人', expiresAt: new Date(Date.now() + 86400000).toISOString() });
  const reviewed = await review(a, 'approved');
  const entry = { id: 'channel', summary: title, scope: '订单', sourceId: a.sourceId };
  const workflow = { id: 'analysis', title: '渠道影响分析', appliesTo: '分析订单', keywords: ['分析'], inputs: [],
    steps: [{ id: 'inspect', instruction: '核对渠道规则', entries: [entry.id], decisions: [], outputs: ['范围'] }], completion: '写明依据' };
  await api(endpoint(`mono/${project.id}`), { base: 1, manual: [entry], workflows: [workflow] });
  const { task } = await api(endpoint('work/records'), { project: project.id, title: '复核渠道资料', goal: '分析渠道规则', kind: 'progress',
    basis: { manualVersion: 2, workflowId: 'analysis', workflowVersion: 2 }, text: 'A 原进展', requestId: randomUUID() });
  const { observation: b } = await api(endpoint(`${source}/revise`), { version: reviewed.source.version, title, content: 'B 新版原文', requestId: randomUUID() });
  const withdrawn = await review(b, 'withdrawn');
  await page.goto(url(`/workflows?project=${project.id}&workflow=analysis`));
  await heading(page, workflow.title).waitFor();
  await page.getByText(/来源已撤回或无权访问/).waitFor();
  assert.equal(await page.getByText('B 新版原文', { exact: true }).count(), 0);
  await page.getByRole('link', { name: '查看来源与维护建议' }).click();
  await heading(page, title).waitFor();
  await page.getByText('流程 v2 · 步骤 inspect · 条目 channel').waitFor();
  await page.getByText('报告资料缺口', { exact: true }).click();
  await page.getByLabel('可公开说明').fill('请补充启用渠道的筛选口径。');
  await page.getByLabel('我确认说明可向当前项目成员公开').check();
  await button(page, '提交缺口说明').click();
  await page.getByText('记录已保存，已请求回读当前状态。').waitFor();
  await button(page, `打开 ${task.taskCode ?? task.title}`).click();
  await heading(page, task.title).waitFor();
  await page.getByText('核对原依据与当前版本', { exact: true }).click();
  await page.getByText('评审已撤回 · channel').waitFor();
  assert.equal(await page.getByLabel('采用当前正式依据').count(), 0);
  const { source: current } = await api(endpoint(source));
  assert.equal(current.proposals.length, 1);
  assert.ok(current.version > withdrawn.source.version);
  await review({ ...b, sourceVersion: current.version }, 'approved');
  await api(endpoint(`mono/${project.id}`), { base: 2, manual: [entry] });
  await button(page, '重新核对资料').click();
  await page.getByLabel('采用当前正式依据').check();
  await page.getByLabel('复核说明').fill('核对 B 的评审和当前发布版本。');
  await page.getByLabel('我已核对版本，并确认保存本次选择').check();
  await button(page, '保存复核结果').click();
  await page.getByRole('region', { name: '工作记录' }).getByText('确认采用当前正式依据', { exact: true }).waitFor();
  await page.reload();
  await page.getByText('核对原依据与当前版本', { exact: true }).click();
  await page.getByText('上次确认采用新版 · 核对 B 的评审和当前发布版本。').waitFor();
  await page.getByText('查看其他记录').click();
  await page.getByText('A 原进展', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});
