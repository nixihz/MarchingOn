import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { headersFor, hostedOrigin, start } from '../hosted-identity-fixture.mjs';

test('320px 个人 MCP 接入可从键盘创建、复制两种配置、关闭重开及撤销', async t => {
  const distDir = await mkdtemp(join(tmpdir(), 'marchingon-hosted-mcp-ui-'));
  t.after(() => rm(distDir, { recursive: true, force: true }));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  await build({ root, mode: 'hosted', logLevel: 'error', build: { outDir: distDir, emptyOutDir: true, minify: false } });
  const f = await start(t, { distDir });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 740 }, permissions: ['clipboard-read', 'clipboard-write'] });
  await page.route('**/*', async route => {
    const request = route.request();
    const { origin, pathname, search } = new URL(request.url());
    if (origin !== new URL(f.url('/')).origin) return route.abort();
    const method = request.method();
    const signed = pathname.startsWith('/api/') ? headersFor(f.signed(`${pathname}${search}`, {
      htm: method, display_name: '用于核对窄屏操作的长用户姓名', avatar_url: undefined,
    })) : {};
    // 临时服务使用平台 Origin 做来源校验，测试签名和请求都只在回环地址内流转。
    await route.fulfill({ response: await route.fetch({ headers: { ...request.headers(), ...signed, origin: hostedOrigin } }) });
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  assert.equal((await page.goto(f.url('/tasks'))).status(), 200);
  const opener = page.getByRole('button', { name: 'MCP 接入', exact: true });
  await opener.waitFor({ timeout: 5000 });
  await opener.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'MCP 接入' });
  await dialog.getByText('还没有个人 Token。').waitFor();
  await dialog.getByLabel('Token 名称').fill('隔离浏览器');
  await dialog.getByLabel('有效期').selectOption('1');
  await dialog.getByRole('button', { name: '生成 Token' }).press('Enter');
  await dialog.getByRole('heading', { name: '已生成「隔离浏览器」' }).waitFor();
  await dialog.getByRole('button', { name: '复制配置' }).press('Enter');
  await dialog.getByText('配置已复制。').waitFor();
  const codex = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(codex.includes(`url = "${f.url('/api/mcp')}"`));
  const token = /Bearer (mo_mcp_[A-Za-z0-9_-]{43})/.exec(codex)[1];

  await dialog.getByLabel('客户端').selectOption('claude');
  await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', { value: async () => { throw new Error('fixture'); } }));
  await dialog.getByRole('button', { name: '复制配置' }).press('Enter');
  await dialog.getByText('无法自动复制，请手动复制下方配置。').waitFor();
  const fallback = dialog.getByRole('textbox', { name: 'MCP 配置' });
  assert.deepEqual(JSON.parse(await fallback.inputValue()), { type: 'http', url: f.url('/api/mcp'), headers: { Authorization: `Bearer ${token}` } });
  assert.ok(await fallback.evaluate(node => node.selectionStart === 0 && node.selectionEnd === node.value.length));
  assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth && document.documentElement.scrollWidth <= innerWidth));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(await opener.evaluate(node => node === document.activeElement));
  await opener.press('Enter');
  await dialog.getByRole('button', { name: '撤销 隔离浏览器' }).press('Enter');
  assert.equal(await dialog.getByRole('textbox', { name: 'MCP 配置' }).count(), 0);
  assert.equal(await dialog.getByRole('button', { name: '复制配置' }).count(), 0);
  assert.equal(await page.evaluate(secret => [localStorage, sessionStorage].some(storage => JSON.stringify(storage).includes(secret)), token), false);
  await dialog.getByRole('button', { name: '确认撤销' }).press('Enter');
  await dialog.getByText('已撤销「隔离浏览器」。').waitFor();
  await dialog.getByText('还没有个人 Token。').waitFor();
  assert.equal((await page.request.get(f.url('/api/mcp'), { headers: { Authorization: `Bearer ${token}` } })).status(), 401);
  assert.deepEqual(errors, []);
});
