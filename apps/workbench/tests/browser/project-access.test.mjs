import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { headersFor, hostedOrigin, issuer, start } from '../hosted-identity-fixture.mjs';

test('成员管理可在桌面和窄屏核对变更与历史', async t => {
  const distDir = await mkdtemp(join(tmpdir(), 'marchingon-members-ui-'));
  t.after(() => rm(distDir, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  await build({ root, mode: 'hosted', logLevel: 'error', build: { outDir: distDir, emptyOutDir: true, minify: false } });
  const f = await start(t, { distDir, accessConfig: { issuer, bootstrapOwner: 'ops', groups: [
    { id: 'ops', name: '项目管理组', claim: 'fixture-group' }, { id: 'qa', name: '质量保障组', claim: 'testing' },
  ] } });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let groups = ['fixture-group'];
  await page.route('**/*', async route => {
    const request = route.request();
    const { origin, pathname, search } = new URL(request.url());
    if (origin !== new URL(f.url('/')).origin) return route.abort();
    const signed = pathname.startsWith('/api/') ? headersFor(f.signed(pathname + search, {
      htm: request.method(), groups, avatar_url: undefined,
    })) : {};
    await route.fulfill({ response: await route.fetch({ headers: { ...request.headers(), ...signed, origin: hostedOrigin } }) });
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const select = page.getByRole('combobox', { name: '项目角色', exact: true });
  async function confirm(version) {
    await button('核对变更').press('Enter');
    await button('确认变更').press('Enter');
    await page.getByText('变更已记录 · 版本 ' + version, { exact: true }).waitFor();
    await page.getByText(new RegExp('^v' + version + ' · ')).waitFor();
  }
  await page.goto(f.url('/tasks'));
  await button('成员与权限').click();
  await button('调整项目管理组').click();
  assert.equal(await select.isDisabled(), true);
  await page.getByRole('combobox', { name: '用户组', exact: true }).selectOption('qa');
  await select.selectOption('Member');
  await confirm(2);
  const old = f.store.createTask({ projectId: f.projectId, title: '原工作台测试任务' });
  const link = f.url(`/tasks#task=${old.id}`);
  groups = ['testing'];
  await page.goto(link);
  await page.reload();
  await page.getByRole('heading', { name: old.title }).waitFor();
  assert.equal(await button('删除 Issue').count(), 0);
  groups = ['fixture-group'];
  await page.reload();
  await button('删除 Issue').click();
  await page.getByText(/所有原本可见的成员/).waitFor();
  await button('取消').click();
  assert.equal(f.store.getTask(old.id).version, old.version);
  await page.setViewportSize({ width: 320, height: 740 });
  await button('删除 Issue').click();
  await button('确认删除').click();
  await page.getByText('Issue 已删除。', { exact: true }).waitFor();
  assert.throws(() => f.store.getTask(old.id), { code: 'task_not_found' });
  await page.goto(f.url('/tasks#members'));
  await button('调整质量保障组').click();
  await select.selectOption('Viewer');
  await confirm(3);
  await page.reload();
  await page.getByText(/成员 → 观察者/).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  groups = ['testing'];
  await page.reload();
  await page.getByText('质量保障组 · 观察者').waitFor();
  assert.equal(await page.getByText('权限变更记录').count(), 0);
  assert.equal(await button('调整项目管理组').count(), 0);
  await button('返回 Issues').click();
  assert.equal(await button('新建 Issue').isDisabled(), true);
  groups = ['fixture-group'];
  await page.goto(f.url('/tasks#members'));
  await page.reload();
  await button('调整质量保障组').click();
  await select.selectOption('');
  await confirm(4);
  assert.equal(await button('调整质量保障组').count(), 0);
  await page.getByText(/观察者 → 未关联/).waitFor();

  // 任务接口先返回临时错误时，后到的项目拒绝也必须清除原有管理员视图。
  const gate = Promise.withResolvers();
  await page.route('**/api/tasks', route => route.fulfill({ status: 503, json: { error: { message: '任务暂不可用' } } }));
  await page.route('**/api/projects', async route => {
    await gate.promise;
    await route.fulfill({ status: 403, json: { error: { message: '项目权限已撤销' } } });
  });
  const failure = page.waitForResponse(response => response.url().endsWith('/api/tasks') && response.status() === 503);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await failure;
  gate.resolve();
  await page.getByText('项目权限已撤销').waitFor();
  assert.equal(await page.getByText('权限变更记录').count(), 0);
  assert.deepEqual(errors, []);
});
