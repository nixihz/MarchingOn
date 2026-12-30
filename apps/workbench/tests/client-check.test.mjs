import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createApp } from '../server/app.mjs';
import { analysis } from './mono-fixture.mjs';
import { start, headersFor, hostedOrigin } from './hosted-identity-fixture.mjs';

const entry = fileURLToPath(new URL('../scripts/harness-mcp.mjs', import.meta.url));
const stdio = (port, ...flags) => new StdioClientTransport({ command: process.execPath,
  args: [entry, '--port', String(port), ...flags], stderr: 'pipe' });
const check = (client, project) => client.callTool({ name: 'discover_workflows',
  arguments: { project, goal: '分析影响' } });

test('同一项目用完整、只读和签名 HTTP 实际自检，诊断脱敏、零业务写入且失败不切换', async t => {
  const f = await start(t);
  const project = f.projectId;
  const post = async (path, input, method = 'POST') => {
    const res = await fetch(f.url(path), { method, headers: { ...headersFor(f.signed(path, { htm: method })),
      Origin: hostedOrigin, 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
      body: JSON.stringify(input) });
    assert.ok(res.ok, String(res.status));
    return res.json();
  };
  const secret = '渠道内部规则正文';
  await post('/api/mono/' + project, { base: 0, manual: [{ id: 'order', summary: '渠道', scope: '订单', content: secret }],
    workflows: [analysis] });
  const { token, credential } = await post('/api/mcp-tokens', { name: '临时核对', days: '1' });
  const local = createApp({ store: f.store, distDir: f.root });
  const writes = [];
  local.on('request', request => { if (request.method !== 'GET') writes.push(request.url); });
  local.listen(0, '127.0.0.1');
  await once(local, 'listening');
  t.after(() => { if (local.listening) local.close(); });
  const port = local.address().port;
  const origin = 'http://127.0.0.1:' + port;
  const snapshot = () => ({ tasks: f.store.listTasks(), manual: f.store.mono.read(), history: f.store.mono.history(),
    config: f.store.projectSetups.list() });
  const before = snapshot();
  const http = new StreamableHTTPClientTransport(new URL(f.url('/api/mcp')), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  });
  let logs = '';
  const clients = [];
  for (const [transport, instance, mode] of [[stdio(port), origin, 'full'], [stdio(port, '--mono'), origin, 'mono'], [http, hostedOrigin, 'full']]) {
    const client = new Client({ name: 'check', version: '1' });
    clients.push(client);
    t.after(() => client.close());
    if (transport !== http) transport.stderr.on('data', data => { logs += data; });
    await client.connect(transport);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    assert.equal(names.includes('record_progress'), mode === 'full');
    if (mode === 'mono') assert.equal(names.length, 3);
    const result = await check(client, project);
    assert.ok(!result.isError, result.structuredContent.code);
    const { connection, gaps } = result.structuredContent;
    assert.equal(connection.instance, instance);
    assert.equal(connection.projectId, project);
    assert.equal(connection.mode, mode);
    assert.equal(connection.canRecordProgress, mode === 'full');
    assert.deepEqual(gaps, []);
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.ok(!JSON.stringify(result).includes(token));
    const wrong = await check(client, '错误的声明');
    assert.equal(wrong.isError, true);
    assert.match(wrong.structuredContent.message, /声明.*权限/);
    assert.ok(!JSON.stringify(wrong).includes(project));
  }
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(writes, []);
  await post('/api/mcp-tokens/' + credential.id, {}, 'DELETE');
  await assert.rejects(check(clients[2], project), /invalid_mcp_token|401/);
  await new Promise(resolve => local.close(resolve));
  const offline = await check(clients[0], project);
  assert.equal(offline.structuredContent.code, 'workbench_unavailable');
  assert.match(offline.structuredContent.message, /端口/);
  assert.ok(!logs.includes(token) && !logs.includes(secret));
  assert.deepEqual(snapshot(), before);
});
