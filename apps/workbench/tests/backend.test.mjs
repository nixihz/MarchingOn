import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { openStore } from '../server/store.mjs';
import { createApp } from '../server/app.mjs';
import { inspectRepository } from '../server/inspect.mjs';

const expectStatus = (status) => (error) =>
  (error.status ?? error.statusCode) === status && typeof error.message === 'string';

async function fixture(t, { http = false, inspectProject } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-backend-'));
  const projectRoot = join(directory, 'project');
  const distDir = join(directory, 'dist');
  const dbPath = join(directory, 'workbench.sqlite');
  await mkdir(projectRoot);
  await mkdir(distDir);
  await writeFile(join(distDir, 'index.html'), '<!doctype html><title>工作台</title><main>本地工作台</main>');
  const store = openStore({ dbPath, projectRoot, projectName: '测试项目' });
  const state = { directory, projectRoot, dbPath, distDir, store, server: null };
  if (http) {
    state.server = createApp({ store, distDir, inspectProject });
    state.server.listen(0, '127.0.0.1');
    await once(state.server, 'listening');
    state.url = `http://127.0.0.1:${state.server.address().port}`;
    state.request = async (path, { method = 'GET', body, headers = {} } = {}) => {
      const response = await fetch(`${state.url}${path}`, {
        method,
        headers: {
          ...(method === 'GET' ? {} : {
            'Content-Type': 'application/json',
            'X-MarchingOn-Client': 'workbench',
          }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let data;
      try { data = JSON.parse(text); } catch { data = null; }
      return { response, data, text };
    };
  }
  t.after(async () => {
    if (state.server) {
      state.server.closeAllConnections();
      await new Promise((resolve) => state.server.close(resolve));
    }
    state.store?.close();
    await rm(directory, { recursive: true, force: true });
  });
  return state;
}

function createTask(store, values = {}) {
  return store.createTask({
    projectId: store.project.id,
    title: '列表增加筛选条件',
    goal: '按业务状态筛选已有列表',
    acceptance: '筛选后只展示匹配记录，清空后恢复全部记录',
    owner: '任务负责人',
    source: '业务事项 #12',
    ...values,
  });
}

function addEvidence(store, task, values = {}) {
  return store.addEvidence(task.id, {
    version: task.version,
    title: '筛选验收记录',
    source: '/reports/filter-check.txt',
    artifactVersion: 'change-42',
    result: 'pass',
    notes: '人工登记：检查匹配、清空和无结果三种场景',
    ...values,
  });
}

test('完整任务记录在关闭并重新打开 SQLite 后仍可接续', async (t) => {
  const state = await fixture(t);
  let task = createTask(state.store);
  task = state.store.addContext(task.id, {
    version: task.version,
    title: '字段定义',
    source: '/docs/status.md',
    notes: '状态由业务负责人核对',
  });
  task = addEvidence(state.store, task);
  task = state.store.addDecision(task.id, {
    version: task.version,
    question: '默认是否显示全部状态？',
    context: '需要确认默认行为',
  });
  const decisionId = task.decisions[0].id;
  task = state.store.resolveDecision(task.id, decisionId, {
    version: task.version,
    answer: '默认显示全部，用户可主动筛选',
    resolvedBy: '业务负责人',
  });
  const projectId = state.store.project.id;
  state.store.close();
  state.store = openStore({
    dbPath: state.dbPath,
    projectRoot: state.projectRoot,
    projectName: '测试项目',
  });
  const restored = state.store.getTask(task.id);
  assert.equal(state.store.project.id, projectId);
  assert.deepEqual(restored, task);
  assert.equal(restored.evidence[0].origin, 'manual');
  assert.equal(restored.decisions[0].resolvedBy, '业务负责人');
  assert.ok(restored.events.length >= 5);
});

test('旧修订写入得到冲突，已保存的内容与事件不会丢失', async (t) => {
  const { store } = await fixture(t);
  const original = createTask(store);
  const saved = store.patchTask(original.id, {
    version: original.version,
    title: '先保存的修改',
  });
  assert.throws(() => store.patchTask(original.id, {
    version: original.version,
    title: '旧页面尝试覆盖',
  }), expectStatus(409));
  assert.deepEqual(store.getTask(original.id), saved);
  assert.equal(saved.version, original.version + 1);
});

test('目标、验收和上下文变化使旧证据与决定过期，历史仍保留', async (t) => {
  const { store } = await fixture(t);
  let task = createTask(store);
  task = addEvidence(store, task);
  task = store.addDecision(task.id, {
    version: task.version,
    question: '保留空结果页面吗？',
    context: '空结果需要验收',
  });
  assert.equal(task.evidence[0].stale, false);
  assert.equal(task.decisions[0].stale, false);
  const scope = task.scopeVersion;
  task = store.patchTask(task.id, { version: task.version, owner: '接手成员' });
  assert.equal(task.scopeVersion, scope);
  assert.equal(task.evidence[0].stale, false);

  task = store.patchTask(task.id, { version: task.version, goal: '增加状态与日期组合筛选' });
  assert.equal(task.scopeVersion, scope + 1);
  assert.equal(task.evidence[0].stale, true);
  assert.equal(task.decisions[0].stale, true);
  assert.equal(task.evidence[0].artifactVersion, 'change-42');

  task = addEvidence(store, task, { artifactVersion: 'change-43' });
  assert.equal(task.evidence.find((entry) => entry.artifactVersion === 'change-43').stale, false);
  task = store.patchTask(task.id, { version: task.version, acceptance: '补验跨日期边界场景' });
  assert.ok(task.evidence.every((entry) => entry.stale));

  task = addEvidence(store, task, { artifactVersion: 'change-44' });
  task = store.addContext(task.id, {
    version: task.version, title: '日期边界', source: '/docs/date.md', notes: '按业务时区',
  });
  assert.ok(task.evidence.every((entry) => entry.stale));
  task = addEvidence(store, task, { artifactVersion: 'change-45' });
  task = store.deleteContext(task.id, task.contexts[0].id, { version: task.version });
  assert.equal(task.contexts.length, 0);
  assert.ok(task.evidence.every((entry) => entry.stale));
});

test('已解决和已过期的决定不能被重新回答', async (t) => {
  const { store } = await fixture(t);
  let task = createTask(store);
  task = store.addDecision(task.id, { version: task.version, question: '默认状态？', context: '' });
  const resolvedId = task.decisions[0].id;
  task = store.resolveDecision(task.id, resolvedId, {
    version: task.version, answer: '全部', resolvedBy: '业务负责人',
  });
  const stable = store.getTask(task.id);
  assert.throws(() => store.resolveDecision(task.id, resolvedId, {
    version: task.version, answer: '仅进行中', resolvedBy: '其他成员',
  }), expectStatus(409));
  assert.deepEqual(store.getTask(task.id), stable);

  task = store.addDecision(task.id, { version: task.version, question: '保留历史数据？', context: '' });
  const pendingId = task.decisions.find((entry) => entry.answer === null).id;
  task = store.patchTask(task.id, { version: task.version, goal: '只查询最近一年数据' });
  assert.throws(() => store.resolveDecision(task.id, pendingId, {
    version: task.version, answer: '保留全部', resolvedBy: '业务负责人',
  }), expectStatus(409));
  assert.equal(store.getTask(task.id).decisions.find((entry) => entry.id === pendingId).answer, null);
});

test('非法输入不创建记录，也不会把任意状态当成完成', async (t) => {
  const { store } = await fixture(t);
  for (const title of ['', '   ', 123, null, '过'.repeat(10000)]) {
    assert.throws(() => createTask(store, { title }), expectStatus(400));
  }
  assert.equal(store.listTasks().length, 0);
  const task = createTask(store);
  for (const patch of [
    { version: task.version, status: 'completed' },
    { version: null, title: '修改' },
    { version: task.version, goal: [] },
  ]) {
    assert.throws(() => store.patchTask(task.id, patch), expectStatus(400));
  }
  for (const evidence of [
    { source: '' },
    { artifactVersion: '' },
    { result: 'success' },
  ]) {
    assert.throws(() => addEvidence(store, task, evidence), expectStatus(400));
  }
  assert.deepEqual(store.getTask(task.id), task);
});

test('HTTP 并发修改只接受一个相同修订，导出保留来源与真实记录', async (t) => {
  const state = await fixture(t, { http: true });
  const created = await state.request('/api/tasks', {
    method: 'POST',
    body: { projectId: state.store.project.id, title: '并发编辑任务' },
  });
  assert.equal(created.response.status, 201);
  const { task } = created.data;
  const results = await Promise.all(['成员甲', '成员乙'].map((owner) =>
    state.request(`/api/tasks/${task.id}`, {
      method: 'PATCH', body: { version: task.version, owner },
    })));
  assert.deepEqual(results.map((result) => result.response.status).sort(), [200, 409]);
  const winning = results.find((result) => result.response.status === 200).data.task;
  const exported = await state.request(`/api/tasks/${task.id}/export`);
  assert.equal(exported.response.status, 200);
  assert.match(exported.response.headers.get('content-disposition'), /attachment/);
  assert.equal(exported.data.schemaVersion, 8);
  assert.deepEqual(exported.data.release, { manifests: [], links: [], preflights: [], observations: [] });
  assert.deepEqual(exported.data.bundles, []);
  assert.deepEqual(exported.data.runs, []);
  assert.deepEqual(exported.data.revisions, []);
  assert.deepEqual(exported.data.operations, []);
  assert.deepEqual(exported.data.feedback, []);
  assert.equal(exported.data.project.id, state.store.project.id);
  assert.deepEqual(exported.data.task, winning);
});

test('HTTP 限制来源、Host 与写入标记，但允许当前本机页面正常保存', async (t) => {
  const state = await fixture(t, { http: true });
  const body = { projectId: state.store.project.id, title: '来源检查' };
  for (const headers of [
    { Origin: 'https://example.invalid' },
    { Origin: 'null' },
    { 'X-MarchingOn-Client': '' },
    { 'Content-Type': 'text/plain' },
  ]) {
    const result = await state.request('/api/tasks', { method: 'POST', body, headers });
    assert.ok([400, 403, 415].includes(result.response.status), JSON.stringify({ headers, status: result.response.status }));
    assert.ok(result.data.error.message);
  }
  // Node fetch 会重写 Host，因此用原始 HTTP 请求验证实际收到的伪造头。
  const forgedHost = await new Promise((resolve, reject) => {
    const request = httpRequest(`${state.url}/api/tasks`, {
      method: 'POST',
      headers: {
        Host: 'attacker.example',
        'Content-Type': 'application/json',
        'X-MarchingOn-Client': 'workbench',
      },
    }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, data: JSON.parse(text) }));
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
  assert.equal(forgedHost.status, 403);
  assert.equal(forgedHost.data.error.code, 'host_not_allowed');
  assert.equal(state.store.listTasks().length, 0);
  const permitted = await state.request('/api/tasks', {
    method: 'POST', body, headers: { Origin: state.url },
  });
  assert.equal(permitted.response.status, 201);
  assert.equal(state.store.listTasks().length, 1);
});

test('未知 API 与静态资源不会泄露目录外文件或把写请求变成 SPA 成功页', async (t) => {
  const state = await fixture(t, { http: true });
  const secret = 'OUTSIDE-DIRECTORY-CONTENT';
  await writeFile(join(state.directory, 'outside.txt'), secret);
  await symlink(join(state.directory, 'outside.txt'), join(state.distDir, 'outside-link.txt'));
  const unknown = await state.request('/api/not-a-route');
  assert.equal(unknown.response.status, 404);
  assert.ok(unknown.data.error.message);
  const unknownWrite = await state.request('/not-a-route', { method: 'POST', body: {} });
  assert.ok(unknownWrite.response.status >= 400);
  assert.doesNotMatch(unknownWrite.text, /<main>本地工作台/);
  for (const path of ['/..%2Foutside.txt', '/outside-link.txt']) {
    const result = await state.request(path);
    assert.notEqual(result.text, secret);
  }
  const route = await state.request('/tasks/a-task-id');
  assert.equal(route.response.status, 200);
  assert.match(route.text, /本地工作台/);
  assert.match(route.response.headers.get('content-security-policy'), /default-src 'self'/);
});

test('过大或损坏的 JSON 返回明确错误，已有服务与记录仍可用', async (t) => {
  const state = await fixture(t, { http: true });
  const headers = { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' };
  const oversized = await fetch(`${state.url}/api/tasks`, {
    method: 'POST', headers,
    body: JSON.stringify({ projectId: state.store.project.id, title: '超限输入', goal: '字'.repeat(100000) }),
  });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error.code, 'body_too_large');
  const broken = await fetch(`${state.url}/api/tasks`, { method: 'POST', headers, body: '{"title":' });
  assert.equal(broken.status, 400);
  assert.equal(state.store.listTasks().length, 0);
  const recovered = await state.request('/api/tasks', {
    method: 'POST', body: { projectId: state.store.project.id, title: '仍可正常保存' },
  });
  assert.equal(recovered.response.status, 201);
  assert.equal(recovered.data.task.title, '仍可正常保存');
});

test('检查入口只接收登记项目目录，失败检查仍作为真实记录返回任务', async (t) => {
  const observedRoots = [];
  const state = await fixture(t, {
    http: true,
    inspectProject: async (root) => {
      observedRoots.push(root);
      return {
        status: 'unavailable',
        head: null,
        branch: null,
        dirty: null,
        changedFiles: [],
        observedAt: new Date().toISOString(),
        message: '测试目录没有 Git 仓库',
      };
    },
  });
  const task = createTask(state.store);
  const inspection = await state.request(`/api/tasks/${task.id}/inspect`, {
    method: 'POST', body: { version: task.version },
  });
  assert.equal(inspection.response.status, 200);
  assert.deepEqual(observedRoots, [state.projectRoot]);
  assert.equal(inspection.data.task.inspection.status, 'unavailable');
  assert.equal(inspection.data.task.inspection.dirty, null);

  const attempt = await state.request(`/api/tasks/${task.id}/inspect`, {
    method: 'POST',
    body: {
      version: inspection.data.task.version,
      rootPath: join(state.directory, 'unregistered'),
      command: 'touch should-not-exist',
    },
  });
  assert.ok([200, 400].includes(attempt.response.status));
  assert.ok(observedRoots.every((root) => root === state.projectRoot));
});

const git = (cwd, args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
}).trim();

test('只读 Git 检查区分未提交仓库、干净提交与修改且不改变工作文件', async (t) => {
  const { projectRoot } = await fixture(t);
  git(projectRoot, ['init', '-b', 'main']);
  await writeFile(join(projectRoot, 'note.txt'), '第一版\n');
  const unborn = await inspectRepository(projectRoot);
  assert.equal(unborn.status, 'ok');
  assert.equal(unborn.head, null);
  assert.equal(unborn.branch, 'main');
  assert.equal(unborn.dirty, true);
  assert.ok(unborn.changedFiles.length > 0);
  git(projectRoot, ['add', 'note.txt']);
  git(projectRoot, [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
    'commit', '-m', 'fixture',
  ]);
  const clean = await inspectRepository(projectRoot);
  assert.equal(clean.status, 'ok');
  assert.equal(clean.head, git(projectRoot, ['rev-parse', 'HEAD']));
  assert.equal(clean.dirty, false);
  await writeFile(join(projectRoot, 'note.txt'), '第二版，保留修改\n');
  const modified = await inspectRepository(projectRoot);
  assert.equal(modified.dirty, true);
  assert.equal(modified.head, clean.head);
  assert.equal(await readFile(join(projectRoot, 'note.txt'), 'utf8'), '第二版，保留修改\n');
});

test('非 Git 目录或不存在目录明确不可用，不能报告干净', async (t) => {
  const { projectRoot, directory } = await fixture(t);
  for (const root of [projectRoot, join(directory, 'missing')]) {
    const result = await inspectRepository(root);
    assert.equal(result.status, 'unavailable');
    assert.equal(result.dirty, null);
    assert.ok(result.message);
  }
});
