import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { quiverReadbackFixture } from '../quiver-readback-fixture.mjs';

test('任务页区分靶场查询失败，刷新后核对原绑定且不重查靶场', async t => {
  const distDir = await mkdtemp(join(tmpdir(), 'marchingon-quiver-ui-'));
  t.after(() => rm(distDir, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  await build({ root, configFile: join(root, 'vite.config.ts'), logLevel: 'error', build: { outDir: distDir } });
  const fixture = await quiverReadbackFixture(t, { distDir });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const openChecks = async () => {
    await page.getByRole('tab', { name: '实现', exact: true }).click();
    await page.getByRole('button', { name: '检查与预览', exact: true }).click();
  };
  await page.goto(`${fixture.url}/#task=${fixture.task.id}`);
  await openChecks();
  const panel = page.getByRole('region', { name: '靶场非生产运行' });
  await panel.getByLabel('靶场运行号').fill('73');
  await panel.getByRole('button', { name: '查询并绑定' }).click();
  await panel.getByRole('alert').filter({ hasText: '不代表运行失败' }).waitFor();
  assert.equal(await panel.getByRole('heading', { name: /靶场运行 #/ }).count(), 0);
  await page.route('**/quiver-readback', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(), 201);
    await route.fulfill({ response, body: '{' });
  });
  await panel.getByLabel('靶场运行号').fill('75');
  await panel.getByRole('button', { name: '查询并绑定' }).click();
  await panel.getByText('还不能确认本机是否已保存。', { exact: false }).waitFor();
  const storageKey = `marchingon:quiver-readback:${fixture.task.id}`;
  const original = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), storageKey);
  fixture.store.patchTask(fixture.task.id, { version: original.version + 1, title: '靶场回读原任务，已修改标题' });
  await page.evaluate(({ key, command }) => sessionStorage.setItem(key, JSON.stringify(command)),
    { key: storageKey, command: { ...original, version: original.version + 1 } });
  await page.reload();
  await openChecks();
  await panel.getByRole('heading', { name: '靶场运行 #75' }).waitFor();
  await panel.getByRole('button', { name: '核对原绑定请求' }).click();
  await panel.getByRole('alert').filter({ hasText: '还不能确认本机是否已保存' }).waitFor({ timeout: 3500 });
  assert.equal(await panel.getByRole('button', { name: '核对原绑定请求' }).count(), 1);
  await page.evaluate(({ key, command }) => sessionStorage.setItem(key, JSON.stringify(command)),
    { key: storageKey, command: original });
  await page.reload();
  await openChecks();
  await panel.getByRole('heading', { name: '靶场运行 #75' }).waitFor();
  await panel.getByRole('button', { name: '核对原绑定请求' }).click();
  await panel.getByText('已保存靶场历史观测，未触发运行。').waitFor();
  await panel.getByText('查看运行依据与作业', { exact: true }).click();
  await panel.getByText('regression', { exact: true }).waitFor();
  await panel.getByText('只读回看已结束的运行。', { exact: false }).waitFor();
  assert.equal((await fixture.calls()).length, 2);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(errors, []);
  if (process.env.MARCHINGON_UI_EVIDENCE_DIR) {
    await panel.screenshot({ path: join(process.env.MARCHINGON_UI_EVIDENCE_DIR, 'quiver-readback-390.png') });
  }
});
