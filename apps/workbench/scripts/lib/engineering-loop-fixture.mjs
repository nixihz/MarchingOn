import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { openStore } from '../../server/store.mjs';
import { createApp } from '../../server/app.mjs';
import { createContextSources } from '../../server/context-sources.mjs';
import { createProjectSetupManager } from '../../server/project-setup-manager.mjs';
import { createEngineeringManager, executeEngineeringCommand } from '../../server/engineering-manager.mjs';
import { createImplementationManager } from '../../server/implementation-manager.mjs';
import { createBrowserVerificationManager } from '../../server/browser-verification-manager.mjs';
import { createAcceptanceManager } from '../../server/acceptance-manager.mjs';
import { createAcceptanceRepairManager } from '../../server/acceptance-repair-manager.mjs';
import { createProjectCheckManager } from '../../server/project-check-manager.mjs';
import { createPreview } from '../../server/preview.mjs';
import { engineeringEnvironment } from '../../server/engineering-targets.mjs';
import * as contracts from '../../contracts/workbench.ts';

const exec = promisify(execFile);
const writable = 'frontend/state.mjs';
const functions = `export function fromPayload(result) {
  return { rows: [...result.data.list], count: result.data.pagination.count };
}
`;
export const brokenSource = `${functions}export function afterFailure(previous, kind) {
  return previous;
}
`;
const partialSource = `${functions}export function afterFailure(previous, kind) {
  if (kind === 'business') return { rows: [], count: 0 };
  return previous;
}
`;
const fixedSource = `${functions}export function afterFailure(previous, kind) {
  return { rows: [], count: 0 };
}
`;

const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>研发闭环固定列表</title></head>
<body><main><label>接口名称 <input placeholder="请输入接口名称"></label><button>查询</button>
<table><tbody></tbody></table><div class="arco-pagination-total"></div></main>
<script type="module" src="/main.js"></script></body></html>`;
const main = `import { fromPayload, afterFailure } from './state.mjs';
import './main.css';
const input = document.querySelector('input');
const button = document.querySelector('button');
const tbody = document.querySelector('tbody');
const total = document.querySelector('.arco-pagination-total');
let state = { rows: [], count: 0 };
function paint() {
  tbody.replaceChildren(...state.rows.map(row => {
    const tr = document.createElement('tr'); const td = document.createElement('td');
    td.textContent = row.name; tr.append(td); return tr;
  }));
  total.textContent = '共 ' + state.count + ' 条';
}
async function query() {
  if (button.classList.contains('arco-btn-loading')) return;
  button.classList.add('arco-btn-loading');
  let kind = 'network';
  try {
    const response = await fetch('/api/v1/interfaces/list?name=' + encodeURIComponent(input.value));
    const result = await response.json();
    kind = response.ok ? 'business' : 'network';
    if (!response.ok || result.errors) throw new Error('列表查询失败');
    state = fromPayload(result);
  } catch { state = afterFailure(state, kind); }
  finally { paint(); button.classList.remove('arco-btn-loading'); }
}
button.addEventListener('click', query); query();
`;
const verify = `import assert from 'node:assert/strict';
import { fromPayload, afterFailure } from './state.mjs';
const payload = { data: { list: [{ name: '保留的结果' }], pagination: { count: 18 } } };
const populated = fromPayload(payload);
assert.deepEqual(populated, { rows: [{ name: '保留的结果' }], count: 18 });
populated.rows.pop();
assert.equal(payload.data.list.length, 1, '成功结果不能与响应列表共享可变数组');
assert.deepEqual(fromPayload({ data: { list: [], pagination: { count: 0 } } }), { rows: [], count: 0 });
const previous = Object.freeze({ rows: Object.freeze([{ name: '原始结果' }]), count: 18 });
for (const kind of ['business', 'network']) afterFailure(previous, kind);
assert.equal(previous.count, 18, '失败转换不能修改之前的已发布状态');
assert.equal(previous.rows.length, 1);
console.log('成功列表、空态和既有状态不可变性回归通过；失败清理由真实浏览器检查。');
`;

function closedPort(url) {
  const address = new URL(url);
  return new Promise(resolve => {
    const socket = createConnection({ host: address.hostname, port: Number(address.port) });
    const finish = closed => { socket.destroy(); resolve(closed); };
    socket.once('connect', () => finish(false));
    socket.once('error', error => finish(error.code === 'ECONNREFUSED'));
    socket.setTimeout(1000, () => finish(false));
  });
}

export function createLoopFixture({ directory, nodePath, chromium, signal, workbenchDistDir }) {
  const rootPath = join(directory, 'repository');
  const setupId = 'engineering-loop';
  const endpoints = [];
  const browsers = [];
  const commands = [];
  const adapters = [];
  const contractValidations = new Map();
  const contractFailures = [];
  const resources = {};
  let baseUrl;
  let closing;
  const alive = () => signal.throwIfAborted();
  const id = () => randomUUID();
  const beforeAction = ({ taskId, targetId }) => { alive(); return resources.setup.assertTaskCurrent(taskId, { kind: 'engineering', targetId }); };
  function validateResponse(path, method, body) {
    const validate = (name, value) => {
      try { contracts[name].parse(value); }
      catch (error) {
        contractFailures.push({ path, method, schema: name, message: error.message });
        throw Object.assign(new Error(`${method} ${path} 响应不符合 ${name}: ${error.message}`), { code: 'response_contract' });
      }
      contractValidations.set(name, (contractValidations.get(name) ?? 0) + 1);
    };
    if (/^\/api\/tasks(?:\/[^/]+)?$/.test(path)) validate('taskSchema', body.task);
    if (/\/acceptance$/.test(path)) validate('acceptanceDataSchema', body);
    if (/\/acceptance\/(checklists|judgments)$/.test(path)) validate('acceptanceWriteResultSchema', body);
    if (/\/acceptance\/requests\//.test(path)) validate('acceptanceReceiptResultSchema', body);
    if (/\/acceptance\/repair-options$/.test(path)) validate('repairOptionsSchema', body);
    if (/\/acceptance\/repair-requests\//.test(path)) validate('repairReceiptResultSchema', body);
    if (/\/acceptance\/repairs(?:\/[^/]+(?:\/stop)?)?$/.test(path)) {
      validate(method === 'POST' ? 'repairWriteResultSchema' : /\/repairs$/.test(path) ? 'repairListSchema' : 'repairResultSchema', body);
    }
    if (/^\/api\/project-setups\/[^/]+(?:\/check)?$/.test(path)) validate('projectSetupSchema', body.setup);
    if (/^\/api\/project-setups\/[^/]+\/(activate|disable)$/.test(path)) validate('projectSetupWriteResultSchema', body);
    if (/\/project-check-candidates$/.test(path)) validate('projectCheckCandidateResultSchema', body);
    if (/^\/api\/project-check-candidates\/[^/]+\/proofs(?:\/[^/]+\/stop)?$/.test(path)) validate('projectCheckProofResultSchema', body);
    if (/^\/api\/project-setups\/[^/]+\/checks$/.test(path)) validate('projectCheckCandidatesSchema', body);
    if (/^\/api\/project-setups\/[^/]+\/check-adoptions\//.test(path)) validate('projectCheckAdoptionSchema', body);
    if (/\/project-check-runs(?:\/[^/]+\/stop)?$/.test(path)) validate(method === 'POST' ? 'projectCheckRunResultSchema' : 'taskProjectChecksSchema', body);
    if (/\/effective-config$/.test(path)) validate('effectiveProjectConfigSchema', body.config);
    if (/\/export$/.test(path)) {
      validate('taskSchema', body.task); validate('acceptanceDataSchema', body.acceptance);
      for (const repair of body.acceptanceRepairs) validate('acceptanceRepairSchema', repair);
    }
  }
  async function request(path, payload) {
    alive();
    const response = await fetch(`${baseUrl}${path}`, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
    const body = await response.json();
    await appendFile(join(directory, 'http.jsonl'), JSON.stringify({ time: new Date().toISOString(),
      method: payload === undefined ? 'GET' : 'POST', path, status: response.status, request: payload, response: body }) + '\n');
    if (!response.ok) throw Object.assign(new Error(`${path}: HTTP ${response.status} ${body.error?.message ?? JSON.stringify(body)}`), { code: body.error?.code ?? 'http_error' });
    validateResponse(path, payload === undefined ? 'GET' : 'POST', body);
    return body;
  }
  async function poll(read, done, label) {
    const deadline = Date.now() + 120000;
    for (;;) {
      alive(); const value = await read();
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`${label} 等待超时。`);
      await new Promise(resolve => setTimeout(resolve, 70));
    }
  }
  async function task(taskId) { return (await request(`/api/tasks/${taskId}`)).task; }
  async function capture(taskId, bundleId, reference) {
    return (await request(`/api/tasks/${taskId}/revisions`, {
      version: (await task(taskId)).version, targetId: setupId, bundleId, implementationRef: reference,
    })).revision;
  }
  async function operation(taskId, revisionId, actionId) {
    const started = await request(`/api/tasks/${taskId}/operations`, {
      version: (await task(taskId)).version, targetId: setupId, revisionId, actionId, requestId: id(),
    });
    const result = await poll(() => request(`/api/tasks/${taskId}/engineering`),
      data => data.operations.some(item => item.id === started.operation.id && !['queued', 'running'].includes(item.status)), actionId);
    const finished = result.operations.find(item => item.id === started.operation.id);
    assert.equal(finished.status, 'succeeded', JSON.stringify(finished));
    return finished;
  }
  async function browser(taskId, revisionId) {
    const started = await request(`/api/tasks/${taskId}/browser-verifications`, { revisionId, scenarioId: 'demo-list-recovery' });
    return (await poll(() => request(`/api/tasks/${taskId}/browser-verifications/${started.report.id}`),
      value => !['queued', 'running'].includes(value.report.status), '浏览器检查')).report;
  }
  async function repair(taskId, failureReportId) {
    const view = await request(`/api/tasks/${taskId}/acceptance`);
    const started = await request(`/api/tasks/${taskId}/acceptance/repairs`, {
      version: view.taskVersion, requestId: id(), checklistId: view.checklist.id, itemId: view.items[0].id,
      revisionId: view.currentRevision.id, evidence: { kind: 'browser', id: failureReportId },
      authorizedBy: '固定场景操作员', maxRounds: 2,
    });
    const result = (await poll(() => request(`/api/tasks/${taskId}/acceptance/repairs/${started.repair.id}`),
      value => value.repair.state.kind === 'finished', '限次返修')).repair;
    assert.equal(result.state.outcome, 'ready_for_acceptance', JSON.stringify(result));
    assert.equal(result.rounds.length, 2, '两轮返修必须由真实的第一轮浏览器失败触发。');
    assert.equal(result.rounds[0].result, 'check_failed');
    assert.equal(result.rounds[0].failure.kind, 'browser');
    assert.ok(result.rounds[0].failure.record.checks.some(item => item.id === 'network-error' && !item.passed));
    assert.equal(result.rounds[1].result, 'technically_passed');
    const acceptance = await request(`/api/tasks/${taskId}/acceptance`);
    assert.ok(acceptance.items.every(item => item.status !== 'pass'), '技术成功不能自动写入业务验收通过。');
    return result;
  }
  async function taskChecks(taskId, revisionId) {
    const started = await request(`/api/tasks/${taskId}/project-check-runs`, { revisionId, requestId: id() });
    const view = await poll(() => request(`/api/tasks/${taskId}/project-check-runs`),
      value => value.runs.some(run => run.id === started.run.id && run.status === 'finished'), '任务项目检查');
    return view.runs.find(run => run.id === started.run.id);
  }
  async function createTask(title) {
    const created = (await request('/api/tasks', { projectId: resources.store.project.id, setupId,
      title, goal: '请求失败后清空旧列表和总数，恢复查询成功', acceptance: '业务错误和网络错误清空旧结果，恢复及空态正常',
      owner: '固定场景操作员', source: '隔离工程闭环 CLI' })).task;
    await request(`/api/tasks/${created.id}/acceptance/checklists`, { version: created.version,
      requestId: id(), confirmedBy: '固定场景操作员', items: [created.acceptance] });
    const bundle = (await request(`/api/tasks/${created.id}/bundles`, { version: (await task(created.id)).version, sourceIds: ['brief'] })).bundle;
    return { task: await task(created.id), bundle };
  }
  return {
    rootPath, setupId, request, task, capture, operation, browser, repair, taskChecks, createTask,
    reportPath: reportId => join(directory, 'browser-reports', reportId, 'report.json'),
    async regress() { alive(); await writeFile(join(rootPath, writable), brokenSource); },
    async start() {
      alive();
      await mkdir(join(rootPath, 'frontend'), { recursive: true });
      await Promise.all([
        writeFile(join(rootPath, '.gitignore'), 'frontend/dist/\n'),
        writeFile(join(rootPath, 'frontend/package.json'), '{"type":"module","private":true}\n'),
        writeFile(join(rootPath, 'frontend/index.html'), html),
        writeFile(join(rootPath, 'frontend/main.js'), main),
        writeFile(join(rootPath, writable), brokenSource),
        writeFile(join(rootPath, 'frontend/main.css'), 'body{margin:0;font-family:system-ui}main{width:100%;overflow:auto}table{width:100%}input{max-width:50vw}\n'),
        writeFile(join(rootPath, 'frontend/verify.mjs'), verify),
        writeFile(join(rootPath, 'DESIGN.md'), '# 固定列表\n\n输入、查询按钮和结果表格使用流式布局；移动视口不产生页面横向滚动。\n'),
        writeFile(join(rootPath, 'brief.md'), '原验收条件：业务错误与网络错误后清空旧列表和总数，恢复查询与空结果正常。\n'),
      ]);
      const git = async args => (await exec('git', ['-C', rootPath, ...args], {
        timeout: 10000, encoding: 'utf8', signal, env: engineeringEnvironment(),
      })).stdout.trim();
      await git(['init', '-q', '-b', 'codex/engineering-loop']);
      await git(['config', 'user.name', '隔离闭环验证']);
      await git(['config', 'user.email', 'engineering-loop@example.invalid']);
      await git(['add', '.']); await git(['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', '固定错误列表基线']);
      const baseHead = await git(['rev-parse', 'HEAD']);
      const target = { id: setupId, name: '隔离闭环列表', rootPath,
        expectedBranch: 'codex/engineering-loop', baseHead, origin: 'registered-rehearsal-copy',
        includePaths: ['frontend', 'DESIGN.md'], fixture: 'demo-demand-list',
        implementation: { enabled: true, rehearsalOnly: true, files: [writable], readFiles: ['frontend/main.js', 'frontend/verify.mjs'] },
        artifactPath: 'frontend/dist', timeoutMs: 60000,
        actions: ['verify', 'build', 'preview', 'preview.stop'].map(id => ({ id, label: id })),
        commands: {
          verify: [{ executable: nodePath, args: ['frontend/verify.mjs'] }],
          build: [{ executable: nodePath, args: [fileURLToPath(new URL('./engineering-loop-build.mjs', import.meta.url))] }],
        } };
      const descriptor = { id: setupId, name: target.name, rootPath, repository: 'local-fixture://engineering-loop',
        registryVersion: 'engineering-loop-fixture-v1', fingerprint: baseHead,
        context: { targetId: setupId, includePaths: ['frontend', 'DESIGN.md', 'brief.md'] },
        engineering: { targetId: setupId, ...target }, release: { local: null, shipyard: [] }, observation: { kubernetes: [] },
        provenance: [{ field: 'rootPath', source: 'isolated-cli-registration', reference: rootPath,
          description: 'CLI 只登记本次自有临时目录。' }] };
      const registry = { list: () => [structuredClone(descriptor)], describe(id) { assert.equal(id, setupId); return structuredClone(descriptor); },
        tools: () => [{ id: 'node', executable: nodePath, source: 'isolated-cli-toolchain' }] };
      resources.store = openStore({ dbPath: join(directory, 'workbench.sqlite'), projectRoot: directory });
      const runtime = { available: true, version: 'fixed-substitute-v1',
        host: { id: 'fixed-substitute', version: '1', executableFingerprint: 'no-live-model' },
        model: 'deterministic-source-patch-substitute', providerFingerprint: 'no-network-provider', adapterFingerprint: 'fixed-v1',
        roles: ['analyst', 'reviewer'].map(id => ({ id, skillVersion: `fixed-substitute-${id}-v1` })),
        fingerprint: 'fixed-model-substitute-v1', message: '固定模型替身，仅验证工程编排，不验证模型质量。',
        sources: { model: 'cli-fixed-substitute', executable: 'cli-fixed-substitute', provider: 'cli-fixed-substitute' } };
      const adapter = {
        async profile() { return structuredClone(runtime); },
        async run(input) {
          alive();
          const file = input.files.find(file => file.path === writable);
          assert.ok(file, '模型替身只处理登记的状态源码。');
          const afterContent = file.content === brokenSource ? partialSource : file.content === partialSource ? fixedSource : null;
          assert.ok(afterContent, '模型替身拒绝未登记源码状态，不能虚构成功。');
          const call = { number: adapters.length + 1, taskId: input.bundle.taskId, instruction: input.instruction,
            path: file.path, beforeSha256: file.sha256, afterContent };
          adapters.push(call); await appendFile(join(directory, 'model-substitute.jsonl'), JSON.stringify(call) + '\n');
          return { result: { summary: '固定替身按既定两步修改状态转换', limitations: ['没有调用真实模型。'],
            files: [{ path: file.path, beforeSha256: file.sha256, afterContent, rationale: '先处理业务失败，再根据真实网络失败断言补齐清理。' }] } };
        },
      };
      resources.setup = createProjectSetupManager({ store: resources.store, adapter, registry, methods: [], projectChecks: () => resources.checks });
      const sources = createContextSources({ projectRoot: rootPath,
        catalog: [{ id: 'brief', title: '固定验收条件', root: rootPath, path: 'brief.md', origin: 'project' }] });
      resources.engineering = createEngineeringManager({ store: resources.store, targets: [target], artifactRoot: join(directory, 'artifacts'),
        beforeAction: ({ taskId, ...input }) => { alive(); return resources.setup.assertTaskCurrent(taskId, input); },
        resolveTarget: (taskId, targetId) => resources.setup.engineeringTarget(taskId, targetId),
        execute(input) { return executeEngineeringCommand({ ...input,
          onSpawn(record) {
            commands.push({ ...record, executable: input.executable, args: input.args, closed: false });
            appendFileSync(join(directory, 'resources.jsonl'), JSON.stringify({ event: 'engineering-spawn', ...record, args: input.args }) + '\n');
            input.onSpawn?.(record);
          },
          onClose(record) {
            Object.assign(commands.find(command => command.pid === record.pid), record, { closed: true });
            appendFileSync(join(directory, 'resources.jsonl'), JSON.stringify({ event: 'engineering-close', ...record }) + '\n');
            input.onClose?.(record);
          },
        }); },
        async previewFactory(input) { const preview = await createPreview(input); endpoints.push({ kind: 'preview', url: preview.url }); return preview; },
      });
      resources.implementation = createImplementationManager({ store: resources.store, targets: [target], adapter,
        recordRoot: join(directory, 'implementations'), beforeAction, beforePropose: bundle => sources.assertFresh(bundle) });
      resources.browser = await createBrowserVerificationManager({ store: resources.store, targets: [target], engineeringManager: resources.engineering,
        reportRoot: join(directory, 'browser-reports'), beforeAction, chromium: { async launch(options) {
          const browser = await chromium.launch(options); browsers.push(browser); return browser;
        } } });
      resources.checks = createProjectCheckManager({ store: resources.store, targets: [target], engineeringManager: resources.engineering,
        browserVerificationManager: resources.browser, projectSetupManager: resources.setup, beforeAction });
      resources.acceptance = createAcceptanceManager({ store: resources.store, engineeringManager: resources.engineering,
        browserVerificationManager: resources.browser, projectCheckManager: resources.checks });
      resources.repairs = createAcceptanceRepairManager({ store: resources.store, targets: [target], implementationManager: resources.implementation,
        engineeringManager: resources.engineering, browserVerificationManager: resources.browser, acceptanceManager: resources.acceptance,
        projectCheckManager: resources.checks, beforeAction });
      resources.server = createApp({ store: resources.store, distDir: workbenchDistDir ?? join(rootPath, 'frontend/dist'), contextSources: sources,
        projectSetupManager: resources.setup, engineeringManager: resources.engineering, implementationManager: resources.implementation,
        browserVerificationManager: resources.browser, acceptanceManager: resources.acceptance,
        acceptanceRepairManager: resources.repairs, projectCheckManager: resources.checks });
      resources.server.listen(0, '127.0.0.1'); await once(resources.server, 'listening');
      baseUrl = `http://127.0.0.1:${resources.server.address().port}`;
      endpoints.push({ kind: 'api', url: baseUrl });
      return { rootPath, baseHead, baseUrl, setupId, target, dbPath: join(directory, 'workbench.sqlite'), model: runtime };
    },
    async close() {
      closing ??= (async () => {
        const errors = [];
        for (const name of ['repairs', 'checks', 'browser', 'implementation', 'engineering']) {
          try { await resources[name]?.close(); } catch (error) { errors.push({ resource: name, message: error.message }); }
        }
        for (const browser of browsers) try { await browser.close(); } catch (error) { errors.push({ resource: 'chromium', message: error.message }); }
        if (resources.server) {
          resources.server.closeAllConnections();
          await new Promise(resolve => resources.server.close(resolve));
        }
        try { resources.store?.close(); } catch (error) { errors.push({ resource: 'sqlite', message: error.message }); }
        const ports = await Promise.all([...new Map(endpoints.map(item => [item.url, item])).values()].map(async endpoint => ({ ...endpoint, closed: await closedPort(endpoint.url) })));
        const browserConnections = browsers.map((browser, index) => ({ number: index + 1, closed: !browser.isConnected() }));
        await writeFile(join(directory, 'response-contracts.json'), JSON.stringify({ schemas: Object.fromEntries(contractValidations), failures: contractFailures }, null, 2) + '\n');
        return { status: errors.length || ports.some(port => !port.closed) || commands.some(command => !command.closed)
          || browserConnections.some(browser => !browser.closed) ? 'failed' : 'passed', errors,
          endpoints: ports, commands, browsers: browserConnections, evidencePreserved: true };
      })();
      return closing;
    },
  };
}
