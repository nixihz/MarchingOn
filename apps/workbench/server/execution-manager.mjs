import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, lstat, realpath } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError, badRequest } from './errors.mjs';
import { defaultExecutionTargets, snapshotExecutionTarget } from './execution-targets.mjs';
import { executeEngineeringCommand } from './engineering-manager.mjs';
import { engineeringEnvironment } from './engineering-targets.mjs';

const root = fileURLToPath(new URL('../.local/execution/', import.meta.url));
const recipeId = 'conduit-provider-contract';
const stamp = () => new Date().toISOString();
const sha = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const digest = value => sha(JSON.stringify(canonical(value)));
const freeze = value => {
  if (value && typeof value === 'object') { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
};
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const within = (base, file) => { const part = relative(base, file); return !part || (!part.startsWith('..') && !isAbsolute(part)); };
const steps = [
  { key: 'produce-contract', title: '提供方检查与契约工件', projectKey: 'marchingon', targetId: 'marchingon', actionId: 'provider-contract', needs: [], consumes: [], produces: ['provider-contract'] },
  { key: 'consume-conduit', title: 'Conduit 检查并消费同一工件', projectKey: 'conduit', targetId: 'conduit', actionId: 'validate-provider-contract', needs: ['produce-contract'], consumes: ['provider-contract'], produces: ['conduit-validation-receipt'] },
  { key: 'read-receipt', title: '核对消费回执与两端版本', projectKey: 'marchingon', targetId: 'marchingon', actionId: 'read-handoff-receipt', needs: ['consume-conduit'], consumes: ['provider-contract', 'conduit-validation-receipt'], produces: [] },
];
const limitations = ['仅登记本机执行端，未接通远端资源和费用。', '交接只验证已有历史只读计划，不修改 Conduit 计划、确认或发布尝试。', '工程检查和交接成功不代表业务验收或生产发布。'];
function input(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key)))
    throw badRequest('跨项目请求包含未登记字段。');
  if (!Number.isSafeInteger(value.version) || value.version < 1 || typeof value.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(value.requestId))
    throw badRequest('跨项目请求需要当前 version 和固定 requestId。');
}
function flowFrom(detail, workspaceId) {
  if (!detail || detail.workspace_id !== workspaceId || !uuid.test(detail.id || '')
    || !Number.isSafeInteger(detail.revision?.no) || !/^[a-f0-9]{64}$/.test(detail.revision.flow_sha256 || ''))
    throw new AppError(409, 'execution_delivery_mismatch', '原交付归属或修订无法核实。');
  const flow = detail.flow;
  if (!flow || flow.version !== 'conduit.flow/v2' || !['stop_dependents', 'stop_all'].includes(flow.failure_policy || 'stop_dependents')
    || !Array.isArray(flow.steps) || !flow.steps.length || flow.steps.length > 10
    || Object.keys(flow).some(key => !['version', 'failure_policy', 'steps'].includes(key)))
    throw new AppError(409, 'execution_flow_unsupported', '本配方只消费既有固定 Shipyard 历史观察计划。');
  const keys = new Set();
  for (const step of flow.steps) {
    if (!step || Object.keys(step).some(key => !['key', 'capability', 'target', 'level', 'params', 'needs'].includes(key))
      || !/^[a-zA-Z0-9_-]{1,100}$/.test(step.key || '') || keys.has(step.key)
      || step.capability !== 'shipyard.observe' || !['shipyard://demo-demand/prod', 'shipyard://demo-demand/test'].includes(step.target)
      || step.level !== 'auto' || !step.params || Object.keys(step.params).length !== 1
      || typeof step.params.execution_number !== 'string' || !/^[1-9]\d{0,14}$/.test(step.params.execution_number)
      || (step.needs !== undefined && (!Array.isArray(step.needs) || step.needs.some(key => typeof key !== 'string'))))
      throw new AppError(409, 'execution_flow_unsupported', '交接步骤的能力、目标或固定输入不在只读配方内。');
    keys.add(step.key);
  }
  return JSON.parse(JSON.stringify(flow));
}

export function createExecutionManager({
  store, conduit, artifactRoot = join(root, 'artifacts'), cacheRoot = join(root, 'cache'),
  targets = defaultExecutionTargets({ cacheRoot }), execute = executeEngineeringCommand,
  snapshot = snapshotExecutionTarget,
  registeredDeliveries = [{ id: '10aa9faf-c80e-573e-91e6-5f7ea66cb0ed', title: '历史只读观察，非本次业务发布', kind: 'historical-read-only' }],
} = {}) {
  targets = freeze(structuredClone(targets));
  registeredDeliveries = freeze(structuredClone(registeredDeliveries));
  const execution = store.execution;
  const claims = execution.claims;
  const targetMap = new Map(targets.map(target => [target.id, target]));
  if (!targetMap.has('marchingon') || !targetMap.has('conduit')) throw new TypeError('跨项目配方需要固定登记两个目标。');
  const recipeFingerprint = digest({ recipeId, steps, targets: targets.map(target => ({
    id: target.id, projectKey: target.projectKey, rootPath: target.rootPath, baselineMode: target.baselineMode,
    baseHead: target.baseHead, expectedBranch: target.expectedBranch,
    commands: target.commands, timeoutMs: target.timeoutMs, includePaths: target.includePaths,
  })) });
  const jobs = new Map(); let closing = false;
  execution.recoverOrphans();
  function projected(plan) {
    const latest = execution.attempts(plan.id).at(-1);
    const stale = store.getTask(plan.taskId).scopeVersion !== plan.scopeVersion;
    const blocked = claims.blocking();
    const blockers = [
      ...(stale ? ['任务范围已变化，请创建新计划。'] : []),
      ...(blocked ? [blocked.state === 'unknown' ? '原执行占用未知，未核清前禁止冲突动作。' : '已有工程执行占用。'] : []),
      ...(latest?.status === 'unknown' ? ['原尝试结果未知，不能自动或换键重发。'] : []),
    ];
    return {
      ...plan, stale, status: latest?.status ?? 'ready', blockers,
      canRun: !stale && !blocked && !latest && !closing,
      canRecover: !stale && !blocked && ['failed', 'cancelled'].includes(latest?.status) && !closing,
      canCancel: Boolean(latest && jobs.has(latest.id) && ['queued', 'running'].includes(latest.status)),
    };
  }
  async function configAndDelivery(plan) {
    const config = await conduit.config();
    if (config.mode !== 'local-rehearsal' || config.baseUrl !== 'http://127.0.0.1:18180')
      throw new AppError(409, 'execution_runtime_mismatch', '只允许已登记的隔离 Conduit 执行现场。');
    await conduit.identity();
    if (plan && (config.workspaceId !== plan.workspaceId || config.actorId !== plan.actorId || plan.recipeFingerprint !== recipeFingerprint))
      throw new AppError(409, 'execution_configuration_changed', '运行身份、工作区或能力配置已变化，请创建新计划。');
    const detail = plan ? await conduit.detail(plan.deliveryId) : null;
    if (plan) {
      const flow = flowFrom(detail, config.workspaceId);
      if (detail.revision.no !== plan.conduitRevision || detail.revision.flow_sha256 !== plan.conduitFlowSha || digest(flow) !== digest(plan.flow))
        throw new AppError(409, 'execution_delivery_changed', '原 Conduit 修订或计划已变化，未消费旧工件。');
    }
    return { config, detail };
  }
  async function fresh(plan) {
    if (store.getTask(plan.taskId).scopeVersion !== plan.scopeVersion)
      throw new AppError(409, 'execution_plan_stale', '任务范围已变化，旧计划不可执行。');
    if (recipeFingerprint !== plan.recipeFingerprint) throw new AppError(409, 'execution_configuration_changed', '固定能力配置已变化。');
    for (const source of plan.sources) {
      const current = await snapshot(targetMap.get(source.targetId));
      if (current.digest !== source.digest) throw new AppError(409, 'execution_source_changed', '执行项目内容已变化，请创建新计划。');
    }
  }
  const artifactPath = id => {
    if (!uuid.test(id || '')) throw new AppError(409, 'execution_artifact_invalid', '工件身份无效。');
    return join(artifactRoot, `${id}.json`);
  };
  async function persistArtifact(kind, value) {
    await mkdir(artifactRoot, { recursive: true, mode: 0o700 });
    const artifactId = randomUUID(); const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
    await writeFile(artifactPath(artifactId), bytes, { flag: 'wx', mode: 0o400 });
    return { artifactId, kind, digest: sha(bytes), bytes: bytes.length };
  }
  async function readArtifact(ref) {
    const path = artifactPath(ref.artifactId); const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 2 * 1024 * 1024
      || !within(await realpath(artifactRoot), await realpath(path)))
      throw new AppError(409, 'execution_artifact_changed', '工件边界或大小已变化。');
    const bytes = await readFile(path);
    if (sha(bytes) !== ref.digest || bytes.length !== ref.bytes)
      throw new AppError(409, 'execution_artifact_changed', '固定工件内容已变化，未消费或复用。');
    try { return JSON.parse(bytes); } catch { throw new AppError(409, 'execution_artifact_invalid', '固定工件无法解析。'); }
  }
  async function commands(targetId, attempt, controller) {
    const target = targetMap.get(targetId); let log = ''; let durationMs = 0;
    for (const command of target.commands) {
      const started = Date.now();
      const result = await execute({
        ...command, env: engineeringEnvironment(command.env || {}), signal: controller.signal,
        timeoutMs: target.timeoutMs || 600000, maxBytes: 2 * 1024 * 1024,
        onSpawn: info => claims.processStarted(attempt.claimId, { ...info, commandId: `${targetId}:${command.id}` }),
        onClose: info => claims.processStopped(attempt.claimId, info.pid, info.exitCode),
      });
      durationMs += Date.now() - started; log = `${log}${result.log}\n`.slice(-30000);
      if (result.exitCode !== 0) {
        const error = new AppError(409, 'execution_check_failed', '固定工程检查未通过，依赖步骤未执行。');
        error.log = log; error.exitCode = result.exitCode; throw error;
      }
    }
    return { log, exitCode: 0, durationMs };
  }
  const sourcesOf = plan => plan.sources.map(item => ({ targetId: item.targetId, digest: item.digest, head: item.head }));
  function verifyContract(value, plan) {
    if (value.schema !== 'marchingon.conduit-provider-contract/v1' || value.planId !== plan.id
      || value.planDigest !== plan.digest || value.recipeFingerprint !== plan.recipeFingerprint
      || value.deliveryId !== plan.deliveryId || value.workspaceId !== plan.workspaceId
      || digest(value.sources) !== digest(sourcesOf(plan)) || digest(value.flow) !== digest(plan.flow))
      throw new AppError(409, 'execution_handoff_mismatch', '契约工件没有绑定当前计划、双方版本和原交付。');
  }
  async function runStep(plan, attempt, key, completed, controller) {
    if (key === 'produce-contract') {
      const checked = await commands('marchingon', attempt, controller);
      const signature = createHmac('sha256', 'test-secret')
        .update('{"provider":"stub","event_id":"evt-1","external_ref":"stub-1","status":"succeeded"}')
        .update('1762340400').digest('hex');
      if (signature !== 'c7a3fbb8ce111422df55eb9454f7eb97f8b350533320c134d86648615f36b5eb')
        throw new AppError(409, 'execution_signature_mismatch', 'Node 签名与 Conduit 独立固定向量不一致。');
      const produced = await persistArtifact('provider-contract', {
        schema: 'marchingon.conduit-provider-contract/v1', planId: plan.id, planDigest: plan.digest,
        recipeFingerprint, sources: sourcesOf(plan), flow: plan.flow, deliveryId: plan.deliveryId,
        workspaceId: plan.workspaceId, conduitRevision: plan.conduitRevision, conduitFlowSha: plan.conduitFlowSha,
        signatureContract: { algorithm: 'HMAC-SHA256', input: 'raw-body-bytes || timestamp-utf8', independentVectorDigest: signature },
        capabilities: ['shipyard.observe'], readOnly: true, businessRelease: false,
      });
      return { ...checked, consumed: [], produced: [produced] };
    }
    const producer = completed.find(item => item.stepKey === 'produce-contract').produced[0];
    const contract = await readArtifact(producer); verifyContract(contract, plan);
    if (key === 'consume-conduit') {
      const checked = await commands('conduit', attempt, controller);
      await configAndDelivery(plan);
      const validation = await conduit.validate(plan.deliveryId, contract.flow);
      const diff = await conduit.diff(plan.deliveryId, contract.flow);
      if (validation.valid !== true || validation.candidate_sha256 !== plan.conduitFlowSha
        || diff.candidate_sha256 !== plan.conduitFlowSha || diff.baseline_revision !== plan.conduitRevision
        || diff.scope_matches !== true || diff.plan_changed !== false || !Array.isArray(diff.binding_changed) || diff.binding_changed.length
        || !Array.isArray(diff.issues) || diff.issues.length || !Array.isArray(diff.blockers) || diff.blockers.length)
        throw new AppError(409, 'execution_conduit_validation_failed', 'Conduit 未确认同一工件、原修订和既有绑定，未修改交付。');
      const produced = await persistArtifact('conduit-validation-receipt', {
        schema: 'marchingon.conduit-handoff-receipt/v1', planId: plan.id, planDigest: plan.digest,
        consumedArtifactId: producer.artifactId, consumedDigest: producer.digest, sources: sourcesOf(plan),
        deliveryId: plan.deliveryId, workspaceId: plan.workspaceId, conduitRevision: plan.conduitRevision,
        candidateFlowSha: validation.candidate_sha256, bindingChanged: false, planChanged: false,
        validationValid: true, observedAt: stamp(), readOnly: true, businessRelease: false,
      });
      return { ...checked, consumed: [producer], produced: [produced] };
    }
    const consumer = completed.find(item => item.stepKey === 'consume-conduit').produced[0];
    const receipt = await readArtifact(consumer);
    if (receipt.schema !== 'marchingon.conduit-handoff-receipt/v1' || receipt.planId !== plan.id
      || receipt.planDigest !== plan.digest || receipt.consumedArtifactId !== producer.artifactId
      || receipt.consumedDigest !== producer.digest || digest(receipt.sources) !== digest(sourcesOf(plan))
      || receipt.workspaceId !== plan.workspaceId || receipt.deliveryId !== plan.deliveryId
      || receipt.conduitRevision !== plan.conduitRevision || receipt.candidateFlowSha !== plan.conduitFlowSha || receipt.validationValid !== true)
      throw new AppError(409, 'execution_receipt_mismatch', '回读回执与实际消费工件或双方版本不匹配。');
    await configAndDelivery(plan);
    return { log: '已重读归档字节、消费摘要和两端版本；原 Conduit 修订保持不变。', exitCode: 0, consumed: [producer, consumer], produced: [], receiptId: consumer.artifactId };
  }
  function launch(plan, attempt) {
    const controller = new AbortController();
    const job = { controller, promise: null };
    jobs.set(attempt.id, job);
    job.promise = (async () => {
      const started = Date.now();
      let current = execution.updateAttempt(attempt.id, { status: 'running', startedAt: stamp() });
      let stepIndex = -1;
      try {
        const previous = attempt.resumeOfAttemptId ? execution.attempt(attempt.resumeOfAttemptId) : null;
        for (const [index, step] of plan.steps.entries()) {
          stepIndex = index;
          if (controller.signal.aborted) throw new AppError(409, 'cancelled', '跨项目执行已停止。');
          await fresh(plan);
          const prior = previous?.steps[index];
          if (prior?.status === 'succeeded' && step.key !== 'read-receipt') {
            for (const ref of [...prior.consumed, ...prior.produced]) await readArtifact(ref);
            current.steps[index] = { ...prior, reusedFromAttemptId: previous.id };
          } else {
            current.steps[index] = { ...current.steps[index], status: 'running', ownerKnownStopped: false };
            current = execution.updateAttempt(attempt.id, { steps: current.steps });
            const result = await runStep(plan, attempt, step.key, current.steps, controller);
            await fresh(plan);
            if (controller.signal.aborted) throw new AppError(409, 'cancelled', '跨项目执行已停止。');
            current.steps[index] = { ...current.steps[index], ...result, status: 'succeeded', ownerKnownStopped: true };
          }
          current = execution.updateAttempt(attempt.id, { steps: current.steps });
        }
        claims.release(attempt.claimId);
        execution.updateAttempt(attempt.id, { status: 'succeeded', finishedAt: stamp(), usage: { ...current.usage, durationMs: Date.now() - started } });
      } catch (error) {
        const uncertainty = error.code === 'conduit_result_unknown' || error.code === 'claim_tracking_failed';
        let status = uncertainty ? 'unknown' : controller.signal.aborted ? 'cancelled' : 'failed';
        try {
          if (uncertainty) claims.markUnknown(attempt.claimId, '原执行或交接回执不明确；保留占用，不能重发。');
          else claims.release(attempt.claimId);
        } catch { status = 'unknown'; claims.markUnknown(attempt.claimId); }
        const message = error instanceof AppError ? error.message : '跨项目执行未完成，已有结果保留。';
        if (stepIndex >= 0) current.steps[stepIndex] = {
          ...current.steps[stepIndex], status, error: message, log: typeof error.log === 'string' ? error.log.slice(-30000) : '',
          exitCode: error.exitCode ?? null, ownerKnownStopped: status !== 'unknown',
        };
        current.steps = current.steps.map((step, index) => index > stepIndex ? { ...step, status: 'blocked', error: '前置检查或交接未通过。' } : step);
        execution.updateAttempt(attempt.id, {
          status, steps: current.steps, error: message, finishedAt: stamp(),
          usage: { ...current.usage, durationMs: Date.now() - started },
        });
      } finally { jobs.delete(attempt.id); }
    })();
    job.promise.catch(() => {});
  }
  async function start(taskId, planId, payload, mode) {
    input(payload, ['version', 'requestId']);
    const prior = execution.findAttemptRequest(taskId, planId, payload, mode);
    const plan = execution.plan(taskId, planId);
    if (prior) return { task: store.getTask(taskId), plan: projected(plan), attempt: prior, reused: true };
    if (closing) throw new AppError(503, 'closing', '执行端正在停止。');
    await fresh(plan); await configAndDelivery(plan);
    const previous = execution.attempts(planId).at(-1);
    const result = execution.startAttempt(taskId, planId, payload, mode, mode === 'recover' ? previous?.id : null);
    if (!result.reused) launch(result.plan, result.attempt);
    return { ...result, plan: projected(result.plan) };
  }
  return {
    projects: () => ({ projects: targets.map(target => ({
      id: target.projectKey, name: target.name, repositoryKey: target.id, targetIds: [target.id], contextSourceIds: [],
      capabilities: target.commands.map(command => command.id), accessScope: 'registered-checks',
      executorId: 'local-fixed-checks', limitations,
    })) }),
    executors: () => ({ executors: [{ id: 'local-fixed-checks', name: '本机固定检查执行端', kind: 'local', status: 'registered', remote: false, limitations }] }),
    resources: () => ({ resources: [{ id: 'local-execution-global', name: '本机工程与跨项目共享执行槽', executorId: 'local-fixed-checks', mode: 'exclusive', scope: 'local-only', cost: null }], claims: claims.list().filter(item => store.canReadTask(item.taskId)) }),
    recipes: () => ({ recipes: [{ id: recipeId, name: 'Conduit 提供方契约交接', description: '提供方检查产生固定工件，Conduit 检查消费并回读同一摘要。', projectIds: ['marchingon', 'conduit'], registeredDeliveries, steps, limitations }] }),
    list: taskId => ({ plans: execution.list(taskId).map(projected) }),
    get(taskId, planId) {
      const plan = execution.plan(taskId, planId);
      return { plan: projected(plan), attempts: execution.attempts(planId), claims: claims.list().filter(item => item.planId === planId) };
    },
    async create(taskId, payload) {
      input(payload, ['version', 'requestId', 'recipeId', 'deliveryId']);
      if (payload.recipeId !== recipeId || !uuid.test(payload.deliveryId || '') || !registeredDeliveries.some(item => item.id === payload.deliveryId))
        throw badRequest('只能使用登记配方及已核实的明确 Conduit 交付 ID。');
      const prior = execution.findPlanRequest(taskId, payload);
      if (prior) return { task: store.getTask(taskId), plan: projected(prior), reused: true };
      const { config } = await configAndDelivery();
      const detail = await conduit.detail(payload.deliveryId);
      const flow = flowFrom(detail, config.workspaceId);
      const sources = [];
      for (const target of targets) sources.push(await snapshot(target));
      const result = execution.createPlan(taskId, payload, {
        sources, steps, flow, recipeFingerprint, workspaceId: config.workspaceId, actorId: config.actorId,
        conduitRevision: detail.revision.no, conduitFlowSha: detail.revision.flow_sha256,
        executorId: 'local-fixed-checks', limitations,
      });
      return { ...result, plan: projected(result.plan) };
    },
    run: (taskId, planId, payload) => start(taskId, planId, payload, 'run'),
    recover: (taskId, planId, payload) => start(taskId, planId, payload, 'recover'),
    async cancel(taskId, planId, payload) {
      input(payload, ['version', 'requestId']);
      const plan = execution.plan(taskId, planId); const latest = execution.attempts(planId).at(-1);
      const control = execution.cancellation(taskId, planId, payload, latest?.id ?? null);
      const attempt = control.attemptId ? execution.attempt(control.attemptId) : null;
      const job = attempt && jobs.get(attempt.id);
      if (!job) return { plan: projected(plan), attempt: attempt ?? null };
      job.controller.abort(); await job.promise;
      return { plan: projected(plan), attempt: execution.attempt(attempt.id) };
    },
    async wait(attemptId) { await jobs.get(attemptId)?.promise; return execution.attempt(attemptId); },
    async close() {
      closing = true;
      const pending = [...jobs.values()];
      for (const job of pending) job.controller.abort();
      await Promise.allSettled(pending.map(job => job.promise));
    },
  };
}
