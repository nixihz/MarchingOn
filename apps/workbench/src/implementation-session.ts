import { integer, requestIdSchema, s, text, type Infer, type Schema } from '../contracts/codec.ts';
export type { ImplementationEntry } from '../contracts/workflow-next-step.ts';
import type { ImplementationRun, StartImplementationInput } from './implementation-api';
import { projectKey } from './project-scope.ts';

const reviewedPlanSchema = s.object({
  scopeVersion: integer(1),
  bundleId: text(128),
  reviewRunId: text(128),
  analysisRunId: text(128),
}, true);
export type ReviewedPlanSelection = Infer<typeof reviewedPlanSchema>;

const startInputSchema: Schema<StartImplementationInput> = s.object({
  bundleId: text(128),
  targetId: text(128),
  requestId: requestIdSchema,
  instruction: s.optional(s.string),
  reviewRunId: s.optional(text(128)),
}, true);
const pendingApplySchema = s.object({ kind: s.literal('apply'), runId: text(128), requestId: requestIdSchema }, true);
const pendingSchema = s.union(
  s.object({
    kind: s.literal('start'),
    input: startInputSchema,
    draft: s.optional(s.object({ scopeVersion: integer(1), revision: text(128), repairSource: s.string }, true)),
  }, true),
  pendingApplySchema,
);
export type PendingImplementation = Infer<typeof pendingSchema>;

const planKey = (taskId: string) => projectKey(`marchingon.implementation-plan.v1.${taskId}`);
const pendingKey = (taskId: string) => projectKey(`marchingon.pending-implementation.v1.${taskId}`);
const pendingApplyKey = (taskId: string) => projectKey(`marchingon.pending-implementation-apply.v1.${taskId}`);
const selectedKey = (taskId: string) => projectKey(`marchingon.implementation-run.v1.${taskId}`);

function read<T>(key: string, schema: Schema<T>, persistent = false): T | null {
  try {
    const value = (persistent ? localStorage : sessionStorage).getItem(key);
    return value === null ? null : schema.parse(JSON.parse(value));
  } catch { return null; }
}

export const readReviewedPlan = (taskId: string) => read(planKey(taskId), reviewedPlanSchema);
export function saveReviewedPlan(taskId: string, selection: ReviewedPlanSelection | null) {
  if (selection) sessionStorage.setItem(planKey(taskId), JSON.stringify(selection));
  else sessionStorage.removeItem(planKey(taskId));
}

export const readImplementationRunId = (taskId: string) => read(selectedKey(taskId), s.string);
export function saveImplementationRunId(taskId: string, runId: string) {
  sessionStorage.setItem(selectedKey(taskId), JSON.stringify(runId));
}

const readPendingApply = (taskId: string) => read(pendingApplyKey(taskId), pendingApplySchema, true);
const readTabPending = (taskId: string) => read(pendingKey(taskId), pendingSchema);
export const readPendingImplementation = (taskId: string) => readPendingApply(taskId) ?? readTabPending(taskId);

export function restorePendingImplementation(taskId: string) {
  const persistent = readPendingApply(taskId);
  if (persistent) return persistent;
  const saved = readTabPending(taskId);
  if (saved?.kind === 'apply') {
    try {
      savePendingImplementation(taskId, saved);
      sessionStorage.removeItem(pendingKey(taskId));
    } catch {}
  }
  return saved;
}

export function savePendingImplementation(taskId: string, command: PendingImplementation) {
  if (command.kind === 'apply') localStorage.setItem(pendingApplyKey(taskId), JSON.stringify(command));
  else sessionStorage.setItem(pendingKey(taskId), JSON.stringify(command));
}

export const implementationRequestId = (command: PendingImplementation) => command.kind === 'start' ? command.input.requestId : command.requestId;
export function sameImplementationRequest(saved: PendingImplementation | null, command: PendingImplementation) {
  return saved !== null && saved.kind === command.kind && implementationRequestId(saved) === implementationRequestId(command)
    && (saved.kind !== 'apply' || (command.kind === 'apply' && saved.runId === command.runId));
}

export function clearPendingImplementation(taskId: string, command: PendingImplementation) {
  try {
    if (sameImplementationRequest(readTabPending(taskId), command)) sessionStorage.removeItem(pendingKey(taskId));
  } catch {}
  try {
    if (sameImplementationRequest(readPendingApply(taskId), command)) localStorage.removeItem(pendingApplyKey(taskId));
  } catch {}
}

export function matchesImplementationReceipt(taskId: string, command: PendingImplementation, run: ImplementationRun) {
  if (!run || run.taskId !== taskId) return false;
  if (command.kind === 'apply') return run.id === command.runId && run.applyRequestId === command.requestId;
  return run.requestId === command.input.requestId && run.bundleId === command.input.bundleId
    && run.targetId === command.input.targetId && run.reviewedPlan?.reviewRunId === command.input.reviewRunId
    && (!command.draft || run.scopeVersion === command.draft.scopeVersion);
}
