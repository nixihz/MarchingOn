import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { AppError } from '../server/errors.mjs';
import { createAcceptanceManager } from '../server/features/acceptance/index.mjs';

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-acceptance-module-'));
  const store = openStore({ dbPath: join(directory, 'workbench.sqlite'), projectRoot: directory });
  const task = store.createTask({ projectId: store.project.id, title: '模块边界', goal: '保持验收行为',
    acceptance: '确认后可回读', owner: 'Builder', source: '模块 HTTP 验证' });
  const manager = createAcceptanceManager({ store });
  const server = createApp({ store, distDir: directory, acceptanceManager: manager, ...options });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = async (suffix, input, options = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/tasks/${task.id}${suffix}`, {
      method: input === undefined ? 'GET' : 'POST',
      ...options,
      headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench', ...options.headers },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    return { status: response.status, data: await response.json() };
  };
  const input = () => ({ version: store.getTask(task.id).version, requestId: randomUUID(),
    confirmedBy: ' Builder ', items: [' 确认后可回读 '] });
  return { store, task, manager, request, input };
}

test('公共功能入口保持验收确认、读取与请求回执的真实 HTTP 行为', async t => {
  const s = await fixture(t);
  const input = s.input();
  const saved = await s.request('/acceptance/checklists', input);
  assert.equal(saved.status, 201);
  assert.equal(saved.data.acceptance.checklist.confirmedBy, 'Builder');
  assert.equal(saved.data.acceptance.items[0].text, '确认后可回读');
  const view = await s.request('/acceptance');
  assert.equal(view.status, 200);
  assert.equal(view.data.checklist.id, saved.data.acceptance.checklist.id);
  const receipt = await s.request(`/acceptance/requests/${encodeURIComponent(input.requestId)}`);
  assert.equal(receipt.status, 200);
  assert.equal(receipt.data.receipt.recordId, saved.data.receipt.recordId);
  const missing = await s.request('/acceptance/requests/a');
  assert.equal(missing.status, 200);
  assert.equal(missing.data.receipt, null);
  assert.equal((await s.request('/acceptance/checklists/unsupported', s.input())).status, 404);
});

test('HTTP 与直接 manager 调用都拒绝未登记字段，拒绝后没有保存副作用', async t => {
  let calls = 0;
  const s = await fixture(t, { acceptanceManager: { confirm() { calls++; return {}; } } });
  const input = { ...s.input(), bypass: true };
  const rejected = await s.request('/acceptance/checklists', input);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.data.error.code, 'invalid_input');
  assert.equal(calls, 0);
  await assert.rejects(s.manager.confirm(s.task.id, input), error => error.status === 400 && error.code === 'invalid_input');
  assert.equal(s.store.getTask(s.task.id).version, s.task.version);
  assert.equal(s.store.acceptance.records(s.task.id).checklists.length, 0);
});

test('响应 schema 真实执行，错误的验收投影不会以成功状态发出', async t => {
  const s = await fixture(t, { acceptanceManager: { view: () => ({ taskId: 'forged', summary: { pass: '1' } }) } });
  const response = await s.request('/acceptance');
  assert.equal(response.status, 500);
  assert.equal(response.data.error.code, 'invalid_response');
});

test('验收路由继续执行本机鉴权与 JSON 请求约束', async t => {
  const s = await fixture(t);
  const absentClient = await s.request('/acceptance/checklists', s.input(), { headers: { 'X-MarchingOn-Client': '' } });
  assert.equal(absentClient.status, 403);
  assert.equal(absentClient.data.error.code, 'client_header_required');
  const foreignOrigin = await s.request('/acceptance/checklists', s.input(), { headers: { Origin: 'https://example.invalid' } });
  assert.equal(foreignOrigin.status, 403);
  assert.equal(foreignOrigin.data.error.code, 'origin_not_allowed');
  const wrongType = await s.request('/acceptance/checklists', s.input(), { headers: { 'Content-Type': 'text/plain' } });
  assert.equal(wrongType.status, 415);
  assert.equal(wrongType.data.error.code, 'json_required');
  const oversized = await s.request('/acceptance/checklists', { ...s.input(), padding: 'x'.repeat(262145) });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.data.error.code, 'body_too_large');
  assert.equal(s.store.acceptance.records(s.task.id).checklists.length, 0);
});

test('返修期间验收写入经过全局守卫，返修读取、启动与停止仍到达原入口', async t => {
  const seen = [];
  const repairManager = {
    assertManualAllowed() { throw new AppError(409, 'repair_active', '限次返修仍在执行。'); },
    options(taskId) { seen.push(['options', taskId]); return { options: [] }; },
    list(taskId) { seen.push(['list', taskId]); return { repairs: [] }; },
    get(taskId, id) { seen.push(['get', taskId, id]); return { repair: { id } }; },
    receipt(taskId, id) { seen.push(['receipt', taskId, id]); return { receipt: null }; },
    start(taskId, input) { seen.push(['start', taskId, input]); return { repair: { id: 'repair-one' } }; },
    stop(taskId, id, input) { seen.push(['stop', taskId, id, input]); return { repair: { id } }; },
  };
  const s = await fixture(t, { acceptanceRepairManager: repairManager });
  assert.equal((await s.request('/acceptance')).status, 200);
  for (const suffix of ['/acceptance/checklists', '/acceptance/judgments', '/revisions']) {
    const rejected = await s.request(suffix, s.input());
    assert.equal(rejected.status, 409);
    assert.equal(rejected.data.error.code, 'repair_active');
  }
  assert.equal((await s.request('/acceptance/repair-options')).status, 200);
  assert.equal((await s.request('/acceptance/repairs')).status, 200);
  assert.equal((await s.request('/acceptance/repairs/repair-one')).status, 200);
  assert.equal((await s.request('/acceptance/repair-requests/request-one')).status, 200);
  assert.equal((await s.request('/acceptance/repairs', { requestId: 'request-one' })).status, 202);
  assert.equal((await s.request('/acceptance/repairs/repair-one/stop', { requestId: 'stop-one' })).status, 202);
  assert.deepEqual(seen.map(item => item[0]), ['options', 'list', 'get', 'receipt', 'start', 'stop']);
  assert.equal(s.store.acceptance.records(s.task.id).checklists.length, 0);
});
