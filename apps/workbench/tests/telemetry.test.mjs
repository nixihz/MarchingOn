import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTelemetryAdapter } from '../server/telemetry-adapter.mjs';
import { createPreview } from '../server/preview.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const content = '<!doctype html><body>固定前端版本</body>';
const artifactDigest = digest(JSON.stringify([['index.html', digest(content)]]));
const revision = { id: 'revision-1', taskId: 'task-1', targetId: 'demo-demand', digest: digest('source'), stale: false };
const build = { id: 'build-1', taskId: 'task-1', targetId: 'demo-demand', revisionId: revision.id,
  actionId: 'build', status: 'succeeded', result: { artifactDigest } };
const manifest = { id: 'manifest-1', digest: digest('manifest'), taskId: 'task-1', targetId: 'local-demo',
  revisionId: revision.id, buildOperationId: build.id, sourceDigest: revision.digest, artifactDigest, stale: false };
function records() {
  return {
    getTask: id => { assert.equal(id, 'task-1'); return { id }; },
    engineering: {
      getRevision: (taskId, id) => { assert.equal(taskId, 'task-1'); assert.equal(id, revision.id); return structuredClone(revision); },
      getOperation: (taskId, id) => { assert.equal(taskId, 'task-1'); assert.equal(id, build.id); return structuredClone(build); },
    },
    release: { getManifestById: id => { assert.equal(id, manifest.id); return structuredClone(manifest); } },
  };
}
async function server(t, handler) {
  const native = createServer(handler);
  await new Promise(done => native.listen(0, '127.0.0.1', done));
  t.after(async () => { native.closeAllConnections?.(); await new Promise(done => native.close(done)); });
  return { url: `http://127.0.0.1:${native.address().port}`, native };
}
async function preview(t, mode = 'rehearsal') {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-telemetry-'));
  await writeFile(join(directory, 'index.html'), content);
  const instance = await createPreview({ directory, artifactDigest, revisionId: revision.id, fixture: 'demo-demand-list', displayMode: mode });
  t.after(async () => { await instance.close(); await rm(directory, { recursive: true, force: true }); });
  return instance;
}
const reply = (response, value, status = 200, headers = {}) => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers }); response.end(JSON.stringify(value));
};
function releaseTarget(url) {
  return { url, manifestId: manifest.id, revisionId: revision.id, artifactDigest, mode: 'local-rehearsal' };
}

test('固定工作台与 Conduit 健康使用各自路径，未知源及任意地址字段不发请求', async t => {
  const paths = [];
  const endpoint = await server(t, (request, response) => {
    paths.push(request.url);
    if (request.url === '/healthz') reply(response, { status: 'ok', secret: 'not-public' });
    else reply(response, { status: 'ok', mode: 'local', version: '0.5.0', secret: 'not-public' });
  });
  const adapter = createTelemetryAdapter({ workbenchBaseUrl: endpoint.url, conduit: { config: async () => ({ baseUrl: endpoint.url }) } });
  assert.equal((await adapter.collect('workbench-health')).state, 'ok');
  const conduit = await adapter.collect('conduit-health');
  assert.equal(conduit.state, 'ok');
  assert.deepEqual(paths, ['/api/health', '/healthz']);
  assert.doesNotMatch(JSON.stringify(conduit), /not-public/);
  await assert.rejects(adapter.collect('unknown-source'), error => error.code === 'observation_source_not_found');
  await assert.rejects(adapter.collect('conduit-health', { url: 'http://127.0.0.1:1/' }), error => error.code === 'observation_params_invalid');
  await assert.rejects(adapter.collect('local-release-health', { manifestId: '../manifest' }), error => error.code === 'observation_params_invalid');
  assert.equal(paths.length, 2);
  assert.throws(() => createTelemetryAdapter({ workbenchBaseUrl: 'https://external.invalid' }), /127.0.0.1/);
  assert.throws(() => createTelemetryAdapter({ workbenchBaseUrl: `${endpoint.url}/api` }), /根地址/);
});

test('HTTP 200 HTML、畸形 JSON 与错误结构不能冒充健康', async t => {
  for (const mode of ['html', 'malformed', 'array', 'wrong-status', 'wrong-mode']) {
    await t.test(mode, async inner => {
      const endpoint = await server(inner, (request, response) => {
        if (mode === 'html') { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<html>fallback</html>'); }
        else if (mode === 'malformed') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('not JSON'); }
        else reply(response, mode === 'array' ? [] : mode === 'wrong-status' ? { status: 'down' } : { status: 'ok', mode: 'production', version: '0.5.0' });
      });
      const observed = await createTelemetryAdapter({ workbenchBaseUrl: endpoint.url }).collect('workbench-health');
      assert.notEqual(observed.state, 'ok');
      if (mode === 'html') assert.equal(observed.facts.reason, 'json_required');
      else if (['malformed', 'array'].includes(mode)) assert.equal(observed.facts.reason, 'json_invalid');
      else assert.equal(observed.facts.reason, 'health_mismatch');
    });
  }
});

test('重定向不跟随，声明及流式正文超限均不采用', async t => {
  let followed = 0;
  const destination = await server(t, (_, response) => { followed++; reply(response, { status: 'ok' }); });
  const redirect = await server(t, (_, response) => { response.writeHead(302, { location: `${destination.url}/healthz` }); response.end(); });
  const redirected = await createTelemetryAdapter({ workbenchBaseUrl: redirect.url }).collect('workbench-health');
  assert.equal(redirected.state, 'unknown'); assert.equal(redirected.facts.reason, 'redirect_rejected'); assert.equal(followed, 0);
  for (const declared of [true, false]) {
    const endpoint = await server(t, (_, response) => {
      response.writeHead(200, { 'content-type': 'application/json', ...(declared ? { 'content-length': '900' } : {}) });
      response.write(`{"status":"ok","padding":"${'x'.repeat(700)}`); response.end('"}');
    });
    const observed = await createTelemetryAdapter({ workbenchBaseUrl: endpoint.url, maxBytes: 300 }).collect('workbench-health');
    assert.equal(observed.state, 'unknown'); assert.equal(observed.facts.reason, 'response_limit');
    assert.doesNotMatch(JSON.stringify(observed), /xxx/);
  }
});

test('响应头前与流式读取中超时均记录 unknown，拒绝来源时不报告业务故障', async t => {
  for (const headersSent of [true, false]) {
    const endpoint = await server(t, (_, response) => {
      if (headersSent) { response.writeHead(200, { 'content-type': 'application/json' }); response.write('{"status":'); }
    });
    const observed = await createTelemetryAdapter({ workbenchBaseUrl: endpoint.url, timeoutMs: 30 }).collect('workbench-health');
    assert.equal(observed.state, 'unknown'); assert.equal(observed.facts.reason, 'read_timeout');
    assert.match(observed.summary, /不能据此断言业务故障/);
  }
  const isolated = createTelemetryAdapter({ fetchImpl: async () => { throw new TypeError('restricted network secret'); } });
  const observed = await isolated.collect('workbench-health');
  assert.equal(observed.state, 'unavailable');
  assert.equal(observed.facts.reason, 'read_unavailable');
  assert.doesNotMatch(JSON.stringify(observed), /secret/);
});

test('真实自有演练健康正文与响应头匹配后给出版本身份，历史 URL 无实例时不读取', async t => {
  const instance = await preview(t); let current = releaseTarget(instance.url);
  const store = records();
  const adapter = createTelemetryAdapter({
    store, getReleaseProvider: () => ({ observationTarget: id => { assert.equal(id, manifest.id); return current; } }),
  });
  const observed = await adapter.collect('local-release-health', { manifestId: manifest.id });
  assert.equal(observed.state, 'ok');
  assert.equal(observed.facts.versionMatches, true);
  assert.equal(observed.versionHint.artifactDigest, artifactDigest);
  assert.equal(observed.versionHint.sourceDigest, revision.digest);
  assert.match(observed.limitations.join(' '), /fixture/);
  assert.match(observed.limitations.join(' '), /不能代替 390px/);
  assert.equal(JSON.stringify(observed).includes('http://'), false);
  current = null;
  let fetched = false;
  const missing = await createTelemetryAdapter({
    store, releaseProvider: { observationTarget: () => null },
    fetchImpl: async () => { fetched = true; throw new Error('历史地址不能被访问'); },
  }).collect('local-release-health', { manifestId: manifest.id });
  assert.equal(missing.state, 'unavailable');
  assert.equal(missing.versionHint.manifestId, manifest.id);
  assert.equal(fetched, false);
});

test('清单归属、正文、版本头、演练模式或自有映射变化均不能通过版本核验', async t => {
  for (const mode of ['body-revision', 'header-digest', 'rehearsal-mode', 'map-changed']) {
    await t.test(mode, async inner => {
      let current;
      const endpoint = await server(inner, (_, response) => {
        const body = { status: 'ok', revisionId: revision.id, artifactDigest, mode: 'local-rehearsal', fixture: 'demo-demand-list' };
        if (mode === 'body-revision') body.revisionId = 'wrong-revision';
        if (mode === 'rehearsal-mode') delete body.mode;
        reply(response, body, 200, { 'x-marchingon-revision': revision.id, 'x-marchingon-artifact-digest': mode === 'header-digest' ? digest('wrong') : artifactDigest });
        if (mode === 'map-changed') current = null;
      });
      current = releaseTarget(endpoint.url);
      const adapter = createTelemetryAdapter({ store: records(), releaseProvider: { observationTarget: () => current } });
      const observed = await adapter.collect('local-release-health', { manifestId: manifest.id });
      assert.equal(observed.state, 'mismatch');
      assert.equal(observed.facts.versionMatches, false);
      assert.equal(observed.facts.reason, 'http_version_mismatch');
    });
  }
  const store = records();
  store.release.getManifestById = () => ({ ...manifest, sourceDigest: digest('unrelated-source') });
  let fetched = false;
  const adapter = createTelemetryAdapter({ store, fetchImpl: async () => { fetched = true; } });
  await assert.rejects(adapter.collect('local-release-health', { manifestId: manifest.id }), error => error.code === 'observation_manifest_mismatch');
  assert.equal(fetched, false);
});

test('固定工程预览效果回读只接受当前自有成果与真实成功构建', async t => {
  const instance = await preview(t, 'preview');
  const target = { url: instance.url, taskId: 'task-1', revisionId: revision.id, buildOperationId: build.id, artifactDigest, mode: 'local-preview' };
  const params = { taskId: 'task-1', revisionId: revision.id, buildOperationId: build.id };
  const adapter = createTelemetryAdapter({
    store: records(), engineeringManager: { observationTarget: (...args) => { assert.deepEqual(args, Object.values(params)); return target; } },
  });
  assert.equal((await adapter.collect('engineering-preview-health', params)).state, 'ok');
  const store = records(); store.engineering.getOperation = () => ({ ...build, status: 'failed' });
  const wrongBuild = createTelemetryAdapter({ store, engineeringManager: { observationTarget: () => target } });
  await assert.rejects(wrongBuild.collect('engineering-preview-health', params), error => error.code === 'observation_version_mismatch');
});
