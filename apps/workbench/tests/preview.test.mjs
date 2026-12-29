import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createPreview } from '../server/preview.mjs';

async function fixture(t, content = '<!doctype html><title>fixture</title><p>preview</p>') {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-preview-'));
  await writeFile(join(directory, 'index.html'), content);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

const hash = value => createHash('sha256').update(value).digest('hex');
const fixtureDigest = content => hash(JSON.stringify([['index.html', hash(content)]]));
const defaultDigest = fixtureDigest('<!doctype html><title>fixture</title><p>preview</p>');

test('本机预览绑定成果版本，资源可读且暴露健康状态', async t => {
  const directory = await fixture(t);
  const preview = await createPreview({ directory, revisionId: 'revision-1', artifactDigest: defaultDigest });
  t.after(() => preview.close());
  const response = await fetch(preview.url);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /preview/);
  assert.equal(response.headers.get('x-marchingon-revision'), 'revision-1');
  assert.equal(response.headers.get('x-marchingon-artifact-digest'), defaultDigest);
  assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
  const health = await fetch(`${preview.url}__marchingon/health`);
  assert.deepEqual(await health.json(), { status: 'ok', revisionId: 'revision-1', artifactDigest: defaultDigest, fixture: null });
  assert.equal(preview.health().running, true);
  await writeFile(join(directory, 'index.html'), '<p>changed after start</p>');
  assert.doesNotMatch(await (await fetch(preview.url)).text(), /changed after start/);
});

test('预览拒绝目录越界与写入，关闭后不可访问', async t => {
  const directory = await fixture(t);
  const preview = await createPreview({ directory, revisionId: 'revision-2', artifactDigest: defaultDigest });
  await t.test('只读与越界', async () => {
    const method = await fetch(preview.url, { method: 'POST' });
    assert.equal(method.status, 405);
    const traversal = await fetch(`${preview.url}%2e%2e%2f%2e%2e%2fetc/passwd`);
    assert.equal(traversal.status, 404);
  });
  await preview.close();
  assert.equal(preview.health().running, false);
  await assert.rejects(fetch(preview.url));
});

test('预览需要真实 index.html 且只绑定回环地址', async t => {
  const directory = await fixture(t);
  await assert.rejects(createPreview({ directory: join(directory, 'missing'), revisionId: 'r', artifactDigest: 'd' }));
  await assert.rejects(createPreview({ directory, revisionId: 'r', artifactDigest: 'd', host: '0.0.0.0' }));
  await assert.rejects(createPreview({ directory, revisionId: 'r\r\nInjected: true', artifactDigest: 'd' }), /ASCII/);
  await assert.rejects(createPreview({ directory, revisionId: '成果', artifactDigest: 'd' }), /ASCII/);
  await symlink('/etc/passwd', join(directory, 'outside.txt'));
  await assert.rejects(createPreview({ directory, revisionId: 'r', artifactDigest: 'd' }), /符号链接/);
});

test('登记指纹与实际快照不一致时不启动服务', async t => {
  const directory = await fixture(t);
  await writeFile(join(directory, 'index.html'), '<p>构建后被修改</p>');
  await assert.rejects(createPreview({ directory, revisionId: 'r', artifactDigest: defaultDigest }), /产物指纹不一致/);
});

test('真实前端预览 fixture 支持失败与恢复，未登记接口不会转发', async t => {
  const directory = await fixture(t);
  const preview = await createPreview({ directory, revisionId: 'r', artifactDigest: defaultDigest, fixture: 'demo-demand-list' });
  t.after(() => preview.close());
  assert.match(await (await fetch(`${preview.url}asset/interfaces`)).text(), /不连接业务后端/);
  const user = await (await fetch(`${preview.url}api/v1/auth/me`)).json();
  assert.equal(user.data.account_name, '本地测试用户');
  const failure = await (await fetch(`${preview.url}api/v1/interfaces/list?name=${encodeURIComponent('业务错误')}`)).json();
  assert.equal(failure.errors.code, 'FIXTURE_BUSINESS_ERROR');
  const networkFailure = await fetch(`${preview.url}api/v1/interfaces/list?name=${encodeURIComponent('网络错误')}`);
  assert.equal(networkFailure.status, 503);
  const recovery = await (await fetch(`${preview.url}api/v1/interfaces/list?name=${encodeURIComponent('恢复')}&page=2&page_size=10`)).json();
  assert.equal(recovery.data.list.length, 8);
  assert.equal(recovery.data.list[0].id, 11);
  assert.equal(recovery.data.pagination.count, 18);
  assert.equal((await fetch(`${preview.url}api/v1/not-registered`)).status, 404);
});

test('发布演练展示独立身份，健康端点可与开发预览区分', async t => {
  const directory = await fixture(t);
  const preview = await createPreview({
    directory, revisionId: 'release-revision', artifactDigest: defaultDigest, displayMode: 'rehearsal',
  });
  t.after(() => preview.close());
  assert.match(await (await fetch(preview.url)).text(), /本地发布演练（非 Shipyard 发布）/);
  const response = await fetch(`${preview.url}__marchingon/health`);
  assert.equal(response.headers.get('x-marchingon-revision'), 'release-revision');
  assert.equal((await response.json()).mode, 'local-rehearsal');
  await assert.rejects(createPreview({ directory, revisionId: 'r', artifactDigest: defaultDigest, displayMode: 'production' }), /展示范围/);
});
