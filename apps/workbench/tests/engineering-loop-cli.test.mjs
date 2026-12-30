import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
  return { done };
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
