import { ContractError, integer, requestIdSchema, s, text, type Infer } from './codec.ts';
import { projectBindingSchema, taskSchema } from './workbench.ts';

const id = text();
const version = integer(1);
const sha256 = s.refine(s.string, value => /^[a-f0-9]{64}$/.test(value), 'SHA-256 指纹无效');
const executionNumber = s.refine(s.string, value => /^[1-9]\d{0,14}$/.test(value), '请输入明确的 Shipyard 运行序号');
const optionalLabel = (max: number) => s.optional(text(max));
const declaration = s.object({
  operator: optionalLabel(200), executedAt: optionalLabel(200), commitRef: optionalLabel(256), approvalRef: optionalLabel(1000),
}, true);
const handoffInputFields = { preparedBy: text(200), releaseContact: text(200), rollbackPlan: text(10000) };
const readbackInputFields = { handoffId: id, executionNumber, recordedBy: text(200), declaration };
const commandFields = { version, requestId: requestIdSchema };
export const manualReleaseCommandSchema = s.union(
  s.object({ kind: s.literal('handoff'), ...commandFields, ...handoffInputFields, expectedBasisDigest: sha256 }, true),
  s.object({ kind: s.literal('readback'), ...commandFields, ...readbackInputFields }, true),
);

const targetSchema = s.object({ id, name: s.string, fingerprint: sha256, appName: s.string, workflowSn: id,
  stageSn: id, pipelineId: id, environment: s.literal('prod') });
const handoffBasisSchema = s.object({
  taskId: id, scopeVersion: version, binding: projectBindingSchema, target: targetSchema, engineeringTargetId: id,
  revisionId: id, sourceDigest: sha256, verifyOperationId: id, buildOperationId: id, artifactDigest: sha256,
  checklistId: id, checklistNumber: version, projectChecksDigest: s.nullable(sha256),
  judgments: s.array(s.object({ id, itemId: id, condition: s.string, judgedBy: s.string, rationale: s.string, createdAt: s.string,
    evidence: s.array(s.object({ kind: s.enum(['engineering', 'browser', 'manual']), id, title: s.string, sha256: s.nullable(sha256) }), 1) }), 1),
});
const shipYardState = s.enum(['succeeded', 'failed', 'cancelled', 'unknown']);
const time = s.nullable(s.string);
export const manualReleaseFactsSchema = s.object({
  externalRef: id, nativeStatus: id, state: shipYardState, createTime: time, updateTime: time,
  providerDigest: sha256,
  sources: s.array(s.object({ repo: s.string, branch: time, commitCandidates: s.array(s.string) }), 1),
  gates: s.array(s.object({ stage: s.string, sign: id, name: s.string, nativeStatus: id, state: shipYardState, endTime: time })),
  deployments: s.array(s.object({ id, changeOrderSn: id, nativeStatus: id, state: shipYardState, createdAt: time,
    artifacts: s.array(s.object({ key: id, reference: s.string, digest: time, immutable: s.boolean })) })),
});
const observation = s.union(
  s.object({ kind: s.literal('observed'), observedAt: s.string, facts: manualReleaseFactsSchema }),
  s.object({ kind: s.literal('unavailable'), observedAt: s.string, reason: s.string }),
);
const recordFields = { id, taskId: id, requestId: requestIdSchema, taskVersion: version, createdAt: s.string, digest: sha256 };
const handoffSchema = s.object({ kind: s.literal('handoff'), ...recordFields, ...handoffInputFields,
  basis: handoffBasisSchema, basisDigest: sha256 });
const readbackSchema = s.object({ kind: s.literal('readback'), ...recordFields, ...readbackInputFields, observation });
const recordSchema = s.union(handoffSchema, readbackSchema);
export const manualReleaseViewSchema = s.object({
  taskId: id, taskVersion: version, readOnly: s.boolean, currentHandoffId: s.nullable(id),
  gate: s.union(s.object({ kind: s.literal('ready'), basis: handoffBasisSchema, basisDigest: sha256 }),
    s.object({ kind: s.literal('blocked'), reasons: s.array(s.string, 1) }),
    s.object({ kind: s.literal('unknown'), reasons: s.array(s.string, 1) })),
  handoffs: s.array(handoffSchema), readbacks: s.array(readbackSchema), readableHandoffIds: s.array(id),
});
export const manualReleaseWriteResultSchema = s.object({ task: taskSchema, record: recordSchema, reused: s.boolean });
export const manualReleaseReceiptSchema = s.object({ task: taskSchema, record: s.nullable(recordSchema) });
export type ManualReleaseCommand = Infer<typeof manualReleaseCommandSchema>;
export type ManualReleaseView = Infer<typeof manualReleaseViewSchema>;
export type ManualReleaseRecord = Infer<typeof recordSchema>;
export type ReleaseHandoffBasis = Infer<typeof handoffBasisSchema>;

export function matchManualReleaseRecord(taskId: string, command: ManualReleaseCommand, record: ManualReleaseRecord) {
  const identity = record.taskId === taskId && record.requestId === command.requestId && record.taskVersion === command.version + 1;
  const matches = command.kind === 'handoff' && record.kind === 'handoff'
    ? record.basis.taskId === taskId && record.basisDigest === command.expectedBasisDigest
      && record.preparedBy === command.preparedBy && record.releaseContact === command.releaseContact && record.rollbackPlan === command.rollbackPlan
    : command.kind === 'readback' && record.kind === 'readback' && record.handoffId === command.handoffId
      && record.executionNumber === command.executionNumber && record.recordedBy === command.recordedBy
      && Object.keys(command.declaration).length === Object.keys(record.declaration).length
      && Object.entries(command.declaration).every(([key, value]) => Object.entries(record.declaration).some(([name, saved]) => name === key && saved === value));
  if (!identity || !matches) throw new ContractError('$', '业务交接回执与原请求不一致');
}
