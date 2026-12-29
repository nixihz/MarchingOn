import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { createReleaseProvider } from '../server/release-provider.mjs';
import { createPreview } from '../server/preview.mjs';

const secret = 'release-provider-test-secret-at-least-32-bytes';
const workspace = 'workspace-local-test';
const sha = value => createHash('sha256').update(value).digest('hex');
const content = '<!doctype html><html><title>fixed artifact</title><body>固定业务构建</body></html>';
const artifactDigest = sha(JSON.stringify([['index.html', sha(content)]]));
const manifest = {
  id: 'manifest-fixed', digest: sha('manifest-fixed'), taskId: 'task-1', scopeVersion: 2,
  revisionId: 'revision-fixed', buildOperationId: 'build-fixed', artifactDigest, targetId: 'local-demo',
};

const headers = (raw = '', timestamp = String(Math.floor(Date.now() / 1000))) => ({
  'content-type': 'application/json', 'x-conduit-timestamp': timestamp,
  'x-conduit-signature': createHmac('sha256', secret).update(raw).update(timestamp).digest('hex'),
});
const input = (capability, key = capability) => ({
  workspace_id: workspace, capability, target: 'local-release://demo-demand', delivery_id: 'delivery-1',
  step_key: capability.split('.').at(-1), attempt_no: 1, idempotency_key: key,
  params: { manifest_id: manifest.id, manifest_digest: manifest.digest }, callback_url: 'http://127.0.0.1:1/ignored',
});

async function invoke(url, value) {
  const raw = JSON.stringify(value);
  const response = await fetch(`${url}/invoke`, { method: 'POST', headers: headers(raw), body: raw });
  return { status: response.status, value: await response.json() };
}
async function status(url, capability, reference) {
  const response = await fetch(`${url}/status?${new URLSearchParams({ capability, external_ref: reference })}`, { headers: headers() });
  return { status: response.status, value: await response.json() };
}
async function settled(url, capability, reference, predicate = value => value.native_status !== 'persisted_before_execution') {
  for (let index = 0; index < 150; index++) {
    const observed = await status(url, capability, reference);
    if (observed.status !== 200 || predicate(observed.value)) return observed;
    await new Promise(done => setTimeout(done, 10));
  }
  throw new Error('提供方没有在测试期限内返回结果。');
}
async function setup(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'marchingon-release-'));
  const directory = join(root, 'build'); const journalPath = join(root, 'journal.sqlite');
  await mkdir(directory);
  await writeFile(join(directory, 'index.html'), content);
  t.after(() => rm(root, { recursive: true, force: true }));
  let resolves = 0;
  const provider = createReleaseProvider({
    secret, expectedWorkspaceId: workspace, journalPath,
    resolveManifest: async (id, digest) => {
      resolves++;
      assert.equal(id, manifest.id); assert.equal(digest, manifest.digest);
      return {
        manifest, directory, eligible: true, checks: [{ key: 'artifact', label: '固定产物', state: 'pass', detail: '已核对真实快照。' }],
        limitations: ['业务负责人、真实后端及云发布权限尚未接通。'],
      };
    },
    ...options,
  });
  await provider.listen(0);
  t.after(() => provider.close());
  return { directory, journalPath, provider, url: provider.url, resolves: () => resolves };
}

test('Conduit HMAC、工作区与固定参数边界阻止未授权动作', async t => {
  const { url, resolves } = await setup(t);
  const valid = input('release.activate');
  const raw = JSON.stringify(valid);
  const missing = await fetch(`${url}/invoke`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw });
  assert.equal(missing.status, 401);
  const expired = await fetch(`${url}/invoke`, { method: 'POST', headers: headers(raw, '1'), body: raw });
  assert.equal(expired.status, 401);
  const tampered = await fetch(`${url}/invoke`, { method: 'POST', headers: headers(raw), body: raw.replace('manifest-fixed', 'manifest-other') });
  assert.equal(tampered.status, 401);
  assert.equal((await invoke(url, { ...valid, workspace_id: 'another-workspace' })).status, 403);
  assert.equal((await invoke(url, { ...valid, params: { ...valid.params, directory: '/tmp' } })).status, 400);
  assert.equal((await invoke(url, { ...valid, params: { ...valid.params, manifest_id: '../artifact' } })).status, 400);
  assert.equal((await invoke(url, { ...valid, target: 'https://external.invalid' })).status, 422);
  assert.equal((await invoke(url, { ...valid, capability: 'shipyard.start' })).status, 422);
  const origin = await fetch(`${url}/invoke`, { method: 'POST', headers: { ...headers(raw), origin: 'http://external.invalid' }, body: raw });
  assert.equal(origin.status, 403);
  assert.equal(resolves(), 0);
});

test('相同键仅执行一次，异内容冲突，状态回读不触发清单核查', async t => {
  const { url, resolves } = await setup(t);
  const request = input('release.preflight');
  const accepted = await invoke(url, request);
  assert.equal(accepted.status, 202);
  const result = await settled(url, request.capability, accepted.value.external_ref);
  assert.equal(result.value.status, 'succeeded');
  assert.equal(result.value.payload.eligible, true);
  assert.equal(result.value.payload.business_release, false);
  assert.match(result.value.payload.limitations[0], /尚未接通/);
  const duplicate = await invoke(url, request);
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.value.external_ref, accepted.value.external_ref);
  assert.equal(duplicate.value.replayed, true);
  assert.equal((await invoke(url, { ...request, attempt_no: 2 })).status, 409);
  for (let index = 0; index < 3; index++) await status(url, request.capability, accepted.value.external_ref);
  assert.equal(resolves(), 1);
  assert.equal((await status(url, 'release.activate', accepted.value.external_ref)).status, 404);
  const extra = await fetch(`${url}/status?capability=release.preflight&external_ref=${accepted.value.external_ref}&extra=1`, { headers: headers() });
  assert.equal(extra.status, 400);
});

test('持久执行日志不能被另一个 Conduit 工作区复用', async t => {
  const { provider, url, journalPath } = await setup(t);
  const accepted = await invoke(url, input('release.preflight'));
  assert.equal((await settled(url, 'release.preflight', accepted.value.external_ref)).value.status, 'succeeded');
  await provider.close();
  assert.throws(() => createReleaseProvider({
    secret, expectedWorkspaceId: 'another-workspace', journalPath, resolveManifest: async () => { throw new Error('不应读取'); },
  }), /不能跨工作区复用/);
});

test('未通过当前预检时拒绝激活，保留失败检查及业务限制', async t => {
  let starts = 0;
  const { url } = await setup(t, {
    resolveManifest: async () => ({
      manifest, directory: '/not-used', eligible: false,
      checks: [{ key: 'feedback', label: '未关闭反馈', state: 'fail', detail: '仍有独立验证反馈。' }],
      limitations: ['未获得真实业务验收。'],
    }),
    previewFactory: async () => { starts++; throw new Error('不应执行'); },
  });
  const accepted = await invoke(url, input('release.activate'));
  const result = await settled(url, 'release.activate', accepted.value.external_ref);
  assert.equal(result.value.status, 'failed');
  assert.equal(result.value.native_status, 'local_preflight_blocked');
  assert.equal(result.value.payload.checks[0].state, 'fail');
  assert.equal(starts, 0);
});

test('真实固定构建完成激活与 HTTP 版本回读，重启只报告历史不自动激活', async t => {
  const { url, directory, journalPath, provider } = await setup(t);
  const activate = input('release.activate');
  const accepted = await invoke(url, activate);
  const active = (await settled(url, activate.capability, accepted.value.external_ref)).value;
  assert.equal(active.status, 'succeeded');
  assert.equal(active.payload.mode, 'local-rehearsal');
  const page = await fetch(active.payload.url);
  assert.match(await page.text(), /本地发布演练（非 Shipyard 发布）/);
  assert.equal(page.headers.get('x-marchingon-revision'), manifest.revisionId);
  const health = await (await fetch(`${active.payload.url}__marchingon/health`)).json();
  assert.equal(health.mode, 'local-rehearsal');
  const verified = await invoke(url, input('release.verify'));
  const result = (await settled(url, 'release.verify', verified.value.external_ref)).value;
  assert.equal(result.status, 'succeeded');
  assert.equal(result.native_status, 'local_http_version_verified');
  assert.equal(result.payload.observedArtifactDigest, artifactDigest);
  assert.equal((await provider.availability(manifest.id)).available, true);
  assert.equal(provider.observationTarget(manifest.id).url, active.payload.url);
  assert.equal(provider.observationTarget('another-manifest'), null);
  await provider.close();
  assert.equal(provider.observationTarget(manifest.id), null);
  await assert.rejects(fetch(active.payload.url));
  let starts = 0; let resolves = 0;
  const restored = createReleaseProvider({
    secret, expectedWorkspaceId: workspace, journalPath,
    resolveManifest: async () => { resolves++; return { manifest, directory, eligible: true }; },
    previewFactory: async () => { starts++; throw new Error('重启不应恢复实例'); },
  });
  await restored.listen(0); t.after(() => restored.close());
  const historical = await status(restored.url, activate.capability, accepted.value.external_ref);
  assert.equal(historical.value.status, 'unknown');
  assert.equal(historical.value.payload.available, false);
  assert.equal((await invoke(restored.url, activate)).value.external_ref, accepted.value.external_ref);
  assert.equal((await restored.availability(manifest.id)).available, false);
  assert.equal(restored.observationTarget(manifest.id), null);
  assert.equal(starts, 0); assert.equal(resolves, 0);
  const afterRestart = await invoke(restored.url, input('release.verify', 'verify-after-restart'));
  assert.equal((await settled(restored.url, 'release.verify', afterRestart.value.external_ref)).value.native_status, 'local_instance_unavailable');
  assert.equal(starts, 0);
});

test('目录产物被篡改时不能以原指纹提供服务', async t => {
  const { directory, provider, url } = await setup(t);
  await writeFile(join(directory, 'index.html'), '<p>归档后被篡改</p>');
  const accepted = await invoke(url, input('release.activate'));
  const result = (await settled(url, 'release.activate', accepted.value.external_ref)).value;
  assert.equal(result.status, 'unknown');
  assert.equal(result.payload.url, undefined);
  assert.equal((await provider.availability(manifest.id)).available, false);
});

test('启动期间范围变化关闭新实例，旧演练实例继续服务', async t => {
  let directory; let eligible = true; let created = 0; let started;
  const setupResult = await setup(t, {
    resolveManifest: async () => ({ manifest, directory, eligible, checks: [] }),
    previewFactory: async options => {
      const instance = await createPreview(options);
      created++;
      if (created === 2) { eligible = false; started = instance; }
      return instance;
    },
  });
  directory = setupResult.directory;
  const first = await invoke(setupResult.url, input('release.activate', 'first'));
  const old = (await settled(setupResult.url, 'release.activate', first.value.external_ref)).value;
  assert.equal(old.status, 'succeeded');
  const second = await invoke(setupResult.url, input('release.activate', 'second'));
  const rejected = (await settled(setupResult.url, 'release.activate', second.value.external_ref)).value;
  assert.equal(rejected.status, 'failed');
  assert.equal(rejected.native_status, 'manifest_changed');
  assert.equal(started.health().running, false);
  assert.equal((await fetch(old.payload.url)).status, 200);
  assert.equal((await status(setupResult.url, 'release.activate', first.value.external_ref)).value.status, 'succeeded');
});

test('HTTP 核验等待期间条件变化时，最后复核阻止新实例放行', async t => {
  let directory; let eligible = true; let created;
  const result = await setup(t, {
    resolveManifest: async () => ({ manifest, directory, eligible, checks: [] }),
    previewFactory: async options => {
      const instance = await createPreview(options);
      const proxy = createServer(async (request, response) => {
        const actual = await fetch(new URL(request.url, instance.url));
        const actualBody = await actual.text();
        eligible = false;
        response.writeHead(actual.status, Object.fromEntries(actual.headers)); response.end(actualBody);
      });
      await new Promise(done => proxy.listen(0, '127.0.0.1', done));
      created = {
        url: `http://127.0.0.1:${proxy.address().port}/`,
        health: () => instance.health(),
        close: async () => { proxy.closeAllConnections?.(); await new Promise(done => proxy.close(done)); await instance.close(); },
      };
      return created;
    },
  });
  directory = result.directory;
  const accepted = await invoke(result.url, input('release.activate'));
  const observed = (await settled(result.url, 'release.activate', accepted.value.external_ref)).value;
  assert.equal(observed.status, 'failed');
  assert.equal(observed.native_status, 'manifest_changed');
  assert.equal(created.health().running, false);
  assert.equal((await result.provider.availability(manifest.id)).available, false);
});

test('真实 HTTP 回读版本不匹配时不能被本地进程健康标记掩盖', async t => {
  let instance;
  const { provider, url, directory } = await setup(t, {
    previewFactory: async options => {
      instance = await createPreview(options);
      return instance;
    },
  });
  const activated = await invoke(url, input('release.activate'));
  assert.equal((await settled(url, 'release.activate', activated.value.external_ref)).value.status, 'succeeded');
  const wrong = await createPreview({ directory, artifactDigest, revisionId: 'incorrect-revision', displayMode: 'rehearsal' });
  t.after(() => wrong.close());
  instance.url = wrong.url;
  assert.equal(instance.health().running, true);
  assert.equal((await provider.availability(manifest.id)).available, false);
  const verified = await invoke(url, input('release.verify'));
  const result = (await settled(url, 'release.verify', verified.value.external_ref)).value;
  assert.equal(result.status, 'failed');
  assert.equal(result.native_status, 'local_http_version_mismatch');
  assert.equal(result.payload.observedRevisionId, 'incorrect-revision');
});

test('替换前核验新实例 HTTP，错误版本不影响原实例', async t => {
  let started = 0; let rejectedInstance;
  const { url } = await setup(t, {
    previewFactory: async options => {
      started++;
      const instance = await createPreview({ ...options, ...(started > 1 ? { revisionId: 'wrong-new-revision' } : {}) });
      if (started > 1) rejectedInstance = instance;
      return instance;
    },
  });
  const first = await invoke(url, input('release.activate', 'good-activation'));
  const original = (await settled(url, 'release.activate', first.value.external_ref)).value;
  const next = await invoke(url, input('release.activate', 'bad-replacement'));
  const result = (await settled(url, 'release.activate', next.value.external_ref)).value;
  assert.equal(result.status, 'failed');
  assert.equal(result.native_status, 'activation_http_mismatch');
  assert.equal(rejectedInstance.health().running, false);
  assert.equal((await fetch(original.payload.url)).status, 200);
  assert.equal((await status(url, 'release.activate', first.value.external_ref)).value.status, 'succeeded');
});

test('Shipyard 只读固定历史运行，丢弃 raw、参数和任意云端 URL', async t => {
  const calls = [];
  const { url, resolves } = await setup(t, {
    shipyard: {
      inspectRun: async (...args) => {
        calls.push(args);
        return {
          status: 'ok', observedAt: '2026-11-14T00:00:00.000Z',
          run: {
            id: '42', state: 'succeeded', nativeStatus: 'SUCCESS', commit: null, raw: { token: 'secret' }, params: 'private', url: 'https://secret.invalid',
            sources: [{ branch: 'main', commitCandidates: ['a'.repeat(40)], commitId: 'a'.repeat(40) }],
            stages: [{ name: 'release', nativeStatus: 'SUCCESS', state: 'succeeded', jobs: [{ sign: 'manual_validate', state: 'succeeded', nativeStatus: 'SUCCESS', manualGate: true }] }],
          },
          configuration: { noParallel: false, concurrencyEnabled: false, pipelineYamlSha256: 'b'.repeat(64), raw: 'private' },
          deployments: [{ id: 'deployment-1', state: 'succeeded', artifacts: [{ key: 'web', reference: 'private/image:latest', immutable: false, digest: null }] }],
          limitations: ['历史门槛成功不代表当前批准。'],
        };
      },
    },
  });
  const request = { ...input('shipyard.observe'), target: 'shipyard://demo-demand/prod', params: { execution_number: '42' } };
  const accepted = await invoke(url, request);
  const result = (await settled(url, request.capability, accepted.value.external_ref)).value;
  assert.deepEqual(calls, [['demo-prod', '42']]);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.payload.historical, true);
  assert.equal(result.payload.readOnly, true);
  assert.equal(result.payload.run.commit, null);
  assert.equal(result.payload.run.sources[0].commitId, null);
  assert.deepEqual(result.payload.run.sources[0].commitCandidates, ['a'.repeat(40)]);
  assert.equal(result.payload.run.stages[0].jobs[0].manualGate, true);
  assert.equal(result.payload.configuration.noParallel, false);
  assert.equal(result.payload.deployments[0].artifacts[0].immutable, false);
  assert.doesNotMatch(JSON.stringify(result), /secret|private|params|raw|https:/);
  assert.match(result.payload.summary, /不是本次业务发布/);
  assert.equal(resolves(), 0);
  assert.equal((await invoke(url, { ...request, idempotency_key: 'malicious', params: { execution_number: '42;echo injected' } })).status, 400);
  assert.equal((await invoke(url, { ...request, idempotency_key: 'extra', params: { execution_number: '42', pipelineId: 'another' } })).status, 400);
});

test('无法识别的 Shipyard 原生结果保留 unknown，不升级为成功', async t => {
  const { url } = await setup(t, { shipyard: { inspectRun: async () => ({ status: 'ok', run: { state: 'SUCCESS_UNDOCUMENTED', nativeStatus: 'CUSTOM' } }) } });
  const request = { ...input('shipyard.observe'), target: 'shipyard://demo-demand/test', params: { execution_number: '7' } };
  const accepted = await invoke(url, request);
  const result = (await settled(url, request.capability, accepted.value.external_ref)).value;
  assert.equal(result.status, 'unknown');
  assert.equal(result.native_status, 'CUSTOM');
});

test('进程在副作用开始后中断，持久 unknown 在重启及重复请求后仍不重发', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-release-crash-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journalPath = join(directory, 'journal.sqlite');
  const marker = join(directory, 'started');
  const moduleUrl = new URL('../server/release-provider.mjs', import.meta.url).href;
  const code = `
    import { createReleaseProvider } from ${JSON.stringify(moduleUrl)};
    import { writeFile } from 'node:fs/promises';
    const provider=createReleaseProvider({
      secret:${JSON.stringify(secret)},expectedWorkspaceId:${JSON.stringify(workspace)},journalPath:${JSON.stringify(journalPath)},
      resolveManifest:async()=>({manifest:${JSON.stringify(manifest)},eligible:true,directory:${JSON.stringify(directory)}}),
      previewFactory:async()=>{await writeFile(${JSON.stringify(marker)},'side-effect-started');await new Promise(()=>{});}
    });
    console.log(await provider.listen(0));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, LANG: 'C.UTF-8' },
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const lines = createInterface({ input: child.stdout });
  const [url] = await once(lines, 'line');
  const request = input('release.activate', 'crash-activate');
  const accepted = await invoke(url, request);
  assert.equal(accepted.status, 202);
  let started = false;
  for (let index = 0; index < 100; index++) {
    try { started = (await readFile(marker, 'utf8')) === 'side-effect-started'; } catch {}
    if (started) break;
    await new Promise(done => setTimeout(done, 10));
  }
  assert.equal(started, true);
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; lines.close();
  let starts = 0; let resolves = 0;
  const restored = createReleaseProvider({
    secret, expectedWorkspaceId: workspace, journalPath,
    resolveManifest: async () => { resolves++; return { manifest, directory, eligible: true }; },
    previewFactory: async () => { starts++; throw new Error('不能重发未知执行'); },
  });
  await restored.listen(0); t.after(() => restored.close());
  const observed = await status(restored.url, 'release.activate', accepted.value.external_ref);
  assert.equal(observed.value.status, 'unknown');
  const replay = await invoke(restored.url, request);
  assert.equal(replay.status, 200);
  assert.equal(replay.value.external_ref, accepted.value.external_ref);
  assert.equal(replay.value.replayed, true);
  assert.equal(starts, 0); assert.equal(resolves, 0);
});
