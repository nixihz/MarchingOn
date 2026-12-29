import { createServer } from 'node:http';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { AppError } from './errors.mjs';
import { createPreview } from './preview.mjs';

const LOCAL_TARGET = 'local-release://demo-demand';
const LOCAL_CAPABILITIES = new Set(['release.preflight', 'release.activate', 'release.verify']);
const CLOUD_TARGETS = new Map([
  ['shipyard://demo-demand/test', 'demo-test'],
  ['shipyard://demo-demand/prod', 'demo-prod'],
]);
const REQUEST_FIELDS = new Set([
  'workspace_id', 'capability', 'target', 'delivery_id', 'step_key', 'attempt_no',
  'idempotency_key', 'params', 'callback_url', 'callback_context', 'callback_contract',
]);
const sha = value => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();
const safeText = (value, limit = 2000) => typeof value === 'string' ? value.slice(0, limit) : '';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

function publicError(error) {
  return error instanceof AppError ? error.message : '提供方未能核实本次结果；原执行保留，未自动重发。';
}

function json(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  });
  response.end(JSON.stringify(value));
}

async function body(request) {
  const parts = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 65536) parts.push(chunk);
  }
  if (size > 65536) throw new AppError(413, 'body_too_large', '提供方请求超过 64 KiB。');
  return Buffer.concat(parts);
}

function authenticate(request, raw, secret) {
  const timestamp = request.headers['x-conduit-timestamp'];
  const signature = request.headers['x-conduit-signature'];
  if (typeof timestamp !== 'string' || !/^-?\d{1,15}$/.test(timestamp)
    || Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > 300
    || typeof signature !== 'string' || !/^[a-fA-F0-9]{64}$/.test(signature)) {
    throw new AppError(401, 'signature_invalid', '缺少有效的 Conduit 签名或时间戳。');
  }
  const expected = createHmac('sha256', secret).update(raw).update(timestamp).digest();
  const supplied = Buffer.from(signature, 'hex');
  if (!timingSafeEqual(expected, supplied)) throw new AppError(401, 'signature_invalid', 'Conduit 签名不匹配。');
}

function exactObject(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validateRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !REQUEST_FIELDS.has(key))) throw new AppError(400, 'request_invalid', '提供方请求包含未知字段。');
  for (const key of ['workspace_id', 'delivery_id', 'step_key', 'idempotency_key']) {
    if (typeof value[key] !== 'string' || !value[key].trim() || value[key].length > 200 || value[key].includes('\0'))
      throw new AppError(400, 'request_invalid', `提供方 ${key} 无效。`);
  }
  if (!Number.isSafeInteger(value.attempt_no) || value.attempt_no < 1)
    throw new AppError(400, 'request_invalid', '提供方 attempt_no 无效。');
  if (LOCAL_CAPABILITIES.has(value.capability) && value.target === LOCAL_TARGET) {
    if (!exactObject(value.params, ['manifest_id', 'manifest_digest'])
      || typeof value.params.manifest_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.params.manifest_id)
      || typeof value.params.manifest_digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.params.manifest_digest))
      throw new AppError(400, 'params_invalid', '本地演练只接受固定清单 ID 和指纹。');
  } else if (value.capability === 'shipyard.observe' && CLOUD_TARGETS.has(value.target)) {
    if (!exactObject(value.params, ['execution_number'])
      || typeof value.params.execution_number !== 'string' || !/^[1-9]\d{0,15}$/.test(value.params.execution_number))
      throw new AppError(400, 'params_invalid', 'Shipyard 观测只接受明确的历史运行编号。');
  } else throw new AppError(422, 'capability_unavailable', '能力或目标不在本提供方登记范围内。');
}

function publicChecks(checks) {
  if (!Array.isArray(checks)) return [];
  return checks.slice(0, 40).map(check => ({
    key: safeText(check.key, 100), label: safeText(check.label, 300),
    state: safeText(check.state, 30), detail: safeText(check.detail || check.message, 2000),
    ...(typeof check.passed === 'boolean' ? { passed: check.passed } : {}),
  }));
}

function manifestSummary(manifest) {
  return {
    id: manifest.id, digest: manifest.digest, taskId: manifest.taskId, scopeVersion: manifest.scopeVersion,
    revisionId: manifest.revisionId, buildOperationId: manifest.buildOperationId,
    artifactDigest: manifest.artifactDigest, targetId: manifest.targetId,
  };
}

function runSummary(run) {
  if (!run || typeof run !== 'object') return null;
  const result = {};
  for (const key of ['id', 'executionNumber', 'pipelineId', 'pipelineRunId', 'runId', 'targetId', 'state', 'nativeStatus',
    'appName', 'workflowSn', 'stageSn', 'commit', 'commitId', 'commitSha', 'branch', 'tag',
    'startedAt', 'finishedAt', 'createTime', 'updateTime', 'triggerMode', 'historical', 'readOnly']) {
    const value = run[key];
    if (typeof value === 'string') result[key] = safeText(value, 2000);
    else if (typeof value === 'boolean' || Number.isSafeInteger(value)) result[key] = value;
    else if (value === null) result[key] = null;
  }
  if (Array.isArray(run.stages)) result.stages = run.stages.slice(0, 100).map(stage => {
    const item = {};
    for (const key of ['id', 'key', 'name', 'state', 'nativeStatus', 'status', 'startedAt', 'finishedAt', 'startTime', 'endTime']) {
      if (typeof stage[key] === 'string') item[key] = safeText(stage[key], 1000);
    }
    if (Array.isArray(stage.jobs)) item.jobs = stage.jobs.slice(0, 100).map(job => ({
      sign: safeText(job.sign, 300), name: safeText(job.name, 300), state: safeText(job.state, 30),
      nativeStatus: safeText(job.nativeStatus, 100), manualGate: job.manualGate === true, historical: true, readOnly: true,
    }));
    return item;
  });
  if (Array.isArray(run.sources)) result.sources = run.sources.slice(0, 20).map(source => ({
    branch: safeText(source.branch, 300), commitId: null,
    commitCandidates: Array.isArray(source.commitCandidates)
      ? source.commitCandidates.filter(value => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value)).slice(0, 30) : [],
    historical: true, readOnly: true,
  }));
  return result;
}

async function probe(instance, manifest) {
  const response = await fetch(new URL('/__marchingon/health', instance.url), { redirect: 'error', signal: AbortSignal.timeout(3000) });
  const health = await response.json();
  const matches = response.status === 200 && health.status === 'ok' && health.mode === 'local-rehearsal'
    && health.revisionId === manifest.revisionId && health.artifactDigest === manifest.artifactDigest
    && response.headers.get('x-marchingon-revision') === manifest.revisionId
    && response.headers.get('x-marchingon-artifact-digest') === manifest.artifactDigest;
  return { matches, httpStatus: response.status, health };
}

export function createReleaseProvider({
  secret, shipyard, resolveManifest, journalPath, expectedWorkspaceId, previewFactory = createPreview,
} = {}) {
  if (typeof resolveManifest !== 'function') throw new TypeError('发布提供方必须使用服务端清单核查入口。');
  if (!(typeof secret === 'string' || Buffer.isBuffer(secret)) || Buffer.byteLength(secret) < 32)
    throw new TypeError('发布提供方签名密钥至少 32 字节。');
  if (typeof journalPath !== 'string' || !journalPath) throw new TypeError('发布提供方必须配置持久执行日志。');
  if (typeof expectedWorkspaceId !== 'string' || !expectedWorkspaceId.trim())
    throw new TypeError('发布提供方必须绑定固定 Conduit 工作区。');
  if (journalPath !== ':memory:') mkdirSync(dirname(resolve(journalPath)), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(journalPath);
  if (journalPath !== ':memory:') chmodSync(journalPath, 0o600);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS release_provider_metadata (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS release_provider_invocations (
      external_ref TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
      capability TEXT NOT NULL, target TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL
    );`);
  const journalWorkspace = db.prepare("SELECT value FROM release_provider_metadata WHERE key='workspace_id'").get();
  if ((journalWorkspace && journalWorkspace.value !== expectedWorkspaceId)
    || (!journalWorkspace && db.prepare('SELECT 1 FROM release_provider_invocations LIMIT 1').get())) {
    db.close();
    throw new TypeError('执行日志的工作区不匹配或无法核实；请保留原日志，不能跨工作区复用。');
  }
  if (!journalWorkspace)
    db.prepare("INSERT INTO release_provider_metadata(key,value) VALUES ('workspace_id',?)").run(expectedWorkspaceId);
  const jobs = new Map(); const instances = new Map(); const targetJobs = new Map();
  let closing = false; let address = null; let closePromise = null;
  const get = reference => {
    const row = db.prepare('SELECT data FROM release_provider_invocations WHERE external_ref=?').get(reference);
    return row && JSON.parse(row.data);
  };
  const save = item => db.prepare('UPDATE release_provider_invocations SET status=?,data=? WHERE external_ref=?')
    .run(item.status, JSON.stringify(item), item.externalRef);
  const localPayload = (manifest, more = {}) => ({
    mode: 'local-rehearsal', business_release: false, manifest: manifestSummary(manifest), ...more,
  });

  async function resolved(params) {
    const result = await resolveManifest(params.manifest_id, params.manifest_digest);
    if (!result?.manifest || result.manifest.id !== params.manifest_id || result.manifest.digest !== params.manifest_digest)
      throw new AppError(409, 'manifest_mismatch', '清单身份或指纹与登记内容不一致。');
    return result;
  }

  function preflightPayload(result) {
    return localPayload(result.manifest, {
      eligible: result.eligible === true, checks: publicChecks(result.checks),
      limitations: Array.isArray(result.limitations) ? result.limitations.slice(0, 30).map(item => safeText(item)) : [],
    });
  }

  async function execute(item, input) {
    const evidence = `local-release://${item.externalRef}`;
    if (input.capability === 'shipyard.observe') {
      if (!shipyard?.inspectRun) throw new AppError(503, 'shipyard_unavailable', '真实 Shipyard 只读适配器尚未配置。');
      const observed = await shipyard.inspectRun(CLOUD_TARGETS.get(input.target), input.params.execution_number);
      const run = runSummary(observed?.run);
      const validStates = new Set(['succeeded', 'failed', 'running', 'accepted', 'cancelled', 'unknown']);
      const state = observed?.status === 'ok' && validStates.has(observed.run?.state) ? observed.run.state : 'unknown';
      return {
        status: state, nativeStatus: safeText(observed?.run?.nativeStatus || 'read_unavailable', 300),
        payload: {
          summary: state === 'unknown' ? '无法核实指定 Shipyard 历史运行；未发起发布。' : '只读取得指定 Shipyard 历史运行；它不是本次业务发布。',
          evidence_ref: `shipyard-read://${CLOUD_TARGETS.get(input.target)}/${input.params.execution_number}`,
          historical: true, readOnly: true, observedAt: safeText(observed?.observedAt || now()), run,
          observationDigest: typeof observed?.observationDigest === 'string' && /^[a-f0-9]{64}$/.test(observed.observationDigest)
            ? observed.observationDigest : null,
          limitations: Array.isArray(observed?.limitations) ? observed.limitations.slice(0, 10).map(value => safeText(value)) : [],
          configuration: observed?.configuration ? {
            noParallel: typeof observed.configuration.noParallel === 'boolean' ? observed.configuration.noParallel : null,
            concurrencyEnabled: typeof observed.configuration.concurrencyEnabled === 'boolean' ? observed.configuration.concurrencyEnabled : null,
            pipelineYamlSha256: /^[a-f0-9]{64}$/.test(observed.configuration.pipelineYamlSha256 || '') ? observed.configuration.pipelineYamlSha256 : null,
            historical: true, readOnly: true,
          } : null,
          deployments: Array.isArray(observed?.deployments) ? observed.deployments.slice(0, 20).map(deployment => ({
            id: safeText(deployment.id, 100), version: safeText(deployment.version, 300), environment: safeText(deployment.environment, 100),
            state: safeText(deployment.state, 30), nativeStatus: safeText(deployment.nativeStatus, 100), historical: true, readOnly: true,
            artifacts: Array.isArray(deployment.artifacts) ? deployment.artifacts.slice(0, 20).map(artifact => ({
              key: safeText(artifact.key, 100), digest: /^sha256:[a-f0-9]{64}$/i.test(artifact.digest || '') ? artifact.digest : null,
              immutable: artifact.immutable === true, historical: true, readOnly: true,
            })) : [],
          })) : [],
        },
      };
    }
    const result = await resolved(input.params);
    const base = preflightPayload(result);
    if (input.capability === 'release.preflight') {
      return {
        status: result.eligible === true ? 'succeeded' : 'failed',
        nativeStatus: result.eligible === true ? 'local_preflight_passed' : 'local_preflight_blocked',
        payload: { ...base, summary: result.eligible === true ? '当前固定清单通过本机演练预检；不构成业务发布批准。' : '当前清单未通过本机演练预检。', evidence_ref: evidence },
      };
    }
    if (result.eligible !== true) return {
      status: 'failed', nativeStatus: 'local_preflight_blocked',
      payload: { ...base, summary: '清单已变化或预检条件不满足，未执行后续本机动作。', evidence_ref: evidence },
    };
    if (input.capability === 'release.activate') {
      if (closing) throw new AppError(409, 'provider_closing', '本机演练提供方正在停止，未启动实例。');
      const instance = await previewFactory({
        directory: result.directory, revisionId: result.manifest.revisionId, artifactDigest: result.manifest.artifactDigest,
        fixture: 'demo-demand-list', displayMode: 'rehearsal',
      });
      try {
        if (!(await probe(instance, result.manifest)).matches)
          throw new AppError(409, 'activation_http_mismatch', '新实例 HTTP 版本未通过核实，原实例继续保留。');
        const after = await resolved(input.params);
        if (after.eligible !== true || closing) throw new AppError(409, 'manifest_changed', '启动期间清单条件变化，本机实例未放行。');
        const previous = instances.get(input.target);
        instances.set(input.target, { reference: item.externalRef, manifestId: result.manifest.id, manifest: manifestSummary(result.manifest), instance });
        if (previous) await previous.instance.close();
      } catch (error) { await instance.close(); throw error; }
      return {
        status: 'succeeded', nativeStatus: 'local_rehearsal_activated',
        payload: localPayload(result.manifest, {
          summary: '固定构建已激活为本机发布演练实例；没有发起 Shipyard 发布。',
          evidence_ref: evidence, url: instance.url, available: true,
        }),
      };
    }
    const active = instances.get(input.target);
    if (!active || active.manifestId !== result.manifest.id || !active.instance.health().running) {
      return {
        status: 'unknown', nativeStatus: 'local_instance_unavailable',
        payload: localPayload(result.manifest, { summary: '当前进程没有该清单的自有演练实例，未重新激活。', evidence_ref: evidence, available: false }),
      };
    }
    const { matches, httpStatus, health } = await probe(active.instance, result.manifest);
    return {
      status: matches ? 'succeeded' : 'failed', nativeStatus: matches ? 'local_http_version_verified' : 'local_http_version_mismatch',
      payload: localPayload(result.manifest, {
        summary: matches ? '通过真实 HTTP 回读核实本机演练实例的成果及产物版本。' : 'HTTP 回读与清单版本不一致。',
        evidence_ref: evidence, url: active.instance.url, available: matches,
        httpStatus, observedRevisionId: safeText(health.revisionId), observedArtifactDigest: safeText(health.artifactDigest),
      }),
    };
  }

  function start(item, input) {
    // 同一目标的动作按登记顺序执行，避免两个有效请求同时替换自有实例。
    const previous = targetJobs.get(input.target) || Promise.resolve();
    const job = previous.catch(() => {}).then(async () => {
      try {
        const result = await execute(item, input);
        save({ ...item, status: result.status, nativeStatus: result.nativeStatus, payload: result.payload, occurredAt: now() });
      } catch (error) {
        const known = error instanceof AppError && error.status < 500;
        save({
          ...item, status: known ? 'failed' : 'unknown', nativeStatus: known ? error.code : 'result_unknown', occurredAt: now(),
          payload: {
            summary: publicError(error), evidence_ref: `local-release://${item.externalRef}`,
            ...(LOCAL_CAPABILITIES.has(item.capability) ? { mode: 'local-rehearsal', business_release: false } : { historical: true, readOnly: true }),
          },
        });
      } finally {
        jobs.delete(item.externalRef);
        if (targetJobs.get(input.target) === job) targetJobs.delete(input.target);
      }
    });
    jobs.set(item.externalRef, job);
    targetJobs.set(input.target, job);
    job.catch(() => {});
  }

  function present(item) {
    let result = { status: item.status, native_status: item.nativeStatus, occurred_at: item.occurredAt, payload: item.payload };
    if (item.capability === 'release.activate') {
      const active = instances.get(item.target);
      const available = active?.reference === item.externalRef && active.instance.health().running;
      if (item.status === 'succeeded' && !available) result = {
        ...result, status: 'unknown', native_status: 'local_instance_unavailable',
        payload: { ...item.payload, available: false, summary: '历史激活已记录，但当前实例不可访问；未自动重新激活。' },
      };
      else if (item.status === 'succeeded') result = { ...result, payload: { ...item.payload, available: true } };
    }
    return result;
  }

  const server = createServer(async (request, response) => {
    try {
      const port = server.address()?.port;
      if (request.headers.host !== `127.0.0.1:${port}` || request.headers.origin || request.headers['sec-fetch-site'] === 'cross-site')
        throw new AppError(403, 'host_not_allowed', '仅接受本机已签名的提供方调用。');
      const url = new URL(request.url, `http://127.0.0.1:${port}`);
      if (request.method === 'POST' && url.pathname === '/invoke' && !url.search) {
        if (closing) throw new AppError(503, 'provider_closing', '本机发布提供方正在停止。');
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || ''))
          throw new AppError(415, 'json_required', '提供方调用必须使用 JSON。');
        const raw = await body(request);
        authenticate(request, raw, secret);
        let input;
        try { input = JSON.parse(raw); } catch { throw new AppError(400, 'json_invalid', '提供方请求不是有效 JSON。'); }
        validateRequest(input);
        if (input.workspace_id !== expectedWorkspaceId)
          throw new AppError(403, 'workspace_not_allowed', '提供方调用不属于已登记的 Conduit 工作区。');
        const fingerprint = sha(JSON.stringify(canonical(input)));
        const previous = db.prepare('SELECT data,fingerprint FROM release_provider_invocations WHERE idempotency_key=?').get(input.idempotency_key);
        if (previous) {
          if (previous.fingerprint !== fingerprint) throw new AppError(409, 'idempotency_conflict', '原请求键已用于不同内容，未重新执行。');
          const item = JSON.parse(previous.data);
          return json(response, 200, { external_ref: item.externalRef, native_status: present(item).native_status, replayed: true });
        }
        const item = {
          externalRef: `release-${randomUUID()}`, idempotencyKey: input.idempotency_key, fingerprint,
          capability: input.capability, target: input.target, status: 'unknown', nativeStatus: 'persisted_before_execution',
          occurredAt: now(), payload: { summary: '请求已持久登记；结果尚未核实。' },
        };
        // 先保存未知占位，进程中断后同一键也不能产生第二次副作用。
        db.prepare('INSERT INTO release_provider_invocations(external_ref,idempotency_key,fingerprint,capability,target,status,data) VALUES (?,?,?,?,?,?,?)')
          .run(item.externalRef, item.idempotencyKey, fingerprint, item.capability, item.target, item.status, JSON.stringify(item));
        start(item, input);
        return json(response, 202, { external_ref: item.externalRef, native_status: 'persisted_before_execution', replayed: false });
      }
      if (request.method === 'GET' && url.pathname === '/status') {
        const raw = await body(request);
        if (raw.length) throw new AppError(400, 'body_not_allowed', '状态查询不接受请求正文。');
        authenticate(request, raw, secret);
        if (new Set(url.searchParams.keys()).size !== 2
          || url.searchParams.getAll('capability').length !== 1 || url.searchParams.getAll('external_ref').length !== 1)
          throw new AppError(400, 'query_invalid', '状态查询只接受 capability 与 external_ref。');
        const item = get(url.searchParams.get('external_ref'));
        if (!item || item.capability !== url.searchParams.get('capability'))
          throw new AppError(404, 'reference_not_found', '没有此能力的已登记外部引用。');
        return json(response, 200, present(item));
      }
      throw new AppError(404, 'route_not_found', '提供方没有此入口。');
    } catch (error) {
      if (!response.headersSent) json(response, error instanceof AppError ? error.status : 500, {
        error: error instanceof AppError ? error.code : 'provider_error', message: publicError(error),
      });
      else response.end();
    }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000;
  return {
    server,
    get url() { return address; },
    observationTarget(manifestId) {
      const active = instances.get(LOCAL_TARGET);
      if (closing || !active || active.manifestId !== manifestId || !active.instance.health().running) return null;
      return {
        url: active.instance.url, manifestId, revisionId: active.manifest.revisionId,
        artifactDigest: active.manifest.artifactDigest, mode: 'local-rehearsal', externalRef: active.reference,
      };
    },
    async availability(manifestId) {
      const observedAt = now(); const active = instances.get(LOCAL_TARGET);
      const base = { mode: 'local-rehearsal', business_release: false, manifestId, observedAt, available: false };
      if (!active || active.manifestId !== manifestId || !active.instance.health().running) return base;
      try {
        const { matches: available, health } = await probe(active.instance, active.manifest);
        return { ...base, available, ...(available ? { url: active.instance.url, revisionId: health.revisionId, artifactDigest: health.artifactDigest } : {}) };
      } catch { return base; }
    },
    async listen(port = 4146) {
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new TypeError('提供方端口无效。');
      if (closing || address) throw new Error('提供方已启动或停止。');
      await new Promise((done, fail) => {
        server.once('error', fail);
        server.listen(port, '127.0.0.1', () => { server.removeListener('error', fail); done(); });
      });
      address = `http://127.0.0.1:${server.address().port}`;
      return address;
    },
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        const stopped = server.listening ? new Promise(done => server.close(done)) : Promise.resolve();
        await Promise.allSettled([...jobs.values()]);
        await Promise.allSettled([...instances.values()].map(item => item.instance.close()));
        instances.clear(); server.closeAllConnections?.(); await stopped; db.close();
      })();
      return closePromise;
    },
  };
}
