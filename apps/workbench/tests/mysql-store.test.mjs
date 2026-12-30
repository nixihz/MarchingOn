import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { openStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { childDatabaseName, dropMysqlDatabase, resolveMysqlConfig } from '../server/mysql-db.mjs';
import { withActor } from '../server/task-access.mjs';

const projectRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const hasMysqlEnv = Boolean(process.env.MARCHINGON_MYSQL_URL || process.env.MARCHINGON_MYSQL_HOST);

test('MySQL 存储层全链路：建表、任务 CRUD、乐观锁、工作区子库、知识与自托管 HTTP API', { skip: !hasMysqlEnv }, async () => {
  const baseConfig = resolveMysqlConfig(null, process.env);
  const testDb = `mo_test_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const mysqlConfig = { ...baseConfig, database: testDb };
  const createdChildDbs = [];
  let store = null;
  let server = null;

  try {
    store = openStore({ mysqlConfig, projectRoot, projectName: 'MarchingOn' });
    assert.equal(store.ping(), true);

    // 验证任务创建、自增编号、乐观锁版本冲突与幂等重放
    const reqId = `req_${randomUUID().replaceAll('-', '')}`;
    const created = withActor('tester', () => store.createTask({
      projectId: store.project.id,
      requestId: reqId,
      title: 'MySQL 集成测试任务',
      goal: '验证真实 MySQL 持久化与事务约束',
      acceptance: '能够读写并持久化到 MySQL',
      owner: 'tester',
      source: 'test',
    }));
    assert.equal(created.taskNumber, 100);
    assert.equal(created.version, 1);

    const replayed = withActor('tester', () => store.createTask({
      projectId: store.project.id,
      requestId: reqId,
      title: 'MySQL 集成测试任务',
      goal: '验证真实 MySQL 持久化与事务约束',
      acceptance: '能够读写并持久化到 MySQL',
      owner: 'tester',
      source: 'test',
    }));
    assert.equal(replayed.id, created.id);

    const updated = withActor('tester', () => store.patchTask(created.id, { version: 1, title: '已更新标题' }));
    assert.equal(updated.version, 2);
    assert.equal(updated.title, '已更新标题');
    assert.throws(() => withActor('tester', () => store.patchTask(created.id, { version: 1, title: '过期版本' })), { code: 'version_conflict' });

    // 验证 MCP Token 签发、认证与撤销
    const issued = store.mcpTokens.issue('tester', { name: 'mysql-test-token', days: '7' });
    const granted = store.mcpTokens.authenticate(issued.token);
    assert.equal(granted.subject, 'tester');
    assert.equal(store.mcpTokens.isActive(granted), true);
    store.mcpTokens.revoke('tester', issued.credential.id);
    assert.equal(store.mcpTokens.authenticate(issued.token), undefined);

    // 验证知识记录写入、查询与 JSON_REMOVE 删除内容
    const sourceId = `doc-${randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    withActor('tester', () => store.knowledge.append(sourceId, 1, `kreq_${randomUUID().slice(0, 12)}`, 'fp1', 'document', {
      title: '测试文档', path: 'docs/test.md', content: '# hello mysql', sha256: 'a'.repeat(64), bytes: 13, createdAt: nowIso,
    }));
    const docs = store.knowledge.documents([sourceId]);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].content, '# hello mysql');
    withActor('tester', () => store.knowledge.append(sourceId, 2, `kreq_${randomUUID().slice(0, 12)}`, 'fp2', 'removed', {
      createdAt: nowIso,
    }));
    assert.equal(store.knowledge.documents([sourceId]).length, 0);

    // 验证工作区多项目子库在 MySQL 独立建库与重开回读
    const savedWs = withActor('tester', () => store.workspaces.save({
      issuer: 'local',
      sourceId: store.project.id,
      input: { name: '子项目 Alpha', requestId: `ws_${randomUUID().slice(0, 12)}` },
      getSnapshot: () => null,
      initialize: () => {},
    }));
    createdChildDbs.push(childDatabaseName(testDb, savedWs.id));
    const listedProjects = store.workspaces.list();
    assert.equal(listedProjects.length, 2);

    // 验证自托管 HTTP 服务：支持非 localhost Host 与同源校验、/api/health 返回 mysql 状态
    server = createApp({ store, distDir: resolve(projectRoot, 'apps/workbench/dist'), selfHosted: true });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const { port } = server.address();
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { host: `100.64.0.3:${port}` },
    });
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.mode, 'self-hosted');
    assert.equal(health.database, 'mysql');

    // 验证自托管模式下的 MCP Token 签发、Streamable HTTP MCP 握手与工具枚举、撤销拒绝
    const selfOrigin = `http://127.0.0.1:${port}`;
    const issueRes = await fetch(`${selfOrigin}/api/mcp-tokens`, {
      method: 'POST',
      headers: {
        origin: selfOrigin,
        'content-type': 'application/json',
        'x-marchingon-client': 'workbench',
      },
      body: JSON.stringify({ name: 'selfhosted-mcp-test', days: '7' }),
    });
    assert.equal(issueRes.status, 201);
    const issuedMcp = await issueRes.json();
    const mcpRes = await fetch(`${selfOrigin}/api/mcp`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${issuedMcp.token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpPayload = await mcpRes.json();
    assert.equal(mcpPayload.result?.serverInfo?.name, 'marchingon');

    const toolsRes = await fetch(`${selfOrigin}/api/mcp`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${issuedMcp.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    assert.equal(toolsRes.status, 200);
    const toolsPayload = await toolsRes.json();
    assert.ok(Array.isArray(toolsPayload.result?.tools) && toolsPayload.result.tools.length > 0);

    const revokeRes = await fetch(`${selfOrigin}/api/mcp-tokens/${issuedMcp.credential.id}`, {
      method: 'DELETE',
      headers: {
        origin: selfOrigin,
        'content-type': 'application/json',
        'x-marchingon-client': 'workbench',
      },
      body: '{}',
    });
    assert.equal(revokeRes.status, 200);
    const deniedRes = await fetch(`${selfOrigin}/api/mcp`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${issuedMcp.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    assert.equal(deniedRes.status, 401);

    // 重新打开同一 MySQL 主库验证数据已真实持久化
    await new Promise(done => server.close(done));
    server = null;
    store.close();
    store = openStore({ mysqlConfig, projectRoot, projectName: 'MarchingOn' });
    const reloaded = withActor('tester', () => store.getTask(created.id));
    assert.equal(reloaded.title, '已更新标题');
    assert.equal(store.workspaces.list().length, 2);
  } finally {
    if (server) await new Promise(done => server.close(done));
    store?.close();
    for (const childDb of createdChildDbs) {
      try { dropMysqlDatabase(baseConfig, childDb); } catch { /* 清理测试子库失败时忽略。 */ }
    }
    try { dropMysqlDatabase(baseConfig, testDb); } catch { /* 清理测试主库失败时忽略。 */ }
  }
});
