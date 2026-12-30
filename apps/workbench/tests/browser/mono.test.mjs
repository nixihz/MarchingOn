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
