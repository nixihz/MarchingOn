import * as contracts from '../contracts/workbench.ts';
import { pageProjectId } from './project-scope.ts';
import { createWorkspaceSchema, linkWorkspaceSchema } from '../contracts/workspaces.ts';
import { accessChangeSchema, accessEventSchema, accessViewSchema, type AccessChange } from '../contracts/project-access.ts';
import { currentUserSchema } from '../contracts/current-user.ts';
import { contextTargetOptionsSchema } from '../contracts/context-targets.ts';
import {
  createProjectImportSchema, projectImportReceiptSchema, projectImportsSchema, projectImportResultSchema, disabledProjectImportSchema,
  type CreateProjectImport,
} from '../contracts/project-imports.ts';
import {
  createMcpTokenSchema, issuedMcpTokenSchema, listMcpTokensSchema, revokedMcpTokenSchema, type CreateMcpToken,
} from '../contracts/mcp-token.ts';
import { ContractError, isRecord, type Schema } from '../contracts/codec.ts';
import {
  manualReleaseCommandSchema, manualReleaseReceiptSchema, manualReleaseViewSchema, manualReleaseWriteResultSchema,
  matchManualReleaseRecord, type ManualReleaseCommand, type ManualReleaseRecord,
} from '../contracts/manual-release.ts';
import {
  deliveryOutcomeCommandSchema, deliveryOutcomeReceiptSchema, deliveryOutcomeViewSchema,
  deliveryOutcomeWriteResultSchema, matchDeliveryOutcomeRecord,
  type DeliveryOutcomeCommand,
} from '../contracts/delivery-outcome.ts';
import {
  quiverReadbackCommandSchema, quiverReadbackReceiptSchema, quiverReadbackViewSchema, quiverReadbackWriteResultSchema,
  matchQuiverReadbackRecord, type QuiverReadbackCommand, type QuiverReadbackReceipt,
} from '../contracts/quiver-readback.ts';
import type {
  ActivateProjectSetupInput, ProjectCheckCandidate, ProjectCheckProof, ProjectCheckAdoption, TaskProjectChecks, TaskProjectCheckRun,
  AcceptanceRepair, RepairOptions, StartRepairInput, RepairReceipt,
  AcceptanceData, AcceptanceReceipt, AcceptanceWriteResult, ConfirmAcceptanceInput, JudgeAcceptanceInput,
  ProjectSetup,
  TaskEffectiveConfig,
  AdoptTaskConfigInput,
  AddContextInput,
  AddDecisionInput,
  AddEvidenceInput,
  ShipyardRunInspection,
  ShipyardRuns,
  ShipyardTargets,
  Bundle,
  Capabilities,
  ContextSource,
  ContextAssembly,
  CreateContextAssemblyInput,
  ApplyContextAssemblyInput,
  CreateBundleInput,
  CreateFeedbackInput,
  CreateReverificationInput,
  CreateRevisionInput,
  CreateTaskInput,
  CreateSignalInput,
  CreateExecutionPlanInput,
  CreateInvestigationInput,
  ImportBrowserInvestigationInput,
  CreateReleaseLinkInput,
  CreateReleaseManifestInput,
  EngineeringData,
  CrossProjectPlan,
  ExecutionClaim,
  ExecutionPlanDetail,
  ExecutionProject,
  ExecutionResource,
  Incident,
  IncidentData,
  IncidentReverification,
  InvestigationEvidence,
  ObservationSource,
  PlanAttempt,
  PlanRecipe,
  RegisteredExecutor,
  ExecutionTarget,
  CodetreeDiscovery,
  PatchTaskInput,
  ProjectDirectory,
  ReleaseCapabilities,
  ReleaseData,
  ReleaseLink,
  ReleaseManifest,
  ReleaseObservation,
  ReleasePreflight,
  RouteSignalInput,
  ResolveDecisionInput,
  Run,
  StartRunInput,
  StartEngineeringOperationInput,
  Task,
  SignalObservation,
  SignalAssociation,
  KnowledgeSource,
  KnowledgeImpact,
  CapabilityCatalog,
  CapabilityVersion,
  CapabilityEvaluation,
  CapabilityGrade,
  ProjectTemplate,
  TemplateDraftInput,
  TemplateInstance,
  BuilderOnboarding,
} from './types';

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

async function checkedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('Accept', 'application/json');
  const method = (init.method ?? 'GET').toUpperCase();
  const projectId = pageProjectId();
  if (projectId && !(path === '/api/projects' && method === 'GET') && path !== '/api/teams' && path !== '/api/me' && !path.startsWith('/api/mcp-tokens')) {
    headers.set('X-MarchingOn-Project', projectId);
  }
  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('Content-Type', 'application/json');
    headers.set('X-MarchingOn-Client', 'workbench');
  }

  let response: Response;
  try {
    response = await fetch(path, { ...init, headers });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'NETWORK_ERROR', '无法连接本地工作台服务。请确认服务正在运行后重试。');
  }

  if (!response.ok) {
    let value: unknown;
    try { value = await response.json(); } catch { value = undefined; }
    const error = isRecord(value) && isRecord(value.error) ? value.error : undefined;
    if (projectId && error?.code === 'project_forbidden' && path !== '/api/tasks' && path !== '/api/projects') {
      window.dispatchEvent(new Event('marchingon:check-project-access'));
    }
    throw new ApiError(response.status, typeof error?.code === 'string' ? error.code : 'HTTP_ERROR',
      typeof error?.message === 'string' ? error.message : `请求未完成（${response.status}），请重试。`);
  }

  return response;
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await checkedFetch(path, init);
  try {
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(response.status, 'INVALID_RESPONSE', '服务返回了无法读取的结果，请刷新后重试。');
  }
}

function parseInput<T>(schema: Schema<T>, value: unknown): T {
  try { return schema.parse(value); }
  catch (error) {
    if (error instanceof ContractError) throw new ApiError(400, 'INVALID_INPUT', error.message);
    throw error;
  }
}
function requireIdentity(valid: boolean) {
  if (!valid) throw new ContractError('$', '响应与原请求对象不一致');
}
async function contractRequest<T>(path: string, init: RequestInit, parse: (value: unknown) => T): Promise<T> {
  const response = await checkedFetch(path, init);
  try { const value: unknown = await response.json(); return parse(value); }
  catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(response.status, 'INVALID_RESPONSE', '服务返回的结果不完整或与原请求不一致，请核对同一次请求。');
  }
}

const taskPath = (id: string) => `/api/tasks/${encodeURIComponent(id)}`;
const body = (input: unknown) => JSON.stringify(input);
function checkQuiverReceipt(taskId: string, command: QuiverReadbackCommand, result: QuiverReadbackReceipt) {
  requireIdentity(result.task.id === taskId && (!result.record || (
    result.task.version > command.version && result.record.scopeVersion <= result.task.scopeVersion)));
  if (result.record) matchQuiverReadbackRecord(taskId, command, result.record);
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadReleaseHandoff(handoff: Extract<ManualReleaseRecord, { kind: 'handoff' }>) {
  downloadBlob(new Blob([JSON.stringify(handoff, null, 2)], { type: 'application/json' }),
    `marchingon-handoff-${handoff.id.replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
}

export const api = {
  getCurrentUser(signal?: AbortSignal) {
    return contractRequest('/api/me', { signal, cache: 'no-store', redirect: 'error' }, value => currentUserSchema.parse(value));
  },
  listMcpTokens(signal?: AbortSignal) {
    return contractRequest('/api/mcp-tokens', { signal, cache: 'no-store', redirect: 'error' }, value => listMcpTokensSchema.parse(value));
  },
  createMcpToken(input: CreateMcpToken) {
    return contractRequest('/api/mcp-tokens', { method: 'POST', body: body(parseInput(createMcpTokenSchema, input)),
      cache: 'no-store', redirect: 'error' }, value => {
      const result = issuedMcpTokenSchema.parse(value);
      requireIdentity(result.credential.name === input.name.trim());
      return result;
    });
  },
  revokeMcpToken(id: string) {
    return contractRequest(`/api/mcp-tokens/${encodeURIComponent(id)}`, { method: 'DELETE', body: body({}),
      cache: 'no-store', redirect: 'error' }, value => revokedMcpTokenSchema.parse(value));
  },
  getProjectChecks(setupId: string, signal?: AbortSignal): Promise<{ candidates: ProjectCheckCandidate[] }> {
    return contractRequest(`/api/project-setups/${encodeURIComponent(setupId)}/checks`, { signal }, value => {
      const result = contracts.projectCheckCandidatesSchema.parse(value);
      requireIdentity(result.candidates.every(row => row.setupId === setupId)); return result;
    });
  },
  proposeProjectCheck(taskId: string, input: { repairId: string; requestId: string }) {
    const command = parseInput(contracts.projectCheckCommandSchema, { kind: 'propose', taskId, input });
    return contractRequest(`${taskPath(taskId)}/project-check-candidates`, { method: 'POST', body: body(input) }, value => {
      const result = contracts.projectCheckCandidateResultSchema.parse(value); contracts.matchProjectCheckWrite(command, result); return result;
    });
  },
  proveProjectCheck(candidateId: string, input: { requestId: string }): Promise<{ proof: ProjectCheckProof; reused: boolean }> {
    const command = parseInput(contracts.projectCheckCommandSchema, { kind: 'prove', candidateId, input });
    return contractRequest(`/api/project-check-candidates/${encodeURIComponent(candidateId)}/proofs`, { method: 'POST', body: body(input) }, value => {
      const result = contracts.projectCheckProofResultSchema.parse(value); contracts.matchProjectCheckWrite(command, result); return result;
    });
  },
  stopProjectCheckProof(candidateId: string, proofId: string, input: { requestId: string }): Promise<{ proof: ProjectCheckProof; reused: boolean }> {
    const command = parseInput(contracts.projectCheckCommandSchema, { kind: 'stop-proof', candidateId, proofId, input });
    return contractRequest(`/api/project-check-candidates/${encodeURIComponent(candidateId)}/proofs/${encodeURIComponent(proofId)}/stop`, { method: 'POST', body: body(input) }, value => {
      const result = contracts.projectCheckProofResultSchema.parse(value); contracts.matchProjectCheckWrite(command, result); return result;
    });
  },
  rejectProjectCheck(candidateId: string, input: { requestId: string; reason: string }): Promise<{ rejection: ProjectCheckCandidate['rejections'][number]; reused: boolean }> {
    const command = parseInput(contracts.projectCheckCommandSchema, { kind: 'reject', candidateId, input });
    return contractRequest(`/api/project-check-candidates/${encodeURIComponent(candidateId)}/reject`, { method: 'POST', body: body(input) }, value => {
      const result = contracts.projectCheckRejectionResultSchema.parse(value); contracts.matchProjectCheckWrite(command, result); return result;
    });
  },
  getProjectCheckAdoption(setupId: string, candidateId: string, signal?: AbortSignal): Promise<ProjectCheckAdoption> {
    return contractRequest(`/api/project-setups/${encodeURIComponent(setupId)}/check-adoptions/${encodeURIComponent(candidateId)}`, { signal }, value => {
      const result = contracts.projectCheckAdoptionSchema.parse(value); requireIdentity(result.setupId === setupId && result.candidateId === candidateId); return result;
    });
  },
  getProjectCheckReceipt(requestId: string) {
    return contractRequest(`/api/project-check-requests/${encodeURIComponent(requestId)}`, {}, value => {
      const result = contracts.projectCheckReceiptResultSchema.parse(value);
      requireIdentity(result.receipt === null || result.receipt.requestId === requestId); return result;
    });
  },
  getTaskProjectChecks(taskId: string, signal?: AbortSignal): Promise<TaskProjectChecks> {
    return contractRequest(`${taskPath(taskId)}/project-check-runs`, { signal }, value => {
      const result = contracts.taskProjectChecksSchema.parse(value);
      requireIdentity(result.runs.every(row => row.taskId === taskId && row.build.taskId === taskId)
        && (!result.current || result.current.taskId === taskId && result.current.build.taskId === taskId)); return result;
    });
  },
  runTaskProjectChecks(taskId: string, input: { revisionId: string; requestId: string }): Promise<{ run: TaskProjectCheckRun; reused: boolean }> {
    const command = parseInput(contracts.projectCheckCommandSchema, { kind: 'run', taskId, input });
    return contractRequest(`${taskPath(taskId)}/project-check-runs`, { method: 'POST', body: body(input) }, value => {
      const result = contracts.projectCheckRunResultSchema.parse(value); contracts.matchProjectCheckWrite(command, result); return result;
    });
  },
  stopTaskProjectChecks(taskId: string, runId: string, input: { requestId: string }): Promise<{ run: TaskProjectCheckRun; reused: boolean }> {
    const command = parseInput(contracts.projectCheckCommandSchema, { kind: 'stop-run', taskId, runId, input });
    return contractRequest(`${taskPath(taskId)}/project-check-runs/${encodeURIComponent(runId)}/stop`, { method: 'POST', body: body(input) }, value => {
      const result = contracts.projectCheckRunResultSchema.parse(value); contracts.matchProjectCheckWrite(command, result); return result;
    });
  },
  getRepairOptions(taskId: string, signal?: AbortSignal): Promise<RepairOptions> {
    return contractRequest(`${taskPath(taskId)}/acceptance/repair-options`, { signal }, value => contracts.repairOptionsSchema.parse(value));
  },
  listAcceptanceRepairs(taskId: string, signal?: AbortSignal): Promise<{ repairs: AcceptanceRepair[] }> {
    return contractRequest(`${taskPath(taskId)}/acceptance/repairs`, { signal }, value => {
      const result = contracts.repairListSchema.parse(value); requireIdentity(result.repairs.every(row => row.taskId === taskId)); return result;
    });
  },
  getAcceptanceRepair(taskId: string, id: string): Promise<{ repair: AcceptanceRepair }> {
    return contractRequest(`${taskPath(taskId)}/acceptance/repairs/${encodeURIComponent(id)}`, {}, value => {
      const result = contracts.repairResultSchema.parse(value); requireIdentity(result.repair.taskId === taskId && result.repair.id === id); return result;
    });
  },
  startAcceptanceRepair(taskId: string, input: StartRepairInput): Promise<{ repair: AcceptanceRepair; reused: boolean }> {
    const command = parseInput(contracts.repairCommandSchema, { kind: 'start', input });
    return contractRequest(`${taskPath(taskId)}/acceptance/repairs`, { method: 'POST', body: body(input) }, value => {
      const result = contracts.repairWriteResultSchema.parse(value); contracts.matchRepair(taskId, command, result.repair); return result;
    });
  },
  stopAcceptanceRepair(taskId: string, id: string, input: { requestId: string }): Promise<{ repair: AcceptanceRepair; reused: boolean }> {
    const command = parseInput(contracts.repairCommandSchema, { kind: 'stop', repairId: id, input });
    return contractRequest(`${taskPath(taskId)}/acceptance/repairs/${encodeURIComponent(id)}/stop`, { method: 'POST', body: body(input) }, value => {
      const result = contracts.repairWriteResultSchema.parse(value); contracts.matchRepair(taskId, command, result.repair); return result;
    });
  },
  getRepairReceipt(taskId: string, requestId: string): Promise<{ receipt: RepairReceipt | null; repair: AcceptanceRepair | null }> {
    return contractRequest(`${taskPath(taskId)}/acceptance/repair-requests/${encodeURIComponent(requestId)}`, {}, value => {
      const result = contracts.repairReceiptResultSchema.parse(value);
      requireIdentity((result.receipt === null && result.repair === null) || Boolean(result.receipt && result.repair
        && result.receipt.requestId === requestId && result.receipt.repairId === result.repair.id && result.repair.taskId === taskId)); return result;
    });
  },
  getAcceptance(taskId: string, signal?: AbortSignal): Promise<AcceptanceData> {
    return contractRequest(`${taskPath(taskId)}/acceptance`, { signal }, value => {
      const result = contracts.acceptanceDataSchema.parse(value); requireIdentity(result.taskId === taskId
        && (!result.currentRevision || result.currentRevision.taskId === taskId)); return result;
    });
  },
  confirmAcceptance(taskId: string, input: ConfirmAcceptanceInput): Promise<AcceptanceWriteResult> {
    const command = parseInput(contracts.acceptanceCommandSchema, { kind: 'checklist', input });
    return contractRequest(`${taskPath(taskId)}/acceptance/checklists`, { method: 'POST', body: body(input) }, value => contracts.matchAcceptanceWrite(taskId, command, value));
  },
  judgeAcceptance(taskId: string, input: JudgeAcceptanceInput): Promise<AcceptanceWriteResult> {
    const command = parseInput(contracts.acceptanceCommandSchema, { kind: 'judgment', input });
    return contractRequest(`${taskPath(taskId)}/acceptance/judgments`, { method: 'POST', body: body(input) }, value => contracts.matchAcceptanceWrite(taskId, command, value));
  },
  getAcceptanceReceipt(taskId: string, requestId: string): Promise<{ receipt: AcceptanceReceipt | null; task: Task }> {
    return contractRequest(`${taskPath(taskId)}/acceptance/requests/${encodeURIComponent(requestId)}`, {}, value => {
      const result = contracts.acceptanceReceiptResultSchema.parse(value);
      requireIdentity(result.task.id === taskId && (!result.receipt || result.receipt.requestId === requestId && result.receipt.taskVersion <= result.task.version)); return result;
    });
  },

  async listProjectImports(signal?: AbortSignal) {
    return (await contractRequest('/api/project-imports', { signal }, value => projectImportsSchema.parse(value))).projects;
  },

  async createProjectImport(input: CreateProjectImport) {
    return contractRequest('/api/project-imports', { method: 'POST', body: body(parseInput(createProjectImportSchema, input)) },
      value => projectImportResultSchema.parse(value));
  },

  async readProjectImportReceipt(requestId: string) {
    return contractRequest(`/api/project-imports/requests/${encodeURIComponent(requestId)}`, {},
      value => projectImportReceiptSchema.parse(value));
  },

  async disableProjectImport(id: string) {
    return contractRequest(`/api/project-imports/${encodeURIComponent(id)}/disable`, { method: 'POST', body: body({}) }, value => {
      const result = disabledProjectImportSchema.parse(value);
      requireIdentity(result.project.id === id && Boolean(result.project.disabledAt));
      return result;
    });
  },

  async listProjectSetups(signal?: AbortSignal): Promise<ProjectSetup[]> {
    return (await request<{ setups: ProjectSetup[] }>('/api/project-setups', { signal })).setups;
  },
  async getProjectSetup(id: string, signal?: AbortSignal): Promise<ProjectSetup> {
    return (await request<{ setup: ProjectSetup }>(`/api/project-setups/${encodeURIComponent(id)}`, { signal })).setup;
  },
  async checkProjectSetup(id: string): Promise<ProjectSetup> {
    return (await request<{ setup: ProjectSetup }>(`/api/project-setups/${encodeURIComponent(id)}/check`, {
      method: 'POST', body: body({}),
    })).setup;
  },
  async activateProjectSetup(id: string, input: ActivateProjectSetupInput): Promise<{ setup: ProjectSetup; reused: boolean }> {
    const command = parseInput(contracts.projectCheckCommandSchema, { kind: 'activate', setupId: id, input });
    return contractRequest(`/api/project-setups/${encodeURIComponent(id)}/activate`, { method: 'POST', body: body(input) }, value => {
      const result = contracts.projectSetupWriteResultSchema.parse(value); contracts.matchProjectCheckWrite(command, result); return result;
    });
  },
  async disableProjectSetup(id: string, input: {
    requestId: string; expectedRevisionId: string; reason: string;
  }): Promise<{ setup: ProjectSetup; reused: boolean }> {
    return request(`/api/project-setups/${encodeURIComponent(id)}/disable`, { method: 'POST', body: body(input) });
  },
  async getTaskEffectiveConfig(taskId: string, signal?: AbortSignal): Promise<TaskEffectiveConfig> {
    return request(`${taskPath(taskId)}/effective-config`, { signal });
  },
  async adoptTaskEffectiveConfig(taskId: string, input: AdoptTaskConfigInput): Promise<{ task: Task; config: TaskEffectiveConfig }> {
    return request(`${taskPath(taskId)}/effective-config/adopt`, { method: 'POST', body: body(input) });
  },
  async getKnowledge(signal?: AbortSignal): Promise<{ sources: KnowledgeSource[] }> {
    return request('/api/knowledge', { signal });
  },
  async getKnowledgeContent(id: string, signal: AbortSignal): Promise<{ source: KnowledgeSource; content: string }> {
    return request(`/api/knowledge/${encodeURIComponent(id)}?content=1`, { signal });
  },
  async saveKnowledgeDocument(input: { title: string; content: string; requestId: string }, base?: { id: string; version: number }): Promise<{ observation: { sourceId: string } }> {
    const path = base ? `/api/knowledge/${encodeURIComponent(base.id)}/revise` : '/api/knowledge';
    return request(path, { method: 'POST', body: body(base ? { ...input, version: base.version } : input) });
  },
  async deleteKnowledgeDocument(id: string, input: { version: number; requestId: string; reason: string }): Promise<void> {
    await request(`/api/knowledge/${encodeURIComponent(id)}/delete`, { method: 'POST', body: body(input) });
  },
  async captureKnowledge(id: string, input: { version: number; requestId: string }): Promise<{ source: KnowledgeSource }> {
    return request(`/api/knowledge/${encodeURIComponent(id)}/capture`, { method: 'POST', body: body(input) });
  },
  async reviewKnowledge(id: string, input: {
    version: number; requestId: string; observationId: string; decision: 'approved' | 'needs-update' | 'withdrawn';
    reason: string; maintainer: string; reviewer: string; expiresAt?: string;
  }): Promise<{ source: KnowledgeSource }> {
    return request(`/api/knowledge/${encodeURIComponent(id)}/reviews`, { method: 'POST', body: body(input) });
  },
  async proposeKnowledge(id: string, input: {
    version: number; requestId: string; observationId: string; kind: string; summary: string; evidence: string;
  }): Promise<{ source: KnowledgeSource }> {
    return request(`/api/knowledge/${encodeURIComponent(id)}/proposals`, { method: 'POST', body: body(input) });
  },
  async getKnowledgeImpact(id: string, signal?: AbortSignal): Promise<KnowledgeImpact> {
    return request(`/api/knowledge/${encodeURIComponent(id)}/impact`, { signal });
  },
  async getCapabilityCatalog(signal?: AbortSignal): Promise<CapabilityCatalog> {
    return request('/api/capability-versions', { signal });
  },
  async captureCapability(input: { capabilityId: string; maintainer: string; notes: string }): Promise<{ capabilityVersion: CapabilityVersion }> {
    return request('/api/capability-versions', { method: 'POST', body: body(input) });
  },
  async getCapabilityVersion(id: string, signal?: AbortSignal): Promise<{ capabilityVersion: CapabilityVersion; evaluations: CapabilityEvaluation[] }> {
    return request(`/api/capability-versions/${encodeURIComponent(id)}`, { signal });
  },
  async editCapabilityVersion(id: string, input: { version: number; maintainer: string; notes: string }): Promise<{ capabilityVersion: CapabilityVersion }> {
    return request(`/api/capability-versions/${encodeURIComponent(id)}/edit`, { method: 'POST', body: body(input) });
  },
  async deleteCapabilityVersion(id: string, input: { version: number }): Promise<void> {
    await request(`/api/capability-versions/${encodeURIComponent(id)}/delete`, { method: 'POST', body: body(input) });
  },
  async startEvaluation(id: string, input: { requestId: string }): Promise<{ evaluation: CapabilityEvaluation }> {
    return request(`/api/capability-versions/${encodeURIComponent(id)}/evaluations`, { method: 'POST', body: body(input) });
  },
  async getEvaluation(id: string, signal?: AbortSignal): Promise<{ evaluation: CapabilityEvaluation }> {
    return request(`/api/evaluations/${encodeURIComponent(id)}`, { signal });
  },
  async gradeEvaluation(id: string, input: { version: number; grades: CapabilityGrade[] }): Promise<{ evaluation: CapabilityEvaluation }> {
    return request(`/api/evaluations/${encodeURIComponent(id)}/grade`, { method: 'POST', body: body(input) });
  },
  async cancelEvaluation(id: string): Promise<{ evaluation: CapabilityEvaluation }> {
    return request(`/api/evaluations/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: body({}) });
  },
  async transitionCapability(id: string, action: 'enable' | 'disable', input: { version: number; reason: string; actor: string }): Promise<{ capabilityVersion: CapabilityVersion }> {
    return request(`/api/capability-versions/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: body(input) });
  },
  async getCapabilityImpact(id: string, signal?: AbortSignal): Promise<{ templates: unknown[]; instances: unknown[]; affectedRuns: unknown[] }> {
    return request(`/api/capability-versions/${encodeURIComponent(id)}/impact`, { signal });
  },
  async getTemplates(signal?: AbortSignal): Promise<{ templates: ProjectTemplate[]; seed: TemplateDraftInput }> {
    return request('/api/templates', { signal });
  },
  async getTemplateUsage(id: string, signal: AbortSignal): Promise<{ instances: Pick<TemplateInstance, 'id' | 'taskId' | 'archived'>[] }> {
    return request(`/api/templates/${encodeURIComponent(id)}`, { signal });
  },
  async createTemplate(input: TemplateDraftInput & { requestId: string }, base?: { id: string; version: number }): Promise<{ template: ProjectTemplate }> {
    const path = base ? `/api/templates/${encodeURIComponent(base.id)}/revise` : '/api/templates';
    return request(path, { method: 'POST', body: body(base ? { ...input, version: base.version } : input) });
  },
  async transitionTemplate(id: string, input: { requestId: string; version: number; action: 'ready' | 'retire'; reason: string }): Promise<{ template: ProjectTemplate }> {
    return request(`/api/templates/${encodeURIComponent(id)}/transition`, { method: 'POST', body: body(input) });
  },
  async deleteTemplateDraft(id: string, input: { requestId: string; version: number; reason: string }): Promise<void> {
    await request(`/api/templates/${encodeURIComponent(id)}/transition`, { method: 'POST', body: body({ ...input, action: 'delete' }) });
  },
  async instantiateTemplate(id: string, input: { requestId: string; version: number; builderName: string; builderRole: string; title: string; goal: string; acceptance: string }): Promise<{ instance: TemplateInstance; task: Task; bundle: Bundle; reused: boolean }> {
    return request(`/api/templates/${encodeURIComponent(id)}/instantiate`, { method: 'POST', body: body(input) });
  },
  async getOnboarding(signal?: AbortSignal, includeArchived = false): Promise<{ instances: BuilderOnboarding[] }> {
    return request(`/api/onboarding${includeArchived ? '?archived=1' : ''}`, { signal });
  },
  async getOnboardingDetail(id: string, signal?: AbortSignal): Promise<BuilderOnboarding> {
    return request(`/api/onboarding/${encodeURIComponent(id)}`, { signal });
  },
  async updateOnboarding(id: string, input: { version: number; requestId: string; reason: string } &
    ({ action: 'edit'; builderName: string; builderRole: string } | { action: 'archive' | 'restore' })): Promise<{ instance: TemplateInstance }> {
    return request(`/api/onboarding/${encodeURIComponent(id)}`, { method: 'POST', body: body(input) });
  },
  projectAccess(projectId: string, before?: number, signal?: AbortSignal) {
    return contractRequest('/api/project-access' + (before ? '?before=' + before : ''), { signal, cache: 'no-store' }, value => {
      const view = accessViewSchema.parse(value);
      requireIdentity(view.projectId === projectId && view.events.every(event => event.projectId === projectId));
      return view;
    });
  },
  changeProjectAccess(input: AccessChange) {
    return contractRequest('/api/project-access', { method: 'POST', body: body(parseInput(accessChangeSchema, input)) }, value => {
      const event = accessEventSchema.parse(value);
      requireIdentity(event.projectId === input.projectId && event.groupId === input.groupId && event.role === input.role &&
        event.requestId === input.requestId && event.version === input.version + 1);
      return event;
    });
  },
  listProjects(signal?: AbortSignal) {
    return request<ProjectDirectory>('/api/projects', { signal });
  },
  async saveProject(input: Record<string, unknown>) {
    const link = typeof input.targetProjectId === 'string';
    const path = link ? '/api/project-links' : '/api/projects';
    const command = link ? parseInput(linkWorkspaceSchema, input) : parseInput(createWorkspaceSchema, input);
    return contractRequest(path, { method: 'POST', body: body(command) }, value => {
      if (!isRecord(value) || !isRecord(value.project)) throw new ContractError('$', '缺少项目回执');
      const { id, name } = value.project;
      if (typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) throw new ContractError('$', '项目标识无效');
      requireIdentity(value.requestId === input.requestId && value.sourceProjectId === pageProjectId() &&
        typeof value.reused === 'boolean' && (link ? id === input.targetProjectId : name === input.name));
      return id;
    });
  },

  async listTasks(signal?: AbortSignal): Promise<Task[]> {
    return (await request<{ tasks: Task[] }>('/api/tasks', { signal })).tasks;
  },

  async getTask(id: string, signal?: AbortSignal): Promise<Task> {
    return (await request<{ task: Task }>(taskPath(id), { signal })).task;
  },

  async createTask(input: CreateTaskInput): Promise<Task> {
    return (await request<{ task: Task }>('/api/tasks', { method: 'POST', body: body(input) })).task;
  },

  async patchTask(id: string, input: PatchTaskInput): Promise<Task> {
    return (await request<{ task: Task }>(taskPath(id), { method: 'PATCH', body: body(input) })).task;
  },

  async deleteTask(id: string, version: number): Promise<void> {
    const result = await request<unknown>(taskPath(id), { method: 'DELETE', body: body({ version }) });
    if (!isRecord(result) || result.deleted !== true) throw new Error('未收到删除回执，请刷新任务核对结果。');
  },

  async addContext(id: string, input: AddContextInput): Promise<Task> {
    return (await request<{ task: Task }>(`${taskPath(id)}/contexts`, { method: 'POST', body: body(input) })).task;
  },

  async deleteContext(id: string, contextId: string, version: number): Promise<Task> {
    return (await request<{ task: Task }>(`${taskPath(id)}/contexts/${encodeURIComponent(contextId)}`, {
      method: 'DELETE',
      body: body({ version }),
    })).task;
  },

  async addEvidence(id: string, input: AddEvidenceInput): Promise<Task> {
    return (await request<{ task: Task }>(`${taskPath(id)}/evidence`, { method: 'POST', body: body(input) })).task;
  },

  async addDecision(id: string, input: AddDecisionInput): Promise<Task> {
    return (await request<{ task: Task }>(`${taskPath(id)}/decisions`, { method: 'POST', body: body(input) })).task;
  },

  async resolveDecision(id: string, decisionId: string, input: ResolveDecisionInput): Promise<Task> {
    return (await request<{ task: Task }>(`${taskPath(id)}/decisions/${encodeURIComponent(decisionId)}/resolve`, {
      method: 'POST',
      body: body(input),
    })).task;
  },

  async inspectTask(id: string, version: number): Promise<Task> {
    return (await request<{ task: Task }>(`${taskPath(id)}/inspect`, {
      method: 'POST',
      body: body({ version }),
    })).task;
  },

  async listContextSources(signal?: AbortSignal): Promise<ContextSource[]> {
    return (await request<{ sources: ContextSource[] }>('/api/context-sources', { signal })).sources;
  },

  getContextTargets(taskId: string, signal?: AbortSignal) {
    return contractRequest(`${taskPath(taskId)}/context-targets`, { signal }, value => {
      const options = contextTargetOptionsSchema.parse(value);
      requireIdentity(options.taskId === taskId);
      return options;
    });
  },

  async listContextAssemblies(taskId: string, signal?: AbortSignal): Promise<ContextAssembly[]> {
    return (await request<{ assemblies: ContextAssembly[] }>(`${taskPath(taskId)}/context-assemblies`, { signal })).assemblies;
  },

  async getContextAssembly(taskId: string, assemblyId: string, signal?: AbortSignal): Promise<ContextAssembly> {
    return (await request<{ assembly: ContextAssembly }>(
      `${taskPath(taskId)}/context-assemblies/${encodeURIComponent(assemblyId)}`, { signal },
    )).assembly;
  },

  async createContextAssembly(taskId: string, input: CreateContextAssemblyInput): Promise<{ assembly: ContextAssembly; reused: boolean }> {
    return request(`${taskPath(taskId)}/context-assemblies`, { method: 'POST', body: body(input) });
  },

  async applyContextAssembly(taskId: string, assemblyId: string, input: ApplyContextAssemblyInput): Promise<{
    task: Task; bundle: Bundle; assembly: ContextAssembly; reused: boolean;
  }> {
    return request(`${taskPath(taskId)}/context-assemblies/${encodeURIComponent(assemblyId)}/apply`, { method: 'POST', body: body(input) });
  },

  async listBundles(taskId: string, signal?: AbortSignal): Promise<Bundle[]> {
    return (await request<{ bundles: Bundle[] }>(`${taskPath(taskId)}/bundles`, { signal })).bundles;
  },

  async getBundle(taskId: string, bundleId: string, signal?: AbortSignal): Promise<Bundle> {
    return (await request<{ bundle: Bundle }>(
      `${taskPath(taskId)}/bundles/${encodeURIComponent(bundleId)}`, { signal },
    )).bundle;
  },

  async createBundle(taskId: string, input: CreateBundleInput): Promise<{ task: Task; bundle: Bundle }> {
    return request(`${taskPath(taskId)}/bundles`, { method: 'POST', body: body(input) });
  },

  async getCapabilities(taskId: string, signal?: AbortSignal): Promise<Capabilities> {
    return request(`/api/capabilities?taskId=${encodeURIComponent(taskId)}`, { signal });
  },

  async listRuns(taskId: string, signal?: AbortSignal): Promise<Run[]> {
    return (await request<{ runs: Run[] }>(`${taskPath(taskId)}/runs`, { signal })).runs;
  },

  async getRun(taskId: string, runId: string, signal?: AbortSignal): Promise<Run> {
    return (await request<{ run: Run }>(
      `${taskPath(taskId)}/runs/${encodeURIComponent(runId)}`, { signal },
    )).run;
  },

  async startRun(taskId: string, input: StartRunInput): Promise<{ task: Task; run: Run }> {
    return request(`${taskPath(taskId)}/runs`, { method: 'POST', body: body(input) });
  },

  async cancelRun(taskId: string, runId: string): Promise<Run> {
    return (await request<{ run: Run }>(
      `${taskPath(taskId)}/runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST', body: body({}) },
    )).run;
  },

  async listExecutionTargets(signal?: AbortSignal): Promise<ExecutionTarget[]> {
    return (await request<{ targets: ExecutionTarget[] }>('/api/execution-targets', { signal })).targets;
  },

  async getCodetree(signal?: AbortSignal): Promise<CodetreeDiscovery> {
    return request<CodetreeDiscovery>('/api/codetree', { signal });
  },

  async getEngineering(taskId: string, signal?: AbortSignal): Promise<EngineeringData> {
    return request<EngineeringData>(`${taskPath(taskId)}/engineering`, { signal });
  },

  async createRevision(taskId: string, input: CreateRevisionInput): Promise<{ task: Task; revision: EngineeringData['revisions'][number] }> {
    return request(`${taskPath(taskId)}/revisions`, { method: 'POST', body: body(input) });
  },

  async startEngineeringOperation(taskId: string, input: StartEngineeringOperationInput): Promise<{ task: Task; operation: EngineeringData['operations'][number] }> {
    return request(`${taskPath(taskId)}/operations`, { method: 'POST', body: body(input) });
  },

  async cancelEngineeringOperation(taskId: string, operationId: string): Promise<EngineeringData['operations'][number]> {
    return (await request<{ operation: EngineeringData['operations'][number] }>(
      `${taskPath(taskId)}/operations/${encodeURIComponent(operationId)}/cancel`,
      { method: 'POST', body: body({}) },
    )).operation;
  },

  async createFeedback(taskId: string, input: CreateFeedbackInput): Promise<{ task: Task; feedback: EngineeringData['feedback'][number] }> {
    return request(`${taskPath(taskId)}/feedback`, { method: 'POST', body: body(input) });
  },

  async resolveFeedback(taskId: string, feedbackId: string, input: {
    version: number; resolutionRevisionId: string; verificationId: string; scopeReview?: { actor: string; reason: string };
  }): Promise<{ task: Task; feedback: EngineeringData['feedback'][number] }> {
    return request(`${taskPath(taskId)}/feedback/${encodeURIComponent(feedbackId)}/resolve`, { method: 'POST', body: body(input) });
  },

  async getReleaseCapabilities(signal?: AbortSignal): Promise<ReleaseCapabilities> {
    return request('/api/release-capabilities', { signal });
  },

  async getReleases(taskId: string, signal?: AbortSignal): Promise<ReleaseData> {
    return request(`${taskPath(taskId)}/releases`, { signal });
  },
  getQuiverReadback(taskId: string, signal?: AbortSignal) {
    return contractRequest(`${taskPath(taskId)}/quiver-readback`, { signal }, value => {
      const view = quiverReadbackViewSchema.parse(value);
      requireIdentity(view.taskId === taskId && (!view.record || (
        view.record.taskId === taskId && view.record.requestVersion < view.taskVersion)));
      return view;
    });
  },
  bindQuiverRun(taskId: string, command: QuiverReadbackCommand) {
    const input = parseInput(quiverReadbackCommandSchema, command);
    return contractRequest(`${taskPath(taskId)}/quiver-readback`, { method: 'POST', body: body(input) }, value => {
      const result = quiverReadbackWriteResultSchema.parse(value);
      checkQuiverReceipt(taskId, input, result);
      return result;
    });
  },
  getQuiverReadbackReceipt(taskId: string, command: QuiverReadbackCommand) {
    return contractRequest(`${taskPath(taskId)}/quiver-readback/requests/${encodeURIComponent(command.requestId)}`, {}, value => {
      const result = quiverReadbackReceiptSchema.parse(value);
      checkQuiverReceipt(taskId, command, result);
      return result;
    });
  },
  getManualRelease(taskId: string, signal?: AbortSignal) {
    return contractRequest(`${taskPath(taskId)}/manual-release`, { signal }, value => {
      const view = manualReleaseViewSchema.parse(value);
      const handoffIds = new Set(view.handoffs.map(record => record.id));
      requireIdentity(view.taskId === taskId
        && (view.gate.kind !== 'ready' || view.gate.basis.taskId === taskId)
        && view.handoffs.every(record => record.taskId === taskId && record.basis.taskId === taskId)
        && view.readbacks.every(record => record.taskId === taskId && handoffIds.has(record.handoffId))
        && view.readableHandoffIds.every(id => handoffIds.has(id))
        && (!view.currentHandoffId || handoffIds.has(view.currentHandoffId)));
      return view;
    });
  },
  submitManualRelease(taskId: string, command: ManualReleaseCommand) {
    const input = parseInput(manualReleaseCommandSchema, command);
    return contractRequest(`${taskPath(taskId)}/manual-release`, { method: 'POST', body: body(input) }, value => {
      const result = manualReleaseWriteResultSchema.parse(value);
      requireIdentity(result.task.id === taskId && result.task.version >= result.record.taskVersion);
      matchManualReleaseRecord(taskId, input, result.record);
      return result;
    });
  },
  getManualReleaseReceipt(taskId: string, command: ManualReleaseCommand) {
    return contractRequest(`${taskPath(taskId)}/manual-release/requests/${encodeURIComponent(command.requestId)}`, {}, value => {
      const result = manualReleaseReceiptSchema.parse(value);
      requireIdentity(result.task.id === taskId && (!result.record || result.task.version >= result.record.taskVersion));
      if (result.record) matchManualReleaseRecord(taskId, command, result.record);
      return result;
    });
  },
  getDeliveryOutcomes(taskId: string, signal?: AbortSignal) {
    return contractRequest(`${taskPath(taskId)}/delivery-outcomes`, { signal }, value => {
      const result = deliveryOutcomeViewSchema.parse(value);
      requireIdentity(result.taskId === taskId && result.outcomes.every(outcome => outcome.taskId === taskId
        && outcome.taskVersion <= result.taskVersion && outcome.current === (outcome.id === result.currentOutcomeId))
        && (!result.currentOutcomeId || result.outcomes.some(outcome => outcome.current && outcome.handoffId === result.currentHandoffId)));
      return result;
    });
  },
  submitDeliveryOutcome(taskId: string, command: DeliveryOutcomeCommand) {
    const input = parseInput(deliveryOutcomeCommandSchema, command);
    return contractRequest(`${taskPath(taskId)}/delivery-outcomes`, { method: 'POST', body: body(input) }, value => {
      const result = deliveryOutcomeWriteResultSchema.parse(value);
      requireIdentity(result.task.id === taskId && result.task.version >= result.outcome.taskVersion);
      matchDeliveryOutcomeRecord(taskId, input, result.outcome);
      return result;
    });
  },
  getDeliveryOutcomeReceipt(taskId: string, command: DeliveryOutcomeCommand) {
    return contractRequest(`${taskPath(taskId)}/delivery-outcomes/requests/${encodeURIComponent(command.requestId)}`, {}, value => {
      const result = deliveryOutcomeReceiptSchema.parse(value);
      requireIdentity(result.task.id === taskId && (!result.outcome || result.task.version >= result.outcome.taskVersion));
      if (result.outcome) matchDeliveryOutcomeRecord(taskId, command, result.outcome);
      return result;
    });
  },

  async createReleaseManifest(taskId: string, input: CreateReleaseManifestInput): Promise<{ task: Task; manifest: ReleaseManifest }> {
    return request(`${taskPath(taskId)}/release-manifests`, { method: 'POST', body: body(input) });
  },

  async preflightRelease(taskId: string, input: { version: number; manifestId: string }): Promise<{ task: Task; preflight: ReleasePreflight }> {
    return request(`${taskPath(taskId)}/release-preflights`, { method: 'POST', body: body(input) });
  },

  async createReleaseLink(taskId: string, input: CreateReleaseLinkInput): Promise<{ task: Task; link: ReleaseLink }> {
    return request(`${taskPath(taskId)}/release-links`, { method: 'POST', body: body(input) });
  },

  async readbackRelease(taskId: string, linkId: string, signal?: AbortSignal): Promise<ReleaseObservation> {
    return (await request<{ observation: ReleaseObservation }>(
      `${taskPath(taskId)}/release-links/${encodeURIComponent(linkId)}/readback`,
      { method: 'POST', body: body({}), signal },
    )).observation;
  },

  async confirmRelease(taskId: string, linkId: string, input: { version: number; expectedRevision: number; manifestDigest: string }): Promise<{ task: Task; observation: ReleaseObservation }> {
    return request(`${taskPath(taskId)}/release-links/${encodeURIComponent(linkId)}/confirm`, { method: 'POST', body: body(input) });
  },

  async getShipyardTargets(signal?: AbortSignal): Promise<ShipyardTargets> {
    return request('/api/shipyard/targets', { signal });
  },

  async getShipyardRuns(targetId: string, signal?: AbortSignal): Promise<ShipyardRuns> {
    return request(`/api/shipyard/targets/${encodeURIComponent(targetId)}/runs`, { signal });
  },

  async getShipyardRun(targetId: string, executionNumber: string, signal?: AbortSignal): Promise<ShipyardRunInspection> {
    return request(`/api/shipyard/targets/${encodeURIComponent(targetId)}/runs/${encodeURIComponent(executionNumber)}`, { signal });
  },

  async getObservationSources(signal?: AbortSignal): Promise<ObservationSource[]> {
    return (await request<{ sources: ObservationSource[] }>('/api/observation-sources', { signal })).sources;
  },

  async getSignals(signal?: AbortSignal): Promise<{ signals: SignalObservation[]; associations: SignalAssociation[] }> {
    return request('/api/signals', { signal });
  },

  async createSignal(input: CreateSignalInput): Promise<{ signal: SignalObservation; association: SignalAssociation; reused: boolean }> {
    return request('/api/signals', { method: 'POST', body: body(input) });
  },

  async collectObservation(sourceId: string, input: { requestId: string; manifestId?: string }): Promise<{ signal: SignalObservation; association: SignalAssociation; reused: boolean }> {
    return request(`/api/observation-sources/${encodeURIComponent(sourceId)}/collect`, { method: 'POST', body: body(input) });
  },

  async routeSignal(signalId: string, input: RouteSignalInput): Promise<{ task: Task; incident: Incident; reused: boolean }> {
    return request(`/api/signals/${encodeURIComponent(signalId)}/route`, { method: 'POST', body: body(input) });
  },

  async getIncidents(taskId: string, signal?: AbortSignal): Promise<IncidentData> {
    return request(`${taskPath(taskId)}/incidents`, { signal });
  },

  async createInvestigation(taskId: string, incidentId: string, input: CreateInvestigationInput): Promise<{ task: Task; investigation: InvestigationEvidence; reused: boolean }> {
    return request(`${taskPath(taskId)}/incidents/${encodeURIComponent(incidentId)}/investigations`, { method: 'POST', body: body(input) });
  },

  async importBrowserInvestigation(taskId: string, incidentId: string, input: ImportBrowserInvestigationInput): Promise<{ task: Task; investigation: InvestigationEvidence; reused: boolean }> {
    return request(`${taskPath(taskId)}/incidents/${encodeURIComponent(incidentId)}/browser-reports`, { method: 'POST', body: body(input) });
  },

  async resolveIncident(taskId: string, incidentId: string, input: { version: number; resolutionRevisionId: string; verificationId: string; repairValidationId: string }): Promise<{ task: Task; incident: Incident }> {
    return request(`${taskPath(taskId)}/incidents/${encodeURIComponent(incidentId)}/resolve`, { method: 'POST', body: body(input) });
  },

  async reverifyIncident(taskId: string, incidentId: string, input: CreateReverificationInput): Promise<{
    task: Task; incident: Incident; reverification: IncidentReverification; reused: boolean;
  }> {
    return request(`${taskPath(taskId)}/incidents/${encodeURIComponent(incidentId)}/reverify`, { method: 'POST', body: body(input) });
  },

  async getExecutionProjects(signal?: AbortSignal): Promise<ExecutionProject[]> {
    return (await request<{ projects: ExecutionProject[] }>('/api/execution-projects', { signal })).projects;
  },

  async getExecutors(signal?: AbortSignal): Promise<RegisteredExecutor[]> {
    return (await request<{ executors: RegisteredExecutor[] }>('/api/executors', { signal })).executors;
  },

  async getExecutionResources(signal?: AbortSignal): Promise<{ resources: ExecutionResource[]; claims: ExecutionClaim[] }> {
    return request('/api/resources', { signal });
  },

  async getPlanRecipes(signal?: AbortSignal): Promise<PlanRecipe[]> {
    return (await request<{ recipes: PlanRecipe[] }>('/api/plan-recipes', { signal })).recipes;
  },

  async getExecutionPlans(taskId: string, signal?: AbortSignal): Promise<CrossProjectPlan[]> {
    return (await request<{ plans: CrossProjectPlan[] }>(`${taskPath(taskId)}/execution-plans`, { signal })).plans;
  },

  async getExecutionPlan(taskId: string, planId: string, signal?: AbortSignal): Promise<ExecutionPlanDetail> {
    return request(`${taskPath(taskId)}/execution-plans/${encodeURIComponent(planId)}`, { signal });
  },

  async createExecutionPlan(taskId: string, input: CreateExecutionPlanInput): Promise<{ task: Task; plan: CrossProjectPlan }> {
    return request(`${taskPath(taskId)}/execution-plans`, { method: 'POST', body: body(input) });
  },

  async runExecutionPlan(taskId: string, planId: string, action: 'run' | 'recover', input: { version: number; requestId: string }): Promise<{ task: Task; plan: CrossProjectPlan; attempt: PlanAttempt; reused: boolean }> {
    return request(`${taskPath(taskId)}/execution-plans/${encodeURIComponent(planId)}/${action}`, { method: 'POST', body: body(input) });
  },

  async cancelExecutionPlan(taskId: string, planId: string, input: { version: number; requestId: string }): Promise<{ plan: CrossProjectPlan; attempt: PlanAttempt }> {
    return request(`${taskPath(taskId)}/execution-plans/${encodeURIComponent(planId)}/cancel`, { method: 'POST', body: body(input) });
  },

  async exportTask(id: string): Promise<void> {
    const response = await checkedFetch(`${taskPath(id)}/export`);
    downloadBlob(await response.blob(), `marchingon-task-${id.replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
  },
};
