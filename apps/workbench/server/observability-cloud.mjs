import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { registeredCloudObservationTargets } from './project-registry.mjs';

const verifiedClient = 'v1.33.9';
const uidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const namePattern = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const imagePattern = /^[a-z0-9][a-z0-9._:/@+-]{0,1499}$/i;
const digestPattern = /@sha256:([a-f0-9]{64})$/i;
const levels = new Set(['debug', 'info', 'warn', 'warning', 'error', 'fatal', 'panic']);
const inheritedKeys = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'KUBECONFIG'];
const limits = [
  '只读 Kubernetes 当前状态及最近 5 分钟、最多 5 条日志摘要；零条日志不代表没有故障。',
  '容器就绪和镜像 digest 只证明运行实例事实，不证明业务健康或发布因果。',
  '尚无运行镜像到任务源码及构建产物的完整映射，不能精确关联当前任务。',
  '不输出日志正文、请求路径、用户信息、原始请求 ID 或 kubeconfig。',
];

class ReadFailure extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const structuredHash = value => hash(JSON.stringify(value));
const positive = value => Number.isSafeInteger(value) && value > 0;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;
const stamp = () => new Date().toISOString();
function requireValue(condition, reason = 'invalid_structure') { if (!condition) throw new ReadFailure(reason); }
function safeDate(value) {
  if (typeof value !== 'string' || value.length > 50) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
function publicSource(target) {
  return { id: target.id, name: target.name, kind: 'kubernetes-runtime', environment: target.environment,
    classification: 'machine-observation', readOnly: true, requiresManifest: false, limitations: [...limits] };
}
export function defaultCloudObservationTargets() { return registeredCloudObservationTargets(); }

function command(executable, args, options) {
  return new Promise((done, fail) => {
    const child = spawn(executable, args, { env: options.env, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; let bytes = 0; let stderr = ''; let failure = null;
    const stop = reason => {
      failure ??= new ReadFailure(reason);
      try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch {}
    };
    const timer = setTimeout(() => stop('query_timeout'), options.timeoutMs);
    const receive = (chunk, output) => {
      bytes += chunk.length;
      if (bytes > options.maxOutputBytes) return stop('output_limit');
      if (output) chunks.push(chunk);
      else if (stderr.length < 4096) stderr += chunk.toString('utf8').slice(0, 4096 - stderr.length);
    };
    child.stdout.on('data', chunk => receive(chunk, true));
    child.stderr.on('data', chunk => receive(chunk, false));
    child.on('error', () => { failure ??= new ReadFailure('tool_unavailable'); });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure) return fail(failure);
      if (code !== 0) return fail(new ReadFailure(/forbidden|unauthorized/i.test(stderr) ? 'permission_denied' : /timeout|deadline exceeded/i.test(stderr) ? 'query_timeout' : 'query_failed'));
      done(Buffer.concat(chunks));
    });
  });
}
function json(buffer) {
  try { return JSON.parse(buffer.toString('utf8')); } catch { throw new ReadFailure('invalid_json'); }
}
function metadata(value, target) {
  requireValue(object(value?.metadata) && value.metadata.namespace === target.namespace
    && namePattern.test(value.metadata.name ?? '') && uidPattern.test(value.metadata.uid ?? ''));
  return value.metadata;
}
function owner(value, kind, uid) {
  return Array.isArray(value.metadata.ownerReferences) && value.metadata.ownerReferences.some(item =>
    item.kind === kind && item.uid === uid && item.controller === true);
}
function image(value, target) {
  requireValue(typeof value === 'string' && imagePattern.test(value)
    && (value.startsWith(`${target.imageRepository}:`) || value.startsWith(`${target.imageRepository}@sha256:`)), 'image_scope_mismatch');
  return value;
}
function deployment(value, target) {
  const meta = metadata(value, target);
  requireValue(value.kind === 'Deployment' && meta.name === target.deployment
    && meta.uid === target.deploymentUid, 'deployment_identity_mismatch');
  requireValue(object(value.spec?.selector?.matchLabels) && !value.spec.selector.matchExpressions?.length
    && structuredHash(Object.entries(value.spec.selector.matchLabels).sort()) === structuredHash(Object.entries(target.selector).sort()),
  'selector_mismatch');
  const containers = value.spec?.template?.spec?.containers;
  requireValue(Array.isArray(containers) && containers.length <= 20);
  const desired = containers.filter(item => item.name === target.container);
  requireValue(desired.length === 1 && positive(meta.generation));
  const status = value.status ?? {};
  requireValue(nonnegative(value.spec.replicas ?? 1) && nonnegative(status.replicas ?? 0)
    && nonnegative(status.readyReplicas ?? 0)
    && (status.observedGeneration === undefined || nonnegative(status.observedGeneration)));
  return {
    uid: meta.uid, generation: meta.generation, observedGeneration: status.observedGeneration ?? null,
    desiredReplicas: value.spec.replicas ?? 1, currentReplicas: status.replicas ?? 0, readyReplicas: status.readyReplicas ?? 0,
    desiredImage: image(desired[0].image, target), selector: Object.entries(target.selector).map(([key, item]) => `${key}=${item}`).join(','),
  };
}
function listed(value, target) {
  requireValue(object(value) && Array.isArray(value.items) && value.items.length <= 100
    && !value.metadata?.continue, 'incomplete_list');
  const seen = new Set();
  for (const item of value.items) {
    const meta = metadata(item, target);
    requireValue(!seen.has(meta.uid), 'duplicate_identity'); seen.add(meta.uid);
  }
  return value.items;
}
function replicas(value, target, current) {
  const result = new Map();
  for (const item of listed(value, target)) {
    requireValue(item.kind === 'ReplicaSet');
    if (owner(item, 'Deployment', current.uid)) result.set(item.metadata.uid, item.metadata.name);
  }
  return result;
}
function pod(value, target, replicaSets) {
  const meta = metadata(value, target);
  requireValue(value.kind === 'Pod' && Object.entries(target.selector).every(([key, item]) => meta.labels?.[key] === item), 'pod_scope_mismatch');
  const owners = [...replicaSets.keys()].filter(uid => owner(value, 'ReplicaSet', uid));
  requireValue(owners.length === 1, 'pod_owner_mismatch');
  const spec = value.spec?.containers?.filter(item => item.name === target.container);
  const statuses = value.status?.containerStatuses?.filter(item => item.name === target.container);
  requireValue(spec?.length === 1 && statuses?.length === 1, 'container_unavailable');
  const status = statuses[0]; const imageId = image(status.imageID, target);
  const digest = imageId.match(digestPattern);
  requireValue(digest && typeof status.containerID === 'string' && /^[a-z0-9-]+:\/\/[a-f0-9]{32,128}$/i.test(status.containerID)
    && nonnegative(status.restartCount) && typeof status.ready === 'boolean', 'container_identity_unavailable');
  requireValue(['Pending', 'Running', 'Succeeded', 'Failed', 'Unknown'].includes(value.status.phase));
  return {
    name: meta.name, uid: meta.uid, replicaSetUid: owners[0], container: target.container,
    image: image(spec[0].image, target), reportedImage: image(status.image, target), imageID: imageId,
    imageDigest: `sha256:${digest[1].toLowerCase()}`, containerID: status.containerID,
    ready: status.ready, restartCount: status.restartCount, phase: value.status.phase,
  };
}
function identity(value) {
  return { name: value.name, uid: value.uid, replicaSetUid: value.replicaSetUid,
    container: value.container, image: value.image, imageID: value.imageID,
    containerID: value.containerID, restartCount: value.restartCount };
}
function summarizeLogs(buffer, target, currentPod, lineLimit, startedAt, endedAt) {
  requireValue(buffer.length <= 16384, 'log_output_limit');
  const content = buffer.toString('utf8');
  const lines = content.split('\n').filter(line => line.length);
  requireValue(lines.length <= lineLimit, 'log_output_limit');
  const levelCounts = {}; const requestIdHashes = new Set(); const times = [];
  let structuredLines = 0; let unstructuredLines = 0;
  for (const line of lines) {
    const separator = line.indexOf(' ');
    const timestamp = safeDate(separator > 0 ? line.slice(0, separator) : null);
    requireValue(timestamp && Date.parse(timestamp) >= Date.parse(startedAt) - 300000 - 1000
      && Date.parse(timestamp) <= Date.parse(endedAt) + 1000, 'log_time_mismatch');
    times.push(timestamp);
    let value;
    try { value = JSON.parse(line.slice(separator + 1)); } catch {}
    if (!object(value)) { unstructuredLines++; continue; }
    structuredLines++;
    const candidate = value.level ?? value.severity;
    const level = typeof candidate === 'string' && levels.has(candidate.toLowerCase()) ? candidate.toLowerCase() : 'unknown';
    levelCounts[level] = (levelCounts[level] ?? 0) + 1;
    const requestId = value['X-Request-Id'] ?? value.request_id ?? value.requestId;
    if (typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 512) {
      requestIdHashes.add(hash(`${target.id}\0${currentPod.uid}\0${currentPod.containerID}\0${requestId}`));
    }
  }
  return {
    podUid: currentPod.uid, lineCount: lines.length, lineLimit, windowSeconds: 300,
    returnedBytes: buffer.length, potentiallyTruncated: lines.length === lineLimit || buffer.length === 16384,
    structuredLines, unstructuredLines, levelCounts, requestIdHashes: [...requestIdHashes],
    firstTimestamp: times.length ? [...times].sort()[0] : null, lastTimestamp: times.length ? [...times].sort().at(-1) : null,
    contentSha256: hash(buffer),
  };
}

export function createCloudObservabilityAdapter({
  executable = '/usr/local/bin/kubectl', targets = defaultCloudObservationTargets(), env = process.env,
  timeoutMs = 12000, maxOutputBytes = 2 * 1024 * 1024,
} = {}) {
  if (!isAbsolute(executable) || !positive(timeoutMs) || !positive(maxOutputBytes) || !Array.isArray(targets))
    throw new TypeError('云端观测服务端配置无效。');
  const registered = new Map(targets.map(target => {
    if (!object(target) || !namePattern.test(target.id ?? '') || !namePattern.test(target.context ?? '')
      || !namePattern.test(target.namespace ?? '') || !namePattern.test(target.deployment ?? '')
      || !namePattern.test(target.container ?? '') || !uidPattern.test(target.clusterUid ?? '')
      || !uidPattern.test(target.deploymentUid ?? '') || !object(target.selector)
      || Object.keys(target.selector).length < 1 || Object.keys(target.selector).length > 10
      || !Object.entries(target.selector).every(([key, value]) => /^[A-Za-z0-9./_-]+$/.test(key) && /^[A-Za-z0-9._-]+$/.test(value))
      || typeof target.name !== 'string' || target.name.length > 200
      || !imagePattern.test(target.imageRepository ?? '') || target.environment !== 'production')
      throw new TypeError('云端观测登记目标无效。');
    return [target.id, { ...target, selector: { ...target.selector } }];
  }));
  if (registered.size !== targets.length) throw new TypeError('云端观测登记目标重复。');
  const options = { env: Object.fromEntries(inheritedKeys.filter(key => typeof env[key] === 'string').map(key => [key, env[key]])), timeoutMs, maxOutputBytes };
  const execute = args => command(executable, args, options);
  const get = async (target, kind, name, selector) => json(await execute([
    '--context', target.context, '--request-timeout=8s', '-n', target.namespace, 'get', kind,
    ...(name ? [name] : []), ...(selector ? ['-l', selector] : []), '-o', 'json',
  ]));
  return {
    sources: () => [...registered.values()].map(publicSource),
    async collect(sourceId, params = {}) {
      const target = registered.get(sourceId); const startedAt = stamp();
      const base = {
        sourceId: target?.id ?? 'unregistered', kind: 'kubernetes-runtime', environment: 'production', classification: 'machine-observation',
        title: target ? `${target.name} 运行观测` : '未知云端观测源',
        summary: '云端读取未完成；没有修改业务资源。', severity: 'unknown', state: 'unavailable',
        observedAt: startedAt, occurredAt: startedAt, facts: {}, versionHint: {}, evidence: [], limitations: [...limits],
      };
      try {
        requireValue(target && object(params) && Object.keys(params).every(key => key === 'manifestId')
          && (params.manifestId === undefined || typeof params.manifestId === 'string' && params.manifestId.length <= 128), 'source_not_registered');
        const version = json(await execute(['version', '--client', '-o', 'json']));
        requireValue(version.clientVersion?.gitVersion === verifiedClient, 'cli_version_unverified');
        const before = deployment(await get(target, 'deployment', target.deployment), target);
        const replicaSets = replicas(await get(target, 'replicasets', null, before.selector), target, before);
        const values = listed(await get(target, 'pods', null, before.selector), target);
        requireValue(values.length > 0 && values.length <= 5, 'pod_scope_incomplete');
        const pods = values.map(value => pod(value, target, replicaSets)).sort((a, b) => a.uid.localeCompare(b.uid));
        const logSummaries = []; const lineLimit = Math.floor(5 / pods.length);
        for (const current of pods) {
          const windowStart = stamp();
          const buffer = await execute(['--context', target.context, '--request-timeout=8s', '-n', target.namespace,
            'logs', current.name, '-c', target.container, '--since=5m', `--tail=${lineLimit}`, '--limit-bytes=16384', '--timestamps=true']);
          logSummaries.push(summarizeLogs(buffer, target, current, lineLimit, windowStart, stamp()));
        }
        // 日志接口只接受 Pod 名，前后核对 UID 和容器身份，防止替换期间形成混合证据。
        const after = deployment(await get(target, 'deployment', target.deployment), target);
        const afterReplicaSets = replicas(await get(target, 'replicasets', null, before.selector), target, after);
        const afterPods = listed(await get(target, 'pods', null, before.selector), target)
          .map(value => pod(value, target, afterReplicaSets)).sort((a, b) => a.uid.localeCompare(b.uid));
        requireValue(structuredHash({ uid: before.uid, generation: before.generation, desiredImage: before.desiredImage })
          === structuredHash({ uid: after.uid, generation: after.generation, desiredImage: after.desiredImage })
          && structuredHash(pods.map(identity)) === structuredHash(afterPods.map(identity)), 'runtime_changed_during_query');
        const truncated = logSummaries.some(item => item.potentiallyTruncated);
        const observedAt = stamp();
        const facts = {
          reason: truncated ? 'log_sample_may_be_truncated' : null, cliVersion: verifiedClient, readOnly: true,
          runtimeIdentity: { sourceTargetId: target.id, context: target.context, clusterUid: target.clusterUid,
            clusterIdentityBasis: '登记集群与固定 Deployment UID；非本次 CCE API 查询',
            namespace: target.namespace, deployment: target.deployment, deploymentUid: after.uid,
            generation: after.generation, observedGeneration: after.observedGeneration,
            desiredImage: after.desiredImage, pods: afterPods },
          workload: { desiredReplicas: after.desiredReplicas, currentReplicas: after.currentReplicas, readyReplicas: after.readyReplicas,
            allObservedContainersReady: afterPods.every(item => item.ready), businessHealthVerified: false },
          logs: { maxLines: 5, windowSeconds: 300, lineCount: logSummaries.reduce((sum, item) => sum + item.lineCount, 0),
            completeWindow: null, sampleWithinLimit: !truncated, coverage: 'current-owned-containers-only',
            totalErrorsInWindow: null, samples: logSummaries },
        };
        return {
          ...base, observedAt, occurredAt: observedAt, facts, severity: truncated ? 'unknown' : 'info', state: truncated ? 'unknown' : 'ok',
          summary: truncated ? '运行身份已核实，但日志达到采样上限，窗口完整性未知。' : '已核实登记运行实例及有界日志摘要；尚未关联任务源码版本或验证业务健康。',
          evidence: [{ kind: 'kubernetes', reference: `k8s-observation://${target.id}/${after.uid}`, sha256: structuredHash({ observedAt, facts }) }],
        };
      } catch (error) {
        const reason = error instanceof ReadFailure ? error.reason : 'read_unavailable';
        const facts = { reason, readOnly: true, businessHealthVerified: false };
        return { ...base, observedAt: stamp(), facts, state: ['query_timeout', 'output_limit', 'log_output_limit', 'runtime_changed_during_query', 'incomplete_list'].includes(reason) ? 'unknown' : 'unavailable',
          evidence: target ? [{ kind: 'kubernetes', reference: `k8s-observation://${target.id}/unconfirmed`, sha256: structuredHash({ startedAt, facts }) }] : [] };
      }
    },
  };
}
