import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../server/store.mjs';
import { createExecutionManager } from '../server/execution-manager.mjs';
import { createConduitClient } from '../server/conduit-client.mjs';
import { executeEngineeringCommand } from '../server/engineering-manager.mjs';

const id = '10aa9faf-c80e-573e-91e6-5f7ea66cb0ed';
const workspaceId = '0466057a-f01f-555c-9921-e452640e2487';
const actorId = '0590bc59-171b-538d-a8e2-b13b04303415';
const flowSha = 'a'.repeat(64);
const flow = { version: 'conduit.flow/v2', failure_policy: 'stop_dependents', steps: [
  { key: 'history', capability: 'shipyard.observe', target: 'shipyard://demo-demand/prod', level: 'auto', params: { execution_number: '14' } },
] };
const hash = value => createHash('sha256').update(value).digest('hex');
let requestCounter = 0;
const key = name => `${name}-${++requestCounter}-request`;

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-execution-'));
  const dbPath = join(directory, 'state.sqlite'); const artifactRoot = join(directory, 'artifacts');
  const counts = join(directory, 'calls.jsonl'); const modeFile = join(directory, 'mode');
  await writeFile(modeFile, options.mode || 'ok');
  const script = join(directory, 'check.mjs');
  await writeFile(script, `
import {appendFileSync,readFileSync,writeFileSync} from 'node:fs';
const role=process.argv[2]; const mode=readFileSync(${JSON.stringify(modeFile)},'utf8');
appendFileSync(${JSON.stringify(counts)},JSON.stringify({role,pid:process.pid})+'\\n');
if(mode==='fail-consumer'&&role==='conduit')process.exitCode=7;
if(mode==='hang'&&role==='marchingon'){writeFileSync(${JSON.stringify(join(directory, 'child.pid'))},String(process.pid));setInterval(()=>{},1000);}
console.log(role+' checked');
`);
  const targets = ['marchingon', 'conduit'].map(targetId => ({
    id: targetId, projectKey: targetId, name: targetId, baselineMode: targetId === 'conduit' ? 'git-ancestor' : 'content-snapshot',
    rootPath: directory, expectedBranch: 'main', baseHead: targetId === 'conduit' ? 'b'.repeat(40) : null,
    includePaths: [script], timeoutMs: 5000,
    commands: [{ id: `${targetId}-contract`, executable: process.execPath, args: [script, targetId], cwd: directory, env: {} }],
  }));
  const observed = { calls: [], revision: 1, sourceChanged: false, unknown: false };
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    observed.calls.push({ method: request.method, path: request.url, body: raw ? JSON.parse(raw) : null });
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/me') return response.end(JSON.stringify({ user: { id: actorId, provider: 'local' }, workspaces: [{ id: workspaceId, status: 'active' }] }));
    if (request.url.endsWith('/plan/validate')) {
      if (observed.unknown) return request.socket.destroy();
      return response.end(JSON.stringify({ valid: true, candidate_sha256: flowSha, issues: [] }));
    }
    if (request.url.endsWith('/plan/diff')) return response.end(JSON.stringify({
      baseline_revision: observed.revision, candidate_sha256: flowSha, scope_matches: true, plan_changed: false, binding_changed: [], issues: [], blockers: [], can_apply: false,
    }));
    response.end(JSON.stringify({ id, workspace_id: workspaceId, title: '历史只读观察，非本次业务发布',
      flow, revision: { no: observed.revision, flow_sha256: flowSha, steps: [] } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const realUrl = `http://127.0.0.1:${server.address().port}`;
  const conduit = createConduitClient({
    config: { baseUrl: 'http://127.0.0.1:18180', mode: 'local-rehearsal', workspaceId, actorId },
    fetchImpl: (url, init) => fetch(url.replace('http://127.0.0.1:18180', realUrl), init),
  });
  const store = openStore({ dbPath, projectRoot: directory });
  const task = store.createTask({ projectId: store.project.id, title: '跨项目契约', goal: '验证真实交接', acceptance: '固定工件被消费', owner: '本机验证', source: 'test' });
  const snapshot = async target => ({
    targetId: target.id, projectKey: target.projectKey, head: target.baseHead, baselineMode: target.baselineMode,
    branch: 'main', files: [], dirty: [], digest: hash(`${target.id}:${observed.sourceChanged ? 'changed' : 'original'}`),
  });
  const manager = createExecutionManager({ store, conduit, artifactRoot, targets, snapshot });
  t.after(async () => { await manager.close(); store.close(); await new Promise(done => server.close(done)); await rm(directory, { recursive: true, force: true }); });
  return {
    store, manager, directory, artifactRoot, modeFile, targets, observed, dbPath, conduit, snapshot,
    taskId: task.id, version: () => store.getTask(task.id).version,
    async calls() { try { return (await readFile(counts, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } },
    async plan(extra = {}) { return (await manager.create(task.id, { version: store.getTask(task.id).version, requestId: key('plan'), recipeId: 'conduit-provider-contract', deliveryId: id, ...extra })).plan; },
    async run(plan, mode = 'run', requestId = key(mode)) {
      const result = await manager[mode](task.id, plan.id, { version: store.getTask(task.id).version, requestId });
      return { ...result, settled: await manager.wait(result.attempt.id) };
    },
  };
}

test('固定子进程检查产生不可变工件，真实HTTP消费者读同一flow并回读receipt', async t => {
  const s = await fixture(t); const plan = await s.plan(); const requestId = key('run');
  const result = await s.run(plan, 'run', requestId);
  assert.equal(result.settled.status, 'succeeded');
  assert.deepEqual((await s.calls()).map(item => item.role), ['marchingon', 'conduit']);
  const [produce, consume, readback] = result.settled.steps;
  assert.equal(consume.consumed[0].digest, produce.produced[0].digest);
  assert.equal(readback.receiptId, consume.produced[0].artifactId);
  const bytes = await readFile(join(s.artifactRoot, `${produce.produced[0].artifactId}.json`));
  assert.equal(hash(bytes), produce.produced[0].digest);
  const receipt = JSON.parse(await readFile(join(s.artifactRoot, `${readback.receiptId}.json`)));
  assert.equal(receipt.consumedDigest, produce.produced[0].digest);
  const posts = s.observed.calls.filter(call => call.method === 'POST');
  assert.deepEqual(posts.map(call => call.path.split('/').at(-1)), ['validate', 'diff']);
  assert.ok(posts.every(call => JSON.stringify(call.body.flow) === JSON.stringify(JSON.parse(bytes).flow)));
  const replay = await s.run(plan, 'run', requestId);
  assert.equal(replay.reused, true); assert.equal((await s.calls()).length, 2);
  assert.equal(s.manager.resources().claims[0].state, 'released');
  assert.equal(result.settled.usage.cost, null);
});

test('消费者失败阻断回读，显式恢复只重跑未完成部分并复用经摘要核对的生产工件', async t => {
  const s = await fixture(t, { mode: 'fail-consumer' }); const plan = await s.plan();
  const failed = await s.run(plan);
  assert.equal(failed.settled.status, 'failed');
  assert.deepEqual(failed.settled.steps.map(step => step.status), ['succeeded', 'failed', 'blocked']);
  assert.equal(s.observed.calls.filter(call => call.method === 'POST').length, 0);
  await writeFile(s.modeFile, 'ok');
  const recovered = await s.run(plan, 'recover');
  assert.equal(recovered.settled.status, 'succeeded');
  assert.deepEqual((await s.calls()).map(call => call.role), ['marchingon', 'conduit', 'conduit']);
  assert.equal(recovered.settled.steps[0].reusedFromAttemptId, failed.attempt.id);
  assert.equal(recovered.settled.steps[0].produced[0].digest, failed.settled.steps[0].produced[0].digest);
});

test('恢复前篡改已成功工件不能触发消费者，原成功记录仍保留', async t => {
  const s = await fixture(t, { mode: 'fail-consumer' }); const plan = await s.plan(); const failed = await s.run(plan);
  const ref = failed.settled.steps[0].produced[0];
  await chmod(join(s.artifactRoot, `${ref.artifactId}.json`), 0o600);
  await writeFile(join(s.artifactRoot, `${ref.artifactId}.json`), '{"tampered":true}');
  await writeFile(s.modeFile, 'ok');
  const recovered = await s.run(plan, 'recover');
  assert.equal(recovered.settled.status, 'failed');
  assert.match(recovered.settled.error, /工件/);
  assert.equal((await s.calls()).length, 2);
  assert.equal(s.store.execution.attempt(failed.attempt.id).steps[0].status, 'succeeded');
});

test('源内容或Conduit修订漂移拒绝运行，未启动任何固定子进程', async t => {
  const s = await fixture(t); const plan = await s.plan();
  s.observed.sourceChanged = true;
  await assert.rejects(s.run(plan), error => error.code === 'execution_source_changed');
  s.observed.sourceChanged = false; s.observed.revision = 2;
  await assert.rejects(s.run(plan), error => error.code === 'execution_delivery_changed');
  assert.equal((await s.calls()).length, 0);
});

test('传入配置对象后续修改不改变已冻结命令，HTTP自由命令与未登记交付拒绝', async t => {
  const s = await fixture(t); const plan = await s.plan();
  s.targets[0].commands[0].args = ['-e', 'process.exit(9)'];
  const result = await s.run(plan);
  assert.equal(result.settled.status, 'succeeded');
  await assert.rejects(s.plan({ command: 'echo unsafe' }), error => error.code === 'invalid_input');
  await assert.rejects(s.plan({ deliveryId: '319b1ece-ae55-5ffc-abc9-c6a162cc527b' }), error => error.code === 'invalid_input');
});

test('原Conduit回执不明保持unknown占用，恢复和其他工程执行均不能绕过', async t => {
  const s = await fixture(t); const plan = await s.plan(); s.observed.unknown = true;
  const result = await s.run(plan);
  assert.equal(result.settled.status, 'unknown');
  assert.equal(s.manager.resources().claims[0].state, 'unknown');
  assert.equal(s.manager.get(s.taskId, plan.id).plan.canRecover, false);
  await assert.rejects(s.run(plan, 'recover'), error => ['execution_recovery_blocked', 'execution_claim_blocked'].includes(error.code));
  assert.throws(() => s.store.engineering.claims.acquire({ taskId: s.taskId, operationId: 'new-engineering', kind: 'engineering' }), error => error.code === 'execution_claim_blocked');
  assert.equal((await s.calls()).length, 2);
});

test('停止自有子进程后释放共享占用，取消不执行消费者', async t => {
  const s = await fixture(t, { mode: 'hang' }); const plan = await s.plan();
  const result = await s.manager.run(s.taskId, plan.id, { version: s.version(), requestId: key('run') });
  let pid;
  for (let index = 0; index < 100; index++) {
    try { pid = Number(await readFile(join(s.directory, 'child.pid'), 'utf8')); break; } catch {}
    await new Promise(done => setTimeout(done, 10));
  }
  assert.ok(pid);
  const cancelled = await s.manager.cancel(s.taskId, plan.id, { version: s.version(), requestId: key('cancel') });
  assert.equal(cancelled.attempt.status, 'cancelled');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(s.manager.resources().claims[0].state, 'released');
  assert.deepEqual((await s.calls()).map(call => call.role), ['marchingon']);
  assert.equal((await s.manager.wait(result.attempt.id)).status, 'cancelled');
});

test('重复旧取消请求仍指向原尝试，不能误停后续显式恢复的新尝试', async t => {
  const s = await fixture(t, { mode: 'hang' }); const plan = await s.plan();
  const first = await s.manager.run(s.taskId, plan.id, { version: s.version(), requestId: key('run') });
  for (let index = 0; index < 100 && !(await s.calls()).length; index++) await new Promise(done => setTimeout(done, 10));
  const cancelInput = { version: s.version(), requestId: key('cancel') };
  await s.manager.cancel(s.taskId, plan.id, cancelInput);
  const recovered = await s.manager.recover(s.taskId, plan.id, { version: s.version(), requestId: key('recover') });
  for (let index = 0; index < 100 && (await s.calls()).length < 2; index++) await new Promise(done => setTimeout(done, 10));
  const replay = await s.manager.cancel(s.taskId, plan.id, cancelInput);
  assert.equal(replay.attempt.id, first.attempt.id);
  assert.equal(s.store.execution.attempt(recovered.attempt.id).status, 'running');
  await s.manager.cancel(s.taskId, plan.id, { version: s.version(), requestId: key('cancel-new') });
});

test('宿主进程退出后持久unknown占用不因PID消失或重新启动而释放', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'execution-orphan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'state.sqlite');
  const script = join(directory, 'owner.mjs');
  const moduleUrl = new URL('../server/store.mjs', import.meta.url).href;
  await writeFile(script, `
import {openStore} from ${JSON.stringify(moduleUrl)};
const store=openStore({dbPath:${JSON.stringify(dbPath)},projectRoot:${JSON.stringify(directory)}});
const task=store.createTask({projectId:store.project.id,title:'占用验证',goal:'检测未知',acceptance:'阻断',owner:'test',source:'test'});
store.execution.claims.acquire({taskId:task.id,planId:'test-plan'});
process.exit(0);
`);
  const child = spawn(process.execPath, [script], { stdio: 'ignore' }); await once(child, 'close');
  const store = openStore({ dbPath, projectRoot: directory }); t.after(() => store.close());
  store.execution.recoverOrphans();
  assert.equal(store.execution.claims.list()[0].state, 'unknown');
  assert.throws(() => store.execution.claims.acquire({ taskId: 'another' }), error => error.code === 'execution_claim_blocked');
  store.execution.recoverOrphans();
  assert.equal(store.execution.claims.list()[0].state, 'unknown');
});

test('父进程正常退出但孙进程仍写入时保持unknown占用，不能把close当整组已停', async t => {
  const s = await fixture(t);
  const grandchild = join(s.directory, 'grandchild.mjs');
  const parent = join(s.directory, 'parent.mjs'); const pidFile = join(s.directory, 'grandchild.pid');
  await writeFile(grandchild, `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`);
  await writeFile(parent, `import {spawn} from 'node:child_process';const child=spawn(process.execPath,[${JSON.stringify(grandchild)}],{stdio:'ignore'});child.unref();`);
  const claim = s.store.execution.claims.acquire({ taskId: s.taskId, operationId: 'process-group-check' });
  t.after(async () => {
    try { process.kill(Number(await readFile(pidFile, 'utf8')), 'SIGKILL'); } catch {}
  });
  await assert.rejects(executeEngineeringCommand({
    executable: process.execPath, args: [parent], cwd: s.directory, env: { PATH: process.env.PATH }, timeoutMs: 5000,
    onSpawn: info => s.store.execution.claims.processStarted(claim.id, info),
    onClose: info => s.store.execution.claims.processStopped(claim.id, info.pid, info.exitCode),
  }), error => error.code === 'claim_tracking_failed');
  assert.equal(s.store.execution.claims.get(claim.id).state, 'unknown');
  assert.throws(() => s.store.execution.claims.acquire({ taskId: s.taskId }), error => error.code === 'execution_claim_blocked');
});

test('schema4遗留活跃工程没有claim身份时迁移unknown，死PID回收不能放行新执行', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'execution-legacy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, 'legacy.sqlite');
  const initial = openStore({ dbPath, projectRoot: directory });
  const task = initial.createTask({ projectId: initial.project.id, title: '旧工程', goal: '保留未知', acceptance: '迁移不放行', owner: 'test', source: 'test' });
  initial.close();
  const db = new DatabaseSync(dbPath);
  const legacy = { id: 'legacy-operation', taskId: task.id, targetId: 'demo-demand', requestId: 'legacy-request',
    status: 'running', ownerPid: 99999999, createdAt: new Date().toISOString(), scopeVersion: task.scopeVersion };
  db.prepare('INSERT INTO engineering_operations(id,task_id,request_id,status,owner_pid,created_at,data) VALUES (?,?,?,?,?,?,?)')
    .run(legacy.id, task.id, legacy.requestId, legacy.status, legacy.ownerPid, legacy.createdAt, JSON.stringify(legacy));
  db.exec('PRAGMA user_version=4'); db.close();
  const restored = openStore({ dbPath, projectRoot: directory }); t.after(() => restored.close());
  const claim = restored.execution.claims.list()[0];
  assert.equal(claim.state, 'unknown'); assert.equal(claim.operationId, legacy.id);
  assert.match(claim.ownerInstanceId, /^legacy-unverified-/);
  restored.engineering.recoverOperations({ isAlive: () => false });
  assert.equal(restored.engineering.getOperation(task.id, legacy.id).status, 'interrupted');
  assert.equal(restored.execution.claims.list()[0].state, 'unknown');
  assert.throws(() => restored.execution.claims.acquire({ taskId: task.id }), error => error.code === 'execution_claim_blocked');
});
