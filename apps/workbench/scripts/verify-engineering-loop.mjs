#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, lstat, readdir, realpath, writeFile, readFile, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

const exec = promisify(execFile);
const stageNames = [
  'prerequisites', 'isolated-service', 'initial-setup', 'original-task', 'baseline-build', 'baseline-browser',
  'bounded-repair', 'contrast-proof', 'activate-project-check', 'inherited-task', 'regression-build',
  'inherited-check-failure', 'inherited-bounded-repair', 'same-group-reverification', 'export-evidence',
];
const usage = `用法：node scripts/verify-engineering-loop.mjs [--output <新目录或空目录>] [--node <Node 24+路径>]
固定模型替身；真实隔离 Git、SQLite、HTTP、Vite 构建、预览及 Playwright Chromium。
输出 report.json、stages/*.json、http.jsonl、浏览器截图和原始 manager 记录。成功和失败均保留证据。
故障验证：--fail-stage <阶段名>。阶段：${stageNames.join(', ')}
`;

function options(args) {
  const result = { nodePath: process.execPath };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') { result.help = true; continue; }
    const field = { '--output': 'output', '--node': 'nodePath', '--fail-stage': 'failStage' }[arg];
    if (!field || !args[index + 1] || args[index + 1].startsWith('--') || result[field] && field !== 'nodePath')
      throw new Error(`参数无效：${arg}。\n${usage}`);
    result[field] = args[++index];
  }
  if (result.failStage && !stageNames.includes(result.failStage)) throw new Error(`未知故障阶段：${result.failStage}。`);
  return result;
}
async function outputDirectory(path) {
  if (!path) return mkdtemp(join(tmpdir(), 'marchingon-engineering-loop-'));
  const absolute = resolve(path);
  try {
    const info = await lstat(absolute);
    if (!info.isDirectory() || info.isSymbolicLink() || process.getuid && info.uid !== process.getuid())
      throw new Error('--output 必须是当前用户拥有的普通空目录，不能是符号链接。');
    if ((await readdir(absolute)).length) throw new Error('--output 目录非空，拒绝覆盖或清理既有内容。');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(dirname(absolute), { recursive: true });
    await mkdir(absolute, { mode: 0o700 });
  }
  return realpath(absolute);
}
async function save(path, value) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
}
function checkVersion(version, label) {
  const major = Number(version.trim().replace(/^v/, '').split('.')[0]);
  assert.ok(major >= 24, `${label} 需要 Node 24+，实际为 ${version.trim()}。`);
}

async function run(config) {
  const directory = await outputDirectory(config.output);
  const reportPath = join(directory, 'report.json');
  const controller = new AbortController();
  let signalName;
  let fixture;
  let chromium;
  let activeStage;
  const onSignal = signal => { signalName ??= signal; controller.abort(Object.assign(new Error(`收到 ${signal}，关闭本次自有资源。`), { code: 'interrupted' })); };
  const sigint = () => onSignal('SIGINT'); const sigterm = () => onSignal('SIGTERM');
  process.once('SIGINT', sigint); process.once('SIGTERM', sigterm);
  const report = { schemaVersion: 1, status: 'running', startedAt: new Date().toISOString(),
    directory, reportPath, processId: process.pid, command: [process.execPath, ...process.argv.slice(1)],
    ownership: { token: randomUUID(), uid: process.getuid?.() ?? null },
    scope: { model: 'explicit-fixed-substitute', businessBackend: 'registered-fixed-http-fixture',
      real: ['Git', 'SQLite', 'loopback HTTP API', 'bounded repair manager', 'Vite build subprocess', 'owned preview', 'Playwright Chromium', 'project setup manager', 'contrast proof', 'inherited project checks'],
      limitations: ['模型使用固定源码补丁替身，不证明真实模型质量。', '业务页面与后端响应使用固定演练场景。', '通过 HTTP 驱动主链，没有操作工作台 UI。', '技术复验不会自动写入业务验收通过，也没有发布。'] },
    stages: [], evidence: { database: join(directory, 'workbench.sqlite'), http: join(directory, 'http.jsonl'),
      models: join(directory, 'model-substitute.jsonl'), browserReports: join(directory, 'browser-reports'),
      contracts: join(directory, 'response-contracts.json'),
      resources: join(directory, 'resources.jsonl'),
      builds: join(directory, 'artifacts'), implementations: join(directory, 'implementations') } };
  const started = Date.now();
  let exitCode = 0;
  async function stage(name, work) {
    controller.signal.throwIfAborted();
    activeStage = name;
    const entry = { name, status: 'running', startedAt: new Date().toISOString(), evidencePath: join(directory, 'stages', `${name}.json`) };
    report.stages.push(entry); await save(reportPath, report);
    process.stdout.write(JSON.stringify({ event: 'stage', stage: name, status: 'running', reportPath }) + '\n');
    try {
      if (config.failStage === name) throw Object.assign(new Error(`在 ${name} 注入阶段失败。`), { code: 'injected_stage_failure' });
      const value = await work(); controller.signal.throwIfAborted();
      await save(entry.evidencePath, value);
      entry.sha256 = createHash('sha256').update(await readFile(entry.evidencePath)).digest('hex');
      entry.status = 'passed'; entry.finishedAt = new Date().toISOString();
      await save(reportPath, report);
      process.stdout.write(JSON.stringify({ event: 'stage', stage: name, status: 'passed', evidencePath: entry.evidencePath }) + '\n');
      return value;
    } catch (error) {
      entry.status = 'failed'; entry.finishedAt = new Date().toISOString();
      entry.error = { code: error.code ?? 'stage_failed', message: error.message };
      await save(entry.evidencePath, { stage: name, status: 'failed', error: entry.error });
      throw error;
    }
  }
  try {
    await writeFile(join(directory, '.marchingon-engineering-loop-owner.json'), JSON.stringify({ ...report.ownership, processId: process.pid }) + '\n', { flag: 'wx', mode: 0o600 });
    await mkdir(join(directory, 'stages'), { mode: 0o700 });
    await save(reportPath, report);
    const prerequisites = await stage('prerequisites', async () => {
      checkVersion(process.version, 'CLI 宿主');
      const nodePath = await realpath(config.nodePath);
      const node = await exec(nodePath, ['--version'], { encoding: 'utf8', timeout: 10000, signal: controller.signal });
      checkVersion(node.stdout, '工程工具');
      const git = await exec('git', ['--version'], { encoding: 'utf8', timeout: 10000, signal: controller.signal });
      await import('node:sqlite');
      ({ chromium } = await import('playwright'));
      let browser;
      try {
        browser = await chromium.launch({ headless: true, timeout: 20000 });
        controller.signal.throwIfAborted();
        return { nodePath, hostNode: process.version, engineeringNode: node.stdout.trim(), git: git.stdout.trim(),
          chromiumPath: chromium.executablePath(), chromiumVersion: browser.version(), sqlite: 'node:sqlite' };
      } finally { await browser?.close(); }
    });
    const registration = await stage('isolated-service', async () => {
      const { createLoopFixture } = await import('./lib/engineering-loop-fixture.mjs');
      fixture = createLoopFixture({ directory, nodePath: prerequisites.nodePath, chromium, signal: controller.signal });
      return fixture.start();
    });
    const setupPath = `/api/project-setups/${fixture.setupId}`;
    const activated = await stage('initial-setup', async () => {
      const inspected = await fixture.request(`${setupPath}/check`, {});
      assert.equal(inspected.setup.check.ready, true, JSON.stringify(inspected));
      assert.equal(inspected.setup.status, 'unconfigured');
      const activation = await fixture.request(`${setupPath}/activate`, {
        requestId: randomUUID(), expectedConfigDigest: inspected.setup.check.configDigest, expectedActiveRevisionId: null,
        maintainer: { name: '固定场景操作员', note: '仅启用本次隔离临时项目。' },
      });
      assert.equal(activation.setup.status, 'active');
      return { inspected, activation };
    });
    const original = await stage('original-task', () => fixture.createTask('原始失败的完整限次返修'));
    const baseline = await stage('baseline-build', async () => {
      const revision = await fixture.capture(original.task.id, original.bundle.id, '原始错误列表');
      const verify = await fixture.operation(original.task.id, revision.id, 'verify');
      const build = await fixture.operation(original.task.id, revision.id, 'build');
      const preview = await fixture.operation(original.task.id, revision.id, 'preview');
      return { revision, verify, build, preview };
    });
    const failed = await stage('baseline-browser', async () => {
      const report = await fixture.browser(original.task.id, baseline.revision.id);
      assert.equal(report.outcome, 'failed'); assert.equal(report.status, 'failed');
      for (const failure of ['business-error', 'network-error']) assert.ok(report.checks.some(check => check.id === failure && !check.passed));
      return { report, rawReportPath: fixture.reportPath(report.id) };
    });
    const repair = await stage('bounded-repair', () => fixture.repair(original.task.id, failed.report.id));
    const contrast = await stage('contrast-proof', async () => {
      const { candidate } = await fixture.request(`/api/tasks/${original.task.id}/project-check-candidates`, { repairId: repair.id, requestId: randomUUID() });
      const startedProof = await fixture.request(`/api/project-check-candidates/${candidate.id}/proofs`, { requestId: randomUUID() });
      let proof;
      const deadline = Date.now() + 120000;
      do {
        const { candidates } = await fixture.request(`${setupPath}/checks`);
        proof = candidates.find(item => item.id === candidate.id)?.proofs.find(item => item.id === startedProof.proof.id);
        if (proof?.status === 'finished') break;
        if (Date.now() > deadline) throw new Error('双向证明等待超时。');
        await new Promise(resolve => setTimeout(resolve, 70));
      } while (!controller.signal.aborted);
      controller.signal.throwIfAborted();
      assert.equal(proof.outcome, 'proved', JSON.stringify(proof));
      const broken = (await fixture.request(`/api/tasks/${original.task.id}/browser-verifications/${proof.brokenReportId}`)).report;
      const fixed = (await fixture.request(`/api/tasks/${original.task.id}/browser-verifications/${proof.fixedReportId}`)).report;
      assert.equal(broken.outcome, 'failed'); assert.equal(fixed.outcome, 'passed');
      assert.deepEqual(broken.browserIdentity, fixed.browserIdentity);
      assert.equal(broken.scenarioId, fixed.scenarioId);
      assert.ok(candidate.source.failedAssertionIds.some(id => broken.checks.some(check => check.id === id && !check.passed)));
      return { candidate, proof, broken, fixed, rawReportPaths: proof.reportIds.map(fixture.reportPath) };
    });
    const adopted = await stage('activate-project-check', async () => {
      const adoption = await fixture.request(`${setupPath}/check-adoptions/${contrast.candidate.id}`);
      assert.equal(adoption.ready, true, JSON.stringify(adoption));
      const activation = await fixture.request(`${setupPath}/activate`, {
        requestId: randomUUID(), expectedConfigDigest: adoption.configDigest,
        expectedActiveRevisionId: activated.activation.revision.id,
        checkAdoption: { candidateId: contrast.candidate.id, proofId: contrast.proof.id },
        maintainer: { name: '固定场景操作员', note: '已核对错误版失败和修复版通过，启用固定检查。' },
      });
      assert.notEqual(activation.revision.id, activated.activation.revision.id);
      assert.equal(activation.revision.config.engineering.projectChecks.length, 1);
      const checked = await fixture.request(`${setupPath}/check`, {});
      assert.equal(checked.setup.check.ready, true);
      assert.equal(checked.setup.check.configDigest, activation.revision.configDigest);
      return { adoption, activation, checked };
    });
    const inherited = await stage('inherited-task', async () => {
      const created = await fixture.createTask('继承项目检查后再次出现相同缺陷');
      const effective = await fixture.request(`/api/tasks/${created.task.id}/effective-config`);
      assert.equal(effective.status, 'active');
      assert.equal(created.task.projectBinding.revisionId, adopted.activation.revision.id);
      assert.deepEqual(effective.config.engineering.projectChecks, adopted.activation.revision.config.engineering.projectChecks);
      await fixture.regress();
      return { ...created, effective, deliberateRegression: { path: join(registration.rootPath, 'frontend/state.mjs'),
        reason: '在自有演练副本重新引入原始缺陷，验证后续任务确实执行同一组检查。' } };
    });
    const regression = await stage('regression-build', async () => {
      const revision = await fixture.capture(inherited.task.id, inherited.bundle.id, '继承检查后的故意回归版本');
      const verify = await fixture.operation(inherited.task.id, revision.id, 'verify');
      const build = await fixture.operation(inherited.task.id, revision.id, 'build');
      const preview = await fixture.operation(inherited.task.id, revision.id, 'preview');
      return { revision, verify, build, preview };
    });
    const repeatedFailure = await stage('inherited-check-failure', async () => {
      const run = await fixture.taskChecks(inherited.task.id, regression.revision.id);
      assert.equal(run.outcome, 'failed', JSON.stringify(run));
      assert.deepEqual(run.checks, inherited.effective.config.engineering.projectChecks);
      const report = (await fixture.request(`/api/tasks/${inherited.task.id}/browser-verifications/${run.reportIds[0]}`)).report;
      assert.equal(report.outcome, 'failed');
      return { run, report, rawReportPath: fixture.reportPath(report.id) };
    });
    const secondRepair = await stage('inherited-bounded-repair', () => fixture.repair(inherited.task.id, repeatedFailure.report.id));
    const reverified = await stage('same-group-reverification', async () => {
      const revisionId = secondRepair.rounds.at(-1).revisionId;
      const run = await fixture.taskChecks(inherited.task.id, revisionId);
      assert.equal(run.outcome, 'passed', JSON.stringify(run));
      assert.deepEqual(run.checks, repeatedFailure.run.checks);
      assert.ok(secondRepair.rounds.at(-1).projectCheckRunIds.length, '继承任务的返修本身也必须运行整组项目检查。');
      const view = await fixture.request(`/api/tasks/${inherited.task.id}/project-check-runs`);
      assert.equal(view.current.id, run.id); assert.equal(view.blockedReasons.length, 0);
      assert.ok(view.digest);
      return { run, view, rawReportPaths: run.reportIds.map(fixture.reportPath) };
    });
    await stage('export-evidence', async () => {
      const originalExport = await fixture.request(`/api/tasks/${original.task.id}/export`);
      const inheritedExport = await fixture.request(`/api/tasks/${inherited.task.id}/export`);
      assert.ok(inheritedExport.acceptance.items.every(item => item.status !== 'pass'));
      const originalPath = join(directory, 'original-task-export.json');
      const inheritedPath = join(directory, 'inherited-task-export.json');
      await save(originalPath, originalExport); await save(inheritedPath, inheritedExport);
      return { originalPath, inheritedPath, completedRunId: reverified.run.id };
    });
    report.status = 'passed';
    report.result = { originalTaskId: original.task.id, originalFailureReportId: failed.report.id, repairId: repair.id,
      candidateId: contrast.candidate.id, proofId: contrast.proof.id, activeSetupRevisionId: adopted.activation.revision.id,
      inheritedTaskId: inherited.task.id, inheritedFailureRunId: repeatedFailure.run.id,
      inheritedRepairId: secondRepair.id, reverifiedRunId: reverified.run.id,
      checkVersionIds: reverified.run.checks.map(check => check.checkVersionId), businessAcceptance: 'unverified' };
  } catch (error) {
    exitCode = signalName === 'SIGINT' ? 130 : signalName === 'SIGTERM' ? 143 : 1;
    report.status = 'failed'; report.failedStage = activeStage ?? 'initialize';
    report.error = { code: signalName ? 'interrupted' : error.code ?? 'verification_failed', message: error.message };
    process.stderr.write(`工程闭环失败 [${report.failedStage}] ${report.error.code}: ${error.message}\n`);
  } finally {
    report.cleanup = fixture ? await fixture.close() : { status: 'passed', endpoints: [], commands: [], browsers: [], evidencePreserved: true };
    if (report.cleanup.status !== 'passed') { exitCode ||= 1; report.status = 'failed'; report.failedStage ??= 'cleanup'; }
    report.finishedAt = new Date().toISOString(); report.durationMs = Date.now() - started;
    await save(reportPath, report);
    process.removeListener('SIGINT', sigint); process.removeListener('SIGTERM', sigterm);
  }
  process.stdout.write(JSON.stringify({ event: 'complete', status: report.status, failedStage: report.failedStage, reportPath }) + '\n');
  return exitCode;
}

try {
  const config = options(process.argv.slice(2));
  if (config.help) process.stdout.write(usage);
  else process.exitCode = await run(config);
} catch (error) {
  process.stderr.write(`${error.message}\n`); process.exitCode = 1;
}
