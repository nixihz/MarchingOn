import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createApp } from '../../server/app.mjs';
import { createContextSources } from '../../server/context-sources.mjs';
import { openStore } from '../../server/store.mjs';
import { initializeMono } from '../../server/mono.mjs';

async function openManual(t) {
  const projectRoot = fileURLToPath(new URL('../../../../', import.meta.url));
  const store = openStore({ dbPath: ':memory:', projectRoot });
  const sources = createContextSources({ projectRoot });
  await initializeMono(store, sources);
  const server = createApp({ store, distDir: fileURLToPath(new URL('../../dist/', import.meta.url)) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(done => server.close(done));
    store.close();
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const button = name => page.getByRole('button', { name, exact: true });
  const fill = (name, text) => page.locator('[name="' + name + '"]').fill(text);
  await page.goto('http://127.0.0.1:' + server.address().port);
  await button('新建 Issue').first().waitFor();
  await button('项目手册').click();
  assert.equal(new URL(page.url()).pathname, '/mono');
  await page.getByRole('heading', { name: 'MarchingOn 产品定义' }).waitFor();
  return { page, button, fill, errors, store };
}

test('四层五步流程在宽屏借用正文两侧留白，编辑和阅读均完整显示末列', async t => {
  const { page, button, fill, errors } = await openManual(t);
  await page.setViewportSize({ width: 2100, height: 1300 });
  await button('工作流程').click();
  await button('新建流程').click();
  await fill('title', '上线流程');
  await fill('id', 'go-live');
  await fill('scope', '生产上线');
  await fill('keywords', '发布');
  await fill('completion', '完成验证');
  for (const [i, title] of ['核对版本', '业务验收', '部署', '确认部署成功', '异常恢复'].entries()) {
    if (i) await button('添加步骤').click();
    await fill(i + '-instruction', title);
    await fill(i + '-outputs', title + '记录');
    if (i) await page.locator(`[name="${i}-depends"]`).nth(Math.min(i - 1, 2)).check();
  }
  const graph = page.locator('.mo-dag-scroll');
  async function checkWidth() {
    await page.waitForFunction(() => document.querySelector('.mo-dag-scroll')?.clientWidth > 840);
    assert.ok(await graph.evaluate(el => el.scrollWidth === el.clientWidth && el.scrollHeight === el.clientHeight));
    assert.ok(await page.locator('.mo-pane').evaluate(el => el.scrollWidth === el.clientWidth));
  }
  await checkWidth();
  await button('发布版本').click();
  await page.locator('article .mo-dag').waitFor();
  await checkWidth();
  assert.equal(await page.locator('article').evaluate(el => el.clientWidth), 840);
  await page.setViewportSize({ width: 1350, height: 960 });
  await page.waitForFunction(() => document.querySelector('.mo-dag-canvas').offsetHeight > 500);
  assert.ok(await graph.evaluate(el => el.scrollWidth === el.clientWidth));
  await page.setViewportSize({ width: 2100, height: 1300 });
  await checkWidth();
  assert.deepEqual(errors, []);
});

test('流程依赖图预览和发布一致，条件回跳不计入依赖，窄屏可定位', async t => {
  const { page, button, fill, errors, store } = await openManual(t);
  await page.setViewportSize({ width: 1500, height: 960 });
  await button('工作流程').click();
  await button('新建流程').click();
  await fill('title', '检索增强生成');
  await fill('id', 'rag');
  await fill('scope', '根据项目手册回答问题');
  await fill('keywords', '知识问答');
  await fill('completion', '回答附有来源');
  const titles = ['检索相关文档', '提取证据', '核对来源', '生成带引用的回答'];
  const parents = [[], [1], [1], [1, 2, 3]];
  for (const [i, title] of titles.entries()) {
    if (i) await button('添加步骤').click();
    await fill(i + '-instruction', title);
    await fill(i + '-outputs', title + '结果');
    const inputs = page.locator(`[name="${i}-depends"]`);
    assert.equal(await inputs.count(), i);
    for (const n of parents[i]) await inputs.nth(n - 1).check();
  }
  await page.locator('fieldset summary').last().click();
  await fill('3-branches', 'step-1 | 证据不足');
  const graph = page.getByRole('region', { name: '步骤依赖图' });
  assert.equal(await graph.locator('svg > path').count(), 5);
  assert.equal(await graph.locator('marker path[fill="none"][stroke-linecap="round"]').count(), 2);
  await button('添加步骤').click();
  await graph.locator('.mo-dag-canvas button').last().click();
  await button('移除步骤').last().click();
  await button('添加步骤').click();
  assert.equal(await graph.locator('[aria-pressed=true]').count(), 0);
  await button('移除步骤').last().click();
  await graph.locator('button').nth(2).click();
  await button('定位步骤 3').click();
  assert.equal(await page.evaluate(() => document.activeElement.name), '2-instruction');
  await button('发布版本').click();
  await page.getByText('证据不足 → step-1').waitFor();
  assert.deepEqual(store.mono.read().workflows.find(f => f.id === 'rag').steps.map(s => s.dependsOn),
    parents.map(ids => ids.map(id => 'step-' + id)));
  assert.equal(await graph.locator('svg > path').count(), 5);
  await graph.locator('button').nth(3).press('Enter');
  await graph.getByText(/前置：1、2、3/).waitFor();
  assert.ok(await graph.locator('svg').evaluate(svg => {
    const { x, y, width, height } = svg.viewBox.baseVal;
    return [...svg.querySelectorAll(':scope > path')].every(line => {
      const box = line.getBBox();
      return line.getAttribute('d').includes('C') && box.x >= x && box.y >= y &&
        box.x + box.width <= x + width && box.y + box.height <= y + height;
    });
  }));
  await page.setViewportSize({ width: 320, height: 740 });
  await page.waitForFunction(() => document.querySelector('.mo-dag-canvas').offsetHeight > 300);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
  const details = page.locator('.mo-steps li strong');
  assert.deepEqual(await details.allTextContents(), [titles[3]]);
  assert.equal(await page.getByText('回答附有来源').count(), 0);
  await graph.locator('button').nth(1).click();
  assert.deepEqual(await details.allTextContents(), [titles[1]]);
  await button('显示全部步骤').click();
  assert.deepEqual(await details.allTextContents(), titles);
  await graph.locator('button').first().click();
  await graph.locator('button').first().click();
  assert.deepEqual(await details.allTextContents(), titles);
  assert.deepEqual(errors, []);
});

test('工作台保存知识分支，刷新后核对变更和代码依据，再合入主干', async t => {
  const { page, button, fill, errors, store } = await openManual(t);
  await button('新建知识分支').click();
  await fill('name', '上传说明');
  await fill('links', 'web feature/upload\napi feature/import');
  await button('创建分支').click();
  await button('新建文档').click();
  await fill('title', '上传规则');
  await fill('id', 'upload');
  await fill('scope', '订单');
  await fill('content', '上传前检查订单号。');
  await button('保存到分支').click();
  await page.getByText('上传前检查订单号。').waitFor();
  assert.equal(store.mono.read().revision, 1);
  await page.reload();
  await button('分支变更').click();
  await page.getByText('web · feature/upload').waitFor();
  await fill('evidence', 'web !21、api !42 已合并');
  page.once('dialog', dialog => dialog.accept());
  await button('合入主干').click();
  await page.getByText(/已合入主干 v2/).first().waitFor();
  assert.equal(store.mono.read().entries.find(item => item.id === 'upload').content, '上传前检查订单号。');
  assert.deepEqual(errors, []);
});

test('从任务首页进入项目手册，编辑、发布、查看历史并用新流程读取文档', async t => {
  const { page, button, fill, errors } = await openManual(t);
  await button('新建文档').click();
  await fill('title', '模板规则');
  page.once('dialog', dialog => dialog.dismiss());
  await button('工作流程').click();
  assert.equal(await page.locator('[name="title"]').inputValue(), '模板规则');
  assert.equal(new URL(page.url()).pathname, '/mono');
  await fill('id', 'templates');
  await fill('scope', '范围');
  await fill('content', '模板由各项目维护。');
  await button('发布版本').click();
  await page.getByText('模板由各项目维护。').waitFor();
  await button('编辑').click();
  await fill('content', '模板可跨项目共享。');
  await button('发布版本').click();
  await page.getByText('模板可跨项目共享。').waitFor();
  await button('版本记录').click();
  await page.getByRole('button', { name: /^v2/ }).click();
  await page.getByText('模板由各项目维护。').waitFor();
  await button('回到当前版本').click();
  await page.getByText('模板可跨项目共享。').waitFor();
  await button('工作流程').click();
  await button('新建流程').click();
  await fill('title', '模板核对');
  await fill('id', 'check-template');
  await fill('scope', '适合模板核对');
  await fill('keywords', '模板核对');
  await fill('instructions', '先查看已有规则');
  await fill('outputFormat', '按项目列出');
  await fill('notes', '保留来源');
  await fill('0-instruction', '核对模板归属');
  await fill('0-outputs', '归属说明');
  await page.getByLabel('模板规则').check();
  await fill('completion', '形成可核对的归属说明');
  await button('发布版本').click();
  await page.getByText('核对模板归属').waitFor();
  await page.getByText('先查看已有规则').waitFor();
  await page.getByText('按项目列出').waitFor();
  await page.getByText('保留来源').waitFor();
  await button('编辑').click();
  await fill('completion', '说明共享范围');
  await button('发布版本').click();
  await page.getByText('说明共享范围').waitFor();
  assert.equal(new URL(page.url()).pathname, '/workflows');
  await page.reload();
  await button('新建流程').waitFor();
  await button('Agent 接入').click();
  assert.equal(new URL(page.url()).pathname, '/agents');
  await page.goBack();
  await button('新建流程').waitFor();
  await page.goForward();
  const command = page.locator('.mo-command code');
  assert.doesNotMatch(await command.innerText(), /--mono/);
  await page.getByLabel('接入模式').selectOption('mono');
  assert.match(await command.innerText(), /--mono/);
  await page.getByLabel('工作目标').fill('模板核对');
  await button('验证读取').click();
  await page.getByText(/templates · 可读/).waitFor();
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 780 });
    await button('工作流程').click();
    await page.getByRole('button', { name: /^模板核对/ }).click();
    await page.getByText('说明共享范围').waitFor();
    await button('模板规则').click();
    await page.getByText('模板可跨项目共享。').waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await button('返回目录').click();
  }
  await button('Issues').click();
  await button('新建 Issue').first().waitFor();
  assert.deepEqual(errors, []);
});

test('个人进展在首页按待办排序，展示可见范围与历史记录', async t => {
  const projectRoot = fileURLToPath(new URL('../../../../', import.meta.url));
  const store = openStore({ dbPath: ':memory:', projectRoot });
  const server = createApp({ store, distDir: fileURLToPath(new URL('../../dist/', import.meta.url)) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    store.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const add = async input => {
    const response = await fetch(url + '/api/work/records', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
      body: JSON.stringify({ project: store.project.id, ...input }),
    });
    assert.equal(response.status, 200);
    return (await response.json()).task;
  };
  const task = await add({ requestId: 'step-0001', title: '渠道筛选', goal: '渠道规则分析',
    kind: 'next_step', text: '确认是否包含停用渠道', attention: 'decision' });
  await add({ requestId: 'step-0002', title: '导出方案', goal: '分析导出格式', kind: 'progress', text: '已确认范围' });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 820 } });
  page.setDefaultTimeout(5000);
  await page.goto(url);
  const rows = page.locator('.task-row');
  await rows.first().waitFor();
  assert.match(await rows.first().innerText(), /渠道筛选/);
  await page.getByRole('button', { name: '待处理', exact: true }).click();
  assert.equal(await rows.count(), 1);
  await rows.first().click();
  await page.getByText('个人可见', { exact: true }).waitFor();
  await page.getByText('个人工作记录', { exact: true }).waitFor();
  assert.equal(await page.getByRole('tablist', { name: 'Issue 阶段' }).count(), 0);
  const panel = page.getByRole('region', { name: '工作接续' });
  await panel.getByText('待决定').waitFor();
  await panel.locator('summary').click();
  await panel.locator('li').getByText('确认是否包含停用渠道').waitFor();
  assert.equal(new URL(page.url()).hash, '#task=' + task.id);
  await add({ requestId: 'step-0003', taskId: task.id, scopeVersion: task.scopeVersion,
    kind: 'progress', text: '已取得历史订单样本' });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await panel.getByText('进展 · 已取得历史订单样本', { exact: true }).waitFor();
  assert.equal(await panel.locator('details').evaluate(element => element.open), true);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});
