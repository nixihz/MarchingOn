import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { headersFor, hostedOrigin, start } from '../hosted-identity-fixture.mjs';

const button = (root, name) => root.getByRole('button', { name, exact: true });

test('工作区共用成员和分组，桌面与窄屏分别授权后，同一组员在两个项目拥有不同权限', async t => {
  const distDir = process.env.MARCHINGON_WORKSPACE_DIST || fileURLToPath(new URL('../../dist/', import.meta.url));
  const f = await start(t, { distDir });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const errors = [];
  const subject = 'hosted-user:ae35492d-e99c-589f-9f98-88f347871aca';

  async function signedPage(width, claims) {
    const page = await browser.newPage({ viewport: { width, height: 840 } });
    page.setDefaultTimeout(8500);
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const request = route.request();
      const { origin, pathname, search } = new URL(request.url());
      if (origin !== new URL(f.url('/')).origin) return route.abort();
      const signed = pathname.startsWith('/api/')
        ? headersFor(f.signed(pathname + search, { ...claims, htm: request.method(), avatar_url: undefined })) : {};
      await route.fulfill({ response: await route.fetch({ headers: { ...request.headers(), ...signed, origin: hostedOrigin } }) });
    });
    return page;
  }

  const owner = await signedPage(1440);
  const dialog = owner.getByRole('dialog');
  async function submit(name) {
    const completed = owner.waitForResponse(r => r.url().endsWith('/api/teams') && r.request().method() === 'POST');
    await button(dialog, name).click();
    const response = await completed;
    const catalog = await response.json();
    assert.equal(response.status(), 200, JSON.stringify(catalog.error));
    await dialog.waitFor({ state: 'hidden' });
    return catalog.teams[0];
  }

  await owner.goto(f.url('/tasks'));
  await button(owner, '工作区管理').click();
  await button(owner, '创建工作区').click();
  await dialog.getByLabel('工作区名称').fill('示例研发中心');
  await submit('创建工作区');
  await button(owner, '添加成员').click();
  await dialog.getByLabel('用户 ID').fill(subject);
  await dialog.getByLabel('显示名称').fill('小林');
  await submit('添加成员');
  await button(owner, '用户组管理').click();
  await button(owner, '创建用户组').click();
  await dialog.getByLabel('用户组名称').fill('研发组');
  await dialog.getByRole('checkbox', { name: /小林/ }).check();
  const { groups } = await submit('创建用户组');
  assert.deepEqual(groups.map(group => group.subjects), [[subject]]);
  await button(owner, '成员管理').click();
  await owner.getByText('研发组', { exact: true }).waitFor();
  if (process.env.MARCHINGON_TEAM_SCREENSHOT) await owner.screenshot({ path: process.env.MARCHINGON_TEAM_SCREENSHOT });

  await button(owner, '项目管理').click();
  for (const name of ['订单项目', '结算项目']) {
    await button(owner, '创建项目').click();
    await dialog.getByLabel('项目名称').fill(name);
    await submit('创建项目');
  }
  const member = await signedPage(390, { sub: subject, display_name: '小林' });
  for (const [name, role, width] of [['订单项目', 'Member', 1440], ['结算项目', 'Viewer', 320]]) {
    await owner.setViewportSize({ width, height: 800 });
    await button(owner, '项目管理').click();
    await button(owner, `管理授权：${name}`).click();
    await button(owner, '授权用户组').click();
    await dialog.getByRole('combobox', { name: '用户组' }).selectOption(groups[0].id);
    await dialog.getByRole('combobox', { name: '项目角色' }).selectOption(role);
    assert.ok(await owner.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const { projects } = await submit('确认授权');
    const project = projects.find(item => item.name === name);
    assert.ok(project.grants.some(g => g.kind === 'group' && g.target === groups[0].id && g.role === role));

    // 使用另一位真实签名的测试身份，确认项目实际操作能力，不只核对管理员看到的配置。
    await member.goto(f.url(`/tasks?project=${project.id}`));
    await button(member, `切换项目：${name}`).waitFor();
    await member.locator('.task-rows[aria-busy="false"]').waitFor();
    assert.equal(await button(member, '新建 Issue').isEnabled(), role === 'Member');
    await button(member, '成员与权限').click();
    await member.getByRole('region', { name: '项目权限矩阵' }).waitFor();
    assert.equal(await button(member, '授权用户组').count(), 0);
    assert.ok(await member.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  assert.deepEqual(errors, []);
});
