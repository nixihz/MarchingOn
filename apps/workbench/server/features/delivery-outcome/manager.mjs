import { deliveryOutcomeCommandSchema, deliveryOutcomeViewSchema } from '../../../contracts/delivery-outcome.ts';
import { receiptRequestIdSchema } from '../../../contracts/codec.ts';
import { AppError } from '../../errors.mjs';
import { parseContractInput } from '../../contract-validation.mjs';
import { deliveryOutcomeDigest } from '../../delivery-outcome-store.mjs';

const normalizeExecution = input => ({
  ...input,
  operator: input.operator ?? '', executedAt: input.executedAt ?? '',
  systemRef: input.systemRef ?? '', note: input.note ?? '',
});
const normalizeOnline = input => ({
  ...input,
  verifiedBy: input.verifiedBy ?? '', observedAt: input.observedAt ?? '', evidence: input.evidence ?? '',
});
const normalizeAdoption = input => ({
  ...input,
  owner: input.owner ?? '', observedAt: input.observedAt ?? '', evidence: input.evidence ?? '',
});
const normalizeVersionMatch = input => ({
  status: input.status,
  source: input.source ?? '', object: input.object ?? '', version: input.version ?? '',
  observedAt: input.observedAt ?? '', evidence: input.evidence ?? '',
});

const progress = (kind, ...reasons) => ({ kind, reasons });
const sameRun = (left, right) => left.handoffId === right.handoffId && left.executionNumber === right.executionNumber;
const latestForRun = (readbacks, record) => readbacks.findLast(item => sameRun(item, record));

function assessDelivery(release, outcome) {
  if (!release) return progress('unavailable', '读取期间任务已变化，请刷新交付记录。');
  if (release.gate.kind === 'unknown') return progress('unavailable', ...release.gate.reasons);
  if (release.gate.kind === 'blocked') return progress('handoff-blocked', ...release.gate.reasons);
  if (!release.currentHandoffId) return progress('prepare-handoff', '固定当前成果的检查依据、发布联系人和回退方案。');

  const readbacks = release.readbacks.filter(item => item.handoffId === release.currentHandoffId);
  const bound = readbacks.find(item => item.id === outcome?.readbackId);
  const latest = bound ? latestForRun(readbacks, bound) : readbacks.at(-1);
  const observation = latest?.observation;
  if (observation?.kind !== 'observed' || observation.facts.state === 'unknown') {
    return {
      kind: 'readback-required',
      readbackId: latest?.id ?? null,
      reasons: [latest
        ? `重新查询原交接的运行 ${latest.executionNumber}。最近一次未读到可判定的运行结果，旧读数只作为历史。`
        : '按原流程执行后，登记发布负责人提供的明确 Shipyard 运行序号。'],
    };
  }
  if (!outcome) return progress('results-required', `已读到运行 ${latest.executionNumber} 的历史记录。请登记实际执行、线上版本、验收和采用情况。`);

  const versionStatus = outcome.versionMatch?.status ?? 'unknown';
  const conflicts = [
    bound && outcome.execution.status !== 'unknown' && observation.facts.state !== outcome.execution.status
      ? `运行 ${latest.executionNumber} 的最新状态与登记的执行结果不一致。请核对后追加结果。` : '',
    outcome.execution.status === 'failed' ? '登记的发布执行失败。' : '',
    versionStatus === 'mismatched' ? '登记的线上版本与交接成果不一致。' : '',
    outcome.onlineAcceptance.status === 'failed' ? '登记的线上验收未通过。' : '',
    outcome.adoption.status === 'not_adopted' ? '业务负责人登记为尚未采用。' : '',
  ].filter(Boolean);
  if (conflicts.length) return progress('results-blocked', ...conflicts);

  const missing = [
    outcome.execution.status === 'unknown' ? '补记可核对的实际执行结果。' : '',
    bound?.observation.kind === 'observed' && bound.observation.facts.providerDigest !== observation.facts.providerDigest
      ? `运行 ${latest.executionNumber} 的外部事实有变化。请核对最新回读并追加交付结果。` : '',
    versionStatus === 'unknown' ? '补记将交接成果对应到线上版本的来源与依据。' : '',
    outcome.onlineAcceptance.status === 'unknown' ? '由业务验收人补记线上验收的场景和结果。' : '',
    outcome.adoption.status === 'unknown' ? '由业务负责人补记真实用户的使用范围和采用依据。' : '',
  ].filter(Boolean);
  if (missing.length) return progress('results-required', ...missing);

  const hasImmutableDeployment = observation.facts.deployments.some(deployment =>
    deployment.state === 'succeeded' && deployment.artifacts.some(artifact => artifact.immutable && artifact.digest));
  return progress('production-unverified',
    ...(hasImmutableDeployment ? [] : ['该运行的最新回读未提供带不可变制品摘要的成功生产部署记录。']),
    '缺少能将交接源码、构建制品和实际部署连起来的可信记录。',
    '线上验收和实际采用仍是本机人工声明，工作台未核实来源。');
}

export function createDeliveryOutcomeManager({ store, manualReleaseManager }) {
  const records = store.deliveryOutcomes;

  function findReadback(readbacks, handoffId, id) {
    if (id === null) return null;
    const readback = readbacks.find(record => record.id === id);
    if (!readback || readback.handoffId !== handoffId)
      throw new AppError(409, 'readback_mismatch', '历史回读不属于所选业务发布交接。');
    return readback;
  }

  function assertRequired(value, field, message) {
    if (!value.trim()) throw new AppError(400, 'invalid_input', `${field}${message}。`);
  }

  function validate(taskId, input) {
    const handoff = store.manualRelease.handoff(taskId, input.handoffId);
    const { readbacks } = store.manualRelease.list(taskId);
    const readback = findReadback(readbacks, input.handoffId, input.readbackId);
    const execution = normalizeExecution(input.execution);
    const onlineAcceptance = normalizeOnline(input.onlineAcceptance);
    const adoption = normalizeAdoption(input.adoption);
    const versionMatch = input.versionMatch && normalizeVersionMatch(input.versionMatch);
    const feedback = { ...input.feedback, note: input.feedback.note ?? '' };

    if (execution.status === 'unknown') {
      assertRequired(execution.note, '执行结果说明', '必填');
    } else {
      for (const [value, field] of [[execution.operator, '实际执行人'], [execution.executedAt, '实际执行时间'], [execution.systemRef, '发布系统记录']])
        assertRequired(value, field, '必填');
      if (!readback || readback.observation.kind !== 'observed')
        throw new AppError(409, 'delivery_readback_required', '执行结果为成功或失败时，必须关联一条可读取的外部历史记录。');
      if (latestForRun(readbacks, readback).id !== readback.id)
        throw new AppError(409, 'delivery_readback_superseded', '这次运行已有更新的回读，请核对最新记录后再登记结果。');
      const state = readback.observation.facts.state;
      if (state !== execution.status)
        throw new AppError(409, 'delivery_readback_mismatch', `人工执行结果与外部历史状态不一致：当前回读为 ${state}。`);
    }
    if (onlineAcceptance.status === 'unknown') assertRequired(onlineAcceptance.evidence, '线上验收未知原因', '必填');
    else for (const [value, field] of [[onlineAcceptance.verifiedBy, '线上验收人'], [onlineAcceptance.observedAt, '线上验收时间'], [onlineAcceptance.evidence, '线上验收依据']])
      assertRequired(value, field, '必填');
    if (adoption.status === 'unknown') assertRequired(adoption.evidence, '采用未知原因', '必填');
    else for (const [value, field] of [[adoption.owner, '采用责任人'], [adoption.observedAt, '采用观察时间'], [adoption.evidence, '采用依据']])
      assertRequired(value, field, '必填');
    if (versionMatch) {
      if (versionMatch.status === 'unknown') assertRequired(versionMatch.evidence, '线上版本对应未知原因', '必填');
      else for (const [value, field] of [[versionMatch.source, '版本对应来源'], [versionMatch.object, '版本对应对象'],
        [versionMatch.version, '线上版本或制品标识'], [versionMatch.observedAt, '版本对应核对时间'], [versionMatch.evidence, '版本对应核对依据']])
        assertRequired(value, field, '必填');
    }

    if (feedback.kind === 'none') {
      if (feedback.incidentId !== null) throw new AppError(400, 'invalid_input', '没有反馈时不能填写问题标识。');
    } else {
      if (!feedback.incidentId) throw new AppError(400, 'invalid_input', '关联反馈时必须选择问题。');
      const incidents = store.feedback.list(taskId).incidents;
      if (!incidents.some(incident => incident.id === feedback.incidentId))
        throw new AppError(409, 'feedback_not_found', '所选反馈不属于当前任务或其关联任务。');
      assertRequired(feedback.note, '反馈去向说明', '必填');
    }
    return {
      handoffId: handoff.id, readbackId: readback?.id ?? null,
      handoffDigest: handoff.digest, readbackDigest: readback?.digest ?? null,
      revisionId: handoff.basis.revisionId, artifactDigest: handoff.basis.artifactDigest,
      recordedBy: input.recordedBy, execution, onlineAcceptance, adoption, ...(versionMatch ? { versionMatch } : {}), feedback,
    };
  }

  return {
    async view(taskId) {
      const release = await manualReleaseManager.view(taskId);
      const task = store.getTask(taskId);
      const currentRelease = release.taskVersion === task.version ? release : null;
      const currentHandoffId = currentRelease?.currentHandoffId ?? null;
      const outcomes = records.list(taskId).outcomes;
      const current = outcomes.filter(record => record.handoffId === currentHandoffId).at(-1) ?? null;
      return deliveryOutcomeViewSchema.parse({
        taskId, taskVersion: task.version, readOnly: task.status === 'archived',
        currentHandoffId, currentOutcomeId: current?.id ?? null,
        progress: assessDelivery(currentRelease, current),
        outcomes: outcomes.map(record => ({ ...record, current: record.id === current?.id })),
      });
    },
    receipt(taskId, requestId) {
      parseContractInput(receiptRequestIdSchema, requestId);
      return records.receipt(taskId, requestId);
    },
    submit(taskId, payload) {
      const input = parseContractInput(deliveryOutcomeCommandSchema, payload);
      const fingerprint = deliveryOutcomeDigest({ taskId, input });
      return records.write(taskId, input, fingerprint, () => validate(taskId, input));
    },
  };
}
