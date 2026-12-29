import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, chmod } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { openStore } from '../server/store.mjs';
import { createEngineeringManager, executeEngineeringCommand } from '../server/engineering-manager.mjs';
import { snapshotEngineeringTarget, defaultEngineeringTargets } from '../server/engineering-targets.mjs';
import { createApp } from '../server/app.mjs';
import { AppError } from '../server/errors.mjs';

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-engineering-'));
  const rootPath = join(directory, 'code');
  await mkdir(join(rootPath, 'frontend'), { recursive: true });
  const git = args => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['config', 'user.name', '工程测试']); git(['config', 'user.email', 'engineering@example.invalid']);
  await writeFile(join(rootPath, '.gitignore'), 'frontend/dist/\nfrontend/node_modules/\n');
  await writeFile(join(rootPath, 'frontend/main.js'), 'export const value = 1;\n');
  git(['add', '.']); git(['commit', '-qm', '工程基线']); git(['checkout', '-qb', 'feature/engineering']);
  const baseHead = git(['rev-parse', 'HEAD']);
  const buildScript = "const fs=require('node:fs');fs.mkdirSync('frontend/dist',{recursive:true});fs.writeFileSync('frontend/dist/index.html','<!doctype html><title>成果</title>');fs.writeFileSync('frontend/dist/main.js',fs.readFileSync('frontend/main.js'));";
  const target = {
    id: 'fixture', name: '真实代码试点', rootPath, expectedBranch: 'feature/engineering', baseHead,
    origin: 'registered-existing-checkout', includePaths: ['frontend'], artifactPath: 'frontend/dist',
    actions: defaultEngineeringTargets()[0].actions,
    commands: {
      verify: [{ executable: process.execPath, args: ['-e', options.verifyScript || "process.stdout.write('真实回归通过\\n');"], cwd: '.' }],
      build: [{ executable: process.execPath, args: ['-e', options.buildScript || buildScript], cwd: '.' }],
    }, timeoutMs: 2000,
  };
  const dbPath = join(directory, 'workbench.sqlite');
  const store = openStore({ dbPath, projectRoot: directory });
  const task = store.createTask({ projectId: store.project.id, title: '验证列表恢复', goal: '新请求失败不展示旧内容', acceptance: '失败清空、重试恢复', owner: '工程验证', source: '真实回归' });
  const bundle = store.createBundle(task.id, { version: task.version, sourceIds: ['brief'] }, [{ id: 'brief', title: '目标', content: '实际验收输入', sha256: 'fixed', bytes: 18 }]).bundle;
  const manager = createEngineeringManager({
    store, targets: [target], artifactRoot: join(directory, 'artifacts'),
    codetree: { discover: async () => ({ status: 'ok', version: 'fixture', features: [] }) },
    ...options.managerOptions,
  });
  const state = { directory, rootPath, target, dbPath, store, manager, taskId: task.id, bundle, git };
  state.revision = async () => manager.revision(task.id, { version: store.getTask(task.id).version, targetId: target.id, bundleId: bundle.id, implementationRef: '独立实施会话 #1' });
  state.start = async (revisionId, actionId, requestId = `${actionId.replace('.', '-')}-${Date.now()}-${Math.random().toString(36).slice(2)}`) =>
    manager.start(task.id, { version: store.getTask(task.id).version, targetId: target.id, revisionId, actionId, requestId });
  t.after(async () => { await manager.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return state;
}

test('工程默认继承项目目标，禁止目标不创建成果，执行后停用不收为验证通过', async t => {
  let enabled = true;
  let executed = 0;
  const s = await fixture(t, { managerOptions: {
    resolveTarget: async (_taskId, targetId) => {
      if (targetId && targetId !== 'fixture') throw new AppError(409, 'project_target_mismatch', '工程目标不属于项目');
      return 'fixture';
    },
    beforeAction: async () => {
      if (!enabled) throw new AppError(409, 'project_disabled', '项目已停用');
    },
    execute: async input => {
      executed += 1;
      const result = await executeEngineeringCommand(input);
      enabled = false;
      return result;
    },
  } });
  await assert.rejects(s.manager.revision(s.taskId, {
    version: s.store.getTask(s.taskId).version, targetId: 'other',
  }), error => error.code === 'project_target_mismatch');
  assert.equal(s.manager.list(s.taskId).revisions.length, 0);
  const { revision } = await s.manager.revision(s.taskId, {
    version: s.store.getTask(s.taskId).version, bundleId: s.bundle.id, implementationRef: '继承项目目标',
  });
  assert.equal(revision.targetId, 'fixture');
  const started = await s.manager.start(s.taskId, {
    version: s.store.getTask(s.taskId).version, revisionId: revision.id, actionId: 'verify', requestId: 'bound-verify-01',
  });
  const result = await s.manager.wait(started.operation.id);
  assert.equal(executed, 1);
  assert.equal(result.status, 'failed');
  assert.equal(result.result, null);
  assert.match(result.error, /项目已停用/);
  await assert.rejects(s.start(revision.id, 'verify'), error => error.code === 'project_disabled');
  assert.equal(executed, 1);
});

test('预览启动期间项目停用会关闭新预览；已启动的自有预览仍可停止', async t => {
  let enabled = true;
  let disableOnOpen = true;
  let opened = 0;
  let closed = 0;
  const s = await fixture(t, { managerOptions: {
    resolveTarget: async () => {
      if (!enabled) throw new AppError(409, 'project_disabled', '项目已停用');
      return 'fixture';
    },
    beforeAction: async () => {
      if (!enabled) throw new AppError(409, 'project_disabled', '项目已停用');
    },
    previewFactory: async () => {
      opened += 1;
      let running = true;
      if (disableOnOpen) enabled = false;
      return { url: 'http://127.0.0.1:9999', health: () => ({ running }),
        async close() { running = false; closed += 1; } };
    },
  } });
  const { revision } = await s.revision();
  const build = await s.start(revision.id, 'build');
  assert.equal((await s.manager.wait(build.operation.id)).status, 'succeeded');
  const preview = await s.start(revision.id, 'preview');
  const failed = await s.manager.wait(preview.operation.id);
  assert.equal(failed.status, 'failed');
  assert.equal(opened, 1);
  assert.equal(closed, 1);
  assert.equal(s.manager.observationTarget(s.taskId, revision.id, build.operation.id), null);
  enabled = true;
  disableOnOpen = false;
  const next = await s.start(revision.id, 'preview');
  assert.equal((await s.manager.wait(next.operation.id)).status, 'succeeded');
  enabled = false;
  const stopped = await s.manager.start(s.taskId, {
    version: s.store.getTask(s.taskId).version, revisionId: revision.id,
    actionId: 'preview.stop', requestId: 'disabled-preview-stop',
  });
  assert.equal((await s.manager.wait(stopped.operation.id)).status, 'succeeded');
  assert.equal(closed, 2);
});

test('真实 Git 快照包含未提交与删除事实，不跟随符号链接，分支漂移拒绝', async t => {
  const s = await fixture(t);
  const first = await snapshotEngineeringTarget(s.target);
  await writeFile(join(s.rootPath, 'frontend/new.js'), '新文件');
  await rm(join(s.rootPath, 'frontend/main.js'));
  const second = await snapshotEngineeringTarget(s.target);
  assert.notEqual(first.digest, second.digest);
  assert.deepEqual(second.files.find(item => item.path === 'frontend/main.js'), { path: 'frontend/main.js', sha256: null, bytes: 0, deleted: true });
  assert.ok(second.files.find(item => item.path === 'frontend/new.js').sha256);
  await symlink(join(s.directory, 'outside'), join(s.rootPath, 'frontend/link'));
  await writeFile(join(s.directory, 'outside'), '不能读取');
  await assert.rejects(snapshotEngineeringTarget(s.target), error => error.code === 'source_boundary');
  await rm(join(s.rootPath, 'frontend/link'));
  s.git(['checkout', '-qb', 'feature/elsewhere']);
  await assert.rejects(snapshotEngineeringTarget(s.target), error => error.code === 'branch_changed');
});

test('捕获中新增路径或已读文件再次变化，不能保存混合时点快照', async t => {
  for (const mode of ['new-path', 'read-file-changed']) {
    await t.test(mode, async inner => {
      const s = await fixture(inner);
      const bin = join(s.directory, 'git-bin');
      await mkdir(bin);
      const nativeGit = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim();
      const marker = join(s.directory, 'mutation-count');
      const script = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const result = require('node:child_process').spawnSync(${JSON.stringify(nativeGit)}, args);
if (result.error) throw result.error;
process.stdout.write(result.stdout); process.stderr.write(result.stderr);
if (result.status === 0) {
  const marker = ${JSON.stringify(marker)};
  const command = ${JSON.stringify(mode)};
  if (command === 'new-path' && args.includes('ls-files') && !fs.existsSync(marker)) {
    fs.writeFileSync(marker, '1');
    fs.writeFileSync(${JSON.stringify(join(s.rootPath, 'frontend/late.js'))}, 'enumeration finished');
  }
  if (command === 'read-file-changed' && args.includes('rev-parse') && args.includes('--verify')) {
    const count = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) + 1 : 1;
    fs.writeFileSync(marker, String(count));
    if (count === 2) fs.writeFileSync(${JSON.stringify(join(s.rootPath, 'frontend/main.js'))}, 'export const value = 99;');
  }
}
process.exit(result.status);
`;
      await writeFile(join(bin, 'git'), script);
      await chmod(join(bin, 'git'), 0o700);
      const previousPath = process.env.PATH;
      try {
        process.env.PATH = `${bin}:${previousPath}`;
        await assert.rejects(s.revision(), error => error.code === 'source_changed');
      } finally { process.env.PATH = previousPath; }
      assert.equal(s.manager.list(s.taskId).revisions.length, 0);
    });
  }
});

test('成果和工程操作持久保留，重复请求只执行一次，不同输入不能复用 ID', async t => {
  const s = await fixture(t);
  const { revision } = await s.revision();
  const first = await s.start(revision.id, 'verify', 'verify-request-0001');
  const operation = await s.manager.wait(first.operation.id);
  assert.equal(operation.status, 'succeeded'); assert.match(operation.log, /真实回归通过/);
  const currentVersion = s.store.getTask(s.taskId).version;
  const repeated = await s.start(revision.id, 'verify', 'verify-request-0001');
  assert.equal(repeated.operation.id, operation.id); assert.equal(repeated.reused, true);
  assert.equal(s.store.getTask(s.taskId).version, currentVersion);
  await assert.rejects(s.start(revision.id, 'build', 'verify-request-0001'), error => error.code === 'request_id_conflict');
  assert.equal(Object.hasOwn(operation, 'ownerPid'), false); assert.equal(Object.hasOwn(operation, 'requestFingerprint'), false);
  const second = openStore({ dbPath: s.dbPath, projectRoot: s.directory });
  assert.deepEqual(second.engineering.getRevision(s.taskId, revision.id), revision);
  assert.deepEqual(second.engineering.getOperation(s.taskId, operation.id), operation);
  second.close();
});

test('代码漂移或任务范围变化阻止新操作，失败不能成为验证通过', async t => {
  const s = await fixture(t, { verifyScript: "process.stderr.write('token=very-secret-value');process.exitCode=7;" });
  const { revision } = await s.revision();
  const started = await s.start(revision.id, 'verify');
  const failed = await s.manager.wait(started.operation.id);
  assert.equal(failed.status, 'failed'); assert.equal(failed.exitCode, 7);
  assert.doesNotMatch(failed.log, /very-secret-value/); assert.match(failed.log, /已移除/);
  await writeFile(join(s.rootPath, 'frontend/main.js'), 'export const value = 2;\n');
  await assert.rejects(s.start(revision.id, 'verify'), error => error.code === 'source_changed');
  const fresh = await s.revision();
  const task = s.store.getTask(s.taskId);
  s.store.patchTask(s.taskId, { version: task.version, acceptance: '扩大验收范围' });
  assert.equal(s.manager.list(s.taskId).revisions.find(item => item.id === fresh.revision.id).stale, true);
  await assert.rejects(s.start(fresh.revision.id, 'verify'), error => error.code === 'revision_stale');
});

test('构建必须生成产物，预览读取固定副本，源码变化不静默改历史预览且仍可停止', async t => {
  const s = await fixture(t);
  const { revision } = await s.revision();
  const build = await s.start(revision.id, 'build'); const built = await s.manager.wait(build.operation.id);
  assert.equal(built.status, 'succeeded'); assert.ok(built.result.artifactDigest);
  const start = await s.start(revision.id, 'preview'); await s.manager.wait(start.operation.id);
  const preview = s.manager.list(s.taskId).operations.find(item => item.id === start.operation.id);
  assert.equal(preview.result.previewAvailable, true);
  assert.equal(s.manager.observationTarget(s.taskId, revision.id, built.id).url, preview.result.previewUrl);
  assert.equal(s.manager.observationTarget(s.taskId, revision.id, 'wrong-build'), null);
  const response = await fetch(preview.result.previewUrl + 'main.js'); assert.match(await response.text(), /value = 1/);
  await writeFile(join(s.rootPath, 'frontend/dist/main.js'), '被后续构建覆盖');
  assert.match(await (await fetch(preview.result.previewUrl + 'main.js')).text(), /value = 1/);
  await writeFile(join(s.rootPath, 'frontend/main.js'), 'export const value = 2;\n');
  const stop = await s.start(revision.id, 'preview.stop'); assert.equal((await s.manager.wait(stop.operation.id)).status, 'succeeded');
  assert.equal(s.manager.list(s.taskId).operations.find(item => item.id === start.operation.id).result.previewAvailable, false);
  await assert.rejects(fetch(preview.result.previewUrl));
});

test('退出 0 但缺少 index.html 的构建不能进入预览', async t => {
  const s = await fixture(t, { buildScript: 'process.exitCode=0;' });
  const { revision } = await s.revision();
  const build = await s.start(revision.id, 'build');
  const failed = await s.manager.wait(build.operation.id);
  assert.equal(failed.status, 'failed'); assert.match(failed.error, /产物/);
  const preview = await s.start(revision.id, 'preview'); assert.equal((await s.manager.wait(preview.operation.id)).status, 'failed');
});

test('构建产物根目录链接不能把仓库外文件登记为可预览产物', async t => {
  const s = await fixture(t, { buildScript: `
    const fs = require('node:fs');
    const path = require('node:path');
    const outside = path.resolve('..', 'outside-artifact');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'index.html'), '<!doctype html><title>仓库外资料</title>');
    fs.symlinkSync(outside, 'frontend/dist', 'dir');
  ` });
  await writeFile(join(s.rootPath, '.gitignore'), 'frontend/dist\nfrontend/node_modules/\n');
  const { revision } = await s.revision();
  const build = await s.start(revision.id, 'build');
  const failed = await s.manager.wait(build.operation.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /产物.*(?:链接|越界)/);
  assert.equal(failed.result, null);
  await assert.rejects(readFile(join(s.directory, 'artifacts', build.operation.id, 'index.html')), { code: 'ENOENT' });
  const preview = await s.start(revision.id, 'preview');
  assert.equal((await s.manager.wait(preview.operation.id)).status, 'failed');
});

test('固定归档被改写后拒绝预览，不能沿用原产物指纹', async t => {
  const s = await fixture(t);
  const { revision } = await s.revision();
  const build = await s.start(revision.id, 'build');
  const built = await s.manager.wait(build.operation.id);
  assert.equal(built.status, 'succeeded');
  await writeFile(join(s.directory, 'artifacts', built.id, 'index.html'), '<!doctype html><title>归档被改写</title>');
  const started = await s.start(revision.id, 'preview');
  const rejected = await s.manager.wait(started.operation.id);
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.error, /固定构建产物已经变化/);
  assert.equal(rejected.result, null);
  assert.equal(s.manager.list(s.taskId).operations.filter(item => item.actionId === 'preview' && item.status === 'succeeded').length, 0);
});

test('反馈关闭必须是有代码变化的新版本和该版本成功验证，旧记录不覆写', async t => {
  const s = await fixture(t);
  const old = await s.revision();
  const feedback = s.store.engineering.addFeedback(s.taskId, { version: s.store.getTask(s.taskId).version, revisionId: old.revision.id, location: '列表页', scenario: '失败后重试', expected: '恢复新结果', actual: '仍显示旧内容' }).feedback;
  const verifyOld = await s.start(old.revision.id, 'verify'); await s.manager.wait(verifyOld.operation.id);
  await assert.rejects(s.manager.resolveFeedback(s.taskId, feedback.id, { version: s.store.getTask(s.taskId).version, resolutionRevisionId: old.revision.id, verificationId: verifyOld.operation.id }), error => error.code === 'resolution_unchanged');
  await delay(3); await writeFile(join(s.rootPath, 'frontend/main.js'), 'export const value = 2;\n');
  const fixed = await s.revision();
  await assert.rejects(s.manager.resolveFeedback(s.taskId, feedback.id, { version: s.store.getTask(s.taskId).version, resolutionRevisionId: fixed.revision.id, verificationId: verifyOld.operation.id }), error => error.code === 'verification_required');
  const verify = await s.start(fixed.revision.id, 'verify'); await s.manager.wait(verify.operation.id);
  const closed = await s.manager.resolveFeedback(s.taskId, feedback.id, { version: s.store.getTask(s.taskId).version, resolutionRevisionId: fixed.revision.id, verificationId: verify.operation.id });
  assert.equal(closed.feedback.status, 'resolved'); assert.equal(closed.feedback.revisionId, old.revision.id);
  assert.equal(closed.feedback.resolutionRevisionId, fixed.revision.id);
  assert.equal(s.store.getTask(s.taskId).evidence.length, 0);
});

test('过期工程定位反馈需记录范围复查及新成果回归，保留原发现范围', async t => {
  const s = await fixture(t);
  const old = await s.revision();
  const version = () => s.store.getTask(s.taskId).version;
  const feedback = s.store.engineering.addFeedback(s.taskId, { version: version(), revisionId: old.revision.id,
    location: '列表页', scenario: '请求失败后重试', expected: '显示新结果', actual: '显示旧结果' }).feedback;
  const oldVerify = await s.start(old.revision.id, 'verify');
  assert.equal((await s.manager.wait(oldVerify.operation.id)).status, 'succeeded');
  s.store.patchTask(s.taskId, { version: version(), goal: '重试时保留筛选条件' });
  const { bundle } = s.store.createBundle(s.taskId, { version: version(), sourceIds: ['brief'] },
    [{ id: 'brief', title: '新范围', content: '保留筛选', sha256: 'fixed' }]);
  await writeFile(join(s.rootPath, 'frontend/main.js'), 'export const value = 2;\n');
  const fixed = await s.manager.revision(s.taskId, { version: version(), targetId: s.target.id, bundleId: bundle.id, implementationRef: '新范围返修' });
  const verify = await s.start(fixed.revision.id, 'verify');
  assert.equal((await s.manager.wait(verify.operation.id)).status, 'succeeded');
  const input = { version: version(), resolutionRevisionId: fixed.revision.id, verificationId: verify.operation.id };
  await assert.rejects(s.manager.resolveFeedback(s.taskId, feedback.id, input), { code: 'feedback_stale' });
  const scopeReview = { actor: 'Builder', reason: '新范围仍覆盖旧场景，已在新成果上复查重试结果。' };
  await assert.rejects(s.manager.resolveFeedback(s.taskId, feedback.id, { ...input, scopeReview, verificationId: oldVerify.operation.id }),
    { code: 'verification_required' });
  const [open] = s.store.engineering.list(s.taskId).feedback;
  assert.equal(open.status, 'open');
  assert.equal(open.scopeReview, undefined);
  const resolved = await s.manager.resolveFeedback(s.taskId, feedback.id, { ...input, scopeReview });
  assert.equal(resolved.feedback.status, 'resolved');
  assert.equal(resolved.feedback.scopeVersion, feedback.scopeVersion);
  assert.equal(resolved.feedback.revisionId, old.revision.id);
  assert.deepEqual(resolved.feedback.scopeReview, { scopeVersion: fixed.revision.scopeVersion, ...scopeReview });
  assert.equal(resolved.feedback.verificationId, verify.operation.id);
});

test('实际子进程取消与超时结束 PID', async t => {
  const s = await fixture(t);
  for (const mode of ['cancel', 'timeout']) {
    await t.test(mode, async () => {
      let pid;
      const controller = new AbortController();
      const promise = executeEngineeringCommand({
        executable: process.execPath, args: ['-e', 'setInterval(()=>{},1000);'],
        onSpawn: child => { pid = child.pid; },
        cwd: s.rootPath, env: { PATH: process.env.PATH }, signal: controller.signal, timeoutMs: mode === 'timeout' ? 200 : 2000,
      });
      if (mode === 'cancel') controller.abort();
      await assert.rejects(promise, { code: mode === 'timeout' ? 'operation_timeout' : 'cancelled' });
      assert.ok(pid > 0);
      assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
    });
  }
});

test('取消时主进程先退出，忽略 SIGTERM 的孙进程仍会被清理', async t => {
  const s = await fixture(t);
  const pidFile = join(s.directory, 'grandchild.pid');
  const leaderFile = join(s.directory, 'leader.pid');
  const controller = new AbortController();
  let grandchildPid; let leaderPid;
  const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
  t.after(() => {
    controller.abort();
    for (const pid of [leaderPid && -leaderPid, grandchildPid]) { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} } }
  });
  const descendant = `process.on('SIGTERM',()=>{});require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`;
  const leader = `require('node:fs').writeFileSync(${JSON.stringify(leaderFile)},String(process.pid));process.on('SIGTERM',()=>process.exit(0));require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});setInterval(()=>{},1000);`;
  const command = executeEngineeringCommand({
    executable: process.execPath, args: ['-e', leader], cwd: s.rootPath,
    env: { PATH: process.env.PATH }, signal: controller.signal, timeoutMs: 5000,
  });
  const checked = assert.rejects(command, error => error.code === 'cancelled');
  for (let count = 0; count < 200; count++) {
    try { leaderPid = Number(await readFile(leaderFile, 'utf8')); grandchildPid = Number(await readFile(pidFile, 'utf8')); break; }
    catch { await delay(5); }
  }
  assert.ok(leaderPid); assert.ok(grandchildPid); assert.equal(alive(grandchildPid), true);
  controller.abort(); await checked;
  for (let count = 0; count < 240 && alive(grandchildPid); count++) await delay(5);
  assert.equal(alive(grandchildPid), false, '取消返回后，孙进程不能继续存活');
  assert.equal(alive(leaderPid), false);
});

test('单活跃操作与中断回收遵循实际 owner，服务重启不自动执行', async t => {
  const s = await fixture(t, { verifyScript: 'setTimeout(()=>{},500);' });
  const { revision } = await s.revision();
  const first = await s.start(revision.id, 'verify');
  await assert.rejects(s.start(revision.id, 'build'), error => error.code === 'operation_active');
  await s.manager.cancel(s.taskId, first.operation.id);
  assert.equal(s.manager.list(s.taskId).operations[0].status, 'cancelled');
  const queued = s.store.engineering.createOperation(s.taskId, { version: s.store.getTask(s.taskId).version, targetId: s.target.id, revisionId: revision.id, actionId: 'verify', requestId: 'recovery-0001' }, { ownerPid: 12345678 });
  assert.deepEqual(s.store.engineering.recoverOperations({ isAlive: () => true }), []);
  assert.equal(s.store.engineering.recoverOperations({ isAlive: () => false })[0].status, 'interrupted');
  assert.equal(s.store.engineering.getOperation(s.taskId, queued.operation.id).result, null);
});

test('HTTP 工程接口拒绝自由命令并按 schema6 导出实际版本和操作', async t => {
  const s = await fixture(t);
  const server = createApp({ store: s.store, distDir: s.directory, engineeringManager: s.manager });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  const request = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
  };
  assert.equal((await request('/api/execution-targets')).data.targets[0].available, true);
  const { revision } = await s.revision();
  const payload = { version: s.store.getTask(s.taskId).version, targetId: s.target.id, revisionId: revision.id, actionId: 'verify', requestId: 'http-engineering-001' };
  assert.equal((await request(`/api/tasks/${s.taskId}/operations`, { ...payload, command: 'arbitrary' })).status, 400);
  const started = await request(`/api/tasks/${s.taskId}/operations`, payload); assert.equal(started.status, 202);
  await s.manager.wait(started.data.operation.id);
  const exported = (await request(`/api/tasks/${s.taskId}/export`)).data;
  assert.equal(exported.schemaVersion, 8); assert.equal(exported.revisions[0].digest, revision.digest); assert.equal(exported.operations[0].status, 'succeeded');
  assert.deepEqual(exported.release, { manifests: [], links: [], preflights: [], observations: [] });
  assert.equal(exported.runs.length, 0); assert.equal(exported.task.evidence.length, 0);
});
