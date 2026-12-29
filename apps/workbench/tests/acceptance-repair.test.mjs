import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { execFileSync, fork } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { openStore } from '../server/store.mjs';
import { createAcceptanceManager } from '../server/acceptance-manager.mjs';
import { createAcceptanceRepairManager } from '../server/acceptance-repair-manager.mjs';
import { createImplementationManager } from '../server/implementation-manager.mjs';
import { createEngineeringManager } from '../server/engineering-manager.mjs';
import { createApp } from '../server/app.mjs';
import { createContextSources } from '../server/context-sources.mjs';

const hash = content => createHash('sha256').update(content).digest('hex');
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-repair-'));
  const rootPath = join(directory, 'copy'); await mkdir(join(rootPath, 'src'), { recursive: true });
  const git = args => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['config', 'user.name', '返修测试']); git(['config', 'user.email', 'repair@example.invalid']);
  await writeFile(join(rootPath, '.gitignore'), 'dist/\n');
  await writeFile(join(rootPath, 'src/value.json'), '{"value":0}\n');
  await writeFile(join(rootPath, 'src/check.mjs'), `import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
const value=JSON.parse(readFileSync('src/value.json','utf8')).value;
if(process.argv[2]==='build'){mkdirSync('dist',{recursive:true});writeFileSync('dist/index.html','<!doctype html><title>fixed '+value+'</title>');}
else if(value<${options.threshold ?? 2}){console.error('remaining-outdated-results actual='+value+' expected=2');process.exit(1);}
`);
  git(['add', '.']); git(['commit', '-qm', '返修基线']); git(['checkout', '-qb', 'codex/repair-test']);
  const target = { id: 'repair-copy', name: '返修演练', rootPath, origin: 'registered-rehearsal-copy',
    expectedBranch: 'codex/repair-test', baseHead: git(['rev-parse', 'HEAD']), includePaths: ['src'],
    implementation: { enabled: true, rehearsalOnly: true, files: ['src/value.json'], readFiles: ['src/check.mjs'] },
    actions: ['verify', 'build', 'preview', 'preview.stop'].map(id => ({ id, label: id })), artifactPath: 'dist',
    commands: { verify: [{ executable: process.execPath, args: ['src/check.mjs'] }], build: [{ executable: process.execPath, args: ['src/check.mjs', 'build'] }] } };
  const state = { directory, rootPath, target, inputs: [], server: null, browserStarts: [] };
  state.store = openStore({ dbPath: join(directory, 'workbench.sqlite'), projectRoot: directory });
  const task = state.store.createTask({ projectId: state.store.project.id, title: '失败清理', goal: '失败无旧记录', acceptance: '失败无旧记录', owner: 'Builder', source: '真实行为测试' });
  state.taskId = task.id;
  state.acceptance = createAcceptanceManager({ store: state.store });
  await state.acceptance.confirm(task.id, { version: task.version, requestId: randomUUID(), confirmedBy: 'Builder', items: ['失败无旧记录'] });
  await writeFile(join(rootPath, 'brief.md'), '固定目标');
  const sources = createContextSources({ projectRoot: rootPath, catalog: [{ id: 'brief', title: '目标', root: rootPath, path: options.contextFromWritable ? 'src/value.json' : 'brief.md', origin: 'project' }] });
  state.bundle = state.store.createBundle(task.id, { version: state.store.getTask(task.id).version, sourceIds: ['brief'] }, await sources.snapshot(['brief'])).bundle;
  state.engineering = createEngineeringManager({ store: state.store, targets: [target], artifactRoot: join(directory, 'artifacts'), ...options.engineering });
  const reports = new Map();
  state.browser = {
    activity: () => [], list: () => ({ reports: [...reports.values()].reverse() }),
    taskReports: () => ({ reports: [...reports.values()].reverse() }),
    get(taskId, id) { const report = reports.get(id); assert.equal(report.taskId, taskId); return { report: structuredClone(report) }; },
    async taskEvidence(taskId, id) { const { report } = this.get(taskId, id); return { report, sha256: hash(JSON.stringify(report)) }; },
    async start(taskId, input) {
      state.browserStarts.push(input);
      const revision = state.store.engineering.getRevision(taskId, input.revisionId);
      const data = state.store.engineering.list(taskId);
      const build = data.operations.find(item => item.revisionId === revision.id && item.actionId === 'build');
      const observation = state.engineering.observationTarget(taskId, revision.id, build.id);
      assert.ok(observation);
      const report = { id: randomUUID(), taskId, revisionId: revision.id, scopeVersion: revision.scopeVersion, targetId: target.id,
        sourceDigest: revision.digest, buildOperationId: build.id, artifactDigest: build.result.artifactDigest,
        previewOperationId: observation.operationId, scenarioId: input.scenarioId, status: 'succeeded', outcome: 'passed',
        checks: [{ id: 'clear', label: '失败清理', passed: true, expected: { rowCount: 0 }, actual: { rowCount: 0 } }], screenshots: [] };
      if (options.browserResult) Object.assign(report, await options.browserResult({ state, report }));
      reports.set(report.id, report); return { report: structuredClone(report) };
    },
    async wait(id) { return structuredClone(reports.get(id)); }, async cancel() {},
  };
  const adapter = { async run(input) {
    state.inputs.push(input.instruction);
    if (options.propose) return options.propose(input, state);
    return { result: { summary: '清理失败结果', limitations: [], files: input.files.map(file => ({ path: file.path, beforeSha256: file.sha256,
      afterContent: JSON.stringify({ value: JSON.parse(file.content).value + 1 }) + '\n', rationale: '按失败日志修复' })) } };
  } };
  state.implementation = createImplementationManager({ store: state.store, targets: [target], adapter,
    recordRoot: join(directory, 'implementations'), beforePropose: bundle => sources.assertFresh(bundle), ...options.implementation });
  state.acceptance = createAcceptanceManager({ store: state.store, engineeringManager: state.engineering, browserVerificationManager: state.browser });
  state.repairs = createAcceptanceRepairManager({ store: state.store, targets: [target], implementationManager: state.implementation,
    engineeringManager: state.engineering, browserVerificationManager: state.browser, acceptanceManager: state.acceptance });
  state.capture = async () => (await state.engineering.revision(task.id, { version: state.store.getTask(task.id).version, targetId: target.id,
    bundleId: state.bundle.id, implementationRef: '失败基线' })).revision;
  const revision = await state.capture();
  const operation = await state.engineering.start(task.id, { version: state.store.getTask(task.id).version, targetId: target.id,
    revisionId: revision.id, actionId: 'verify', requestId: randomUUID() });
  state.seed = await state.engineering.wait(operation.operation.id);
  state.input = async (extra = {}) => {
    const view = await state.acceptance.view(task.id);
    return { version: view.taskVersion, requestId: randomUUID(), checklistId: view.checklist.id, itemId: view.items[0].id,
      revisionId: view.currentRevision.id, evidence: { kind: 'engineering', id: state.seed.id }, authorizedBy: 'Builder', maxRounds: 2, ...extra };
  };
  state.start = async extra => state.repairs.start(task.id, await state.input(extra));
  state.wait = async id => (await state.repairs.wait(task.id, id)).repair;
  state.http = async (acceptance = state.acceptance) => {
    state.server = createApp({ store: state.store, distDir: directory, engineeringManager: state.engineering,
      implementationManager: state.implementation, browserVerificationManager: state.browser, acceptanceManager: acceptance, acceptanceRepairManager: state.repairs });
    state.server.listen(0, '127.0.0.1'); await once(state.server, 'listening');
    state.request = async (suffix, input) => {
      const response = await fetch(`http://127.0.0.1:${state.server.address().port}/api/tasks/${task.id}${suffix}`, {
        method: input ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' }, body: input ? JSON.stringify(input) : undefined,
      });
      return { status: response.status, data: await response.json() };
    };
  };
  t.after(async () => {
    if (state.server) { state.server.closeAllConnections(); await new Promise(done => state.server.close(done)); }
    await state.repairs.close(); await state.implementation.close(); await state.engineering.close();
    state.store.close(); await rm(directory, { recursive: true, force: true });
  });
  return state;
}

function gate() { let release; const promise = new Promise(done => { release = done; }); return { promise, release }; }

test('一次授权两轮真实文件修复、回归、构建和预览，技术成功不写业务通过', async t => {
  const s = await fixture(t); assert.equal(s.seed.errorCode, 'command_failed');
  const { repair } = await s.start(); const done = await s.wait(repair.id);
  assert.equal(done.state.outcome, 'ready_for_acceptance'); assert.equal(done.rounds.length, 2);
  assert.deepEqual(done.rounds.map(round => round.result), ['check_failed', 'technically_passed']);
  assert.equal(JSON.parse(await readFile(join(s.rootPath, 'src/value.json'), 'utf8')).value, 2);
  assert.match(s.inputs[1], /remaining-outdated-results actual=1 expected=2/);
  assert.deepEqual(s.browserStarts.map(item => item.scenarioId), ['demo-list-recovery', 'demo-mobile-layout']);
  const operations = s.store.engineering.list(s.taskId).operations.filter(item => item.revisionId === done.currentRevisionId);
  assert.deepEqual(operations.map(item => item.actionId).sort(), ['build', 'preview', 'verify']);
  const build = operations.find(item => item.actionId === 'build');
  const observation = s.engineering.observationTarget(s.taskId, done.currentRevisionId, build.id);
  assert.match(await (await fetch(observation.url)).text(), /fixed 2/);
  assert.equal((await s.acceptance.view(s.taskId)).summary.pass, 0);
  assert.equal(s.store.acceptance.records(s.taskId).judgments.length, 0);
});

test('持续明确失败耗尽固定预算，不存在第三次模型或文件应用', async t => {
  const s = await fixture(t, { threshold: 9 });
  const done = await s.wait((await s.start()).repair.id);
  assert.equal(done.state.outcome, 'exhausted'); assert.equal(done.rounds.length, 2);
  assert.equal(s.inputs.length, 2); assert.equal(JSON.parse(await readFile(join(s.rootPath, 'src/value.json'), 'utf8')).value, 2);
  assert.ok(done.rounds.every(round => round.failure.record.errorCode === 'command_failed'));
});

test('并发与断连重放回读同一持久运行，输入冲突拒绝且导出包含授权轮次', async t => {
  const s = await fixture(t); await s.http(); const input = await s.input();
  const [first, second] = await Promise.all([s.request('/acceptance/repairs', input), s.request('/acceptance/repairs', input)]);
  assert.equal(first.status, 202); assert.equal(second.status, 202); assert.equal(first.data.repair.id, second.data.repair.id);
  await s.wait(first.data.repair.id);
  const replay = await s.request('/acceptance/repairs', input);
  assert.equal(replay.status, 202); assert.equal(replay.data.reused, true); assert.equal(s.inputs.length, 2);
  const conflict = await s.request('/acceptance/repairs', { ...input, maxRounds: 3 });
  assert.equal(conflict.status, 409); assert.equal(conflict.data.error.code, 'request_id_conflict');
  const receipt = await s.request(`/acceptance/repair-requests/${input.requestId}`);
  assert.equal(receipt.data.receipt.repairId, first.data.repair.id);
  const exported = await s.request('/export'); assert.equal(exported.status, 200);
  assert.equal(exported.data.acceptanceRepairs[0].authorization.authorizedBy, 'Builder');
  assert.equal(exported.data.acceptanceRepairs[0].rounds.length, 2);
});

test('停止先保存，忽略停止的晚到代码建议不应用，手动冲突HTTP拒绝', async t => {
  const entered = gate(); const release = gate();
  const s = await fixture(t, { async propose(input) {
    entered.release(); await release.promise;
    return { result: { summary: '晚到建议', limitations: [], files: input.files.map(file => ({ path: file.path, beforeSha256: file.sha256, afterContent: '{"value":9}\n', rationale: '晚到' })) } };
  } });
  await s.http(); const { repair } = await s.start(); await entered.promise;
  const blocked = await s.request('/revisions', { version: s.store.getTask(s.taskId).version, targetId: s.target.id, bundleId: s.bundle.id, implementationRef: '手动冲突' });
  assert.equal(blocked.status, 409); assert.equal(blocked.data.error.code, 'repair_active');
  const stopped = await s.repairs.stop(s.taskId, repair.id, { requestId: 'stop-before-late-result' });
  assert.equal(stopped.repair.state.kind, 'stopping'); release.release();
  const done = await s.wait(repair.id); assert.equal(done.state.outcome, 'stopped');
  assert.equal(JSON.parse(await readFile(join(s.rootPath, 'src/value.json'), 'utf8')).value, 0);
  assert.equal(s.store.engineering.list(s.taskId).revisions.length, 1);
  const repeated = await s.repairs.stop(s.taskId, repair.id, { requestId: 'stop-before-late-result' }); assert.equal(repeated.reused, true);
});

test('工程超时属于未知执行，不因非零退出再开下一轮', async t => {
  const s = await fixture(t);
  s.target.commands.verify = [{ executable: process.execPath, args: ['-e', 'setTimeout(()=>{},5000)'] }]; s.target.timeoutMs = 50;
  const done = await s.wait((await s.start()).repair.id);
  assert.equal(done.state.outcome, 'blocked'); assert.equal(done.state.errorCode, 'operation_timeout');
  assert.equal(done.rounds.length, 1); assert.equal(s.inputs.length, 1);
});

test('源码、清单和授权文件范围漂移均保留现场并停止自动应用', async t => {
  for (const drift of ['source', 'checklist', 'files']) {
    await t.test(drift, async t => {
      const entered = gate(); const release = gate();
      const s = await fixture(t, { async propose(input) {
        entered.release(); await release.promise;
        return { result: { summary: '修改', limitations: [], files: input.files.map(file => ({ path: file.path, beforeSha256: file.sha256, afterContent: '{"value":8}\n', rationale: '修复' })) } };
      } });
      const { repair } = await s.start(); await entered.promise;
      if (drift === 'source') await writeFile(join(s.rootPath, 'src/value.json'), '{"value":7}\n');
      if (drift === 'files') s.target.implementation.files.push('src/check.mjs');
      if (drift === 'checklist') await s.acceptance.confirm(s.taskId, { version: s.store.getTask(s.taskId).version, requestId: randomUUID(), confirmedBy: 'Builder', items: ['失败无旧记录'] });
      release.release(); const done = await s.wait(repair.id);
      assert.equal(done.state.outcome, 'blocked'); assert.equal(done.rounds.length, 1);
      assert.equal(JSON.parse(await readFile(join(s.rootPath, 'src/value.json'), 'utf8')).value, drift === 'source' ? 7 : 0);
    });
  }
});

test('上下文来源因自身写入过期时保守停止，生成器不能绕过既有新鲜度校验', async t => {
  const s = await fixture(t, { contextFromWritable: true });
  const done = await s.wait((await s.start()).repair.id);
  assert.equal(done.state.outcome, 'blocked'); assert.equal(done.state.errorCode, 'bundle_sources_changed');
  assert.equal(s.inputs.length, 1); assert.equal(JSON.parse(await readFile(join(s.rootPath, 'src/value.json'), 'utf8')).value, 1);
});

test('越界模型输出和额外命令不能扩大已授权写入范围', async t => {
  const s = await fixture(t, { async propose(input) {
    return { result: { summary: '越界', limitations: [], files: [{ path: 'src/check.mjs', beforeSha256: input.files[0].sha256, afterContent: 'process.exit(0)', rationale: '越界' }] } };
  } });
  const input = await s.input();
  await assert.rejects(s.repairs.start(s.taskId, { ...input, command: 'arbitrary' }), { code: 'invalid_input' });
  const done = await s.wait((await s.repairs.start(s.taskId, input)).repair.id);
  assert.equal(done.state.outcome, 'blocked'); assert.equal(done.rounds.length, 1);
  assert.match(await readFile(join(s.rootPath, 'src/check.mjs'), 'utf8'), /remaining-outdated-results/);
  assert.equal(JSON.parse(await readFile(join(s.rootPath, 'src/value.json'), 'utf8')).value, 0);
});

test('持久步骤意图在重启后保守中断，不重发未知子动作或扩大预算', async t => {
  const s = await fixture(t); const input = await s.input();
  const auth = { authorizedBy: 'Builder', maxRounds: 2, scopeVersion: 1 };
  const { record: repair } = s.store.acceptanceRepairs.create(s.taskId, input, auth, 'seed', 'records');
  s.store.acceptanceRepairs.update(repair.id, run => run.rounds.push({ number: 1, result: 'running', finishedAt: null,
    steps: [{ stage: 'apply', status: 'intent', requestId: 'unknown-write-request', subjectId: null, result: null }] }));
  const reopened = openStore({ dbPath: join(s.directory, 'workbench.sqlite'), projectRoot: s.directory });
  const manager = createAcceptanceRepairManager({ store: reopened, targets: [s.target], implementationManager: s.implementation,
    engineeringManager: s.engineering, browserVerificationManager: s.browser });
  const recovered = manager.get(s.taskId, repair.id).repair;
  assert.equal(recovered.state.outcome, 'interrupted'); assert.equal(recovered.rounds.length, 1); assert.equal(recovered.rounds[0].result, 'unknown');
  assert.equal(s.inputs.length, 0); assert.equal(JSON.parse(await readFile(join(s.rootPath, 'src/value.json'), 'utf8')).value, 0);
  assert.equal(manager.receipt(s.taskId, input.requestId).receipt.repairId, repair.id);
  await manager.close(); reopened.close();
});

test('应用准备期间停止或更换同文清单，写入前复核阻止文件替换', async t => {
  for (const reason of ['stop', 'checklist']) await t.test(reason, async t => {
    const entered = gate(); const release = gate();
    const s = await fixture(t, { implementation: { async beforeAction(action) { if (action.actionId === 'apply') { entered.release(); await release.promise; } } } });
    const { repair } = await s.start(); await entered.promise;
    if (reason === 'stop') await s.repairs.stop(s.taskId, repair.id, { requestId: randomUUID() });
    else await s.acceptance.confirm(s.taskId, { version: s.store.getTask(s.taskId).version, requestId: randomUUID(), confirmedBy: 'Builder', items: ['失败无旧记录'] });
    release.release(); const done = await s.wait(repair.id);
    assert.equal(done.state.outcome, reason === 'stop' ? 'stopped' : 'blocked');
    assert.equal(JSON.parse(await readFile(join(s.rootPath, 'src/value.json'), 'utf8')).value, 0);
    assert.equal(s.implementation.list(s.taskId).runs[0].applyStatus, 'pending');
    assert.equal(s.store.engineering.list(s.taskId).revisions.length, 1);
  });
});

test('真实失败断言进入第二轮诊断，浏览器执行未知则停止', async t => {
  for (const unknown of [false, true]) await t.test(unknown ? 'unknown' : 'failed-then-passed', async t => {
    const s = await fixture(t, { threshold: 1, async browserResult({ state }) {
      const value = JSON.parse(await readFile(join(state.rootPath, 'src/value.json'), 'utf8')).value;
      return value === 1 ? { status: 'failed', outcome: unknown ? 'unknown' : 'failed', errorCode: unknown ? 'browser_execution_failed' : null,
        checks: [{ id: 'initial', label: '初始', passed: true }, { id: 'network-error', label: '网络失败后清空列表', passed: false, expected: { rowCount: 0 }, actual: { rowCount: 10 } }] } : {};
    } });
    const done = await s.wait((await s.start()).repair.id);
    assert.equal(done.state.outcome, unknown ? 'blocked' : 'ready_for_acceptance');
    assert.equal(done.rounds.length, unknown ? 1 : 2);
    if (!unknown) { assert.match(s.inputs[1], /network-error/); assert.match(s.inputs[1], /rowCount.*10/); assert.ok(s.inputs[1].length <= 2000); }
  });
});

test('工程失败起点回到初始源码时识别循环，不把回退当作新进展', async t => {
  const s = await fixture(t, { threshold: 9, async propose(input, state) {
    return { result: { summary: '候选', limitations: [], files: input.files.map(file => ({ path: file.path, beforeSha256: file.sha256,
      afterContent: JSON.stringify({ value: state.inputs.length === 1 ? 1 : 0 }) + '\n', rationale: '候选修复' })) } };
  } });
  const done = await s.wait((await s.start()).repair.id);
  assert.equal(done.state.outcome, 'blocked'); assert.equal(done.state.errorCode, 'repair_no_progress');
  assert.equal(done.rounds.length, 2); assert.equal(s.store.engineering.list(s.taskId).revisions.length, 2);
});

test('轮数硬上限和人工失败不可被请求绕过，拒绝后无模型与写入', async t => {
  const s = await fixture(t); const input = await s.input();
  for (const maxRounds of [0, 4, 2.5]) await assert.rejects(s.repairs.start(s.taskId, { ...input, maxRounds }), { code: 'invalid_input' });
  await assert.rejects(s.repairs.start(s.taskId, { ...input, evidence: { kind: 'manual', id: 'claimed-failure' } }), { code: 'invalid_input' });
  await assert.rejects(s.repairs.start(s.taskId, { ...input, itemId: 'foreign-item' }), { code: 'repair_binding_changed' });
  assert.equal(s.repairs.list(s.taskId).repairs.length, 0); assert.equal(s.inputs.length, 0);
  assert.equal(JSON.parse(await readFile(join(s.rootPath, 'src/value.json'), 'utf8')).value, 0);
});


test('真实宿主被终止后重新打开SQLite不再调用模型或执行已留意图的步骤', async t => {
  const s = await fixture(t); const input = await s.input();
  const configPath = join(s.directory, 'crash-config.json'); const scriptPath = join(s.directory, 'crash-host.mjs');
  await writeFile(configPath, JSON.stringify({ directory: s.directory, target: s.target, taskId: s.taskId, input }));
  const source = `
import {readFile,appendFile} from 'node:fs/promises';
import {join} from 'node:path';
import {openStore} from ${JSON.stringify(new URL('../server/store.mjs', import.meta.url).href)};
import {createEngineeringManager} from ${JSON.stringify(new URL('../server/engineering-manager.mjs', import.meta.url).href)};
import {createImplementationManager} from ${JSON.stringify(new URL('../server/implementation-manager.mjs', import.meta.url).href)};
import {createAcceptanceRepairManager} from ${JSON.stringify(new URL('../server/acceptance-repair-manager.mjs', import.meta.url).href)};
const config=JSON.parse(await readFile(process.argv[2],'utf8'));
const store=openStore({dbPath:join(config.directory,'workbench.sqlite'),projectRoot:config.directory});
const engineeringManager=createEngineeringManager({store,targets:[config.target],artifactRoot:join(config.directory,'crash-artifacts')});
const implementationManager=createImplementationManager({store,targets:[config.target],recordRoot:join(config.directory,'crash-implementations'),adapter:{async run(){
 await appendFile(join(config.directory,'model-calls.log'),'called');process.send({kind:'model-entered'});await new Promise(()=>{});
}}});
const browserVerificationManager={taskReports(){return {reports:[]}}};
const repairs=createAcceptanceRepairManager({store,targets:[config.target],implementationManager,engineeringManager,browserVerificationManager});
const result=await repairs.start(config.taskId,config.input);process.send({kind:'started',id:result.repair.id});
setInterval(()=>{},1000);
`;
  await writeFile(scriptPath, source);
  const child = fork(scriptPath, [configPath], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let repairId; let errorOutput = '';
  child.stderr.on('data', chunk => { errorOutput += chunk; });
  const entered = new Promise((resolve, reject) => {
    child.on('message', message => { if (message.kind === 'started') repairId = message.id; if (message.kind === 'model-entered') resolve(); });
    child.once('exit', code => reject(new Error(`宿主提前退出 ${code} ${errorOutput}`)));
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await entered; const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  assert.ok(repairId);
  const before = await readFile(join(s.directory, 'model-calls.log'), 'utf8');
  assert.equal(before.trim(), 'called');
  const reopened = openStore({ dbPath: join(s.directory, 'workbench.sqlite'), projectRoot: s.directory });
  const recoveredImplementation = createImplementationManager({ store: reopened, targets: [s.target], recordRoot: join(s.directory, 'crash-implementations'),
    adapter: { async run() { await writeFile(join(s.directory, 'unexpected-replay'), 'replayed'); throw new Error('不得重发'); } } });
  const recovered = createAcceptanceRepairManager({ store: reopened, targets: [s.target], implementationManager: recoveredImplementation,
    engineeringManager: s.engineering, browserVerificationManager: s.browser });
  const run = (await recovered.wait(s.taskId, repairId)).repair;
  assert.equal(run.state.outcome, 'interrupted'); assert.equal(run.rounds.length, 1);
  assert.equal(recoveredImplementation.list(s.taskId).runs[0].status, 'interrupted');
  assert.equal(await readFile(join(s.directory, 'model-calls.log'), 'utf8'), before);
  await assert.rejects(readFile(join(s.directory, 'unexpected-replay')), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(join(s.rootPath, 'src/value.json'), 'utf8')).value, 0);
  assert.equal(recovered.receipt(s.taskId, input.requestId).receipt.repairId, repairId);
  await recovered.close(); await recoveredImplementation.close(); reopened.close();
});


test('导出期间停止返修改变运行修订时拒绝混合快照', async t => {
  const entered = gate(); const release = gate();
  const s = await fixture(t, { async propose(input) { entered.release(); await release.promise; return { result: { summary: '无修改', limitations: [], files: [] } }; } });
  const { repair } = await s.start(); await entered.promise; let stopDuringExport = true;
  await s.http({ ...s.acceptance, async view(taskId) {
    const view = await s.acceptance.view(taskId);
    if (stopDuringExport) { stopDuringExport = false; await s.repairs.stop(taskId, repair.id, { requestId: randomUUID() }); }
    return view;
  } });
  const exported = await s.request('/export');
  assert.equal(exported.status, 409); assert.equal(exported.data.error.code, 'export_changed');
  release.release(); await s.wait(repair.id);
  const stable = await s.request('/export'); assert.equal(stable.status, 200); assert.equal(stable.data.acceptanceRepairs[0].state.outcome, 'stopped');
});
