import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { createAcceptanceManager } from '../server/acceptance-manager.mjs';
import { createAcceptanceRepairManager } from '../server/acceptance-repair-manager.mjs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { openStore } from '../server/store.mjs';
import { createEngineeringManager } from '../server/engineering-manager.mjs';
import { defaultEngineeringTargets } from '../server/engineering-targets.mjs';
import { createBrowserVerificationManager } from '../server/browser-verification-manager.mjs';
import { createPreview } from '../server/preview.mjs';
import { createReleaseManager } from '../server/release-manager.mjs';
import { createFeedbackManager } from '../server/feedback-manager.mjs';
import { createApp } from '../server/app.mjs';
import { AppError } from '../server/errors.mjs';

async function fixture(t, { broken = false, wide = false, hideZeroTotal = false, targetId = 'browser-fixture', previewFactory = createPreview, beforeAction = null } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-browser-verification-'));
  const rootPath = join(directory, 'code');
  await mkdir(join(rootPath, 'frontend'), { recursive: true });
  const git = args => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['config', 'user.name', '浏览器验证测试']); git(['config', 'user.email', 'browser@example.invalid']);
  await writeFile(join(rootPath, '.gitignore'), 'frontend/dist/\n');
  await writeFile(join(rootPath, 'frontend/index.html'), `<!doctype html><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>固定列表浏览器测试</title>
    <link rel="stylesheet" href="/main.css"><main><input placeholder="请输入接口名称">
    <button>查询</button><table><tbody></tbody></table><div class="arco-pagination-total"></div></main><script src="/main.js"></script>`);
  await writeFile(join(rootPath, 'frontend/main.css'), `body{margin:0}main{${wide ? 'width:1024px' : 'width:100%;overflow:auto'}}`);
  await writeFile(join(rootPath, 'frontend/main.js'), `
    const input=document.querySelector('input'),button=document.querySelector('button'),tbody=document.querySelector('tbody'),total=document.querySelector('.arco-pagination-total');
    let rows=[],count=0;
    function paint(){tbody.innerHTML=rows.map(row=>'<tr><td>'+row.name+'</td></tr>').join('');total.textContent=${hideZeroTotal ? "count===0?'':'共 '+count+' 条'" : "'共 '+count+' 条'"};}
    async function query(){
      if(button.classList.contains('arco-btn-loading'))return;
      button.classList.add('arco-btn-loading');
      try {const response=await fetch('/api/v1/interfaces/list?name='+encodeURIComponent(input.value));const result=await response.json();
        if(!response.ok||result.errors)throw new Error('固定失败');rows=result.data.list;count=result.data.pagination.count;
      }catch{${broken ? '' : 'rows=[];count=0;'}}
      finally{paint();button.classList.remove('arco-btn-loading');}
    }
    button.addEventListener('click',query);query();`);
  git(['add', '.']); git(['commit', '-qm', '固定页面基线']); git(['checkout', '-qb', 'test/browser']);
  const target = {
    id: targetId, name: '浏览器真实页面', rootPath, expectedBranch: 'test/browser',
    baseHead: git(['rev-parse', 'HEAD']), origin: 'registered-existing-checkout',
    includePaths: ['frontend'], artifactPath: 'frontend/dist', fixture: 'demo-demand-list',
    actions: defaultEngineeringTargets()[0].actions,
    commands: {
      verify: [{ executable: process.execPath, args: ['-e', 'process.exit(0)'] }],
      build: [{ executable: process.execPath, args: ['-e', `const fs=require('node:fs');fs.mkdirSync('frontend/dist',{recursive:true});for(const name of ['index.html','main.js','main.css'])fs.copyFileSync('frontend/'+name,'frontend/dist/'+name);`] }],
    },
  };
  const store = openStore({ dbPath: join(directory, 'workbench.sqlite'), projectRoot: directory });
  const task = store.createTask({ projectId: store.project.id, title: '浏览器检查', goal: '列表错误后清空', acceptance: '错误清空且恢复成功', owner: '测试', source: '真实浏览器固定用例' });
  const bundle = store.createBundle(task.id, { version: task.version, sourceIds: ['brief'] },
    [{ id: 'brief', title: '目标', content: '列表行为', sha256: 'fixed', bytes: 12 }]).bundle;
  const engineering = createEngineeringManager({
    store, targets: [target], artifactRoot: join(directory, 'artifacts'), previewFactory,
    codetree: { discover: async () => ({ status: 'ok', features: [] }) },
  });
  const { revision } = await engineering.revision(task.id, {
    version: store.getTask(task.id).version, targetId: target.id, bundleId: bundle.id, implementationRef: '固定测试页面',
  });
  let counter = 0;
  async function operation(actionId, selectedRevision = revision) {
    const { operation: started } = await engineering.start(task.id, {
      version: store.getTask(task.id).version, targetId: target.id, revisionId: selectedRevision.id,
      actionId, requestId: `browser-${++counter}-${actionId.replaceAll('.', '-')}`,
    });
    return engineering.wait(started.id);
  }
  assert.equal((await operation('build')).status, 'succeeded');
  assert.equal((await operation('preview')).status, 'succeeded');
  const reportRoot = join(directory, 'browser-reports');
  let manager = await createBrowserVerificationManager({
    store, engineeringManager: engineering, targets: [target], reportRoot, chromium, beforeAction,
  });
  const state = { directory, dbPath: join(directory, 'workbench.sqlite'), rootPath, store, engineering, target, revision, bundle,
    taskId: task.id, reportRoot, operation,
    get manager() { return manager; },
    async reopen() {
      await manager.close();
      manager = await createBrowserVerificationManager({ store, engineeringManager: engineering, targets: [target], reportRoot, chromium });
    },
  };
  t.after(async () => { await manager.close(); await engineering.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return state;
}

test('真实 Chromium 执行失败、恢复和空态，并持久保存可核验截图', async t => {
  const s = await fixture(t, { hideZeroTotal: true });
  const started = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-list-recovery' });
  const same = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-list-recovery' });
  assert.equal(same.reused, true);
  assert.equal(same.report.id, started.report.id);
  const report = await s.manager.wait(started.report.id);
  assert.equal(report.status, 'succeeded');
  assert.equal(report.outcome, 'passed');
  assert.equal(report.checks.find(check => check.id === 'network-error').actual.responseStatus, 503);
  assert.equal(report.checks.find(check => check.id === 'business-error').actual.total, null);
  assert.equal(report.checks.find(check => check.id === 'business-error').actual.totalVisible, false);
  assert.equal(report.checks.find(check => check.id === 'recovery').actual.rowCount, 10);
  assert.equal(report.screenshots.length, 5);
  const image = await s.manager.artifact(s.taskId, report.id, report.screenshots[0].fileName);
  assert.equal(image.bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  await s.reopen();
  assert.deepEqual(s.manager.get(s.taskId, report.id).report, report);
  await writeFile(join(s.reportRoot, report.id, report.screenshots[0].fileName), '已篡改');
  await assert.rejects(s.manager.artifact(s.taskId, report.id, report.screenshots[0].fileName), error => error.code === 'artifact_changed');
});

test('真实页面保留旧列表时，浏览器检测失败而不是只看接口状态', async t => {
  const s = await fixture(t, { broken: true });
  const { report: started } = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-list-recovery' });
  const report = await s.manager.wait(started.id);
  assert.equal(report.status, 'failed');
  assert.equal(report.outcome, 'failed');
  assert.equal(report.checks.find(check => check.id === 'business-error').passed, false);
  assert.equal(report.checks.find(check => check.id === 'business-error').actual.rowCount, 10);
  assert.equal(report.checks.find(check => check.id === 'network-error').passed, false);
  assert.equal(report.checks.find(check => check.id === 'recovery').passed, true);
});

test('390px 浏览器读取真实页面宽度，区分容器内滚动与页面横溢', async t => {
  const s = await fixture(t, { wide: true });
  const { report: started } = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-mobile-layout' });
  const report = await s.manager.wait(started.id);
  assert.equal(report.outcome, 'failed');
  const check = report.checks.find(item => item.id === 'mobile-overflow');
  assert.equal(check.actual.viewportWidth, 390);
  assert.equal(check.actual.scrollWidth, 1024);
  assert.equal(check.passed, false);
});

test('拒绝调用方地址、未知场景、已停止预览与代码漂移，均不创建通过记录', async t => {
  const s = await fixture(t);
  for (const input of [
    { revisionId: s.revision.id, scenarioId: 'demo-list-recovery', url: 'http://127.0.0.1:9999/' },
    { revisionId: s.revision.id, scenarioId: 'arbitrary-javascript' },
  ]) await assert.rejects(s.manager.start(s.taskId, input), error => error.code === 'invalid_input');
  assert.equal((await s.operation('preview.stop')).status, 'succeeded');
  await assert.rejects(s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-list-recovery' }),
    error => error.code === 'preview_required');
  await writeFile(join(s.rootPath, 'frontend/main.css'), 'body{width:2000px}');
  await assert.rejects(s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-list-recovery' }),
    error => error.code === 'source_changed');
  assert.equal(s.manager.list(s.taskId).reports.length, 0);
});

test('服务停止等待浏览器验证准备退出，随后可关闭数据存储且不再启动浏览器', async t => {
  let entered;
  const preparing = new Promise(done => { entered = done; });
  let release;
  const gate = new Promise(done => { release = done; });
  let checks = 0;
  const s = await fixture(t, { beforeAction: async () => {
    if (++checks === 1) { entered(); await gate; }
  } });
  const started = s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-list-recovery' });
  const rejected = assert.rejects(started, error => error.code === 'closing');
  await preparing;
  let stopped = false;
  const stopping = s.manager.close().then(() => { stopped = true; });
  try {
    await new Promise(done => setImmediate(done));
    assert.equal(stopped, false);
  } finally { release(); }
  await Promise.all([rejected, stopping]);
  assert.equal(s.manager.list(s.taskId).reports.length, 0);
});

test('健康回读的版本不同，即使工程记录声称成功也拒绝浏览器启动', async t => {
  const s = await fixture(t, { previewFactory: input => createPreview({ ...input, revisionId: 'wrong-revision' }) });
  await assert.rejects(s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-list-recovery' }),
    error => error.code === 'preview_identity_mismatch');
  assert.equal(s.manager.list(s.taskId).reports.length, 0);
});

test('浏览器完成时重新核对源码，验证期间变更不保存为通过', async t => {
  let count = 0;
  let rootPath;
  const s = await fixture(t, { beforeAction: async () => {
    count += 1;
    if (count === 3) await writeFile(join(rootPath, 'frontend/main.css'), 'body{background:red}');
  } });
  rootPath = s.rootPath;
  const { report: started } = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-mobile-layout' });
  const report = await s.manager.wait(started.id);
  assert.equal(report.status, 'failed');
  assert.equal(report.outcome, 'unknown');
  assert.equal(report.errorCode, 'source_changed');
  assert.equal(report.checks.find(check => check.id === 'mobile-overflow').passed, true);
});

test('重启保留已中断的执行，且历史截图不能跨任务读取', async t => {
  const s = await fixture(t);
  const { report: started } = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-mobile-layout' });
  const report = await s.manager.wait(started.id);
  const interruptedId = randomUUID();
  const interruptedDirectory = join(s.reportRoot, interruptedId);
  await mkdir(interruptedDirectory, { recursive: true });
  for (const image of report.screenshots) await writeFile(join(interruptedDirectory, image.fileName),
    await readFile(join(s.reportRoot, report.id, image.fileName)));
  await writeFile(join(interruptedDirectory, 'report.json'), JSON.stringify({
    ...report, id: interruptedId, status: 'running', finishedAt: null, outcome: 'unknown',
  }));
  await s.reopen();
  assert.equal(s.manager.get(s.taskId, interruptedId).report.status, 'interrupted');
  assert.equal(s.manager.get(s.taskId, interruptedId).report.outcome, 'unknown');
  await s.reopen();
  assert.equal(s.manager.get(s.taskId, interruptedId).report.status, 'interrupted');
  const other = s.store.createTask({ projectId: s.store.project.id, title: '另一任务', goal: '', acceptance: '', owner: '', source: '' });
  await assert.rejects(s.manager.artifact(other.id, interruptedId, '01.png'), error => error.code === 'verification_not_found');
});

async function seedRunningReport(s, report, id) {
  const running = { ...report, id, status: 'running', outcome: 'unknown', finishedAt: null };
  const bytes = Buffer.from(JSON.stringify(running, null, 2) + '\n');
  await mkdir(join(s.reportRoot, id), { recursive: true });
  await writeFile(join(s.reportRoot, id, 'report.json'), bytes);
  return { report: running, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function controlDatabase(path, sql) {
  const db = new DatabaseSync(path);
  try { db.exec(sql); } finally { db.close(); }
}

const anchorUpdateTrigger = `CREATE TRIGGER block_anchor_update BEFORE UPDATE OF sha256 ON project_check_file_anchors
  BEGIN SELECT RAISE(ABORT, 'anchor update blocked'); END;`;

test('首次加载的活动报告在摘要轮换失败后，重启可从恢复意图继续且不重复覆盖', async t => {
  const s = await fixture(t);
  const { report: started } = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-mobile-layout' });
  const completed = await s.manager.wait(started.id);
  await s.manager.close();
  const id = randomUUID();
  await seedRunningReport(s, completed, id);
  controlDatabase(s.dbPath, anchorUpdateTrigger);
  await assert.rejects(createBrowserVerificationManager({
    store: s.store, engineeringManager: s.engineering, targets: [s.target], reportRoot: s.reportRoot,
  }), error => /anchor update blocked/.test(error.message));
  const pending = s.store.projectChecks.recovery(id);
  assert.equal(pending.nextSha256, createHash('sha256')
    .update(await readFile(join(s.reportRoot, id, 'report.json'))).digest('hex'));
  assert.match(pending.data, /"status": "interrupted"/);
  controlDatabase(s.dbPath, 'DROP TRIGGER block_anchor_update;');
  await s.reopen();
  assert.equal(s.manager.get(s.taskId, id).report.status, 'interrupted');
  assert.equal(s.store.projectChecks.recovery(id), null);
  await s.reopen();
  assert.equal(s.manager.get(s.taskId, id).report.status, 'interrupted');
});

test('已有摘要的恢复意图在数据库失败后保留目标报告，重启完成轮换并稳定回读', async t => {
  const s = await fixture(t);
  const { report: started } = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-mobile-layout' });
  const completed = await s.manager.wait(started.id);
  await s.manager.close();
  const id = randomUUID();
  const { report: running, sha256: previousSha256 } = await seedRunningReport(s, completed, id);
  s.store.projectChecks.anchor(id, previousSha256);
  const target = { ...running, status: 'interrupted', errorCode: 'host_interrupted' };
  const data = JSON.stringify(target, null, 2) + '\n';
  const nextSha256 = createHash('sha256').update(data).digest('hex');
  s.store.projectChecks.beginRecovery(id, previousSha256, nextSha256, data);
  await writeFile(join(s.reportRoot, id, 'report.json'), data);
  controlDatabase(s.dbPath, anchorUpdateTrigger);
  await assert.rejects(createBrowserVerificationManager({
    store: s.store, engineeringManager: s.engineering, targets: [s.target], reportRoot: s.reportRoot,
  }), error => /anchor update blocked/.test(error.message));
  assert.equal(await readFile(join(s.reportRoot, id, 'report.json'), 'utf8'), data);
  assert.notEqual(s.store.projectChecks.recovery(id), null);
  controlDatabase(s.dbPath, 'DROP TRIGGER block_anchor_update;');
  await s.reopen();
  assert.equal(s.manager.get(s.taskId, id).report.status, 'interrupted');
  assert.equal(s.store.projectChecks.recovery(id), null);
  await s.reopen();
  assert.equal(s.manager.get(s.taskId, id).report.status, 'interrupted');
});

test('恢复意图遇到旧摘要和新摘要之外的正文时拒绝启动且不覆盖原件', async t => {
  const s = await fixture(t);
  const { report: started } = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-mobile-layout' });
  const completed = await s.manager.wait(started.id);
  await s.manager.close();
  const id = randomUUID();
  const { report: running, sha256: previousSha256 } = await seedRunningReport(s, completed, id);
  s.store.projectChecks.anchor(id, previousSha256);
  const target = JSON.stringify({ ...running, status: 'interrupted' }, null, 2) + '\n';
  const nextSha256 = createHash('sha256').update(target).digest('hex');
  s.store.projectChecks.beginRecovery(id, previousSha256, nextSha256, target);
  const changed = Buffer.from('外部进程改写');
  await writeFile(join(s.reportRoot, id, 'report.json'), changed);
  await assert.rejects(createBrowserVerificationManager({
    store: s.store, engineeringManager: s.engineering, targets: [s.target], reportRoot: s.reportRoot,
  }), error => error.code === 'verification_report_changed');
  assert.deepEqual(await readFile(join(s.reportRoot, id, 'report.json')), changed);
  assert.notEqual(s.store.projectChecks.recovery(id), null);
});

async function feedbackFixture(t) {
  const s = await fixture(t, { broken: true, targetId: 'demo-demand' });
  const artifactRoot = join(s.directory, 'artifacts');
  const version = () => s.store.getTask(s.taskId).version;
  const oldBuild = s.engineering.list(s.taskId).operations.find(item => item.actionId === 'build');
  const release = createReleaseManager({ store: s.store, artifactRoot, targets: [s.target] });
  const { manifest } = await release.manifest(s.taskId, { version: version(), revisionId: s.revision.id,
    buildOperationId: oldBuild.id, title: '开发预览基线', changeSummary: '固定旧预览，不执行发布', rollbackPlan: '停止自有预览' });
  const { report: started } = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-list-recovery' });
  const oldReport = await s.manager.wait(started.id);
  assert.equal(oldReport.outcome, 'failed');
  let enabled = true;
  const feedback = createFeedbackManager({ store: s.store, artifactRoot, targets: [s.target], browserVerificationManager: s.manager,
    beforeAction: async () => { if (!enabled) throw new AppError(409, 'project_disabled', '项目已停用'); } });
  const proof = await s.manager.taskEvidence(s.taskId, oldReport.id);
  const { signal } = await feedback.signal({
    sourceId: 'manual-feedback', sourceEventId: 'browser-preview-feedback', requestId: 'browser-manual-feedback',
    occurredAt: oldReport.finishedAt, title: '开发预览仍保留旧结果', summary: '实际浏览器在固定产物观察到查询失败后旧行未清空',
    severity: 'warning', scenario: '列表失败与恢复', expected: '失败后清空旧行', actual: '查询失败后仍有十行旧结果',
    evidence: [{ reference: `/api/tasks/${s.taskId}/browser-verifications/${oldReport.id}`, sha256: proof.sha256 }],
    versionHint: { taskId: s.taskId, manifestId: manifest.id, manifestDigest: manifest.digest,
      revisionId: s.revision.id, sourceDigest: s.revision.digest, artifactDigest: manifest.artifactDigest },
  });
  const { incident } = await feedback.route(signal.id, { requestId: 'browser-feedback-route', route: 'original-task',
    taskId: s.taskId, version: version() });
  const input = (extra = {}) => ({ version: version(), requestId: 'browser-import-original', kind: 'reproduction', reportId: oldReport.id, ...extra });
  async function repair() {
    const file = join(s.rootPath, 'frontend/main.js');
    await writeFile(file, (await readFile(file, 'utf8')).replace('}catch{}', '}catch{rows=[];count=0;}'));
    const { revision } = await s.engineering.revision(s.taskId, {
      version: version(), targetId: s.target.id, bundleId: s.bundle.id, implementationRef: '修复真实失败页面',
    });
    const verify = await s.operation('verify', revision);
    const build = await s.operation('build', revision);
    assert.equal((await s.operation('preview', revision)).status, 'succeeded');
    const { report: current } = await s.manager.start(s.taskId, { revisionId: revision.id, scenarioId: 'demo-list-recovery' });
    const report = await s.manager.wait(current.id);
    assert.equal(report.outcome, 'passed');
    return { revision, verify, build, report };
  }
  return { ...s, feedback, manifest, oldBuild, oldReport, incident, version, input, repair,
    disable: () => { enabled = false; } };
}

test('真实浏览器报告经 HTTP 导入旧复现与新复验，关联同版回归后关闭技术问题', async t => {
  const s = await feedbackFixture(t);
  const server = createApp({ store: s.store, distDir: s.directory, feedbackManager: s.feedback, browserVerificationManager: s.manager });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const path = `/api/tasks/${s.taskId}/incidents/${s.incident.id}/browser-reports`;
  const post = body => fetch(base + path, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-marchingon-client': 'workbench',
  }, body: JSON.stringify(body) });
  const firstInput = s.input();
  const result = await post(firstInput);
  assert.equal(result.status, 201);
  const baseline = (await result.json()).investigation;
  assert.equal(baseline.origin, 'browser-execution');
  assert.equal(baseline.recipeId, 'demo-list-recovery');
  assert.equal(baseline.outcome, 'reproduced');
  assert.equal(baseline.browserReportId, s.oldReport.id);
  const downloaded = await fetch(base + baseline.evidence[0].reference);
  assert.equal(downloaded.status, 200);
  assert.equal((await downloaded.json()).id, s.oldReport.id);
  assert.equal((await (await post(firstInput)).json()).reused, true);
  assert.equal((await post(s.input({ requestId: 'forged-outcome', outcome: 'passed' }))).status, 400);
  assert.equal(s.store.feedback.list(s.taskId).investigations.length, 1);
  const next = await s.repair();
  const response = await post(s.input({ requestId: 'browser-import-repaired', kind: 'repair-validation',
    reportId: next.report.id, baselineEvidenceId: baseline.id }));
  assert.equal(response.status, 201);
  const validation = (await response.json()).investigation;
  assert.equal(validation.outcome, 'passed');
  assert.equal(validation.artifactDigest, next.build.result.artifactDigest);
  const payload = { version: s.version(), resolutionRevisionId: next.revision.id, verificationId: next.verify.id, repairValidationId: validation.id };
  const shot = join(s.reportRoot, s.oldReport.id, '01.png');
  const original = await readFile(shot);
  await writeFile(shot, '截图已变化');
  await assert.rejects(s.feedback.resolve(s.taskId, s.incident.id, payload), error => error.code === 'artifact_changed');
  assert.equal(s.store.feedback.getIncident(s.taskId, s.incident.id).status, 'open');
  await writeFile(shot, original);
  const closed = await s.feedback.resolve(s.taskId, s.incident.id, payload);
  assert.equal(closed.incident.status, 'resolved');
  assert.equal(closed.incident.resolutionRevisionId, next.revision.id);
  assert.equal(closed.task.evidence.length, 0);
});

test('报告导入拒绝不同构建、不同场景、跨任务与伪造报告正文', async t => {
  const s = await feedbackFixture(t);
  const baseline = (await s.feedback.importBrowserReport(s.taskId, s.incident.id, s.input())).investigation;
  const extraBuild = await s.operation('build');
  await s.operation('preview');
  const { report: extra } = await s.manager.start(s.taskId, { revisionId: s.revision.id, scenarioId: 'demo-list-recovery' });
  const differentBuildReport = await s.manager.wait(extra.id);
  assert.equal(differentBuildReport.buildOperationId, extraBuild.id);
  await assert.rejects(s.feedback.importBrowserReport(s.taskId, s.incident.id, s.input({
    requestId: 'other-build-import', reportId: extra.id,
  })), error => error.code === 'reproduction_artifact_mismatch');
  const next = await s.repair();
  const { report: mobile } = await s.manager.start(s.taskId, { revisionId: next.revision.id, scenarioId: 'demo-mobile-layout' });
  assert.equal((await s.manager.wait(mobile.id)).outcome, 'passed');
  await assert.rejects(s.feedback.importBrowserReport(s.taskId, s.incident.id, s.input({
    requestId: 'wrong-scenario-import', kind: 'repair-validation', reportId: mobile.id, baselineEvidenceId: baseline.id,
  })), error => error.code === 'reproduction_required');
  const other = s.store.createTask({ projectId: s.store.project.id, title: '其他任务', goal: '其他目标', acceptance: '其他标准' });
  await assert.rejects(s.feedback.importBrowserReport(other.id, s.incident.id, s.input({ version: other.version, requestId: 'cross-task-import' })),
    error => error.code === 'incident_not_found');
  const path = join(s.reportRoot, next.report.id, 'report.json');
  const data = JSON.parse(await readFile(path, 'utf8'));
  data.artifactDigest = 'e'.repeat(64);
  await writeFile(path, JSON.stringify(data));
  await assert.rejects(s.feedback.importBrowserReport(s.taskId, s.incident.id, s.input({
    requestId: 'changed-report-import', kind: 'repair-validation', reportId: next.report.id, baselineEvidenceId: baseline.id,
  })), error => error.code === 'verification_report_changed');
  assert.equal(s.store.feedback.list(s.taskId).investigations.length, 1);
});

test('报告导入后源码漂移或项目停用，不能自动关闭技术问题', async t => {
  const s = await feedbackFixture(t);
  const baseline = (await s.feedback.importBrowserReport(s.taskId, s.incident.id, s.input())).investigation;
  const next = await s.repair();
  const validation = (await s.feedback.importBrowserReport(s.taskId, s.incident.id, s.input({
    requestId: 'valid-repaired-report', kind: 'repair-validation', reportId: next.report.id, baselineEvidenceId: baseline.id,
  }))).investigation;
  await writeFile(join(s.rootPath, 'frontend/main.css'), 'body{width:2000px}');
  const payload = { version: s.version(), resolutionRevisionId: next.revision.id, verificationId: next.verify.id, repairValidationId: validation.id };
  await assert.rejects(s.feedback.resolve(s.taskId, s.incident.id, payload), error => error.code === 'source_changed');
  s.disable();
  await assert.rejects(s.feedback.resolve(s.taskId, s.incident.id, payload), error => error.code === 'project_disabled');
  assert.equal(s.store.feedback.getIncident(s.taskId, s.incident.id).status, 'open');
});


test('用途边界保留合法任务证据与原始下载，拒绝证明和未知用途进入验收、返修与反馈', async t => {
  const s = await feedbackFixture(t);
  const original = JSON.parse(await readFile(join(s.reportRoot, s.oldReport.id, 'report.json'), 'utf8'));
  const taskPurpose = { kind: 'task-check', runId: 'run', configRevisionId: 'config', checkVersionId: 'check' };
  const proofPurpose = { kind: 'check-proof', candidateId: 'candidate', proofId: 'proof', side: 'broken' };
  const variants = [
    { name: 'legacy', schemaVersion: 1 },
    { name: 'manual', schemaVersion: 2, purpose: { kind: 'manual-current' } },
    { name: 'task-check', schemaVersion: 2, purpose: taskPurpose },
    { name: 'proof', schemaVersion: 2, purpose: proofPurpose },
    { name: 'unowned-task-check', schemaVersion: 2, purpose: { ...taskPurpose, runId: 'unowned-run' } },
    { name: 'unowned-proof', schemaVersion: 2, purpose: { ...proofPurpose, proofId: 'unowned-proof' } },
    { name: 'null', schemaVersion: 1, purpose: null },
    { name: 'unknown', schemaVersion: 1, purpose: { kind: 'future-use' } },
    { name: 'prototype-key', schemaVersion: 1, purpose: { kind: 'constructor' } },
    { name: 'missing', schemaVersion: 2 },
    { name: 'conflict', schemaVersion: 2, purpose: { kind: 'manual-current' } },
  ];
  const seeded = [];
  for (const variant of variants) {
    const report = { ...original, id: randomUUID(), schemaVersion: variant.schemaVersion, sequence: seeded.length + 2 };
    delete report.purpose;
    if (Object.hasOwn(variant, 'purpose')) report.purpose = variant.purpose;
    const directory = join(s.reportRoot, report.id); await mkdir(directory);
    for (const image of original.screenshots) await writeFile(join(directory, image.fileName), await readFile(join(s.reportRoot, original.id, image.fileName)));
    const bytes = Buffer.from(JSON.stringify(report, null, 2) + '\n');
    await writeFile(join(directory, 'report.json'), bytes);
    if (report.schemaVersion === 2) s.store.projectChecks.anchor(report.id, createHash('sha256').update(bytes).digest('hex'));
    seeded.push({ ...variant, report, bytes });
  }
  const conflict = seeded.find(item => item.name === 'conflict');
  s.store.projectChecks.create('proof', 'candidate', { candidateId: 'candidate', reportIds: [conflict.report.id], brokenReportId: conflict.report.id, fixedReportId: null, status: 'finished' });
  const proof = seeded.find(item => item.name === 'proof');
  s.store.projectChecks.create('proof', 'candidate', { id: 'proof', candidateId: 'candidate', reportIds: [proof.report.id],
    brokenReportId: proof.report.id, fixedReportId: null, status: 'finished' });
  const taskCheck = seeded.find(item => item.name === 'task-check');
  s.store.projectChecks.create('task-run', s.taskId, { id: 'run', taskId: s.taskId, binding: { revisionId: 'config' },
    checks: [{ checkVersionId: 'check' }], reportIds: [taskCheck.report.id], status: 'finished' });
  const browser = await createBrowserVerificationManager({ store: s.store, engineeringManager: s.engineering, targets: [s.target], reportRoot: s.reportRoot });
  t.after(() => browser.close());
  const accepted = new Set(['legacy', 'manual', 'task-check']);
  const taskIds = browser.taskReports(s.taskId).reports.map(item => item.id);
  const acceptance = createAcceptanceManager({ store: s.store, engineeringManager: s.engineering, browserVerificationManager: browser });
  await acceptance.confirm(s.taskId, { version: s.version(), requestId: randomUUID(), confirmedBy: 'Builder', items: [s.store.getTask(s.taskId).acceptance] });
  const repairs = createAcceptanceRepairManager({ store: s.store, targets: [s.target], engineeringManager: s.engineering,
    browserVerificationManager: browser, acceptanceManager: acceptance,
    implementationManager: { targets: async () => ({ targets: [{ id: s.target.id, available: true }] }) } });
  t.after(() => repairs.close());
  const feedback = createFeedbackManager({ store: s.store, artifactRoot: join(s.directory, 'artifacts'), targets: [s.target], browserVerificationManager: browser });
  for (const item of seeded) {
    assert.equal(taskIds.includes(item.report.id), accepted.has(item.name), item.name);
    const download = await browser.artifact(s.taskId, item.report.id, 'report.json');
    assert.deepEqual(download.bytes, item.bytes);
    assert.equal(download.sha256, createHash('sha256').update(item.bytes).digest('hex'));
    if (accepted.has(item.name)) {
      assert.equal((await browser.taskEvidence(s.taskId, item.report.id)).report.id, item.report.id);
      continue;
    }
    await assert.rejects(browser.taskEvidence(s.taskId, item.report.id), error => error.code === 'verification_evidence_use_invalid');
    const view = await acceptance.view(s.taskId);
    assert.equal(view.evidence.some(evidence => evidence.id === item.report.id), false);
    await assert.rejects(acceptance.judge(s.taskId, { version: s.version(), requestId: randomUUID(), checklistId: view.checklist.id,
      itemId: view.items[0].id, revisionId: s.revision.id, verdict: 'fail', judgedBy: 'Builder', rationale: '用途不能混用', evidence: [{ kind: 'browser', id: item.report.id }] }),
    error => error.code === 'acceptance_evidence_invalid');
    const offered = await repairs.options(s.taskId);
    assert.equal(offered.evidence.some(evidence => evidence.id === item.report.id), false);
    await assert.rejects(repairs.start(s.taskId, { version: s.version(), requestId: randomUUID(), checklistId: view.checklist.id,
      itemId: view.items[0].id, revisionId: s.revision.id, evidence: { kind: 'browser', id: item.report.id }, authorizedBy: 'Builder', maxRounds: 1 }),
    error => error.code === 'repair_failure_invalid');
    await assert.rejects(feedback.importBrowserReport(s.taskId, s.incident.id, s.input({ reportId: item.report.id, requestId: randomUUID() })),
      error => error.code === 'verification_evidence_use_invalid');
  }
  assert.equal((await browser.proofEvidence(s.taskId, proof.report.id, proofPurpose)).report.id, proof.report.id);
  for (const change of [{ candidateId: 'other' }, { proofId: 'other' }, { side: 'fixed' }])
    await assert.rejects(browser.proofEvidence(s.taskId, proof.report.id, { ...proofPurpose, ...change }), error => error.code === 'verification_evidence_use_invalid');
  await assert.rejects(browser.taskEvidence(s.taskId, taskCheck.report.id, { source: 'task-check', runId: 'other' }), error => error.code === 'verification_evidence_use_invalid');
  const legacy = seeded.find(item => item.name === 'legacy');
  await feedback.importBrowserReport(s.taskId, s.incident.id, s.input({ reportId: legacy.report.id, requestId: randomUUID() }));
  assert.equal(s.store.feedback.list(s.taskId).investigations.at(-1).browserReportId, legacy.report.id);
  await writeFile(join(s.reportRoot, legacy.report.id, original.screenshots[0].fileName), '截图已变化');
  await assert.rejects(browser.taskEvidence(s.taskId, legacy.report.id), error => error.code === 'artifact_changed');
  await browser.close();
  const forged = Buffer.from(JSON.stringify({ ...legacy.report, status: 'running', outcome: 'unknown' }));
  const forgedPath = join(s.reportRoot, legacy.report.id, 'report.json');
  await writeFile(forgedPath, forged);
  await assert.rejects(createBrowserVerificationManager({ store: s.store, engineeringManager: s.engineering, targets: [s.target], reportRoot: s.reportRoot }),
    error => error.code === 'verification_report_changed');
  assert.deepEqual(await readFile(forgedPath), forged);
});
