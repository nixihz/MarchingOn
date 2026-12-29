import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createApp } from '../server/app.mjs';
import { openStore } from '../server/store.mjs';
import { createContextSources } from '../server/context-sources.mjs';
import { createContextRetrieval } from '../server/project-context.mjs';
import { createContextAssemblyManager } from '../server/context-assembly-manager.mjs';
import { createEngineeringManager } from '../server/engineering-manager.mjs';
import { createProjectSetupManager } from '../server/project-setup-manager.mjs';

const entry = fileURLToPath(new URL('../scripts/harness-mcp.mjs', import.meta.url));
const scenario = 'export const scenario = "列表请求失败后重试，保留相同筛选条件。";\n';
const code = `${scenario}export function retryList(filters) { return filters; }\n`;
const draft = { title: '列表失败后重试', goal: '列表请求失败后允许重试。', acceptance: '重试前后保留相同筛选条件。' };

async function fixture(testContext) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-harness-'));
  const rootPath = join(directory, 'project');
  await mkdir(join(rootPath, 'src'), { recursive: true });
  const file = join(rootPath, 'src/list.mjs');
  await writeFile(file, code);
  await writeFile(join(rootPath, 'AGENTS.md'), '列表重试应保留筛选条件；构建前先核对原场景。\n');
  const git = args => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-qb', 'harness-test']);
  git(['add', '.']);
  git(['-c', 'user.name=本机测试', '-c', 'user.email=harness@example.invalid', 'commit', '-qm', '工作台基线']);
  const target = {
    id: 'fixture', name: '隔离项目', rootPath, includePaths: ['src', 'AGENTS.md'],
    baseHead: git(['rev-parse', 'HEAD']), expectedBranch: 'harness-test', origin: 'registered-existing-checkout',
    artifactPath: 'dist',
    actions: [{ id: 'verify', label: '固定回归' }, { id: 'build', label: '固定构建' }],
    commands: {
      verify: [{ executable: process.execPath, cwd: '.', args: ['--input-type=module', '-e',
        "import assert from 'node:assert/strict'; import { retryList } from './src/list.mjs'; assert.equal(retryList('筛选=已付款'), '筛选=已付款'); process.stdout.write('筛选条件保留\\n');"] }],
      build: [{ executable: process.execPath, cwd: '.', args: ['-e',
        "const fs = require('node:fs'); fs.mkdirSync('dist', { recursive: true }); fs.writeFileSync('dist/index.html', '<!doctype html><title>固定制品</title>'); fs.copyFileSync('src/list.mjs', 'dist/list.mjs');"] }],
    },
    timeoutMs: 3000,
  };
  const dbPath = join(directory, 'workbench.sqlite');
  const store = openStore({ dbPath, projectRoot: rootPath });
  const setup = createProjectSetupManager({ store, registry: { list: () => [] } });
  const contextSources = createContextSources({ projectRoot: rootPath, catalog: [] });
  const contextAssemblyManager = createContextAssemblyManager({ store, contextSources, projectSetupManager: setup,
    retrieval: createContextRetrieval({ targets: [target] }) });
  const engineeringManager = createEngineeringManager({ store, targets: [target], artifactRoot: join(directory, 'artifacts'),
    resolveTarget: (taskId, targetId) => setup.engineeringTarget(taskId, targetId) });
  const state = { createResponseFault: null, updateResponseFault: false, taskReads: 0, nextTaskRead: null, file };
  const runManager = {
    prepare: async () => ({ hostVersion: 'fixture', skillVersion: '1.0.0' }),
    start: runId => store.updateRun(runId, { status: 'running' }),
  };
  const server = createApp({ store, distDir: directory, projectSetupManager: setup, contextSources, contextAssemblyManager,
    engineeringManager, runManager, implementationManager: { list: () => ({ runs: [] }) } });
  server.prependListener('request', (request, response) => {
    if (request.method === 'GET' && /^\/api\/tasks\/[^/]+$/.test(request.url)) {
      state.taskReads += 1;
      state.nextTaskRead?.resolve();
      state.nextTaskRead = null;
    }
    if (state.updateResponseFault && request.method === 'PATCH') {
      state.updateResponseFault = false;
      response.end = () => response.destroy();
    }
    if (!state.createResponseFault || request.method !== 'POST' || !['/api/tasks', '/api/work/records'].includes(request.url)) return;
    const fault = state.createResponseFault;
    state.createResponseFault = null;
    const end = response.end.bind(response);
    response.end = fault === 'drop' ? () => response.destroy() : () => end('[]');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  const clients = [];
  testContext.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    await engineeringManager.close();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  return Object.assign(state, {
    origin, dbPath, rootPath,
    finishAnalysis(runId, summary) { store.updateRun(runId, { status: 'succeeded', result: { summary } }); },
    async connect(name, mode = 'legacy') {
      const client = new Client({ name, version: '1.0.0' }, { versionNegotiation: { mode } });
      clients.push(client);
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, '--port', String(port)] }), { timeout: 10000 });
      return client;
    },
    async request(path, payload, method = payload ? 'POST' : 'GET') {
      const response = await fetch(origin + path, {
        method, headers: payload && { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
        body: payload && JSON.stringify(payload),
      });
      const result = await response.json();
      assert.ok(response.ok, JSON.stringify(result));
      return result;
    },
  });
}

async function call(client, name, input = {}) {
  const result = await client.callTool({ name, arguments: input }, { timeout: 12000 });
  assert.ok(!result.isError, JSON.stringify(result.content));
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

async function failure(client, name, input) {
  const result = await client.callTool({ name, arguments: input }, { timeout: 10000 });
  assert.equal(result.isError, true, JSON.stringify(result));
  return result.structuredContent;
}

async function freeze(client, task) {
  const { assembly } = await call(client, 'assemble_context', {
    taskId: task.id, version: task.version, targetId: 'fixture', requestId: randomUUID(),
  });
  assert.equal(assembly.canApply, true);
  assert.ok(assembly.sources.some(source => source.path === 'src/list.mjs'));
  assert.ok(assembly.sources.every(source => !Object.hasOwn(source, 'content')));
  return call(client, 'freeze_context', { taskId: task.id, version: task.version, assemblyId: assembly.id, requestId: randomUUID() });
}

async function readFinished(client, taskId, operationId) {
  const deadline = Date.now() + 7000;
  do {
    const evidence = await call(client, 'get_task_evidence', { taskId, operationId });
    if (!['queued', 'running'].includes(evidence.operation.status)) return evidence;
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error('工程操作未在测试时限内结束。');
}

test('两个 stdio 宿主接续同一任务与冻结资料，工程通过不会替代业务验收', async testContext => {
  const environment = await fixture(testContext);
  const first = await environment.connect('外部执行端一');
  const second = await environment.connect('外部执行端二', 'auto');
  const input = { ...draft, requestId: randomUUID() };
  const [{ task }, replay] = await Promise.all([call(first, 'create_task_draft', input), call(second, 'create_task_draft', input)]);
  assert.equal(task.id, replay.task.id);
  assert.equal(task.owner, '');
  assert.equal(task.status, 'draft');
  assert.equal(task.url, `${environment.origin}/#task=${task.id}`);
  const found = await call(second, 'list_tasks', { query: '失败后重试' });
  assert.deepEqual(found.tasks.map(item => item.id), [task.id]);
  const { task: saved } = await environment.request(`/api/tasks/${task.id}/acceptance/checklists`, {
    version: task.version, requestId: randomUUID(), confirmedBy: '隔离测试负责人', items: [draft.acceptance],
  });
  const prepared = await freeze(first, saved);
  const { task: resumed, bundles } = await call(second, 'get_task', { taskId: task.id });
  assert.equal(resumed.acceptance, draft.acceptance);
  assert.equal(resumed.version, prepared.task.version);
  assert.equal(bundles[0].id, prepared.bundle.id);
  const inputRef = { taskId: task.id, bundleId: prepared.bundle.id };
  const metadata = await call(second, 'read_context', inputRef);
  assert.equal(metadata.bundle.digest, prepared.bundle.digest);
  assert.ok(!JSON.stringify(metadata).includes(code.trim()));
  const source = metadata.bundle.sources.find(item => item.path === 'src/list.mjs');
  const content = await call(second, 'read_context', { ...inputRef, sourceId: source.id });
  assert.ok(content.source.content.trim().endsWith(code.trim()));

  const captured = await call(second, 'capture_revision', { ...inputRef, version: resumed.version, implementationRef: '隔离 Git 基线' });
  const verifyInput = { taskId: task.id, revisionId: captured.revision.id, version: captured.task.version, actionId: 'verify', requestId: randomUUID() };
  const started = await call(second, 'run_engineering', verifyInput);
  assert.equal((await call(first, 'run_engineering', verifyInput)).operation.id, started.operation.id);
  const evidence = await readFinished(first, task.id, started.operation.id);
  assert.equal(evidence.operation.status, 'succeeded', JSON.stringify(evidence.operation));
  assert.match(evidence.operation.logTail, /筛选条件保留/);
  assert.equal(evidence.currentRevision.id, captured.revision.id);
  assert.equal(evidence.operations.length, 1);
  assert.equal(evidence.acceptance.items[0].status, 'unverified');
  assert.ok(evidence.acceptance.evidence.some(item => item.kind === 'engineering' && item.result === 'pass' && item.id === started.operation.id));
  assert.equal(evidence.delivery.currentHandoffId, null);
  assert.equal(evidence.delivery.progress.kind, 'handoff-blocked');
  const build = await call(first, 'run_engineering', { ...verifyInput, version: evidence.task.version, actionId: 'build', requestId: randomUUID() });
  const built = await readFinished(second, task.id, build.operation.id);
  assert.equal(built.operation.status, 'succeeded', JSON.stringify(built.operation));
  assert.match(built.operation.result.artifactDigest, /^[a-f0-9]{64}$/);
  assert.ok(built.acceptance.evidence.some(item => item.id === build.operation.id && item.result === 'pass'));
  assert.equal(built.acceptance.items[0].status, 'unverified');
});

test('未绑定任务不自动选用唯一上下文目标，目录恢复后仍须显式选择', async testContext => {
  const environment = await fixture(testContext);
  const client = await environment.connect('核对项目的宿主');
  const offline = `${environment.rootPath}-offline`;
  await rename(environment.rootPath, offline);
  const { task } = await call(client, 'create_task_draft', { ...draft, requestId: randomUUID() });
  const input = { taskId: task.id, version: task.version, requestId: randomUUID() };
  assert.equal(task.projectBinding, null);

  const blocked = await failure(client, 'assemble_context', input);
  assert.equal(blocked.code, 'context_targets_unavailable');
  const explicit = await failure(client, 'assemble_context', { ...input, targetId: 'fixture' });
  assert.equal(explicit.code, 'context_target_unavailable');
  assert.match(explicit.message, /隔离项目.*当前服务/);
  assert.ok(!explicit.message.includes(environment.rootPath));
  const offlineOptions = await call(client, 'project_options');
  assert.deepEqual(offlineOptions.contextTargets.map(({ id, available }) => [id, available]), [['fixture', false]]);
  const progress = await call(client, 'get_task_progress', { taskId: task.id });
  assert.equal(progress.nextStep.state, 'blocked');
  assert.equal(progress.nextStep.id, 'context');
  assert.equal(progress.references.bundleId, null);
  assert.deepEqual((await environment.request(`/api/tasks/${task.id}/context-assemblies`)).assemblies, []);

  await rename(offline, environment.rootPath);
  const changed = await call(client, 'wait_task_progress', { taskId: task.id, since: progress.observation, timeoutMs: 5000 });
  assert.equal(changed.status, 'changed');
  assert.equal(changed.progress.task.version, task.version);
  assert.equal(changed.progress.nextStep.action, '选择上下文项目');
  assert.equal((await failure(client, 'assemble_context', input)).code, 'context_target_required');
  assert.equal((await failure(client, 'assemble_context', { ...input, targetId: 'other' })).code, 'context_target_not_found');
  assert.deepEqual((await environment.request(`/api/tasks/${task.id}/context-assemblies`)).assemblies, []);
  const { assembly } = await call(client, 'assemble_context', { ...input, targetId: 'fixture' });
  assert.ok(assembly.sources.some(source => source.path === 'src/list.mjs'));
  const reread = await call(client, 'get_task', { taskId: task.id });
  assert.equal(reread.task.version, task.version);
  assert.equal(reread.task.projectBinding, null);
  assert.deepEqual(reread.bundles, []);
});

test('工作记录响应丢失后在新会话按原请求恢复，重放不会多建任务或重复追加', async t => {
  const environment = await fixture(t);
  const first = await environment.connect('断开的客户端');
  const input = { project: 'MarchingOn', title: '接续回执', goal: '验证断点恢复',
    kind: 'progress', text: '确认第一版', requestId: randomUUID() };
  environment.createResponseFault = 'drop';
  const unknown = await failure(first, 'record_progress', input);
  assert.equal(unknown.code, 'result_unknown');
  assert.equal(unknown.requestId, input.requestId);
  await first.close();
  const second = await environment.connect('恢复回执的客户端');
  const replay = await call(second, 'record_progress', input);
  assert.equal(replay.reused, true);
  const resumed = await call(second, 'resume_work', { query: '接续回执' });
  assert.equal(resumed.history.length, 1);
  assert.equal(resumed.latest.id, replay.recordId);
  assert.equal(resumed.latest.text, '确认第一版');
  assert.equal((await call(second, 'list_my_work')).total, 1);
});

test('草稿响应丢失时可用原请求接续，改变输入不会重复建单', async testContext => {
  const environment = await fixture(testContext);
  const first = await environment.connect('失去回执的执行端');
  const input = { title: '没有重复的任务', goal: '核对同一次请求', requestId: randomUUID() };
  environment.createResponseFault = 'drop';
  const unknown = await failure(first, 'create_task_draft', input);
  assert.equal(unknown.code, 'result_unknown');
  assert.equal(unknown.requestId, input.requestId);
  await first.close();
  const tasks = (await environment.request('/api/tasks')).tasks;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].title, input.title);
  const reopened = openStore({ dbPath: environment.dbPath, projectRoot: environment.rootPath });
  try {
    assert.equal(reopened.createTask({ projectId: reopened.project.id, ...input }).id, tasks[0].id);
  } finally { reopened.close(); }
  const second = await environment.connect('核对原请求的执行端');
  environment.createResponseFault = 'invalid';
  const invalid = await failure(second, 'create_task_draft', input);
  assert.equal(invalid.code, 'result_unknown');
  assert.equal(invalid.requestId, input.requestId);
  assert.equal((await call(second, 'create_task_draft', input)).task.id, tasks[0].id);
  assert.equal((await failure(second, 'create_task_draft', { ...input, goal: '另一目标' })).code, 'request_id_conflict');
  assert.equal((await call(second, 'list_tasks')).total, 1);
});

test('过期与跨任务依据、任意命令和人工写入不经 MCP 放行', async testContext => {
  const environment = await fixture(testContext);
  const client = await environment.connect('边界验证执行端');
  const { tools } = await client.listTools();
  assert.deepEqual(tools.filter(tool => !tool.annotations?.readOnlyHint).map(tool => tool.name).sort(),
    ['assemble_context', 'capture_revision', 'create_knowledge_branch', 'create_task_draft', 'delete_branch_item', 'discard_knowledge_branch',
      'freeze_context', 'merge_knowledge_branch', 'record_progress', 'run_engineering', 'save_branch_item', 'start_analysis', 'update_task']);
  const { task } = await call(client, 'create_task_draft', { ...draft, requestId: randomUUID() });
  const { task: other } = await call(client, 'create_task_draft', { title: '其他任务', goal: '其他目标', requestId: randomUUID() });
  const { bundle, task: current } = await freeze(client, task);
  assert.equal((await failure(client, 'read_context', { taskId: other.id, bundleId: bundle.id })).code, 'bundle_not_found');
  await writeFile(environment.file, `${scenario}export function retryList() { return "旧筛选丢失"; }\n`);
  const captured = { taskId: task.id, bundleId: bundle.id, version: current.version, implementationRef: '旧上下文不能使用' };
  assert.equal((await failure(client, 'capture_revision', captured)).code, 'bundle_stale');

  const updated = await freeze(client, current);
  const { revision, task: revised } = await call(client, 'capture_revision', {
    ...captured, bundleId: updated.bundle.id, version: updated.task.version, implementationRef: '当前失败现场',
  });
  const operation = { taskId: task.id, version: revised.version, revisionId: revision.id, requestId: randomUUID() };
  await failure(client, 'run_engineering', { ...operation, actionId: 'publish' });
  await failure(client, 'run_engineering', { ...operation, actionId: 'verify', command: 'pwd' });
  assert.equal((await failure(client, 'run_engineering', { ...operation, taskId: other.id, actionId: 'verify' })).code, 'revision_not_found');
  const after = await call(client, 'get_task_evidence', { taskId: task.id });
  assert.deepEqual(after.revisions.map(item => item.id), [revision.id]);
  assert.deepEqual(after.operations, []);
  assert.equal(after.delivery.currentOutcomeId, null);
  const started = await call(client, 'run_engineering', { ...operation, actionId: 'verify' });
  const failed = await readFinished(client, task.id, started.operation.id);
  assert.equal(failed.operation.status, 'failed');
  assert.equal(failed.operation.errorCode, 'command_failed');
  assert.match(failed.operation.logTail, /旧筛选丢失/);
  assert.ok(!failed.acceptance.evidence.some(item => item.id === started.operation.id && item.result === 'pass'));
});

test('对话补充目标并更新状态，两个宿主跟进同一任务的变化', async testContext => {
  const environment = await fixture(testContext);
  const first = await environment.connect('更新任务的宿主');
  const second = await environment.connect('跟进任务的宿主');
  const { task } = await call(first, 'create_task_draft', { title: draft.title, goal: draft.goal, requestId: randomUUID() });
  const input = { taskId: task.id };
  const before = await call(second, 'get_task_progress', input);
  assert.equal(before.task.status, 'draft');
  assert.equal(before.nextStep.id, 'goal');
  const requested = Promise.withResolvers();
  environment.nextTaskRead = requested;
  const waiting = call(second, 'wait_task_progress', { ...input, since: before.observation, timeoutMs: 5000 });
  await requested.promise;
  const update = { ...input, version: task.version, status: 'active', owner: '测试负责人', acceptance: draft.acceptance };
  const { task: active } = await call(first, 'update_task', update);
  assert.equal(active.scopeVersion, task.scopeVersion + 1);
  const { status, progress } = await waiting;
  assert.equal(status, 'changed');
  assert.equal(progress.task.id, task.id);
  assert.equal(progress.task.status, 'active');
  assert.equal(progress.task.owner, '测试负责人');
  assert.equal(progress.nextStep.id, 'context');
  assert.equal(progress.task.url, task.url);
  assert.equal((await failure(second, 'update_task', { ...update, status: 'archived' })).code, 'version_conflict');
  await failure(second, 'update_task', { ...input, version: active.version, status: 'delivered' });
  const noop = await call(first, 'update_task', { ...input, version: active.version, status: 'active' });
  assert.equal(noop.unchanged, true);
  const unchanged = await call(second, 'wait_task_progress', { ...input, since: progress.observation, timeoutMs: 1000 });
  assert.equal(unchanged.status, 'timeout');
  assert.equal(unchanged.progress.observation, progress.observation);
  environment.updateResponseFault = true;
  const unknown = await failure(first, 'update_task', { ...input, version: active.version, status: 'blocked' });
  assert.equal(unknown.code, 'result_unknown');
  assert.match(unknown.message, /先回读任务/);
  const blocked = await call(second, 'get_task_progress', input);
  assert.equal(blocked.task.status, 'blocked');
  assert.equal(blocked.task.scopeVersion, active.scopeVersion);
  assert.equal(blocked.nextStep.id, 'context');
});

test('跟进实际分析与独立检查，不把未读取的来源当成已完成', async testContext => {
  const environment = await fixture(testContext);
  const client = await environment.connect('接续分析的宿主');
  const { task } = await call(client, 'create_task_draft', { ...draft, requestId: randomUUID() });
  const input = { taskId: task.id };
  const prepared = await freeze(client, task);
  const start = { ...input, version: prepared.task.version, bundleId: prepared.bundle.id, role: 'analyst', requestId: randomUUID() };
  const { run } = await call(client, 'start_analysis', start);
  assert.equal((await call(client, 'start_analysis', start)).run.id, run.id);
  const running = await call(client, 'get_task_progress', input);
  assert.equal(running.references.analyst.id, run.id);
  assert.equal(running.stages.find(stage => stage.id === 'plan').state, 'running');
  assert.equal(running.stages.find(stage => stage.id === 'verify').state, 'unknown');
  assert.deepEqual(running.readErrors.map(error => error.source), ['browser']);
  environment.finishAnalysis(run.id, '按原筛选条件重试');
  const changed = await call(client, 'wait_task_progress', { ...input, since: running.observation });
  assert.equal(changed.status, 'changed');
  assert.equal(changed.progress.task.version, running.task.version);
  assert.equal(changed.progress.references.analyst.status, 'succeeded');
  assert.equal((await call(client, 'get_analysis_run', { ...input, runId: run.id })).run.result.summary, '按原筛选条件重试');
  const reviewInput = { ...start, version: changed.progress.task.version, role: 'reviewer', requestId: randomUUID() };
  await failure(client, 'start_analysis', reviewInput);
  const review = await call(client, 'start_analysis', { ...reviewInput, parentRunId: run.id });
  environment.finishAnalysis(review.run.id, '核对了失败重试和筛选保留');
  const done = await call(client, 'get_task_progress', input);
  assert.equal(done.references.reviewer.parentRunId, run.id);
  assert.equal(done.stages.find(stage => stage.id === 'plan').state, 'done');
  assert.notEqual(done.stages.find(stage => stage.id === 'acceptance').state, 'done');

  const controller = new AbortController();
  const requested = Promise.withResolvers();
  environment.nextTaskRead = requested;
  const watching = client.callTool({ name: 'wait_task_progress', arguments: { ...input, since: done.observation, timeoutMs: 10000 } },
    { timeout: 12000, signal: controller.signal });
  const cancelled = assert.rejects(watching);
  await requested.promise;
  controller.abort();
  await cancelled;
  await delay(200);
  const reads = environment.taskReads;
  await delay(1600);
  assert.equal(environment.taskReads, reads);
});
