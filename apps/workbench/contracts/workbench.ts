import { ContractError, integer, requestIdSchema, s, text, type Infer } from './codec.ts';
import { taskStatuses } from './work-records.ts';
export { receiptRequestIdSchema } from './codec.ts';

const id = text();
const version = integer(1);
const strings = s.array(s.string);
const nullableString = s.nullable(s.string);
export const projectCheckRequestIdSchema = s.refine(s.string, value => /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/.test(value), '项目检查请求标识无效');
export const projectSetupRequestIdSchema = s.refine(text(200), value => /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value), '项目接入请求标识无效');
const projectCheckText = s.refine(s.string, value => Boolean(value.trim()) && value.length <= 2000, '项目检查字段应为非空字符串，且不超过 2000 字符');
const evidenceResultSchema = s.enum(['pass', 'fail', 'unverified']);
export const projectBindingSchema = s.object({ setupId: id, revisionId: id, revision: version, configDigest: id });
const actionSchema = s.object({ id, label: s.string, available: s.optional(s.boolean), description: s.optional(s.string) });
const targetFields = {
  id, name: s.string, rootPath: s.string, expectedBranch: nullableString, baseHead: nullableString,
  origin: s.string, actions: s.array(actionSchema), available: s.boolean, error: nullableString,
};
const revisionSchema = s.object({
  id, taskId: id, targetId: id, bundleId: s.nullable(id), scopeVersion: version, createdAt: s.string,
  baseHead: nullableString, head: nullableString, branch: nullableString, digest: id,
  files: s.array(s.object({ path: s.string, sha256: nullableString, bytes: integer(), deleted: s.optional(s.boolean) })),
  changedFiles: s.array(s.object({ status: s.string, path: s.string })), implementationRef: s.string, stale: s.boolean,
});
export const taskSchema = s.object({
  taskNumber: s.optional(integer(100)),
  id, projectId: id, projectBinding: s.optional(s.nullable(projectBindingSchema)), title: s.string, goal: s.string,
  acceptance: s.string, owner: s.string, source: s.string, status: s.enum(taskStatuses),
  version, scopeVersion: version, createdAt: s.string, updatedAt: s.string,
  contexts: s.array(s.object({ id, title: s.string, source: s.string, notes: s.string, createdAt: s.string })),
  evidence: s.array(s.object({ id, title: s.string, source: s.string, artifactVersion: s.string, result: evidenceResultSchema,
    notes: s.string, scopeVersion: version, stale: s.boolean, createdAt: s.string, origin: s.literal('manual') })),
  decisions: s.array(s.object({ id, question: s.string, context: s.string, answer: nullableString,
    resolvedBy: nullableString, resolvedAt: nullableString, scopeVersion: version, stale: s.boolean, createdAt: s.string })),
  events: s.array(s.object({ id, type: s.string, message: s.string, createdAt: s.string })),
  inspection: s.nullable(s.object({ status: s.enum(['ok', 'unavailable']), head: nullableString, branch: nullableString,
    dirty: s.nullable(s.boolean), changedFiles: s.array(s.object({ status: s.string, path: s.string })), observedAt: s.string, message: s.string })),
});

export const acceptanceStatusSchema = s.enum(['pass', 'fail', 'unverified', 'needs_judgment']);
export const acceptanceEvidenceRefSchema = s.object({ kind: s.enum(['engineering', 'browser', 'manual']), id }, true);
const evidenceFields = { kind: s.enum(['engineering', 'browser', 'manual']), id, title: s.string, summary: s.string,
  result: evidenceResultSchema, origin: s.enum(['recorded', 'manual']), revisionId: id, scopeVersion: version,
  available: s.boolean, reason: nullableString, sha256: s.optional(s.string) };
export const acceptanceEvidenceSchema = s.object(evidenceFields);
export const acceptanceChecklistSchema = s.object({ id, number: version, scopeVersion: version, confirmedAt: s.string,
  confirmedBy: s.string, sourceAcceptance: s.string, items: s.array(s.object({ id, text: s.string }), 1, 50) });
const judgmentFields = { id, checklistId: id, itemId: id, scopeVersion: version, revisionId: id,
  verdict: acceptanceStatusSchema, judgedBy: s.string, rationale: s.string, createdAt: s.string, evidence: s.array(acceptanceEvidenceSchema) };
export const acceptanceJudgmentSchema = s.object(judgmentFields);
export const acceptanceReceiptSchema = s.object({ requestId: requestIdSchema, kind: s.enum(['checklist', 'judgment']), recordId: id, taskVersion: version });
export const acceptanceDataSchema = s.object({
  taskId: id, taskVersion: version, scopeVersion: version, readOnly: s.boolean,
  currentRevision: s.nullable(revisionSchema), checklist: s.nullable(acceptanceChecklistSchema), checklistStale: s.boolean,
  items: s.array(s.object({ id, text: s.string, status: acceptanceStatusSchema, judgment: s.nullable(acceptanceJudgmentSchema), invalidReasons: strings })),
  evidence: s.array(acceptanceEvidenceSchema), checklists: s.array(acceptanceChecklistSchema),
  judgments: s.array(s.object({ ...judgmentFields, effective: s.boolean, invalidReasons: strings })),
  summary: s.object({ total: integer(), pass: integer(), fail: integer(), unverified: integer(), needs_judgment: integer() }),
});
export const confirmAcceptanceInputSchema = s.refine(s.object({ version, requestId: requestIdSchema,
  confirmedBy: text(200), items: s.array(text(2000), 1, 50) }, true),
  input => !input.items.some(item => /[\r\n]/.test(item)) && input.items.join('\n').length <= 10000,
  '每条条件须为单行，清单总长不能超过 10000 字符');
export const judgeAcceptanceInputSchema = s.refine(s.object({ version, requestId: requestIdSchema,
  checklistId: id, itemId: id, revisionId: id, verdict: acceptanceStatusSchema, judgedBy: text(200), rationale: text(5000),
  evidence: s.array(acceptanceEvidenceRefSchema, 0, 30) }, true),
  input => new Set(input.evidence.map(ref => `${ref.kind}:${ref.id}`)).size === input.evidence.length, '不能重复关联同一份证据');
export const acceptanceCommandSchema = s.union(
  s.object({ kind: s.literal('checklist'), input: confirmAcceptanceInputSchema }, true),
  s.object({ kind: s.literal('judgment'), input: judgeAcceptanceInputSchema }, true),
);
export const acceptanceWriteResultSchema = s.object({ task: taskSchema, acceptance: acceptanceDataSchema, receipt: acceptanceReceiptSchema, reused: s.boolean });
export const acceptanceReceiptResultSchema = s.object({ receipt: s.nullable(acceptanceReceiptSchema), task: taskSchema });

export const repairStageSchema = s.enum(['propose', 'apply', 'snapshot', 'verify', 'build', 'preview', 'browser', 'project-checks']);
export const repairStateSchema = s.union(
  s.object({ kind: s.literal('active'), stage: repairStageSchema }),
  s.object({ kind: s.literal('stopping'), requestedAt: s.string }),
  s.object({ kind: s.literal('finished'), outcome: s.enum(['ready_for_acceptance', 'exhausted', 'stopped', 'blocked', 'interrupted']), reason: s.string, errorCode: nullableString }),
);
const failureFields = { kind: s.enum(['engineering', 'browser']), id, record: s.unknown };
export const repairFailureSchema = s.object(failureFields);
export const acceptanceRepairSchema = s.object({
  id, taskId: id, runVersion: version, createdAt: s.string, finishedAt: nullableString,
  state: repairStateSchema, currentRevisionId: s.string, sourceDigest: s.string,
  authorization: s.object({ authorizedBy: s.string, authorizedAt: s.string, maxRounds: s.union(s.literal(1), s.literal(2), s.literal(3)), instruction: s.string,
    checklistId: id, itemId: id, itemText: s.string, seedRevisionId: id, seedSourceDigest: s.string,
    scopeVersion: version, targetId: id, bundleId: id, bundleDigest: s.string, targetFingerprint: s.string,
    projectBindingDigest: s.string, files: strings, readFiles: strings, scenarios: strings,
    failure: s.object({ ...failureFields, evidence: acceptanceEvidenceSchema }) }),
  rounds: s.array(s.object({ number: version, startedAt: s.string, finishedAt: nullableString,
    result: s.enum(['running', 'check_failed', 'technically_passed', 'stopped', 'blocked', 'unknown']), instruction: s.string,
    reason: nullableString, implementationId: nullableString, revisionId: nullableString,
    operationIds: strings, browserReportIds: strings, projectCheckRunIds: s.optional(strings), failure: s.nullable(repairFailureSchema), sourceDigest: s.optional(s.string),
    steps: s.array(s.object({ stage: repairStageSchema, requestId: nullableString, subjectId: nullableString,
      status: s.enum(['intent', 'recorded', 'finished']), result: s.unknown })) })),
});
export const repairOptionsSchema = s.object({ taskVersion: version, checklistId: s.nullable(id), revisionId: s.nullable(id), bundleId: s.nullable(id),
  target: s.nullable(s.object({ ...targetFields, files: strings, readFiles: strings, mode: s.literal('rehearsal-copy') })),
  evidence: s.array(acceptanceEvidenceSchema), reasons: strings,
  activeRepair: s.nullable(s.object({ id, taskId: id, state: repairStateSchema })) });
export const startRepairInputSchema = s.object({ version, requestId: requestIdSchema, checklistId: id, itemId: id, revisionId: id,
  evidence: s.object({ kind: s.enum(['engineering', 'browser']), id }, true), authorizedBy: text(200),
  maxRounds: s.union(s.literal(1), s.literal(2), s.literal(3)),
  instruction: s.optional(s.map(s.refine(s.string, value => value.length <= 2000 && !value.includes('\0'), '补充要求最多 2000 字'), value => value.trim())) }, true);
export const requestIdInputSchema = s.object({ requestId: requestIdSchema }, true);
export const normalizedStartRepairInputSchema = s.map(startRepairInputSchema, input => ({ ...input, instruction: input.instruction || '' }));
export const projectCheckRequestIdInputSchema = s.object({ requestId: projectCheckRequestIdSchema }, true);
export const repairCommandSchema = s.union(s.object({ kind: s.literal('start'), input: startRepairInputSchema }, true),
  s.object({ kind: s.literal('stop'), repairId: id, input: requestIdInputSchema }, true));
export const repairReceiptSchema = s.object({ requestId: requestIdSchema, repairId: id, kind: s.enum(['start', 'stop']) });
export const repairWriteResultSchema = s.object({ repair: acceptanceRepairSchema, reused: s.boolean });
export const repairReceiptResultSchema = s.object({ receipt: s.nullable(repairReceiptSchema), repair: s.nullable(acceptanceRepairSchema) });
export const repairListSchema = s.object({ repairs: s.array(acceptanceRepairSchema) });
export const repairResultSchema = s.object({ repair: acceptanceRepairSchema });

export const projectCheckDefinitionSchema = s.object({ kind: s.literal('registered-browser'), scenarioId: id, implementationDigest: id,
  fixtureId: id, fixtureDigest: id, assertionIds: s.array(id) });
export const projectCheckBuildRefSchema = s.object({ taskId: id, targetId: id, revisionId: id, buildOperationId: id, sourceDigest: id, artifactDigest: id });
export const projectCheckRefSchema = s.object({ checkVersionId: id, candidateId: id, proofId: id, proofDigest: id, definition: projectCheckDefinitionSchema });
export const projectCheckProofSchema = s.object({ id, candidateId: id, requestId: projectCheckRequestIdSchema, version,
  status: s.enum(['running', 'stopping', 'finished']), outcome: s.enum(['proved', 'not-proved', 'unknown']), stage: s.enum(['broken', 'fixed']),
  reportIds: strings, reportDigests: s.record(s.string), brokenReportId: nullableString, fixedReportId: nullableString, digest: nullableString,
  reason: nullableString, createdAt: s.string, finishedAt: nullableString });
export const projectCheckRejectionSchema = s.object({ id, candidateId: id, reason: s.string, createdAt: s.string });
const projectCheckCandidateFields = { id, setupId: id, requestId: projectCheckRequestIdSchema, createdAt: s.string, definition: projectCheckDefinitionSchema,
  source: s.object({ taskId: id, repairId: id, checklistId: id, itemId: id, itemText: s.string, repairDigest: id,
    failedReportId: id, failedReportDigest: id, failedAssertionIds: strings, fixedReportId: id, fixedReportDigest: id,
    broken: projectCheckBuildRefSchema, fixed: projectCheckBuildRefSchema }) };
export const projectCheckCandidateSchema = s.object(projectCheckCandidateFields);
export const projectCheckListCandidateSchema = s.object({ ...projectCheckCandidateFields,
  proofs: s.array(projectCheckProofSchema), rejections: s.array(projectCheckRejectionSchema), adoptedRevisions: s.array(s.object({ id, number: version })) });
export const taskProjectCheckRunSchema = s.object({ id, taskId: id, requestId: projectCheckRequestIdSchema, version,
  status: s.enum(['running', 'stopping', 'finished']), outcome: s.enum(['passed', 'failed', 'unknown']),
  binding: s.nullable(projectBindingSchema), scopeVersion: version, build: projectCheckBuildRefSchema,
  checks: s.array(projectCheckRefSchema), reportIds: strings, reportDigests: s.record(s.string),
  reason: nullableString, createdAt: s.string, finishedAt: nullableString });
export const taskProjectChecksSchema = s.object({ required: s.boolean, checks: s.array(projectCheckRefSchema), binding: s.nullable(projectBindingSchema),
  runs: s.array(taskProjectCheckRunSchema), current: s.nullable(taskProjectCheckRunSchema), blockedReasons: strings });
const readinessSchema = s.object({ id, label: s.string, status: s.enum(['ready', 'blocked', 'registered']), message: s.string });
const provenanceSchema = s.object({ field: s.string, source: s.string, reference: s.string, description: s.string });
export const effectiveProjectConfigSchema = s.object({
  project: s.object({ id, name: s.string, rootPath: s.string, repository: s.string }),
  context: s.object({ targetId: id, includePaths: strings }),
  runtime: s.nullable(s.object({ host: s.object({ id, version: nullableString }), model: nullableString,
    roles: s.array(s.object({ id, skillVersion: s.string })), fingerprint: s.string })),
  agents: s.array(s.object({ role: s.enum(['analyst', 'reviewer']), name: s.string, capabilityId: s.string, hostId: nullableString, model: nullableString, skillVersion: nullableString })),
  skills: s.array(s.object({ id, name: s.string, version: nullableString, mode: s.enum(['analysis-only', 'manual-only']) })),
  engineering: s.object({ targetId: id, actions: s.array(actionSchema), tools: s.array(s.object({ id, executable: s.string })), projectChecks: s.optional(s.array(projectCheckRefSchema)) }),
  release: s.object({ local: s.unknown, shipyard: s.unknown }), feedback: s.object({ kubernetes: s.unknown }),
});
const setupRevisionFields = { id, number: version, configDigest: id,
    maintainer: s.object({ name: s.string, note: s.optional(s.string), declaration: s.literal('local-operator') }), createdAt: s.string,
    config: effectiveProjectConfigSchema, provenance: s.array(provenanceSchema) };
export const projectSetupRevisionSchema = s.object({ ...setupRevisionFields, setupId: id });
export const projectSetupSchema = s.object({ id, name: s.string, status: s.enum(['unconfigured', 'active', 'disabled']),
  revision: s.nullable(s.object(setupRevisionFields)),
  check: s.object({ configDigest: nullableString, ready: s.boolean, status: s.enum(['ready', 'blocked']), checks: s.array(readinessSchema),
    config: s.nullable(effectiveProjectConfigSchema), provenance: s.array(provenanceSchema), checkedAt: s.string }),
  disabledReason: s.optional(nullableString) });
export const projectCheckAdoptionSchema = s.object({ setupId: id, candidateId: id, proofId: id, baseRevisionId: nullableString,
  configDigest: id, config: effectiveProjectConfigSchema, checkRef: projectCheckRefSchema, ready: s.boolean, checks: s.array(readinessSchema),
  adoptions: s.array(s.object({ candidateId: id, proofId: id, proofDigest: id, scenarioId: id, itemText: s.string, taskId: id, repairId: id, replaces: strings })),
  missingReplacements: s.array(s.object({ candidateId: id, taskId: id, repairId: id, scenarioId: id, itemText: s.string, reason: s.string })) });
export const proposeProjectCheckInputSchema = s.object({ repairId: projectCheckText, requestId: projectCheckRequestIdSchema }, true);
export const rejectProjectCheckInputSchema = s.object({ requestId: projectCheckRequestIdSchema, reason: projectCheckText }, true);
export const runTaskProjectChecksInputSchema = s.object({ revisionId: projectCheckText, requestId: projectCheckRequestIdSchema }, true);
export const activateProjectSetupInputSchema = s.object({ requestId: projectSetupRequestIdSchema, expectedConfigDigest: text(64),
  expectedActiveRevisionId: s.optional(s.nullable(text(200))), checkAdoption: s.optional(s.nullable(s.object({ candidateId: text(200), proofId: text(200) }, true))),
  maintainer: s.object({ name: text(200), note: s.optional(s.union(s.literal(''), text(2000))) }, true) }, true);
export const normalizedActivateProjectSetupInputSchema = s.map(activateProjectSetupInputSchema, input => ({ ...input,
  checkAdoption: input.checkAdoption ?? null, maintainer: { ...input.maintainer, note: input.maintainer.note ?? '' } }));
export const projectCheckCommandSchema = s.union(
  s.object({ kind: s.literal('propose'), taskId: id, input: proposeProjectCheckInputSchema }, true),
  s.object({ kind: s.literal('prove'), candidateId: id, input: projectCheckRequestIdInputSchema }, true),
  s.object({ kind: s.literal('stop-proof'), candidateId: id, proofId: id, input: projectCheckRequestIdInputSchema }, true),
  s.object({ kind: s.literal('reject'), candidateId: id, input: rejectProjectCheckInputSchema }, true),
  s.object({ kind: s.literal('activate'), setupId: id, input: activateProjectSetupInputSchema }, true),
  s.object({ kind: s.literal('run'), taskId: id, input: runTaskProjectChecksInputSchema }, true),
  s.object({ kind: s.literal('stop-run'), taskId: id, runId: id, input: projectCheckRequestIdInputSchema }, true),
);
export const projectCheckCandidatesSchema = s.object({ candidates: s.array(projectCheckListCandidateSchema) });
export const projectCheckCandidateResultSchema = s.object({ candidate: projectCheckCandidateSchema, reused: s.boolean });
export const projectCheckProofResultSchema = s.object({ proof: projectCheckProofSchema, reused: s.boolean });
export const projectCheckRejectionResultSchema = s.object({ rejection: projectCheckRejectionSchema, reused: s.boolean });
export const projectCheckRunResultSchema = s.object({ run: taskProjectCheckRunSchema, reused: s.boolean });
export const projectSetupWriteResultSchema = s.object({ setup: projectSetupSchema, revision: projectSetupRevisionSchema, reused: s.boolean });
export const projectCheckReceiptSchema = s.union(
  s.object({ requestId: projectCheckRequestIdSchema, action: s.literal('propose'), subjectId: id, result: projectCheckCandidateSchema }),
  s.object({ requestId: projectCheckRequestIdSchema, action: s.enum(['prove', 'stop-proof']), subjectId: id, result: projectCheckProofSchema }),
  s.object({ requestId: projectCheckRequestIdSchema, action: s.literal('reject'), subjectId: id, result: projectCheckRejectionSchema }),
  s.object({ requestId: projectCheckRequestIdSchema, action: s.enum(['run', 'stop-run']), subjectId: id, result: taskProjectCheckRunSchema }),
);
export const projectCheckReceiptResultSchema = s.object({ receipt: s.nullable(projectCheckReceiptSchema) });

export type AcceptanceCommand = Infer<typeof acceptanceCommandSchema>;
export type RepairCommand = Infer<typeof repairCommandSchema>;
export type ProjectCheckCommand = Infer<typeof projectCheckCommandSchema>;

const requireMatch = (valid: boolean, message = '响应与原请求的任务、命令或对象不一致'): void => {
  if (!valid) throw new ContractError('$', message);
};

export function matchAcceptanceReceipt(taskId: string, command: AcceptanceCommand, value: unknown) {
  const result = acceptanceReceiptResultSchema.parse(value);
  requireMatch(result.task.id === taskId);
  if (result.receipt) requireMatch(result.receipt.requestId === command.input.requestId && result.receipt.kind === command.kind
    && result.receipt.taskVersion === command.input.version + 1 && result.receipt.taskVersion <= result.task.version);
  return result;
}

export function matchAcceptanceWrite(taskId: string, command: AcceptanceCommand, value: unknown) {
  const result = acceptanceWriteResultSchema.parse(value);
  matchAcceptanceReceipt(taskId, command, result);
  requireMatch(result.acceptance.taskId === taskId && result.acceptance.taskVersion === result.task.version
    && (!result.acceptance.currentRevision || result.acceptance.currentRevision.taskId === taskId));
  const record = command.kind === 'checklist' ? result.acceptance.checklists.find(row => row.id === result.receipt.recordId)
    : result.acceptance.judgments.find(row => row.id === result.receipt.recordId);
  requireMatch(Boolean(record), '回执未对应响应中的验收记录');
  if (command.kind === 'checklist') {
    const checklist = result.acceptance.checklists.find(row => row.id === result.receipt.recordId);
    requireMatch(Boolean(checklist && checklist.confirmedBy === command.input.confirmedBy
      && JSON.stringify(checklist.items.map(row => row.text)) === JSON.stringify(command.input.items)));
  } else {
    const judgment = result.acceptance.judgments.find(row => row.id === result.receipt.recordId);
    requireMatch(Boolean(judgment && judgment.checklistId === command.input.checklistId && judgment.itemId === command.input.itemId
      && judgment.revisionId === command.input.revisionId && judgment.verdict === command.input.verdict
      && judgment.judgedBy === command.input.judgedBy && judgment.rationale === command.input.rationale
      && JSON.stringify(judgment.evidence.map(row => ({ kind: row.kind, id: row.id }))) === JSON.stringify(command.input.evidence)));
  }
  return result;
}

export function matchRepair(taskId: string, command: RepairCommand, value: unknown) {
  const repair = acceptanceRepairSchema.parse(value);
  requireMatch(repair.taskId === taskId);
  if (command.kind === 'stop') requireMatch(repair.id === command.repairId);
  else {
    const auth = repair.authorization;
    requireMatch(auth.checklistId === command.input.checklistId && auth.itemId === command.input.itemId
      && auth.seedRevisionId === command.input.revisionId && auth.failure.kind === command.input.evidence.kind
      && auth.failure.id === command.input.evidence.id && auth.authorizedBy === command.input.authorizedBy
      && auth.maxRounds === command.input.maxRounds && auth.instruction === (command.input.instruction || ''));
  }
  return repair;
}

export function matchRepairReceipt(taskId: string, command: RepairCommand, value: unknown) {
  const result = repairReceiptResultSchema.parse(value);
  requireMatch((result.receipt === null) === (result.repair === null), '返修回执与记录必须同时存在');
  if (!result.receipt || !result.repair) return null;
  requireMatch(result.receipt.requestId === command.input.requestId && result.receipt.kind === command.kind
    && result.receipt.repairId === result.repair.id);
  return matchRepair(taskId, command, result.repair);
}

export function matchProjectCheckWrite(command: ProjectCheckCommand, value: unknown) {
  switch (command.kind) {
    case 'propose': {
      const result = projectCheckCandidateResultSchema.parse(value);
      requireMatch(result.candidate.source.taskId === command.taskId && result.candidate.source.repairId === command.input.repairId
        && result.candidate.source.broken.taskId === command.taskId && result.candidate.source.fixed.taskId === command.taskId);
      return result;
    }
    case 'prove': case 'stop-proof': {
      const result = projectCheckProofResultSchema.parse(value);
      requireMatch(result.proof.candidateId === command.candidateId
        && (command.kind === 'stop-proof' ? result.proof.id === command.proofId : result.proof.requestId === command.input.requestId));
      return result;
    }
    case 'reject': {
      const result = projectCheckRejectionResultSchema.parse(value);
      requireMatch(result.rejection.candidateId === command.candidateId && result.rejection.reason === command.input.reason);
      return result;
    }
    case 'activate': {
      const result = projectSetupWriteResultSchema.parse(value);
      requireMatch(result.setup.id === command.setupId && result.revision.setupId === command.setupId
        && result.revision.configDigest === command.input.expectedConfigDigest);
      const adoption = command.input.checkAdoption;
      if (adoption) requireMatch(Boolean(result.revision.config.engineering.projectChecks?.some(check =>
        check.candidateId === adoption.candidateId && check.proofId === adoption.proofId)));
      return result;
    }
    case 'run': case 'stop-run': {
      const result = projectCheckRunResultSchema.parse(value);
      requireMatch(result.run.taskId === command.taskId && result.run.build.taskId === command.taskId
        && (command.kind === 'stop-run' ? result.run.id === command.runId
          : result.run.requestId === command.input.requestId && result.run.build.revisionId === command.input.revisionId));
      return result;
    }
  }
}

export function matchProjectCheckReceipt(command: Exclude<ProjectCheckCommand, { kind: 'activate' }>, value: unknown) {
  const { receipt } = projectCheckReceiptResultSchema.parse(value);
  if (!receipt) return null;
  requireMatch(receipt.requestId === command.input.requestId && receipt.action === command.kind && receipt.subjectId === receipt.result.id);
  const field = command.kind === 'propose' ? 'candidate' : command.kind === 'reject' ? 'rejection'
    : command.kind === 'run' || command.kind === 'stop-run' ? 'run' : 'proof';
  matchProjectCheckWrite(command, { [field]: receipt.result, reused: true });
  return receipt;
}
