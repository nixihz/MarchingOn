import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';

const cli = fileURLToPath(new URL('../scripts/verify-engineering-loop.mjs', import.meta.url));
async function sandbox(t) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-loop-cli-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
function launch(t, args, env = {}) {
  const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  return { child, done, stdout: () => stdout };
}
async function reportAt(directory) { return JSON.parse(await readFile(join(directory, 'report.json'), 'utf8')); }
async function stageAt(report, name) {
  return JSON.parse(await readFile(report.stages.find(stage => stage.name === name).evidencePath, 'utf8'));
}
async function portClosed(url) {
  return new Promise(resolve => {
    const address = new URL(url); const socket = createConnection({ host: address.hostname, port: Number(address.port) });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', error => resolve(error.code === 'ECONNREFUSED'));
    socket.setTimeout(1000, () => { socket.destroy(); resolve(false); });
  });
}
async function resourcesGone(report) {
  assert.equal(report.cleanup.status, 'passed', JSON.stringify(report.cleanup));
  for (const endpoint of report.cleanup.endpoints) assert.equal(await portClosed(endpoint.url), true, endpoint.url);
  for (const command of report.cleanup.commands) {
    assert.equal(command.closed, true);
    assert.throws(() => process.kill(command.pid, 0), error => error.code === 'ESRCH', `工程子进程 ${command.pid} 仍然存在。`);
  }
  assert.ok(report.cleanup.browsers.every(browser => browser.closed));
}

test('完整 CLI 从浏览器原始失败到真实返修、双向证明和继承检查复验，退出后资源已关闭', { timeout: 180000 }, async t => {
  const directory = await sandbox(t); const output = join(directory, 'success');
  const result = await launch(t, ['--', '--output', output]).done;
  assert.equal(result.code, 0, result.stderr + result.stdout);
  const report = await reportAt(output);
  assert.equal(report.status, 'passed');
  const baseline = await stageAt(report, 'baseline-browser');
  const repair = await stageAt(report, 'bounded-repair');
  assert.equal(baseline.report.outcome, 'failed');
  assert.equal(repair.authorization.failure.id, baseline.report.id);
  assert.equal(repair.rounds[0].failure.record.outcome, 'failed');
  assert.equal(repair.rounds[0].failure.record.checks.find(check => check.id === 'business-error').passed, true);
  assert.equal(repair.rounds[0].failure.record.checks.find(check => check.id === 'network-error').passed, false);
  assert.match(repair.rounds[1].instruction, /network-error/);
  const proof = await stageAt(report, 'contrast-proof');
  assert.equal(proof.broken.outcome, 'failed'); assert.equal(proof.fixed.outcome, 'passed');
  assert.notEqual(proof.broken.artifactDigest, proof.fixed.artifactDigest);
  const adopted = await stageAt(report, 'activate-project-check');
  const inherited = await stageAt(report, 'inherited-task');
  assert.equal(inherited.task.projectBinding.revisionId, adopted.activation.revision.id);
  const failure = await stageAt(report, 'inherited-check-failure');
  const passed = await stageAt(report, 'same-group-reverification');
  assert.equal(failure.run.outcome, 'failed'); assert.equal(passed.run.outcome, 'passed');
  assert.deepEqual(passed.run.checks, failure.run.checks);
  const exported = JSON.parse(await readFile(join(output, 'inherited-task-export.json'), 'utf8'));
  assert.ok(exported.acceptance.items.every(item => item.status !== 'pass'));
  assert.ok(exported.acceptanceRepairs.some(item => item.id === report.result.inheritedRepairId && item.state.outcome === 'ready_for_acceptance'));
  const contractChecks = JSON.parse(await readFile(join(output, 'response-contracts.json'), 'utf8'));
  assert.deepEqual(contractChecks.failures, []);
  for (const schema of ['acceptanceDataSchema', 'repairResultSchema', 'projectSetupWriteResultSchema',
    'projectCheckCandidateResultSchema', 'projectCheckProofResultSchema', 'projectCheckAdoptionSchema', 'taskProjectChecksSchema']) {
    assert.ok(contractChecks.schemas[schema] > 0, `${schema} 必须解析真实 HTTP 响应。`);
  }
  await resourcesGone(report);
});

test('缺少 Git、Node 或 Chromium 时均非零退出并保留具体阶段失败', { timeout: 60000 }, async t => {
  const directory = await sandbox(t);
  const emptyPath = join(directory, 'empty-path'); await mkdir(emptyPath);
  for (const kind of ['git', 'node', 'chromium']) await t.test(kind, async t => {
    const output = join(directory, kind);
    const args = ['--output', output, ...(kind === 'node' ? ['--node', join(directory, 'missing-node')] : [])];
    const env = kind === 'git' ? { PATH: emptyPath } : kind === 'chromium' ? { PLAYWRIGHT_BROWSERS_PATH: join(directory, 'missing-browsers') } : {};
    const result = await launch(t, args, env).done;
    assert.notEqual(result.code, 0);
    const report = await reportAt(output);
    assert.equal(report.failedStage, 'prerequisites');
    assert.equal(report.stages[0].status, 'failed');
    assert.equal(report.status, 'failed');
    assert.equal(report.cleanup.endpoints.length, 0);
  });
});

test('阶段失败关闭真实 HTTP 和已启动预览，既有输出和符号链接均不允许覆盖', { timeout: 60000 }, async t => {
  const directory = await sandbox(t); const output = join(directory, 'failed');
  const result = await launch(t, ['--output', output, '--fail-stage', 'baseline-browser']).done;
  assert.notEqual(result.code, 0);
  const report = await reportAt(output);
  assert.equal(report.failedStage, 'baseline-browser');
  assert.equal(report.error.code, 'injected_stage_failure');
  assert.ok(report.cleanup.endpoints.some(endpoint => endpoint.kind === 'api'));
  assert.ok(report.cleanup.endpoints.some(endpoint => endpoint.kind === 'preview'));
  await resourcesGone(report);
  const sentinel = join(output, 'user-data.txt'); await writeFile(sentinel, '保留内容');
  const repeated = await launch(t, ['--output', output]).done;
  assert.notEqual(repeated.code, 0); assert.match(repeated.stderr, /非空/);
  assert.equal(await readFile(sentinel, 'utf8'), '保留内容');
  const empty = join(directory, 'empty'); await mkdir(empty);
  const linked = join(directory, 'linked'); await symlink(empty, linked);
  const alias = await launch(t, ['--output', linked]).done;
  assert.notEqual(alias.code, 0); assert.match(alias.stderr, /符号链接/);
});

test('SIGTERM 中断真实返修构建时非零退出、保留记录并终止自有工程子进程', { timeout: 150000 }, async t => {
  const directory = await sandbox(t); const output = join(directory, 'interrupted');
  const running = launch(t, ['--output', output]);
  // 前置 Git 初始化、基线构建和浏览器检查不占用返修构建的等待预算。
  const repairing = () => running.stdout().includes('"stage":"bounded-repair","status":"running"');
  await t.waitFor(() => assert.ok(repairing() || running.child.exitCode !== null), { timeout: 60000, interval: 50 });
  assert.ok(repairing(), running.stdout());
  let observedBuild = false;
  const deadline = Date.now() + 60000;
  while (!observedBuild && Date.now() < deadline) {
    if (running.child.exitCode !== null) break;
    const entries = (await readFile(join(output, 'resources.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    observedBuild = entries.some(entry => entry.event === 'engineering-spawn'
      && entry.args.some(arg => arg.endsWith('engineering-loop-build.mjs'))
      && !entries.some(later => later.event === 'engineering-close' && later.pid === entry.pid));
    if (!observedBuild) await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(observedBuild, true, running.stdout());
  running.child.kill('SIGTERM');
  const result = await running.done;
  assert.equal(result.code, 143, result.stderr + result.stdout);
  const report = await reportAt(output);
  assert.equal(report.failedStage, 'bounded-repair');
  assert.equal(report.error.code, 'interrupted');
  assert.ok(report.cleanup.commands.some(command => command.exitCode === null), '应实际终止正在执行的工程子进程。');
  await resourcesGone(report);
});
