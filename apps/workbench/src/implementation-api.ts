import { api, request } from './api';
import { projectArtifact } from './project-scope';
import type { ReviewedPlanSelection } from './implementation-session';
import type { Bundle, ProjectCheckDefinition } from './types';

export interface ImplementationTarget {
  id: string;
  name: string;
  rootPath: string;
  available: boolean;
  error: string | null;
  files: string[];
  readFiles?: string[];
  mode: 'rehearsal-copy';
}

export interface ImplementationFile {
  path: string;
  beforeSha256: string;
  afterSha256: string;
  beforeContent: string;
  afterContent: string;
  rationale: string;
}

interface ReviewedPlanSource {
  analysisRunId: string;
  analysisResultDigest: string;
  reviewRunId: string;
  reviewResultDigest: string;
  decisionIds: string[];
  decisionsDigest: string;
}

export type ReviewedPlanRead =
  | { kind: 'current'; bundle: Bundle; summary: string; analysisSummary: string }
  | { kind: 'blocked'; reason: string; summary?: string };

export interface ImplementationRun {
  id: string;
  taskId: string;
  bundleId: string;
  targetId: string;
  scopeVersion: number;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted';
  applyStatus: 'pending' | 'applying' | 'applied' | 'failed' | 'unknown';
  summary: string | null;
  limitations: string[];
  files: ImplementationFile[];
  inputFiles?: Array<{ path: string; sha256: string; bytes: number; access: 'read' | 'write' }>;
  events: Array<{ type: string; message: string; createdAt: string }>;
  error: { code: string; message: string } | null;
  requestId?: string;
  applyRequestId?: string | null;
  reviewedPlan?: ReviewedPlanSource;
  createdAt: string;
  finishedAt: string | null;
  appliedAt: string | null;
  provider: 'codex';
  hostVersion: string | null;
  model: string | null;
  skillVersion: string | null;
  stale: boolean;
}

export type ImplementationProgress = Pick<ImplementationRun,
  'id' | 'targetId' | 'scopeVersion' | 'status' | 'applyStatus' | 'createdAt' | 'finishedAt' | 'appliedAt' | 'stale'>
  & { fileCount: number };

export interface StartImplementationInput {
  bundleId: string;
  targetId: string;
  requestId: string;
  instruction?: string;
  reviewRunId?: string;
}

export type BrowserScenario = 'demo-list-recovery' | 'demo-mobile-layout';

export type BrowserEvidenceUse =
  | { kind: 'task'; source: 'manual-current' }
  | { kind: 'task'; source: 'task-check'; runId: string; configRevisionId: string; checkVersionId: string }
  | { kind: 'proof'; candidateId: string; proofId: string; side: 'broken' | 'fixed' }
  | { kind: 'unusable'; reason: string };

export interface BrowserVerificationReport {
  schemaVersion?: 1 | 2;
  purpose?: unknown;
  evidenceUse: BrowserEvidenceUse;
  definition?: ProjectCheckDefinition;
  browserIdentity?: unknown;
  id: string;
  taskId: string;
  scopeVersion: number;
  revisionId: string;
  sourceDigest: string;
  targetId: string;
  buildOperationId: string;
  previewOperationId: string;
  artifactDigest: string;
  scenarioId: BrowserScenario;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted';
  outcome: 'passed' | 'failed' | 'unknown';
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  errorCode: string | null;
  error: string | null;
  checks: Array<{ id: string; label: string; passed: boolean; expected: unknown; actual: unknown }>;
  screenshots: Array<{ fileName: string; sha256: string; bytes: number; label: string }>;
  limitations: string[];
  stale: boolean;
}

export type VerificationEntry = Pick<BrowserVerificationReport, 'id' | 'revisionId' | 'scenarioId'>;

const taskPath = (taskId: string) => `/api/tasks/${encodeURIComponent(taskId)}`;
const implementationPath = (taskId: string, runId?: string) =>
  `${taskPath(taskId)}/implementations${runId ? `/${encodeURIComponent(runId)}` : ''}`;
const verificationPath = (taskId: string, reportId?: string) =>
  `${taskPath(taskId)}/browser-verifications${reportId ? `/${encodeURIComponent(reportId)}` : ''}`;

export const implementationApi = {
  async reviewedPlan(taskId: string, selection: ReviewedPlanSelection, signal?: AbortSignal): Promise<ReviewedPlanRead> {
    const [bundle, review, analysis] = await Promise.all([
      api.getBundle(taskId, selection.bundleId, signal),
      api.getRun(taskId, selection.reviewRunId, signal),
      api.getRun(taskId, selection.analysisRunId, signal),
    ]);
    if (!bundle || bundle.taskId !== taskId || bundle.id !== selection.bundleId || bundle.scopeVersion !== selection.scopeVersion
      || !review || review.id !== selection.reviewRunId || review.role !== 'reviewer' || review.parentRunId !== selection.analysisRunId
      || typeof review.result?.summary !== 'string'
      || !analysis || analysis.id !== selection.analysisRunId || analysis.role !== 'analyst' || typeof analysis.result?.summary !== 'string'
      || [review, analysis].some(run => run.taskId !== taskId || run.scopeVersion !== selection.scopeVersion
        || run.bundleId !== bundle.id || run.bundleDigest !== bundle.digest || run.status !== 'succeeded')) {
      return { kind: 'blocked', reason: '原分析、独立检查与上下文包的记录无法对应。' };
    }
    const summary = review.result.summary;
    const staleSource = [bundle, review, analysis].find(record => record.stale || record.freshnessStale);
    if (staleSource) {
      return { kind: 'blocked', reason: staleSource.staleReasons?.[0]?.message || '原分析、检查或上下文包已过期。', summary };
    }
    return { kind: 'current', bundle, summary, analysisSummary: analysis.result.summary };
  },
  async targets(signal?: AbortSignal) {
    return (await request<{ targets: ImplementationTarget[] }>('/api/implementation-targets', { signal })).targets;
  },
  async list(taskId: string, signal?: AbortSignal) {
    return (await request<{ runs: ImplementationRun[] }>(implementationPath(taskId), { signal })).runs;
  },
  async progress(taskId: string, signal?: AbortSignal) {
    return (await request<{ runs: ImplementationProgress[] }>(`${implementationPath(taskId)}?view=progress`, { signal })).runs;
  },
  async get(taskId: string, runId: string, signal?: AbortSignal) {
    return (await request<{ run: ImplementationRun }>(implementationPath(taskId, runId), { signal })).run;
  },
  async start(taskId: string, input: StartImplementationInput) {
    return (await request<{ run: ImplementationRun }>(implementationPath(taskId), {
      method: 'POST', body: JSON.stringify(input),
    })).run;
  },
  async apply(taskId: string, runId: string, requestId: string) {
    return (await request<{ run: ImplementationRun }>(`${implementationPath(taskId, runId)}/apply`, {
      method: 'POST', body: JSON.stringify({ requestId }),
    })).run;
  },
};

export const browserVerificationApi = {
  async list(taskId: string, signal?: AbortSignal) {
    return (await request<{ reports: BrowserVerificationReport[] }>(verificationPath(taskId), { signal })).reports
      .filter(report => report.evidenceUse.kind === 'task');
  },
  async get(taskId: string, reportId: string, signal?: AbortSignal) {
    return (await request<{ report: BrowserVerificationReport }>(verificationPath(taskId, reportId), { signal })).report;
  },
  async start(taskId: string, revisionId: string, scenarioId: BrowserScenario) {
    return (await request<{ report: BrowserVerificationReport; reused: boolean }>(verificationPath(taskId), {
      method: 'POST', body: JSON.stringify({ revisionId, scenarioId }),
    })).report;
  },
  artifact(taskId: string, reportId: string, fileName: string) {
    return projectArtifact(`${verificationPath(taskId, reportId)}/artifacts/${encodeURIComponent(fileName)}`);
  },
};
