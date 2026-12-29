import assert from 'node:assert/strict';
import test from 'node:test';
import { avatarUrl, headersFor, hostedOrigin, issuer, start } from './hosted-identity-fixture.mjs';

test('当前用户只返回验签后的姓名与平台头像，不缓存或返回其他签名字段', async t => {
  const { url, signed } = await start(t);
  const path = '/api/me?one=1&two=%E4%BA%8C';
  const request = claims => fetch(url(path), { headers: headersFor(signed(path, claims)) });
  const response = await request({});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { displayName: '平台测试用户', avatarUrl });
  for (const avatar_url of [undefined, 'https://images.example.test/p.png', `${issuer}/api/session`]) {
    const next = await request({ display_name: '另一位用户', avatar_url });
    assert.equal(next.status, 200);
    assert.deepEqual(await next.json(), { displayName: '另一位用户', avatarUrl: null });
  }
});

test('未启用组授权时同组用户不能读取他人的个人任务，创建者退组后仍能读取', async t => {
  const { url, signed, projectId } = await start(t);
  const groups = ['研发', '订单专项'];
  const created = await fetch(url('/api/tasks'), {
    method: 'POST',
    headers: {
      ...headersFor(signed('/api/tasks', { htm: 'POST', groups })),
      Origin: hostedOrigin, 'X-MarchingOn-Client': 'workbench', 'Content-Type': 'application/json',
    },
    body: JSON.stringify({ projectId, title: '个人调研', goal: '核对订单规则', acceptance: '列出规则来源', owner: '负责人' }),
  });
  assert.equal(created.status, 201);
  const { task } = await created.json();
  const path = '/api/tasks/' + task.id;
  const read = claims => fetch(url(path), { headers: headersFor(signed(path, claims)) });
  const peer = await read({ sub: 'hosted-user:6e432ee3-484c-50b5-9ea2-202788708cde', groups });
  assert.equal(peer.status, 404);
  assert.equal((await peer.json()).error.code, 'task_not_found');
  const creator = await read({ groups: [] });
  assert.equal(creator.status, 200);
  assert.equal((await creator.json()).task.id, task.id);
});

test('托管接口拒绝无效身份与请求目标不匹配的签名，且不会写入任务', async t => {
  const { url, signed, projectId } = await start(t);
  const path = '/api/me?user=1';
  const token = signed(path);
  const [header, payload, signature] = token.split('.');
  const mutated = `${header}.${payload}.${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`;
  const expiredAt = Math.floor(Date.now() / 1000) - 1;
  for (const headers of [
    { 'x-marchingon-user': 'ignored', 'x-marchingon-display-name': 'ignored' }, headersFor(mutated),
    headersFor(signed('/api/me')), headersFor(signed(path, { htm: 'POST' })),
    headersFor(signed(path, { groups: '研发' })), headersFor(signed(path, { groups: [42] })),
    headersFor(signed(path, { aud: 'another-app' })), headersFor(signed(path, { iss: 'https://example.test' })),
    headersFor(signed(path, { iat: expiredAt - 60, exp: expiredAt })),
  ]) {
    const response = await fetch(url(path), { headers });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, 'invalid_hosted_identity');
  }
  const taskPath = '/api/tasks';
  const payloadBody = { projectId, title: '隔离任务', goal: '核对托管访问', acceptance: '原任务字段保持不变', owner: '手工指定负责人' };
  const post = token => fetch(url(taskPath), { method: 'POST', headers: {
    ...headersFor(token), Origin: hostedOrigin, 'X-MarchingOn-Client': 'workbench', 'Content-Type': 'application/json',
  }, body: JSON.stringify(payloadBody) });
  assert.equal((await post(signed(taskPath))).status, 401);
  const created = await post(signed(taskPath, { htm: 'POST' }));
  assert.equal(created.status, 201);
  const list = await fetch(url(taskPath), { headers: headersFor(signed(taskPath)) });
  assert.equal(list.status, 200);
  const { tasks } = await list.json();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].owner, payloadBody.owner);
});

test('托管公钥不可用时不报告就绪，本地不依赖平台或接收平台资料', async t => {
  const hosted = await start(t, { publishKeys: () => false });
  assert.equal((await fetch(hosted.url('/api/health'))).status, 503);
  const profile = await fetch(hosted.url('/api/me'), { headers: headersFor(hosted.signed('/api/me')) });
  assert.equal(profile.status, 503);
  assert.equal((await profile.json()).error.code, 'identity_verification_unavailable');

  const local = await start(t, { hosted: false, publishKeys: () => false });
  assert.equal((await fetch(local.url('/api/health'))).status, 200);
  assert.equal((await fetch(local.url('/api/tasks'))).status, 200);
  assert.equal((await fetch(local.url('/api/me'), { headers: headersFor(local.signed('/api/me')) })).status, 404);
});
