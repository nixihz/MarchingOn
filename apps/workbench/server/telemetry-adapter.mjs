import { createHash } from 'node:crypto';
import { AppError } from './errors.mjs';

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const descriptions = [
  { id: 'workbench-health', name: '本机工作台健康', requiresManifest: false, internalOnly: false },
  { id: 'conduit-health', name: '隔离 Conduit 健康', requiresManifest: false, internalOnly: false },
  { id: 'local-release-health', name: '当前自有本机演练健康与版本', requiresManifest: true, internalOnly: false },
  { id: 'engineering-preview-health', name: '当前自有工程预览健康与版本', requiresManifest: false, internalOnly: true },
];
const localLimits = ['本机技术观测不代表生产可用性、业务采用或业务验收。'];
const instanceLimits = [...localLimits, '该前端使用本地 fixture，不连接真实业务后端。', '健康和版本回读不能代替 390px 场景复验。'];

class ReadFailure extends Error {
  constructor(reason, summary, httpStatus = null, bytes = null) {
    super(summary); this.reason = reason; this.httpStatus = httpStatus; this.bytes = bytes;
  }
}

function localBase(value) {
  let url;
  try { url = new URL(value); } catch {}
  if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
    || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new TypeError('观测地址必须是服务端固定的 127.0.0.1 HTTP 根地址及明确端口。');
  return url.origin;
}

function fixedParams(sourceId, value) {
  const allowed = sourceId === 'local-release-health' ? ['manifestId']
    : sourceId === 'engineering-preview-health' ? ['taskId', 'revisionId', 'buildOperationId'] : [];
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !allowed.includes(key)) || allowed.some(key => !identifier(value[key])))
    throw new AppError(400, 'observation_params_invalid', '观测只接受登记源所要求的固定对象标识。');
}

function versionRecords(store, taskId, revisionId, buildOperationId) {
  const task = store.getTask(taskId);
  const revision = store.engineering.getRevision(taskId, revisionId);
  const build = store.engineering.getOperation(taskId, buildOperationId);
  if (revision.taskId !== task.id || revision.targetId !== 'demo-demand' || build.taskId !== task.id || build.revisionId !== revision.id
    || build.targetId !== revision.targetId || build.actionId !== 'build' || build.status !== 'succeeded'
    || !digest(revision.digest) || !digest(build.result?.artifactDigest))
    throw new AppError(409, 'observation_version_mismatch', '观测引用的成果与成功构建归属不一致。');
  return { task, revision, build };
}

export function createTelemetryAdapter({
  conduit, releaseProvider, getReleaseProvider, engineeringManager, getEngineeringManager, store,
  fetchImpl = fetch, workbenchBaseUrl = 'http://127.0.0.1:4140', timeoutMs = 3000, maxBytes = 16384,
} = {}) {
  const workbenchBase = localBase(workbenchBaseUrl);
  if (typeof fetchImpl !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 65536)
    throw new TypeError('本机观测的读取配置无效。');
  const release = () => getReleaseProvider ? getReleaseProvider() : releaseProvider;
  const engineering = () => getEngineeringManager ? getEngineeringManager() : engineeringManager;

  async function readJson(base, path) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response; let bytes = 0;
    try {
      response = await fetchImpl(`${localBase(base)}${path}`, {
        method: 'GET', redirect: 'error', signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (response.redirected || response.status >= 300 && response.status < 400)
        throw new ReadFailure('redirect_rejected', '观测入口发生重定向，未跟随其他地址。', response.status);
      if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || ''))
        throw new ReadFailure('json_required', '观测返回非 JSON 内容，未把 HTTP 200 页面当作健康。', response.status);
      const declared = response.headers.get('content-length');
      if (declared && (/^\d+$/.test(declared) === false || Number(declared) > maxBytes))
        throw new ReadFailure('response_limit', '观测响应超过登记的大小上限，未采用正文。', response.status);
      if (!response.body) throw new ReadFailure('json_invalid', '观测没有可核实的 JSON 正文。', response.status);
      const reader = response.body.getReader(); const parts = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ReadFailure('response_limit', '观测响应超过登记的大小上限，未采用部分正文。', response.status, bytes);
        }
        parts.push(Buffer.from(value));
      }
      let body;
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
      catch { throw new ReadFailure('json_invalid', '观测正文不是有效 JSON。', response.status, bytes); }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        throw new ReadFailure('json_invalid', '观测 JSON 结构无法核实。', response.status, bytes);
      return { response, body, bytes };
    } catch (error) {
      controller.abort();
      if (error instanceof ReadFailure) throw error;
      if (controller.signal.aborted && /abort|timeout/i.test(String(error?.name)))
        throw new ReadFailure('read_timeout', '本机观测读取超时；不能据此断言业务故障。', response?.status ?? null, bytes);
      if (error instanceof TypeError && error.cause?.message?.includes('redirect'))
        throw new ReadFailure('redirect_rejected', '观测入口发生重定向，未跟随其他地址。', response?.status ?? null, bytes);
      throw new ReadFailure('read_unavailable', '当前执行环境未能读取本机观测源；源服务状态尚未核实。', response?.status ?? null, bytes);
    } finally { clearTimeout(timer); }
  }

  async function targetFor(sourceId, params) {
    if (sourceId === 'workbench-health') return { base: workbenchBase, path: '/api/health', mode: 'workbench', versionHint: {} };
    if (sourceId === 'conduit-health') {
      const settings = await conduit?.config();
      if (!settings?.baseUrl) throw new ReadFailure('source_unconfigured', '隔离 Conduit 观测配置尚未就绪。');
      return { base: localBase(settings.baseUrl), path: '/healthz', mode: 'conduit', versionHint: {} };
    }
    if (!store?.engineering) throw new ReadFailure('source_unconfigured', '工程版本记录尚未配置，不能归属本机观测。');
    if (sourceId === 'local-release-health') {
      const manifest = store.release.getManifestById(params.manifestId);
      const records = versionRecords(store, manifest.taskId, manifest.revisionId, manifest.buildOperationId);
      if (!digest(manifest.digest) || manifest.sourceDigest !== records.revision.digest
        || manifest.artifactDigest !== records.build.result.artifactDigest || manifest.targetId !== 'local-demo')
        throw new AppError(409, 'observation_manifest_mismatch', '清单与已有成果、源码或产物指纹不一致。');
      const versionHint = {
        taskId: manifest.taskId, manifestId: manifest.id, manifestDigest: manifest.digest,
        revisionId: records.revision.id, sourceDigest: records.revision.digest,
        buildOperationId: records.build.id, artifactDigest: manifest.artifactDigest,
      };
      const active = release()?.observationTarget?.(manifest.id);
      if (!active) throw Object.assign(new ReadFailure('instance_unavailable', '当前进程不持有该清单的可访问演练实例，未自动激活。'), { versionHint });
      if (active.manifestId !== manifest.id || active.revisionId !== manifest.revisionId
        || active.artifactDigest !== manifest.artifactDigest || active.mode !== 'local-rehearsal')
        throw Object.assign(new ReadFailure('owned_target_mismatch', '当前自有实例登记与清单不一致，未读取其地址。'), { versionHint });
      return { base: localBase(active.url), path: '/__marchingon/health', mode: 'local-rehearsal', versionHint, owner: active,
        stale: manifest.stale || records.revision.stale };
    }
    const records = versionRecords(store, params.taskId, params.revisionId, params.buildOperationId);
    const versionHint = {
      taskId: records.task.id, revisionId: records.revision.id, sourceDigest: records.revision.digest,
      buildOperationId: records.build.id, artifactDigest: records.build.result.artifactDigest,
    };
    const active = engineering()?.observationTarget?.(params.taskId, params.revisionId, params.buildOperationId);
    if (!active) throw Object.assign(new ReadFailure('instance_unavailable', '当前进程不持有指定成果及构建的工程预览，未自动启动。'), { versionHint });
    if (active.taskId !== params.taskId || active.revisionId !== params.revisionId
      || active.buildOperationId !== params.buildOperationId || active.artifactDigest !== records.build.result.artifactDigest
      || active.mode !== 'local-preview')
      throw Object.assign(new ReadFailure('owned_target_mismatch', '当前自有工程预览与登记成果或构建不一致，未读取其地址。'), { versionHint });
    return { base: localBase(active.url), path: '/__marchingon/health', mode: 'local-preview', versionHint, owner: active, stale: records.revision.stale };
  }

  return {
    sources() {
      return descriptions.map(source => ({
        ...source, kind: 'health', environment: 'local-rehearsal', classification: 'real-observation',
        readOnly: true, limitations: source.id.includes('health') && (source.requiresManifest || source.internalOnly) ? [...instanceLimits] : [...localLimits],
      }));
    },
    async collect(sourceId, params = {}) {
      const source = descriptions.find(item => item.id === sourceId);
      if (!source) throw new AppError(404, 'observation_source_not_found', '本机观测源未登记。');
      fixedParams(sourceId, params);
      const observedAt = new Date().toISOString();
      let versionHint = {}; let target;
      const observation = {
        sourceId, kind: 'health', environment: 'local-rehearsal', classification: 'real-observation',
        title: source.name, observedAt, occurredAt: observedAt,
        facts: {}, versionHint, evidence: [], limitations: source.requiresManifest || source.internalOnly ? [...instanceLimits] : [...localLimits],
      };
      try {
        target = await targetFor(sourceId, params); versionHint = target.versionHint;
        const { response, body, bytes } = await readJson(target.base, target.path);
        let matches = response.status === 200 && body.status === 'ok';
        let reason;
        if (target.mode === 'workbench') matches &&= body.mode === 'local' && typeof body.version === 'string' && /^\d+\.\d+\.\d+$/.test(body.version);
        if (target.mode === 'local-rehearsal' || target.mode === 'local-preview') {
          matches &&= body.revisionId === versionHint.revisionId && body.artifactDigest === versionHint.artifactDigest
            && body.fixture === 'demo-demand-list'
            && response.headers.get('x-marchingon-revision') === versionHint.revisionId
            && response.headers.get('x-marchingon-artifact-digest') === versionHint.artifactDigest
            && (target.mode === 'local-rehearsal' ? body.mode === 'local-rehearsal' : body.mode === undefined);
          const current = target.mode === 'local-rehearsal'
            ? release()?.observationTarget?.(params.manifestId)
            : engineering()?.observationTarget?.(params.taskId, params.revisionId, params.buildOperationId);
          matches &&= current?.url === target.owner.url && current?.revisionId === versionHint.revisionId
            && current?.artifactDigest === versionHint.artifactDigest;
          reason = matches ? 'http_version_verified' : 'http_version_mismatch';
        }
        reason ??= matches ? 'health_verified' : 'health_mismatch';
        const facts = {
          httpStatus: response.status, responseBytes: bytes, reason,
          ...(target.mode === 'workbench' && matches ? { serviceVersion: body.version } : {}),
          ...(target.owner ? { versionMatches: matches, mode: target.mode, fixture: 'demo-demand-list', available: matches } : {}),
        };
        const evidenceData = { sourceId, observedAt, facts, versionHint };
        return {
          ...observation, versionHint, facts, state: matches ? 'ok' : 'mismatch', severity: matches ? 'info' : 'warning',
          summary: matches ? (target.owner ? '当前自有本机实例的真实 HTTP 健康正文及版本头与登记版本一致。' : '固定本机健康入口返回符合约定的 JSON。')
            : '观测响应未通过健康或版本核对；结果不代表当前版本已通过验证。',
          evidence: [{ kind: 'http', reference: `local-observation://${sourceId}/${versionHint.manifestId || versionHint.revisionId || 'service'}`, sha256: sha(evidenceData) }],
          limitations: [...observation.limitations, ...(target.stale ? ['被观测成果属于已变化的历史任务范围，不能作为当前范围依据。'] : [])],
        };
      } catch (error) {
        if (error instanceof AppError) throw error;
        const failure = error instanceof ReadFailure ? error : new ReadFailure('source_unconfigured', '本机观测源配置或版本归属无法核实。');
        const facts = { reason: failure.reason, httpStatus: failure.httpStatus, ...(Number.isSafeInteger(failure.bytes) ? { responseBytes: failure.bytes } : {}) };
        return {
          ...observation, versionHint: failure.versionHint || versionHint, facts,
          state: ['instance_unavailable', 'source_unconfigured', 'read_unavailable'].includes(failure.reason) ? 'unavailable' : 'unknown',
          severity: 'unknown', summary: failure.message,
          evidence: [{ kind: 'http', reference: `local-observation://${sourceId}/unconfirmed`, sha256: sha({ sourceId, observedAt, facts }) }],
        };
      }
    },
  };
}
