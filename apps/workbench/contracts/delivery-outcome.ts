import { ContractError, integer, requestIdSchema, s, text, type Infer } from './codec.ts';
import { taskSchema } from './workbench.ts';

const id = text();
const version = integer(1);
const sha256 = s.refine(s.string, value => /^[a-f0-9]{64}$/.test(value), 'SHA-256 指纹无效');
const optionalText = (max: number) => s.optional(s.map(
  s.refine(s.string, value => value.length <= max && !value.includes('\0'), '文本超出限制或包含无效字符'),
  value => value.trim(),
));
const executionStatus = s.enum(['succeeded', 'failed', 'unknown']);
const onlineStatus = s.enum(['passed', 'failed', 'unknown']);
const adoptionStatus = s.enum(['adopted', 'not_adopted', 'unknown']);
const feedbackKind = s.enum(['none', 'incident']);
const versionMatchStatus = s.enum(['matched', 'mismatched', 'unknown']);

const executionInputSchema = s.object({
  status: executionStatus,
  operator: optionalText(200),
  executedAt: optionalText(200),
  systemRef: optionalText(1000),
  note: optionalText(5000),
}, true);
const onlineInputSchema = s.object({
  status: onlineStatus,
  verifiedBy: optionalText(200),
  observedAt: optionalText(200),
  evidence: optionalText(5000),
}, true);
const adoptionInputSchema = s.object({
  status: adoptionStatus,
  owner: optionalText(200),
  observedAt: optionalText(200),
  evidence: optionalText(5000),
}, true);
const versionMatchInputSchema = s.object({
  status: versionMatchStatus,
  source: optionalText(500),
  object: optionalText(500),
  version: optionalText(500),
  observedAt: optionalText(200),
  evidence: optionalText(5000),
}, true);
const feedbackInputSchema = s.object({
  kind: feedbackKind,
  incidentId: s.nullable(id),
  note: optionalText(5000),
}, true);

export const deliveryOutcomeCommandSchema = s.object({
  version,
  requestId: requestIdSchema,
  handoffId: id,
  readbackId: s.nullable(id),
  recordedBy: text(200),
  execution: executionInputSchema,
  onlineAcceptance: onlineInputSchema,
  adoption: adoptionInputSchema,
  versionMatch: s.optional(versionMatchInputSchema),
  feedback: feedbackInputSchema,
}, true);

const executionSchema = s.object({
  status: executionStatus,
  operator: s.string,
  executedAt: s.string,
  systemRef: s.string,
  note: s.string,
}, true);
const onlineSchema = s.object({
  status: onlineStatus,
  verifiedBy: s.string,
  observedAt: s.string,
  evidence: s.string,
}, true);
const adoptionSchema = s.object({
  status: adoptionStatus,
  owner: s.string,
  observedAt: s.string,
  evidence: s.string,
}, true);
const versionMatchSchema = s.object({
  status: versionMatchStatus,
  source: s.string,
  object: s.string,
  version: s.string,
  observedAt: s.string,
  evidence: s.string,
}, true);
const feedbackSchema = s.object({
  kind: feedbackKind,
  incidentId: s.nullable(id),
  note: s.string,
}, true);
const recordFields = {
  id, taskId: id, requestId: requestIdSchema, taskVersion: version, scopeVersion: version,
  createdAt: s.string, digest: sha256, handoffId: id, readbackId: s.nullable(id),
  handoffDigest: sha256, readbackDigest: s.nullable(sha256), revisionId: id, artifactDigest: sha256,
  recordedBy: s.string, execution: executionSchema, onlineAcceptance: onlineSchema,
  adoption: adoptionSchema, versionMatch: s.optional(versionMatchSchema), feedback: feedbackSchema,
};
export const deliveryOutcomeSchema = s.object(recordFields, true);
export const deliveryOutcomeViewRecordSchema = s.object({ ...recordFields, current: s.boolean }, true);
const reasons = s.array(s.string, 1);
const deliveryProgressSchema = s.union(
  s.object({
    kind: s.enum(['unavailable', 'handoff-blocked', 'prepare-handoff',
      'results-required', 'results-blocked', 'production-unverified']),
    reasons,
  }),
  s.object({ kind: s.literal('readback-required'), reasons, readbackId: s.nullable(id) }),
);
export const deliveryOutcomeViewSchema = s.object({
  taskId: id, taskVersion: version, readOnly: s.boolean, currentHandoffId: s.nullable(id),
  currentOutcomeId: s.nullable(id), progress: deliveryProgressSchema, outcomes: s.array(deliveryOutcomeViewRecordSchema),
});
export const deliveryOutcomeWriteResultSchema = s.object({
  task: taskSchema, outcome: deliveryOutcomeSchema, reused: s.boolean,
});
export const deliveryOutcomeReceiptSchema = s.object({
  task: taskSchema, outcome: s.nullable(deliveryOutcomeSchema),
});

export type DeliveryOutcomeCommand = Infer<typeof deliveryOutcomeCommandSchema>;
export type DeliveryOutcome = Infer<typeof deliveryOutcomeSchema>;
export type DeliveryOutcomeView = Infer<typeof deliveryOutcomeViewSchema>;
export type DeliveryProgress = Infer<typeof deliveryProgressSchema>;

function sameText(input: string | undefined, saved: string) {
  return (input ?? '') === saved;
}

export function matchDeliveryOutcomeRecord(taskId: string, command: DeliveryOutcomeCommand, record: DeliveryOutcome) {
  const reported = command.versionMatch;
  const saved = record.versionMatch;
  const sameVersionReport = reported && saved ? saved.status === reported.status
    && sameText(reported.source, saved.source) && sameText(reported.object, saved.object)
    && sameText(reported.version, saved.version) && sameText(reported.observedAt, saved.observedAt)
    && sameText(reported.evidence, saved.evidence) : !reported && !saved;
  const identity = record.taskId === taskId && record.requestId === command.requestId
    && record.taskVersion === command.version + 1;
  const matches = record.handoffId === command.handoffId
    && record.readbackId === command.readbackId
    && record.recordedBy === command.recordedBy
    && record.execution.status === command.execution.status
    && sameText(command.execution.operator, record.execution.operator)
    && sameText(command.execution.executedAt, record.execution.executedAt)
    && sameText(command.execution.systemRef, record.execution.systemRef)
    && sameText(command.execution.note, record.execution.note)
    && record.onlineAcceptance.status === command.onlineAcceptance.status
    && sameText(command.onlineAcceptance.verifiedBy, record.onlineAcceptance.verifiedBy)
    && sameText(command.onlineAcceptance.observedAt, record.onlineAcceptance.observedAt)
    && sameText(command.onlineAcceptance.evidence, record.onlineAcceptance.evidence)
    && record.adoption.status === command.adoption.status
    && sameText(command.adoption.owner, record.adoption.owner)
    && sameText(command.adoption.observedAt, record.adoption.observedAt)
    && sameText(command.adoption.evidence, record.adoption.evidence)
    && sameVersionReport
    && record.feedback.kind === command.feedback.kind
    && record.feedback.incidentId === command.feedback.incidentId
    && sameText(command.feedback.note, record.feedback.note);
  if (!identity || !matches) throw new ContractError('$', '交付结果回执与原请求不一致');
}
