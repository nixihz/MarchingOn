import { manualReleaseFactsSchema } from '../../../contracts/manual-release.ts';
import { shipYardState, shipYardTargetFingerprint } from '../../shipyard-adapter.mjs';
import { AppError } from '../../errors.mjs';
import { manualReleaseDigest } from '../../manual-release-store.mjs';

const blocked = (...reasons) => ({ kind: 'blocked', reasons });
const unknown = reason => ({ kind: 'unknown', reasons: [reason] });
const identityFields = ['appName', 'workflowSn', 'stageSn', 'pipelineId'];

function captureObservation(inspection, target, executionNumber) {
  const unavailable = reason => ({ kind: 'unavailable', observedAt: new Date().toISOString(), reason });
  if (inspection?.status === 'unavailable')
    return unavailable(inspection.error || 'Shipyard 历史查询未完成。');
  const run = inspection?.run;
  const externalRef = `shipyard://${target.appName}/${target.workflowSn}/${target.stageSn}/${executionNumber}`;
  if (inspection?.status !== 'ok' || inspection.historical !== true || inspection.readOnly !== true || !run
    || inspection.target?.id !== target.id || inspection.target.environment !== target.environment
    || !identityFields.every(field => inspection.target[field] === target[field] && run[field] === target[field])
    || run.targetId !== target.id || run.executionNumber !== executionNumber || run.externalRef !== externalRef
    || inspection.configuration?.pipelineId !== target.pipelineId)
    return unavailable('运行归属或返回身份不符，未采用该结果。');
  try {
    const facts = manualReleaseFactsSchema.parse({
      externalRef, nativeStatus: run.nativeStatus, state: shipYardState(run.nativeStatus),
      createTime: run.createTime, updateTime: run.updateTime, providerDigest: inspection.observationDigest,
      sources: run.sources.map(({ repo, branch, commitCandidates }) => ({ repo, branch, commitCandidates })),
      gates: run.stages.flatMap(stage => stage.jobs.filter(job => job.manualGate)
        .map(({ sign, name, nativeStatus, endTime }) => ({ stage: stage.name, sign, name, nativeStatus, state: shipYardState(nativeStatus), endTime }))),
      deployments: inspection.deployments.map(({ id, changeOrderSn, nativeStatus, createdAt, artifacts }) =>
        ({ id, changeOrderSn, nativeStatus, state: shipYardState(nativeStatus), createdAt,
          artifacts: artifacts.map(({ key, reference, digest, immutable }) => ({ key, reference, digest, immutable })) })),
    });
    const observedAt = new Date(inspection.observedAt).toISOString();
    return { kind: 'observed', facts, observedAt };
  } catch {
    return unavailable('Shipyard 未返回足以记录的历史运行证据。');
  }
}

export function createManualReleaseManager({ store, acceptanceManager, projectSetupManager, shipyard }) {
  const records = store.manualRelease;
  const inFlight = new Map();
  const targetAvailable = target => shipyard?.targetFingerprint?.(target.id) === target.fingerprint;

  async function captureGate(task) {
    const taskId = task.id;
    if (task.status === 'archived') return { gate: blocked('归档任务的交接记录只读。') };
    const binding = task.projectBinding;
    if (!binding) return { gate: blocked('任务尚未继承已启用的业务项目配置。') };
    if (!projectSetupManager) return { gate: unknown('当前服务无法核对生效项目配置。') };
    const setupState = store.projectSetups.state(binding.setupId);
    if (setupState.status !== 'active') return { gate: blocked('任务继承的项目配置已停用或不可用。') };

    let config;
    try { config = await projectSetupManager.assertTaskCurrent(taskId, { kind: 'release' }); }
    catch (error) {
      if (!(error instanceof AppError)) throw error;
      return { gate: blocked(error.message) };
    }
    const { view, operations, assertUnchanged } = await acceptanceManager.captureCurrent(taskId);
    if (view.taskVersion !== task.version)
      throw new AppError(409, 'handoff_basis_changed', '读取期间任务已更新，请刷新交接依据。');
    const revision = view.currentRevision;
    const verify = operations.find(operation => operation.actionId === 'verify');
    const build = operations.find(operation => operation.actionId === 'build');
    const pass = operation => view.evidence.find(item => item.kind === 'engineering' && item.id === operation?.id
      && item.available && item.result === 'pass');
    const artifactDigest = pass(build)?.sha256;
    const reasons = [];
    if (!revision) reasons.push('缺少当前范围的成果快照。');
    if (!pass(verify)) reasons.push('当前成果的最新固定回归尚未通过。');
    if (!artifactDigest) reasons.push('当前成果的最新构建未通过，或归档产物无法核对。');
    if (!view.checklist || view.checklistStale || !view.summary.total || view.summary.pass !== view.summary.total)
      reasons.push('当前成果尚未获得逐项有效的业务验收判断。');
    if (store.engineering.list(taskId).feedback.some(item => item.status === 'open')
      || store.feedback.list(taskId).incidents.some(item => item.taskId === taskId && item.status === 'open'))
      reasons.push('当前任务还有未关闭的反馈，包括待范围复核的问题。');
    if (reasons.length) return { gate: blocked(...reasons) };

    if (config?.engineering.targetId !== revision.targetId || config.engineering.implementation?.rehearsalOnly
      || config.engineering.origin === 'registered-rehearsal-copy')
      return { gate: blocked('成果不属于配置的业务工程目标，或来自登记演练现场。') };
    const productionTargets = config.release.shipyard.filter(target => target.environment === 'prod');
    if (productionTargets.length !== 1)
      return { gate: blocked('项目缺少可唯一确定的生产 Shipyard 登记目标。') };
    const [registered] = productionTargets;
    const target = { id: registered.id, name: registered.name, appName: registered.appName, workflowSn: registered.workflowSn,
      stageSn: registered.stageSn, pipelineId: String(registered.pipelineId), environment: registered.environment,
      fingerprint: shipYardTargetFingerprint(registered) };
    function assertCurrent() {
      assertUnchanged();
      store.projectSetups.assertState(binding.setupId, setupState);
      if (!targetAvailable(target))
        throw new AppError(409, 'handoff_target_changed', '项目的生产目标与 Shipyard 服务端登记不一致。');
    }
    if (!targetAvailable(target)) return { gate: blocked('项目的生产目标与 Shipyard 服务端登记不一致。') };
    assertCurrent();
    const basis = {
      taskId, scopeVersion: task.scopeVersion, binding, target, engineeringTargetId: revision.targetId,
      revisionId: revision.id, sourceDigest: revision.digest, verifyOperationId: verify.id, buildOperationId: build.id, artifactDigest,
      checklistId: view.checklist.id, checklistNumber: view.checklist.number, projectChecksDigest: view.projectChecks?.digest ?? null,
      judgments: view.items.map(({ id: itemId, text: condition, judgment }) => ({
        id: judgment.id, itemId, condition, judgedBy: judgment.judgedBy, rationale: judgment.rationale, createdAt: judgment.createdAt,
        evidence: judgment.evidence.map(({ kind, id, title, sha256 }) => ({ kind, id, title, sha256: sha256 ?? null })),
      })),
    };
    return { gate: { kind: 'ready', basis, basisDigest: manualReleaseDigest(basis) }, assertCurrent };
  }

  async function submitNew(taskId, input, fingerprint) {
    const task = store.getTask(taskId);
    if (task.status === 'archived') throw new AppError(409, 'task_archived', '归档任务的交接记录只读。');
    if (task.version !== input.version)
      throw new AppError(409, 'version_conflict', '任务已被更新，请重新核对后提交。');
    if (input.kind === 'handoff') {
      const { gate, assertCurrent } = await captureGate(task);
      if (gate.kind !== 'ready') throw new AppError(409, 'handoff_blocked', gate.reasons.join(' '));
      if (gate.basisDigest !== input.expectedBasisDigest)
        throw new AppError(409, 'handoff_basis_changed', '交接依据已变化，请刷新并重新核对。');
      const { preparedBy, releaseContact, rollbackPlan } = input;
      return records.write(taskId, input, fingerprint, { preparedBy, releaseContact, rollbackPlan,
        basis: gate.basis, basisDigest: gate.basisDigest }, assertCurrent);
    }

    const { handoffId, executionNumber, recordedBy, declaration } = input;
    const { basis: { target } } = records.handoff(taskId, handoffId);
    const assertCurrent = () => {
      if (!targetAvailable(target))
        throw new AppError(409, 'handoff_target_changed', '原交接的生产目标不再匹配服务端登记，未查询其他目标。');
    };
    assertCurrent();
    let inspection;
    try { inspection = await shipyard.inspectRun(target.id, executionNumber); }
    catch { inspection = { status: 'unavailable' }; }
    const observation = captureObservation(inspection, target, executionNumber);
    return records.write(taskId, input, fingerprint, { handoffId, executionNumber, recordedBy, declaration, observation }, assertCurrent);
  }

  return {
    async view(taskId) {
      const task = store.getTask(taskId);
      let gate;
      try {
        const captured = await captureGate(task);
        captured.assertCurrent?.();
        gate = captured.gate;
      } catch {
        gate = unknown('当前交接依据无法完整核对，请刷新；历史记录仍可查看。');
      }
      const latest = store.getTask(taskId);
      if (latest.version !== task.version) gate = unknown('读取期间任务已更新，请重新核对当前交接依据。');
      const history = records.list(taskId);
      const currentHandoffId = gate.kind === 'ready'
        ? history.handoffs.findLast(record => record.basisDigest === gate.basisDigest)?.id ?? null : null;
      const readOnly = latest.status === 'archived';
      return { taskId, taskVersion: latest.version, readOnly, gate, currentHandoffId, ...history,
        readableHandoffIds: readOnly ? [] : history.handoffs.filter(record => targetAvailable(record.basis.target)).map(record => record.id) };
    },
    receipt: records.receipt,
    async submit(taskId, input) {
      const fingerprint = manualReleaseDigest({ taskId, input });
      const saved = records.existing(taskId, input.requestId, fingerprint);
      if (saved) return saved;
      const key = JSON.stringify([taskId, input.requestId]);
      const pending = inFlight.get(key);
      if (pending) {
        if (pending.fingerprint !== fingerprint)
          throw new AppError(409, 'request_id_conflict', '该请求标识正在用于其他交接输入。');
        return { ...await pending.result, reused: true };
      }
      const result = submitNew(taskId, input, fingerprint);
      inFlight.set(key, { result, fingerprint });
      try { return await result; }
      finally { inFlight.delete(key); }
    },
  };
}
