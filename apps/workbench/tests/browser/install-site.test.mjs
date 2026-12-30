import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { build } from 'vite';
import { createApp } from '../../server/app.mjs';
import { openStore } from '../../server/store.mjs';

test('工作台和产品介绍可进入同域安装页、复制命令并下载校验包', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-install-site-'));
  const distDir = join(directory, 'dist');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const store = openStore({ dbPath: ':memory:', projectRoot: directory });
  context.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await build({ root, logLevel: 'error', build: { outDir: distDir, emptyOutDir: true } });
  const archiveName = 'marchingon-codex.tar.gz';
  const server = createApp({ store, distDir });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  context.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 850 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const errors = [];
  const requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => requests.push(request.url()));
  assert.equal((await page.goto(`${origin}/about/`)).status(), 200);
  await page.getByRole('heading', { name: 'MarchingOn', exact: true }).waitFor();
  await page.getByRole('link', { name: '接入 MarchingOn MCP' }).press('Enter');
  await page.waitForURL(`${origin}/install/`);
  await page.getByRole('heading', { name: '在 Codex 中安装 MarchingOn' }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByText('能直接补充项目知识吗？').waitFor();
  assert.equal(await page.getByText(/Skill/i).count(), 0);
  await page.getByRole('button', { name: '复制 MCP 登记命令' }).press('Enter');
  await page.getByRole('status').getByText('已复制 MCP 登记命令。').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()),
    'codex mcp add marchingon -- "$(command -v node)" "$HOME/.local/share/marchingon/marchingon-mcp.cjs"');
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载 Codex 安装包' }).click();
  const download = await pending;
  const archive = join(directory, download.suggestedFilename());
  await download.saveAs(archive);
  const expected = await (await page.request.get(`${origin}/install/downloads/${archiveName}.sha256`)).text();
  assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), expected.split(' ')[0]);
  assert.deepEqual(execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n').sort(),
    ['THIRD_PARTY_NOTICES.txt', 'marchingon-mcp.cjs']);
  assert.ok(requests.every(url => new URL(url).origin === origin && !new URL(url).pathname.startsWith('/api/')));
  await page.getByRole('link', { name: 'MarchingOn', exact: true }).click();
  await page.waitForURL(`${origin}/`);
  await page.getByRole('button', { name: '新建 Issue', exact: true }).waitFor();
  await page.getByRole('navigation', { name: '工作台导航' }).getByRole('button', { name: '使用手册' }).click();
  await page.getByRole('link', { name: 'Codex 安装指南' }).click();
  await page.waitForURL(`${origin}/install/`);
  await page.getByRole('heading', { name: '在 Codex 中安装 MarchingOn' }).waitFor();
  assert.deepEqual(errors, []);
  assert.ok(requests.every(url => new URL(url).origin === origin));

  execFileSync('tar', ['-xzf', archive, '-C', directory, 'marchingon-mcp.cjs']);
  const client = new Client({ name: 'compatibility', version: '1' });
  context.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [join(directory, 'marchingon-mcp.cjs'), '--port', String(server.address().port)] }));
  async function call(name, input) {
    const result = await client.callTool({ name, arguments: input });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  }
  const project = store.project.id;
  const saved = await call('record_progress', { project, title: '列表重试', goal: '保留筛选条件',
    requestId: 'install-test-01', kind: 'progress', text: '已核对筛选条件' });
  const resumed = await call('resume_work', { project, query: '列表重试' });
  assert.equal(resumed.task.id, saved.task.id);
  assert.equal(resumed.latest.id, saved.recordId);
  assert.equal(resumed.latest.text, '已核对筛选条件');
});
