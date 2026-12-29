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
  await page.getByRole('button', { name: '复制 Skill 安装命令' }).press('Enter');
  await page.getByRole('status').getByText('已复制 Skill 安装命令。').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()),
    'npx skills@1.9.0 add "$HOME/.local/share/marchingon/marchingon" --skill marchingon -a codex -g');
  const pending = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载 Codex 安装包' }).click();
  const download = await pending;
  const archive = join(directory, download.suggestedFilename());
  await download.saveAs(archive);
  const expected = await (await page.request.get(`${origin}/install/downloads/${archiveName}.sha256`)).text();
  assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'), expected.split(' ')[0]);
  const references = ['engineering', 'feedback', 'knowledge', 'mono', 'release', 'task'].map(name => `references/${name}.md`);
  assert.deepEqual(execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n').sort(),
    ['THIRD_PARTY_NOTICES.txt', 'marchingon-mcp.cjs', 'marchingon/', 'marchingon/SKILL.md',
      'marchingon/references/', ...references.map(reference => `marchingon/${reference}`)].sort());
  const entry = execFileSync('tar', ['-xOzf', archive, 'marchingon/SKILL.md'], { encoding: 'utf8' });
  assert.match(entry, /^name: marchingon$/m);
  for (const reference of references) assert.ok(entry.includes(`](${reference})`), `入口未指向 ${reference}`);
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
  const saved = store.createTask({ projectId: store.project.id, title: '旧客户端接续', goal: '验证兼容调用' });
  const found = await call('list_tasks', { query: '旧客户端接续' });
  assert.equal(found.tasks[0].id, saved.id);
  const before = await call('get_task_progress', { taskId: saved.id });
  await call('update_task', { taskId: saved.id, version: before.task.version, status: 'active' });
  const after = await call('wait_task_progress', { taskId: saved.id, since: before.observation, timeoutMs: 1000 });
  assert.equal(after.status, 'changed');
  assert.equal(after.progress.task.status, 'active');
  assert.equal(store.getTask(saved.id).version, saved.version + 1);
});
