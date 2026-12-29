import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { headersFor, hostedOrigin, start } from '../hosted-identity-fixture.mjs';

test('Chromium：托管用户自助接入多目录资料，丢回执仍可接续原任务', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'project-import-ui-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const distDir = join(scratch, 'dist');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  await build({ root, mode: 'hosted', logLevel: 'error', build: { outDir: distDir } });
  const repo = join(scratch, 'demo-repo');
  const spec = join(scratch, 'openspec');
  await mkdir(repo); await mkdir(spec);
  await writeFile(join(repo, 'relay.ts'), 'export function demoRelay() { return "示例中转接口 准入校验"; }\n');
  await writeFile(join(spec, 'proposal.md'), '# 示例中转接口\n验收：旧来源仍可使用。\n');
  await writeFile(join(spec, '.env'), 'synthetic-do-not-upload');
  const f = await start(t, { distDir, enableProjectImports: true });
  const path = '/api/tasks';
  const created = await fetch(f.url(path), { method: 'POST', headers: { ...headersFor(f.signed(path, { htm: 'POST' })),
    Origin: hostedOrigin, 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' }, body: JSON.stringify({
    projectId: f.projectId, title: '示例中转接口', goal: '实现示例中转接口 准入校验', acceptance: '旧来源仍可使用',
  }) });
  assert.equal(created.status, 201);
  const { task } = await created.json();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 740 } });
  page.setDefaultTimeout(8500);
  const posts = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const req = route.request();
    const { pathname, search, origin } = new URL(req.url());
    if (origin !== new URL(f.url('/')).origin) return route.abort();
    const method = req.method();
    const signed = pathname.startsWith('/api/') ? headersFor(f.signed(`${pathname}${search}`, { htm: method, avatar_url: undefined })) : {};
    const response = await route.fetch({ headers: { ...req.headers(), ...signed, origin: hostedOrigin } });
    if (pathname === '/api/project-imports' && method === 'POST') {
      posts.push(req.postDataJSON());
      if (posts.length === 1) {
        assert.equal(response.status(), 201, await response.text());
        return route.fulfill({ response, body: '{' });
      }
    }
    return route.fulfill({ response });
  });
  await page.goto(f.url(`/#task=${task.id}`));
  await page.getByRole('button', { name: '查看上下文阻塞', exact: true }).click();
  await page.getByRole('button', { name: '查看项目接入', exact: true }).click();
  await page.getByRole('button', { name: '添加只读资料', exact: true }).click();
  await page.getByLabel('资料名称', { exact: true }).fill('示例自助项目');
  await page.getByLabel('资料版本说明', { exact: true }).fill('合成仓及未提交评审稿');
  const imports = page.getByRole('region', { name: '项目只读资料', exact: true });
  const submit = imports.getByRole('button', { name: '共享只读资料', exact: true });
  assert.equal(await imports.getByRole('checkbox').count(), 0);
  assert.equal(await submit.isDisabled(), true);
  const directory = page.getByLabel('按目录选择（保留相对路径）', { exact: true });
  await directory.setInputFiles(repo);
  await directory.setInputFiles(spec);
  await page.getByText('demo-repo/relay.ts', { exact: true }).waitFor();
  await page.getByText('openspec/proposal.md', { exact: true }).waitFor();
  assert.equal(await page.getByText('openspec/.env', { exact: true }).count(), 0);
  assert.equal(await submit.isEnabled(), true);
  assert.equal(posts.length, 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await submit.click();
  await imports.getByRole('alert').waitFor();
  assert.equal(await imports.getByRole('button', { name: '核对原接入请求', exact: true }).isEnabled(), true);
  assert.equal(posts.length, 1);
  await page.reload();
  await page.getByRole('button', { name: '核对原接入请求', exact: true }).click();
  await page.getByRole('heading', { name: '示例自助项目', exact: true }).waitFor();
  await page.getByRole('status').filter({ hasText: /已接入「示例自助项目」/ }).waitFor();
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].files.map(entry => entry.path).sort(), ['demo-repo/relay.ts', 'openspec/proposal.md']);
  await page.goto(f.url(`/#task=${task.id}`));
  await page.getByRole('button', { name: '选择上下文项目', exact: true }).click();
  const select = page.getByRole('combobox', { name: '资料所在项目' });
  assert.equal(await select.inputValue(), '');
  await select.selectOption(await select.getByRole('option', { name: /示例自助项目 · 只读资料 [a-f0-9]{8}/ }).getAttribute('value'));
  await page.getByRole('button', { name: '为此需求准备上下文', exact: true }).click();
  await page.getByRole('button', { name: '保存为上下文包', exact: true }).click();
  await page.getByRole('status').filter({ hasText: /上下文包已保存/ }).waitFor();
  const bundlePath = `/api/tasks/${task.id}/bundles`;
  const saved = await fetch(f.url(bundlePath), { headers: headersFor(f.signed(bundlePath)) });
  const { bundles } = await saved.json();
  assert.equal(bundles.length, 1);
  assert.ok(bundles[0].sources.some(source => source.path === 'demo-repo/relay.ts'));
  assert.ok(bundles[0].sources.some(source => source.path === 'openspec/proposal.md'));
  assert.deepEqual(errors, []);
});
