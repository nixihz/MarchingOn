import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { openStore } from '../server/store.mjs';
import { createEngineeringManager } from '../server/engineering-manager.mjs';
import { defaultEngineeringTargets, snapshotEngineeringTarget } from '../server/engineering-targets.mjs';
import { createReleaseManager } from '../server/release-manager.mjs';
import { createConduitClient } from '../server/conduit-client.mjs';
import { createApp } from '../server/app.mjs';
import { AppError } from '../server/errors.mjs';

const actorId = '168045aa-76b8-570d-9f43-eb1cad4fa124';
const workspaceId = 'b9310e27-bec9-52d9-831a-929743d30fb5';
const flowHash = flow => createHash('sha256').update(JSON.stringify(flow)).digest('hex');

function conduitHarness() {
  const deliveries = new Map(); const keys = new Map();
  const state = { createRequests: [], confirmations: 0, loseNext: false, bindingChanged: false, detail: null, workspaceId };
  const conduit = {
    config: async () => ({ baseUrl: 'http://127.0.0.1:18180', actorId, workspaceId: state.workspaceId, mode: 'local-rehearsal' }),
    identity: async () => ({ id: actorId, label: '本地演练操作员', mode: 'local-surrogate' }),
    async create(doc, key) {
      state.createRequests.push(key);
      let id = keys.get(key);
      if (!id) {
        id = `delivery-${keys.size + 1}`; keys.set(key, id);
        const detail = { id, workspace_id: workspaceId, status: 'active', flow: doc.flow,
          secret: 'raw-delivery-secret',
          revision: { id: 'revision-1', no: 1, flow_sha256: flowHash(doc.flow), steps: doc.flow.steps.map(step => ({
            ...step, binding_fingerprint: `binding-${step.key}`, owners: [], attempts: [], confirmations: [],
            effective_state: step.key === 'preflight' ? 'succeeded' : null, can_confirm: step.key === 'activate',
            execution_blockers: [], action_blockers: [], raw: { token: 'secret-step' }, events: [{ id: 'event-1', payload: { token: 'raw-token' } }],
          })) } };
        deliveries.set(id, detail); state.detail = detail;
      }
      if (state.loseNext) { state.loseNext = false; throw new AppError(502, 'conduit_result_unknown', '回执未确认'); }
      return { delivery: { id }, replayed: state.createRequests.length > 1 };
    },
    detail: async id => structuredClone(deliveries.get(id)),
    validate: async (id, flow) => ({ valid: true, candidate_sha256: flowHash(flow), issues: [] }),
    diff: async (id, flow) => ({ candidate_sha256: flowHash(flow), binding_changed: state.bindingChanged ? ['activate'] : [], scope_matches: true, issues: [] }),
    owners: async (id, key, user) => {
      deliveries.get(id).revision.steps.find(step => step.key === key).owners = [{ id: user, name: '本地演练操作员' }];
      return structuredClone(deliveries.get(id));
    },
    generateDocument: async () => ({}),
    documents: async () => ({ documents: [{ id: 'doc-1', markdown: '# 演练上线文档', source_sha: 'fixed', source_plan: { secret: 'must-not-leak' } }] }),
    report: async () => ({ markdown: '# 历史观测报告', observed_at: new Date().toISOString(), raw: { secret: 'must-not-leak' } }),
    async confirm(id, revision) {
      assert.equal(revision, deliveries.get(id).revision.no);
      state.confirmations += 1;
      const step = deliveries.get(id).revision.steps.find(item => item.key === 'activate');
      step.can_confirm = false; step.effective_state = 'succeeded';
      step.attempts.push({ id: 'attempt-1', state: 'succeeded', external_ref: 'local-release:1', payload: { secret: 'must-not-leak' } });
      step.confirmations.push({ id: 'confirmation-1', conclusion: 'confirm', confirmed_by: actorId });
      return { confirmation: { id: 'confirmation-1' } };
    },
  };
  return { conduit, state };
}

async function fixture(t, { verify = true, managerOptions = {} } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-release-'));
  const rootPath = join(directory, 'code'); await mkdir(join(rootPath, 'frontend'), { recursive: true });
  const git = args => execFileSync('git', ['-C', rootPath, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['config', 'user.name', '发布测试']); git(['config', 'user.email', 'release@example.invalid']);
  await writeFile(join(rootPath, '.gitignore'), 'frontend/dist/\n');
  await writeFile(join(rootPath, 'frontend/main.js'), 'export const answer = 1;');
  git(['add', '.']); git(['commit', '-qm', '固定基线']); git(['checkout', '-qb', 'feature/release']);
  const target = { ...defaultEngineeringTargets()[0], rootPath, expectedBranch: 'feature/release', baseHead: git(['rev-parse', 'HEAD']),
    includePaths: ['frontend'], commands: {
      verify: [{ executable: process.execPath, args: ['-e', "const fs=require('fs');if(fs.existsSync('verify-failure')||!fs.readFileSync('frontend/main.js','utf8').includes('answer'))process.exit(1);"], cwd: '.' }],
      build: [{ executable: process.execPath, args: ['-e', "const fs=require('fs');fs.mkdirSync('frontend/dist',{recursive:true});fs.writeFileSync('frontend/dist/index.html','<title>真实固定产物</title>');fs.copyFileSync('frontend/main.js','frontend/dist/main.js');"], cwd: '.' }],
    } };
  const dbPath = join(directory, 'workbench.sqlite'); const artifactRoot = join(directory, 'artifacts');
  const store = openStore({ dbPath, projectRoot: directory });
  const task = store.createTask({ projectId: store.project.id, title: '发布固定版本', goal: '验证固定产物', acceptance: 'HTTP版本一致', owner: '业务负责人' });
  const bundle = store.createBundle(task.id, { version: 1, sourceIds: ['brief'] }, [{ id: 'brief', content: '发布验收', sha256: 'brief' }]).bundle;
  const engineering = createEngineeringManager({ store, targets: [target], artifactRoot });
  const revision = (await engineering.revision(task.id, { version: store.getTask(task.id).version, targetId: target.id, bundleId: bundle.id, implementationRef: '独立版本实施' })).revision;
  const operation = async actionId => {
    const result = await engineering.start(task.id, { version: store.getTask(task.id).version, targetId: target.id,
      revisionId: revision.id, actionId, requestId: `${actionId}-release-request` });
    return engineering.wait(result.operation.id);
  };
  if (verify) await operation('verify');
  const build = await operation('build');
  const { conduit, state } = conduitHarness();
  const manager = createReleaseManager({ store, conduit, targets: [target], artifactRoot,
    availability: async manifestId => ({ manifestId, available: false, mode: 'local-rehearsal', business_release: false }), ...managerOptions });
  const taskId = task.id;
  const version = () => store.getTask(taskId).version;
  const manifest = async (overrides = {}) => (await manager.manifest(taskId, { version: version(), revisionId: revision.id, buildOperationId: build.id,
    title: '前端固定版本演练', changeSummary: '回读实际前端版本', rollbackPlan: '停止本机实例，云端不在范围', ...overrides })).manifest;
  const s = { directory, rootPath, dbPath, artifactRoot, store, engineering, revision, build, target, taskId, version, manifest, manager, conduit, state };
  t.after(async () => { await engineering.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  return s;
}

test('确认异步核对期间项目停用，不登记确认请求也不发送外部确认', async t => {
  let enabled = true;
  const s = await fixture(t, { managerOptions: {
    beforeAction: async () => { if (!enabled) throw new AppError(409, 'project_setup_disabled', '项目已停用'); },
  } });
  const manifest = await s.manifest();
  const { link } = await s.manager.link(s.taskId, { version: s.version(), manifestId: manifest.id, requestId: 'project-confirm-race' });
  const originalDiff = s.conduit.diff;
  s.conduit.diff = async (...args) => { const result = await originalDiff(...args); enabled = false; return result; };
  await assert.rejects(s.manager.confirm(s.taskId, link.id, {
    version: s.version(), expectedRevision: 1, manifestDigest: manifest.digest,
  }), error => error.code === 'project_setup_disabled');
  assert.equal(s.state.confirmations, 0);
  assert.equal(s.store.release.hasConfirmationRequest(s.taskId, link.id), false);
  assert.equal((await s.manager.readback(s.taskId, link.id)).detail.id, link.deliveryId);
});

test('创建或确认已发生后停用，保留外部身份和结果，禁止继续发出副作用', async t => {
  let enabled = true;
  const s = await fixture(t, { managerOptions: {
    beforeAction: async () => { if (!enabled) throw new AppError(409, 'project_setup_disabled', '项目已停用'); },
  } });
  const manifest = await s.manifest();
  const create = s.conduit.create;
  const owners = s.conduit.owners;
  let ownersCalls = 0;
  s.conduit.owners = async (...args) => { ownersCalls += 1; return owners(...args); };
  s.conduit.create = async (...args) => { const result = await create(...args); enabled = false; return result; };
  const { link } = await s.manager.link(s.taskId, { version: s.version(), manifestId: manifest.id, requestId: 'project-create-race' });
  assert.equal(link.deliveryId, 'delivery-1');
  assert.equal(link.status, 'linked');
  assert.match(link.error, /项目已停用/);
  assert.equal(ownersCalls, 0);
  const historical = await s.manager.readback(s.taskId, link.id);
  assert.equal(historical.detail.id, 'delivery-1');
  assert.equal(s.state.createRequests.length, 1);
  enabled = true;
  s.conduit.create = create;
  await s.manager.readback(s.taskId, link.id);
  const confirm = s.conduit.confirm;
  s.conduit.confirm = async (...args) => { const result = await confirm(...args); enabled = false; return result; };
  const confirmed = await s.manager.confirm(s.taskId, link.id, {
    version: s.version(), expectedRevision: 1, manifestDigest: manifest.digest,
  });
  assert.equal(s.state.confirmations, 1);
  assert.equal(confirmed.observation.detail.revision.steps.find(step => step.key === 'activate').effective_state, 'succeeded');
  assert.match(confirmed.observation.error, /确认请求已经发出/);
  assert.equal(s.store.release.hasConfirmationRequest(s.taskId, link.id), true);
  const reread = await s.manager.readback(s.taskId, link.id);
  assert.equal(reread.detail.id, 'delivery-1');
  assert.equal(s.state.confirmations, 1);
});

test('提供方直接核实清单也检查项目配置，文件读取期间停用不能放行', async t => {
  let enabled = true;
  let disableDuringSnapshot = false;
  const s = await fixture(t, { managerOptions: {
    beforeAction: async () => { if (!enabled) throw new AppError(409, 'project_setup_disabled', '项目已停用'); },
    snapshotTarget: async target => {
      const result = await snapshotEngineeringTarget(target);
      if (disableDuringSnapshot) enabled = false;
      return result;
    },
  } });
  const manifest = await s.manifest();
  assert.equal((await s.manager.resolveManifest(manifest.id, manifest.digest)).eligible, true);
  disableDuringSnapshot = true;
  await assert.rejects(s.manager.resolveManifest(manifest.id, manifest.digest), error => error.code === 'project_setup_disabled');
  assert.equal(s.manager.list(s.taskId).manifests.length, 1);
});

test('发布清单绑定真实构建且不可覆写，持久化保留任务与工程记录', async t => {
  const s = await fixture(t); const first = await s.manifest();
  const second = await s.manifest({ title: '另一次明确清单' });
  assert.notEqual(first.id, second.id); assert.notEqual(first.digest, second.digest);
  assert.equal(s.store.release.getManifest(s.taskId, first.id).title, '前端固定版本演练');
  await assert.rejects(s.manifest({ digest: 'forged', artifactRoot: '/etc' }), error => error.code === 'invalid_input');
  const reopened = openStore({ dbPath: s.dbPath, projectRoot: s.directory });
  assert.equal(reopened.release.list(s.taskId).manifests.length, 2);
  assert.equal(reopened.engineering.getOperation(s.taskId, s.build.id).result.artifactDigest, first.artifactDigest);
  assert.equal(reopened.getBundle(s.taskId, s.revision.bundleId).stale, false);
  reopened.close();
});

test('预检读取真实源码、产物和任务范围，旧清单不能因已有成功而放行', async t => {
  const s = await fixture(t); const manifest = await s.manifest();
  const check = async () => (await s.manager.preflight(s.taskId, { version: s.version(), manifestId: manifest.id })).preflight;
  assert.equal((await check()).eligible, true);
  const source = join(s.rootPath, 'frontend/main.js'); const original = await readFile(source);
  await writeFile(source, 'export const answer = 2;');
  let result = await check();
  assert.equal(result.eligible, false); assert.equal(result.checks.find(item => item.key === 'source.snapshot').state, 'fail');
  await writeFile(source, original);
  await writeFile(join(s.artifactRoot, s.build.id, 'index.html'), '<title>被替换的制品</title>');
  result = await check();
  assert.equal(result.checks.find(item => item.key === 'artifact.digest').state, 'fail');
  s.store.patchTask(s.taskId, { version: s.version(), acceptance: '加入新的业务验收范围' });
  result = await check();
  assert.equal(result.checks.find(item => item.key === 'task.scope').state, 'fail');
  assert.equal(s.store.release.getManifest(s.taskId, manifest.id).stale, true);
});

test('缺少该版本独立回归或存在反馈时，本机预检明确阻断', async t => {
  const s = await fixture(t, { verify: false }); const manifest = await s.manifest();
  s.store.engineering.addFeedback(s.taskId, { version: s.version(), revisionId: s.revision.id,
    location: '列表', scenario: '请求失败', expected: '清空', actual: '显示旧数据' });
  const result = await s.manager.resolveManifest(manifest.id, manifest.digest);
  assert.equal(result.eligible, false);
  assert.equal(result.checks.find(item => item.key === 'engineering.verify').state, 'fail');
  assert.equal(result.checks.find(item => item.key === 'feedback.open').state, 'fail');
});

test('预检跨异步读取时任务归档或新增反馈，结束前重新读取资格并阻断', async t => {
  for (const change of ['archive', 'feedback']) {
    await t.test(change, async inner => {
      const s = await fixture(inner); const manifest = await s.manifest();
      const manager = createReleaseManager({ store: s.store, conduit: s.conduit, targets: [s.target], artifactRoot: s.artifactRoot,
        snapshotTarget: async target => {
          const snapshot = await snapshotEngineeringTarget(target);
          if (change === 'archive') s.store.patchTask(s.taskId, { version: s.version(), status: 'archived' });
          else s.store.engineering.addFeedback(s.taskId, { version: s.version(), revisionId: s.revision.id,
            location: '预检期间新增', scenario: '并发反馈', expected: '阻断激活', actual: '当前还存在问题' });
          return snapshot;
        } });
      const result = await manager.resolveManifest(manifest.id, manifest.digest);
      assert.equal(result.eligible, false);
      assert.equal(result.checks.find(item => item.key === 'task.scope').state, 'fail');
      if (change === 'feedback') assert.equal(result.checks.find(item => item.key === 'feedback.open').state, 'fail');
    });
  }
});

test('创建回执不明后沿同一请求键恢复，重复请求和进程重建不新建交付', async t => {
  const s = await fixture(t); const manifest = await s.manifest(); s.state.loseNext = true;
  const payload = { version: s.version(), manifestId: manifest.id, requestId: 'release-link-request-001' };
  const first = await s.manager.link(s.taskId, payload);
  assert.equal(first.link.status, 'unknown'); assert.equal(first.link.deliveryId, null);
  const secondManager = createReleaseManager({ store: s.store, conduit: s.conduit, targets: [s.target], artifactRoot: s.artifactRoot });
  const observation = await secondManager.readback(s.taskId, first.link.id);
  assert.equal(observation.detail.id, 'delivery-1');
  const replayed = await secondManager.link(s.taskId, payload);
  assert.equal(replayed.link.id, first.link.id); assert.equal(replayed.link.deliveryId, 'delivery-1');
  assert.deepEqual(s.state.createRequests, ['marchingon-release-link-request-001', 'marchingon-release-link-request-001']);
  const nextManifest = await s.manifest();
  await assert.rejects(secondManager.link(s.taskId, { version: s.version(), manifestId: nextManifest.id, requestId: payload.requestId }), error => error.code === 'request_id_conflict');
});

test('确认重新核实当前来源、Conduit修订、绑定和负责人，未通过不发送确认', async t => {
  const s = await fixture(t); const manifest = await s.manifest();
  const { link } = await s.manager.link(s.taskId, { version: s.version(), manifestId: manifest.id, requestId: 'release-confirm-request' });
  const confirm = () => s.manager.confirm(s.taskId, link.id, { version: s.version(), expectedRevision: 1, manifestDigest: manifest.digest });
  s.state.detail.revision.no = 2;
  await assert.rejects(confirm(), error => error.code === 'conduit_revision_changed');
  s.state.detail.revision.no = 1; s.state.bindingChanged = true;
  await assert.rejects(confirm(), error => error.code === 'conduit_binding_changed');
  s.state.bindingChanged = false;
  const preflight = s.state.detail.revision.steps.find(item => item.key === 'preflight'); preflight.effective_state = 'running';
  await assert.rejects(confirm(), error => error.code === 'conduit_confirmation_blocked');
  preflight.effective_state = 'succeeded';
  const activate = s.state.detail.revision.steps.find(item => item.key === 'activate'); activate.owners = [];
  await assert.rejects(confirm(), error => error.code === 'conduit_confirmation_blocked');
  activate.owners = [{ id: actorId }];
  await writeFile(join(s.rootPath, 'frontend/main.js'), 'export const answer = 3;');
  await assert.rejects(confirm(), error => error.code === 'release_preflight_blocked');
  assert.equal(s.state.confirmations, 0);
});

test('工作区配置切换保留原关联，拒绝跨工作区恢复和陌生交付投影', async t => {
  const s = await fixture(t); const manifest = await s.manifest();
  const { link } = await s.manager.link(s.taskId, { version: s.version(), manifestId: manifest.id, requestId: 'release-workspace-request' });
  s.state.workspaceId = 'c1644ba1-fac2-5882-9274-487e796f1276';
  let observation = await s.manager.readback(s.taskId, link.id);
  assert.equal(observation.detail, null); assert.match(observation.error, /工作区/);
  await assert.rejects(s.manager.confirm(s.taskId, link.id, { version: s.version(), expectedRevision: 1, manifestDigest: manifest.digest }), error => error.code === 'conduit_workspace_changed');
  assert.equal(s.state.createRequests.length, 1); assert.equal(s.state.confirmations, 0);
  s.state.workspaceId = workspaceId; s.state.detail.id = 'foreign-delivery';
  observation = await s.manager.readback(s.taskId, link.id);
  assert.equal(observation.detail, null); assert.deepEqual(observation.documents, []); assert.equal(observation.report, null);
});

test('固定版本确认只代理activate，回读剥离任意payload并区分当前实例可用性', async t => {
  const s = await fixture(t); const manifest = await s.manifest();
  const { link } = await s.manager.link(s.taskId, { version: s.version(), manifestId: manifest.id, requestId: 'release-success-request' });
  const result = await s.manager.confirm(s.taskId, link.id, { version: s.version(), expectedRevision: 1, manifestDigest: manifest.digest });
  assert.equal(s.state.confirmations, 1);
  assert.equal(result.observation.detail.revision.steps.find(step => step.key === 'activate').attempts[0].state, 'succeeded');
  assert.equal(result.observation.currentAvailability.available, false);
  assert.doesNotMatch(JSON.stringify(result.observation), /must-not-leak|raw-token|raw-delivery-secret|secret-step|source_plan/);
  await assert.rejects(s.manager.confirm(s.taskId, link.id, { version: s.version(), expectedRevision: 1, manifestDigest: manifest.digest }), error => error.code === 'release_confirmation_already_requested');
  assert.equal(s.state.confirmations, 1);
});

test('确认回执不明保留观测且只允许回读，重读不会发送第二次确认', async t => {
  const s = await fixture(t); const manifest = await s.manifest();
  const { link } = await s.manager.link(s.taskId, { version: s.version(), manifestId: manifest.id, requestId: 'release-uncertain-confirm' });
  const original = s.conduit.confirm;
  s.conduit.confirm = async (...args) => { await original(...args); throw new AppError(502, 'conduit_result_unknown', '连接丢失'); };
  await assert.rejects(s.manager.confirm(s.taskId, link.id, { version: s.version(), expectedRevision: 1, manifestDigest: manifest.digest }), error => error.code === 'conduit_result_unknown');
  const result = await s.manager.readback(s.taskId, link.id);
  assert.equal(result.detail.revision.steps.find(item => item.key === 'activate').effective_state, 'succeeded');
  assert.equal(s.state.confirmations, 1);
  assert.ok(s.store.release.list(s.taskId).observations.some(item => item.error?.includes('不自动重发')));
});

test('确认请求已持久登记但回执全失时，重建管理器也不能重发', async t => {
  const s = await fixture(t); const manifest = await s.manifest();
  const { link } = await s.manager.link(s.taskId, { version: s.version(), manifestId: manifest.id, requestId: 'release-no-receipt-request' });
  let calls = 0;
  s.conduit.confirm = async () => { calls += 1; throw new AppError(502, 'conduit_result_unknown', '请求是否到达未知'); };
  await assert.rejects(s.manager.confirm(s.taskId, link.id, { version: s.version(), expectedRevision: 1, manifestDigest: manifest.digest }), error => error.code === 'conduit_result_unknown');
  const restarted = createReleaseManager({ store: s.store, conduit: s.conduit, targets: [s.target], artifactRoot: s.artifactRoot });
  await restarted.readback(s.taskId, link.id);
  await assert.rejects(restarted.confirm(s.taskId, link.id, { version: s.version(), expectedRevision: 1, manifestDigest: manifest.digest }), error => error.code === 'release_confirmation_already_requested');
  assert.equal(calls, 1);
});

test('本机API保持写入边界并导出schema6历史，禁止传入身份和自由目标', async t => {
  const s = await fixture(t); const manifest = await s.manifest();
  const server = createApp({ store: s.store, distDir: s.directory, releaseManager: s.manager });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const write = (path, payload, headers = {}) => fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-marchingon-client': 'workbench', ...headers }, body: JSON.stringify(payload) });
  const blocked = await write(`/api/tasks/${s.taskId}/release-links`,
    { version: s.version(), manifestId: manifest.id, requestId: 'unsafe-request', actorId: 'forged', targetId: 'production' });
  assert.equal(blocked.status, 400);
  const crossSite = await write(`/api/tasks/${s.taskId}/release-preflights`, { version: s.version(), manifestId: manifest.id }, { origin: 'https://outside.invalid' });
  assert.equal(crossSite.status, 403);
  const exported = await fetch(`${base}/api/tasks/${s.taskId}/export`).then(response => response.json());
  assert.equal(exported.schemaVersion, 8); assert.equal(exported.release.manifests[0].id, manifest.id);
  assert.equal(exported.revisions[0].id, s.revision.id); assert.equal(exported.operations.find(item => item.actionId === 'build').status, 'succeeded');
  const capabilities = await fetch(`${base}/api/release-capabilities`).then(response => response.json());
  assert.equal(capabilities.identity.mode, 'local-surrogate');
  assert.ok(capabilities.realReleaseBlockers.some(item => item.includes('noParallel=false')));
});

test('Conduit客户端固定本机配置与服务身份，不转发敏感错误正文或跟随重定向', async t => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ url: request.url, user: request.headers['x-conduit-user'], service: request.headers['x-marchingon-service'] });
    response.setHeader('content-type', 'application/json');
    if (request.url === '/api/me') return response.end(JSON.stringify({ user: { id: actorId, provider: 'local' }, workspaces: [{ id: workspaceId, status: 'active' }] }));
    if (request.url.includes('bad')) { response.writeHead(403); return response.end(JSON.stringify({ error: 'forbidden', message: 'password=must-not-leak' })); }
    response.writeHead(302, { location: 'http://outside.invalid' }); response.end('{}');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const config = { mode: 'local-rehearsal', baseUrl: `http://127.0.0.1:${server.address().port}`, actorId, workspaceId };
  const client = createConduitClient({ config });
  assert.equal((await client.identity()).id, actorId);
  assert.deepEqual(requests[0], { url: '/api/me', user: actorId, service: 'conduit-local-bridge/v1' });
  await assert.rejects(client.detail('bad'), error => error.code === 'conduit_forbidden' && !error.message.includes('must-not-leak'));
  await assert.rejects(client.detail('redirect'), error => error.code === 'conduit_result_unknown');
  await assert.rejects(createConduitClient({ config: { ...config, baseUrl: 'https://external.invalid' } }).config(), error => error.code === 'conduit_config_invalid');
});

test('Conduit 响应按实际字节限制，流式超限立即取消剩余读取', async () => {
  const config = { mode: 'local-rehearsal', baseUrl: 'http://127.0.0.1:18180', actorId, workspaceId };
  const multibyte = createConduitClient({ config,
    fetchImpl: async () => new Response(JSON.stringify({ markdown: '汉'.repeat(700000) })) });
  await assert.rejects(multibyte.report('delivery'), error => error.code === 'conduit_result_unknown');
  let pulls = 0;
  let cancelled = false;
  const client = createConduitClient({ config, fetchImpl: async () => new Response(new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (pulls <= 64) controller.enqueue(new Uint8Array(65536).fill(32));
      else { controller.enqueue(Buffer.from('{}')); controller.close(); }
    },
    cancel() { cancelled = true; },
  })) });
  await assert.rejects(client.detail('delivery'), error => error.code === 'conduit_result_unknown');
  assert.equal(cancelled, true);
  assert.ok(pulls < 64, '超限后必须停止读取后续响应块');
});
