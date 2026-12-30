export type { TaskStatus } from '../contracts/work-records';
import type { TaskStatus } from '../contracts/work-records';
export type EvidenceResult = 'pass' | 'fail' | 'unverified';

export interface Project {
  access?: import('../contracts/project-access').AccessSummary;
  id: string;
  name: string;
  rootPath: string;
  managed?: boolean;
  canCreateProject?: boolean;
  canDeleteLegacy?: boolean;
  teamId?: string;
  teamName?: string;
  canAttach?: boolean;
}

export interface ProjectDirectory {
  projects: Project[];
  legacyProjectId?: string | null;
  multiple?: boolean;
}

export interface ProjectBinding {
  setupId: string;
  revisionId: string;
  revision: number;
  configDigest: string;
}

export interface ProjectConfigProvenance {
  field: string;
  source: string;
  reference: string;
  description: string;
}

export interface ProjectReadinessCheck {
  id: string;
  label: string;
  status: 'ready' | 'blocked' | 'registered';
  message: string;
}

export interface EffectiveProjectConfig {
  project: { id: string; name: string; rootPath: string; repository: string };
  context: { targetId: string; includePaths: string[] };
  runtime: {
    host: { id: string; version: string | null };
    model: string | null;
    roles: Array<{ id: string; skillVersion: string }>;
    fingerprint: string;
  } | null;
  agents: Array<{ role: 'analyst' | 'reviewer'; name: string; capabilityId: string; hostId: string | null; model: string | null; skillVersion: string | null }>;
  skills: Array<{ id: string; name: string; version: string | null; mode: 'analysis-only' | 'manual-only' }>;
  engineering: {
    targetId: string;
    actions: ExecutionAction[];
    tools: Array<{ id: string; executable: string }>;
    projectChecks?: ProjectCheckRef[];
    [key: string]: unknown;
  };
  release: { local: unknown; shipyard: unknown };
  feedback: { kubernetes: unknown };
}

export interface ProjectSetup {
  id: string;
  name: string;
  status: 'unconfigured' | 'active' | 'disabled';
  revision: null | {
    id: string;
    number: number;
    configDigest: string;
    maintainer: { name: string; note?: string; declaration: 'local-operator' };
    createdAt: string;
    config: EffectiveProjectConfig;
    provenance: ProjectConfigProvenance[];
  };
  check: {
    configDigest: string | null;
    ready: boolean;
    status: 'ready' | 'blocked';
    checks: ProjectReadinessCheck[];
    config: EffectiveProjectConfig | null;
    provenance: ProjectConfigProvenance[];
    checkedAt: string;
  };
  disabledReason?: string | null;
}

export interface TaskEffectiveConfig {
  mode: 'project' | 'legacy';
  status: 'active' | 'drifted' | 'disabled' | 'legacy';
  taskId: string;
  projectBinding: ProjectBinding | null;
  config: EffectiveProjectConfig | null;
  provenance: ProjectConfigProvenance[];
  checks: ProjectReadinessCheck[];
  maintainer: { name: string; note?: string; declaration: 'local-operator' } | null;
  issues: Array<string | { code: string; message: string }>;
  updateAvailable: boolean;
  adoption?: {
    available: boolean;
    revisionId: string | null;
    revision: number | null;
    configDigest: string | null;
    blockedReasons: string[];
  };
}

export interface AdoptTaskConfigInput {
  version: number;
  revisionId: string;
  reason: string;
  requestId: string;
}

export interface KnowledgeObservation {
  id: string;
  sha256: string;
  createdAt: string;
  requestId?: string;
  content?: string;
}

export interface KnowledgeReview {
  id: string;
  observationId: string;
  decision: 'approved' | 'needs-update' | 'withdrawn';
  reason: string;
  maintainer: string;
  reviewer: string;
  expiresAt: string | null;
  createdAt: string;
  requestId?: string;
}

export interface KnowledgeSource extends ContextSource {
  editable?: boolean;
  version: number;
  status: 'unreviewed' | 'current' | 'changed' | 'unavailable' | 'expired' | 'needs-update' | 'withdrawn' | 'conflict';
  reasons: string[];
  maintainer: string | null;
  currentObservation: KnowledgeObservation | null;
  latestReview: KnowledgeReview | null;
  observations: KnowledgeObservation[];
  proposals: Array<{ id: string; kind: string; summary: string; evidence?: string; createdAt: string; requestId?: string }>;
  reviews: KnowledgeReview[];
}

export interface KnowledgeImpact {
  sourceId: string;
  templates?: Array<{ id: string; name: string; state: ProjectTemplate['state']; revision: number }>;
  instances?: Array<{ id: string; taskId: string; templateId: string }>;
  workflowSteps?: import('../contracts/work-records').WorkflowReference[];
  work?: Array<{ taskId: string; taskCode?: string; taskTitle: string; scopeVersion: number; basis: import('../contracts/work-records').WorkBasis;
    steps: import('../contracts/work-records').WorkflowReference[] }>;
  references: Array<{
    taskId: string; bundleId: string; bundleCreatedAt: string; savedSha256: string;
    currentSha256: string | null; scopeStale: boolean; sourceStale: boolean; sourceStatus: string;
  }>;
}

export interface CapabilityCriterion {
  id: string;
  description: string;
  critical: boolean;
}

export interface CapabilityCase {
  id: string;
  title: string;
  bundle?: unknown;
  parentResult?: unknown;
  criteria: CapabilityCriterion[];
}

export interface CapabilityProfile {
  skillVersion: string;
  hostVersion: string | null;
  model: string | null;
  profileDigest: string;
  [key: string]: unknown;
}

export interface CapabilityVersion {
  id: string;
  version: number;
  capabilityId: string;
  name: string;
  role: AgentRole | null;
  maintainer: string;
  notes: string;
  profile: CapabilityProfile;
  suite: { id: string; title: string; version: string; digest: string; cases: CapabilityCase[] } | null;
  suiteDigest: string | null;
  stale?: boolean;
  availabilityMessage?: string;
  status: 'candidate' | 'enabled' | 'disabled';
  enabledEvalId: string | null;
  createdAt: string;
  events: Array<{ type?: string; message?: string; reason?: string; actor?: string; createdAt: string }>;
}

export interface CapabilityCatalog {
  capabilities: Array<{
    id: string; name: string; description: string; kind: 'agent' | 'workflow-skill';
    role: AgentRole | null; executionMode: 'analysis-only' | 'manual-only'; pilotOnly?: boolean;
    currentProfile: CapabilityProfile | null; registeredVersions?: CapabilityVersion[];
    available: boolean; availabilityMessage: string;
  }>;
  versions: CapabilityVersion[];
  host: { installed?: boolean; executionEnabled?: boolean; version?: string | null; message?: string; [key: string]: unknown };
}

export interface CapabilityGrade {
  caseId: string;
  criterionId: string;
  verdict: 'passed' | 'failed' | 'unknown';
  evidenceQuote: string;
  reason: string;
  reviewer: string;
  reviewMethod: 'local-operator' | 'model-assisted';
}

export interface CapabilityEvaluation {
  id: string;
  version: number;
  capabilityVersionId: string;
  profile: CapabilityProfile;
  suiteDigest: string;
  status: RunStatus;
  verdict: 'unknown' | 'passed' | 'failed';
  requestId: string;
  cases: Array<CapabilityCase & {
    input?: unknown; status: RunStatus | 'pending'; result: RunResult | null;
    automaticChecks: unknown; grades: CapabilityGrade[]; gradeHistory?: CapabilityGrade[]; error?: string | null;
  }>;
  usage: Record<string, unknown> | null;
  error: string | null;
  createdAt: string;
  events: Array<{ type?: string; message?: string; createdAt: string }>;
}

export interface TemplateDraftInput {
  mode?: 'materials' | 'execution';
  key: string;
  name: string;
  description: string;
  intendedRole: string;
  sourceIds: string[];
  capabilityVersionIds: string[];
  taskDefaults: { title: string; goal: string; acceptance: string };
}

export interface ProjectTemplate extends TemplateDraftInput {
  id: string;
  revision: number;
  version: number;
  state: 'draft' | 'ready' | 'retired';
  knowledgeBindings: unknown[];
  capabilityBindings: unknown[];
  digest: string | null;
  createdAt: string;
  createdRequestId: string;
  events: Array<{ action?: string; reason?: string; requestId?: string; createdAt: string }>;
  blockers: Array<{ code: string; message: string }>;
  usable: boolean;
}

export interface TemplateInstance {
  id: string;
  version: number;
  archived: boolean;
  templateId: string;
  templateRevision: number;
  templateDigest: string;
  taskId: string;
  bundleId: string;
  builderName: string;
  builderRole: string;
  identityMode: 'local-declaration';
  requestId: string;
  knowledgeBindings: unknown[];
  capabilityBindings: unknown[];
  createdAt: string;
}

export interface BuilderOnboarding {
  instance: TemplateInstance;
  task: Task;
  progress: Array<{
    key: string; title: string; status: 'done' | 'pending' | 'blocked' | 'unknown';
    evidenceIds: string[]; action: string; description: string; taskHref?: string;
  }>;
  blockers: Array<{ code: string; message: string }>;
  limitations: string[];
}

export interface Context {
  id: string;
  title: string;
  source: string;
  notes: string;
  createdAt: string;
}

export interface Evidence {
  id: string;
  title: string;
  source: string;
  artifactVersion: string;
  result: EvidenceResult;
  notes: string;
  scopeVersion: number;
  stale: boolean;
  createdAt: string;
  origin: 'manual';
}

export interface Decision {
  id: string;
  question: string;
  context: string;
  answer: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  scopeVersion: number;
  stale: boolean;
  createdAt: string;
}

export interface TaskEvent {
  id: string;
  type: string;
  message: string;
  createdAt: string;
}

export interface Inspection {
  status: 'ok' | 'unavailable';
  head: string | null;
  branch: string | null;
  dirty: boolean | null;
  changedFiles: Array<{ status: string; path: string }>;
  observedAt: string;
  message: string;
}

export interface Task {
  taskNumber?: number;
  taskCode?: string;
  taskPath?: string;
  visibility?: 'private';
  workOnly?: true;
  checklistPending?: string[];
  records?: import('../contracts/work-records').WorkRecord[];
  id: string;
  projectId: string;
  projectBinding?: ProjectBinding | null;
  title: string;
  goal: string;
  acceptance: string;
  owner: string;
  source: string;
  status: TaskStatus;
  version: number;
  scopeVersion: number;
  createdAt: string;
  updatedAt: string;
  contexts: Context[];
  evidence: Evidence[];
  decisions: Decision[];
  events: TaskEvent[];
  inspection: Inspection | null;
}

export interface CreateTaskInput {
  projectId: string;
  setupId?: string;
  title: string;
  goal: string;
  acceptance: string;
  owner: string;
  source: string;
}

export interface PatchTaskInput {
  version: number;
  title?: string;
  goal?: string;
  acceptance?: string;
  owner?: string;
  source?: string;
  status?: TaskStatus;
}

export interface AddContextInput {
  version: number;
  title: string;
  source: string;
  notes: string;
}

export interface AddEvidenceInput {
  version: number;
  title: string;
  source: string;
  artifactVersion: string;
  result: EvidenceResult;
  notes: string;
}

export interface AddDecisionInput {
  version: number;
  question: string;
  context: string;
}

export interface ResolveDecisionInput {
  version: number;
  answer: string;
  resolvedBy: string;
}

export interface ContextSource {
  id: string;
  title: string;
  path: string;
  origin: string;
  available: boolean;
  sha256: string | null;
  bytes: number | null;
  error: string | null;
}

export interface BundleSource {
  id: string;
  title: string;
  path: string;
  origin: string;
  sha256: string;
  bytes: number;
  content: string;
  kind?: ContextSourceKind;
  fileSha256?: string;
  locator?: { ranges: Array<{ startLine: number; endLine: number }> };
  reasons?: ContextSourceReason[];
}

export type ContextSourceKind = 'code' | 'rules' | 'tests' | 'release' | 'documentation';

export interface ContextSourceReason {
  kind: string;
  terms?: string[];
  viaPath?: string;
  relationId?: string;
  strength?: 'resolved' | 'candidate';
  detail?: string;
}

export interface ContextAssembly {
  id: string;
  taskId: string;
  taskVersion: number;
  scopeVersion: number;
  targetId: string;
  createdAt: string;
  taskQueryDigest: string;
  querySnapshot: Pick<Task, 'title' | 'goal' | 'acceptance' | 'contexts'>;
  digest: string;
  sources: BundleSource[];
  coverage: Record<Exclude<ContextSourceKind, 'documentation'>, { status: 'evidence' | 'candidate' | 'gap'; sourceIds: string[]; note: string }>;
  gaps: Array<{ kind: string; reason: string }>;
  edges: Array<{ id: string; from: string; to: string; fromId: string; toId: string; kind: string; strength: 'resolved' | 'candidate'; detail: string; evidence: Array<{ path: string; startLine: number; endLine: number }> }>;
  diagnostics: {
    scannedFiles: number; scannedEntries: number; totalBytes: number;
    skipped: Array<{ path: string; reason: string }>; unresolved: Array<{ path: string; line: number; kind: string }>;
    truncated: boolean; outputBytes: number; selectionTruncated: boolean; queryTerms: string[];
  };
  warnings: string[];
  bundleId: string | null;
  appliedAt: string | null;
  coverageFreshness: 'rechecked' | 'frozen-at-application';
  stale: boolean;
  canApply: boolean;
  staleReasons: Array<{ code: string; message: string }>;
}

export interface CreateContextAssemblyInput {
  version: number;
  targetId: string;
  requestId: string;
}

export interface ApplyContextAssemblyInput {
  version: number;
  requestId: string;
}

export interface Bundle {
  id: string;
  taskId: string;
  taskVersion: number;
  scopeVersion: number;
  createdAt: string;
  digest: string;
  taskSnapshot: Pick<Task, 'title' | 'goal' | 'acceptance' | 'contexts'>;
  sources: BundleSource[];
  warnings: string[];
  stale: boolean;
  freshnessStale?: boolean;
  staleReasons?: Array<{ code: string; message: string }>;
  assembly?: { id: string; targetId: string; taskQueryDigest: string; digest: string };
}

export interface CreateBundleInput {
  version: number;
  sourceIds: string[];
}

export type AgentRole = 'analyst' | 'reviewer';
export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

export interface RunResult {
  summary: string;
  findings: Array<{
    severity: 'info' | 'warning' | 'critical';
    detail: string;
    sourceIds: string[];
  }>;
  nextSteps: string[];
  limitations: string[];
}

export interface Run {
  id: string;
  taskId: string;
  bundleId: string;
  bundleDigest: string;
  scopeVersion: number;
  role: AgentRole;
  requestId: string;
  parentRunId: string | null;
  status: RunStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  hostId?: 'codex' | 'claude-code';
  hostVersion: string | null;
  runtimeFingerprint?: string;
  skillVersion: string;
  hostThreadId: string | null;
  error: string | null;
  result: RunResult | null;
  events: TaskEvent[];
  usage: Record<string, number> | null;
  stale: boolean;
  freshnessStale?: boolean;
  staleReasons?: Array<{ code: string; message: string }>;
}

interface AnalysisHost<Id extends 'codex' | 'claude-code'> {
  id: Id;
  installed: boolean;
  version: string | null;
  mode: string;
  executionEnabled: boolean;
  message: string;
}

export interface Capabilities {
  host: AnalysisHost<'codex'>;
  reviewHost?: AnalysisHost<'claude-code'>;
  roles: Array<{
    id: AgentRole;
    name: string;
    skillVersion: string;
    description: string;
  }>;
}

export interface StartRunInput {
  version: number;
  bundleId: string;
  role: AgentRole;
  requestId: string;
  parentRunId?: string;
  hostId?: 'claude-code';
}

export type EngineeringOperationStatus = RunStatus;
export type EngineeringFeedbackStatus = 'open' | 'resolved';

export interface ExecutionAction {
  id: string;
  label: string;
  available?: boolean;
  description?: string;
}

export interface CodetreeDiscovery {
  version: string | null;
  observedAt: string;
  status: 'ok' | 'unavailable';
  features: Array<{
    name: string;
    dirName: string;
    branch: string | null;
    base: string | null;
    mainProject: { name: string; path: string; isDirty: boolean | null; branch: string | null; error?: string | null } | null;
    modules: Array<{ name: string; path: string; isDirty: boolean | null; branch: string | null; error?: string | null }>;
  }>;
  error: string | null;
}

export interface ExecutionTarget {
  id: string;
  name: string;
  rootPath: string;
  expectedBranch: string | null;
  baseHead: string | null;
  origin: string;
  actions: ExecutionAction[];
  available: boolean;
  error: string | null;
}

export interface EngineeringRevision {
  id: string;
  taskId: string;
  targetId: string;
  bundleId: string | null;
  scopeVersion: number;
  createdAt: string;
  baseHead: string | null;
  head: string | null;
  branch: string | null;
  digest: string;
  files: Array<{ path: string; sha256: string | null; bytes: number; deleted?: boolean }>;
  changedFiles: Array<{ status: string; path: string }>;
  implementationRef: string;
  stale: boolean;
}

export interface EngineeringOperation {
  id: string;
  taskId: string;
  targetId: string;
  revisionId: string | null;
  actionId: string;
  requestId: string;
  status: EngineeringOperationStatus;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  log: string;
  error: string | null;
  errorCode?: string | null;
  result: {
    artifactDigest?: string;
    previewUrl?: string;
    previewAvailable?: boolean;
    report?: string;
  } | null;
  stale: boolean;
}

export interface EngineeringFeedback {
  id: string;
  taskId: string;
  revisionId: string;
  scopeVersion: number;
  location: string;
  scenario: string;
  expected: string;
  actual: string;
  status: EngineeringFeedbackStatus;
  createdAt: string;
  resolutionRevisionId: string | null;
  verificationId: string | null;
  resolvedAt: string | null;
  scopeReview?: { scopeVersion: number; actor: string; reason: string };
  stale: boolean;
}

export interface EngineeringData {
  revisions: EngineeringRevision[];
  operations: EngineeringOperation[];
  feedback: EngineeringFeedback[];
}

export interface CreateRevisionInput {
  version: number;
  targetId: string;
  bundleId?: string;
  implementationRef: string;
}

export interface StartEngineeringOperationInput {
  version: number;
  targetId: string;
  revisionId?: string;
  actionId: string;
  requestId: string;
}

export interface CreateFeedbackInput {
  version: number;
  revisionId: string;
  location: string;
  scenario: string;
  expected: string;
  actual: string;
}

export interface ReleaseCheck {
  key: string;
  label: string;
  category?: 'engineering' | 'business' | 'release';
  state: string;
  evidence?: string | null;
  message?: string;
  detail?: string;
}

export interface ReleaseManifest {
  id: string;
  taskId: string;
  scopeVersion: number;
  revisionId: string;
  buildOperationId: string;
  targetId: string;
  title: string;
  changeSummary: string;
  rollbackPlan: string;
  checklist: ReleaseCheck[];
  sourceDigest: string;
  artifactDigest: string;
  digest: string;
  createdAt: string;
  stale: boolean;
}

export interface ReleasePreflight {
  id: string;
  taskId: string;
  manifestId: string;
  observedAt: string;
  manifestDigest: string;
  checks: ReleaseCheck[];
  eligible: boolean;
  limitations: string[];
}

export interface ReleaseLink {
  id: string;
  taskId: string;
  manifestId: string;
  requestId: string;
  mode: 'local-rehearsal';
  deliveryId: string | null;
  workspaceId: string | null;
  revisionNo: number | null;
  flowSha: string | null;
  createdAt: string;
  status: 'creating' | 'linked' | 'unknown' | 'failed';
  error: string | null;
}

export interface ConduitAttempt {
  id?: string;
  attempt_no?: number;
  state?: string | null;
  external_ref?: string | null;
  idempotency_key?: string;
  accepted_at?: string;
  created_at?: string;
}

export interface ConduitStep {
  key: string;
  capability?: string;
  target?: string;
  level?: string;
  effective_state?: string | null;
  can_confirm?: boolean;
  action_blockers?: string[];
  execution_blockers?: string[];
  attempts?: ConduitAttempt[];
  confirmations?: Array<{
    id?: string; conclusion?: string; created_at?: string; confirmed_by?: string;
    confirmed_by_name?: string; external_ref?: string; evidence_ref?: string;
  }>;
}

export interface ConduitDetail {
  id?: string;
  title?: string;
  status?: string;
  orchestration_state?: string;
  revision?: { id?: string; no: number; flow_sha256?: string; steps?: ConduitStep[] };
  steps?: ConduitStep[];
}

export interface ReleaseObservation {
  id: string;
  taskId: string;
  linkId: string;
  observedAt: string;
  detail: ConduitDetail | null;
  documents: Array<{
    id?: string; revision_id?: string; revision_no?: number; source_sha?: string;
    markdown?: string; generated_by?: string; generated_at?: string; observed_at?: string;
    source_changed?: boolean; source_revision_changed?: boolean; notes_changed?: boolean;
    reviews?: Array<{ id?: string; reviewed_by?: string; reviewed_at?: string; source_sha?: string }>;
  }>;
  report: { markdown?: string; observed_at?: string } | null;
  error: string | null;
  currentAvailability?: {
    available: boolean; state?: string; summary?: string; url?: string | null;
    revisionId?: string; artifactDigest?: string;
  } | null;
}

export interface ReleaseData {
  manifests: ReleaseManifest[];
  links: ReleaseLink[];
  preflights: ReleasePreflight[];
  observations: ReleaseObservation[];
}

export interface ReleaseCapabilities {
  mode: 'local-rehearsal';
  configured: boolean;
  identity: { id: string; label: string; mode: 'local-surrogate' } | null;
  conduit: { url: string | null; workspaceId: string | null; connected: boolean; error?: string | null };
  targets: Array<{ id: string; label: string }>;
  limitations: string[];
  realReleaseBlockers: string[];
  error?: string | null;
}

export interface CreateReleaseManifestInput {
  version: number;
  revisionId: string;
  buildOperationId: string;
  title: string;
  changeSummary: string;
  rollbackPlan: string;
}

export interface CreateReleaseLinkInput {
  version: number;
  manifestId: string;
  requestId: string;
}

export interface ShipyardTarget {
  id: string;
  name: string;
  appName: string;
  workflowSn: string;
  stageSn: string;
  pipelineId: string;
  environment: string;
  historical: true;
  readOnly: true;
  configuration?: ShipyardConfiguration;
}

export interface ShipyardConfiguration {
  name?: string | null;
  pipelineId?: string;
  pipelineYamlSha256?: string | null;
  noParallel: boolean | null;
  concurrencyEnabled: boolean | null;
}

export interface ShipyardRun {
  executionNumber: number | string;
  state?: string;
  nativeStatus?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  triggerMode?: string | null;
  createTime?: string | null;
  updateTime?: string | null;
  sources?: Array<{
    type?: string; sign?: string; repo?: string; branch?: string; commitId?: string | null;
    commitCandidates?: string[]; commitMeaning?: string;
  }>;
  stages?: Array<{
    key?: string;
    name?: string;
    state?: string;
    nativeStatus?: string | null;
    jobs?: Array<{ name?: string; sign?: string; state?: string; nativeStatus?: string | null; manualGate?: boolean }>;
  }>;
  historical?: boolean;
  readOnly?: boolean;
  externalRef?: string | null;
}

export interface ShipyardTargets {
  targets: ShipyardTarget[];
  status: 'ok' | 'unavailable';
  observedAt: string;
  error?: string | null;
  historical?: boolean;
  readOnly?: boolean;
}

export interface ShipyardRuns {
  runs: ShipyardRun[];
  status: 'ok' | 'unavailable';
  target?: ShipyardTarget | null;
  configuration?: ShipyardConfiguration;
  error?: string | null;
  complete?: boolean;
  observedAt?: string;
}

export interface ShipyardRunInspection {
  status: 'ok' | 'unavailable';
  target: ShipyardTarget | null;
  configuration?: ShipyardConfiguration;
  run: ShipyardRun | null;
  deployments: Array<{
    id?: string; changeOrderSn?: string; version?: string; environment?: string;
    nativeStatus?: string | null; state?: string; createdAt?: string;
    artifacts?: Array<{ key?: string; reference?: string; digest?: string | null; immutable?: boolean }>;
  }>;
  observationDigest?: string | null;
  observedAt: string;
  limitations: string[];
  error: string | null;
}

export interface ObservationSource {
  id: string;
  name: string;
  kind: string;
  environment: string;
  readOnly: boolean;
  requiresManifest?: boolean;
  internalOnly?: boolean;
  limitations: string[];
}

export interface SignalVersionHint {
  taskId?: string;
  manifestId?: string;
  manifestDigest?: string;
  revisionId?: string;
  sourceDigest?: string;
  artifactDigest?: string;
}

export interface SignalEvidence {
  kind?: string;
  reference: string;
  sha256?: string;
}

export interface SignalObservation {
  id: string;
  sourceId: string;
  sourceEventId: string;
  requestId: string;
  observedAt: string;
  occurredAt: string | null;
  kind: string;
  environment: string;
  classification: string;
  origin: 'external-report' | 'collector';
  title: string;
  summary: string;
  severity: string;
  state: string;
  scenario?: string;
  expected?: string;
  actual?: string;
  facts: Record<string, unknown>;
  evidence: SignalEvidence[];
  versionHint: SignalVersionHint;
  digest: string;
  limitations: string[];
}

export interface SignalAssociation {
  id: string;
  signalId: string;
  createdAt: string;
  status: 'exact' | 'candidate' | 'unresolved';
  taskId?: string | null;
  manifestId?: string | null;
  revisionId?: string | null;
  sourceDigest?: string | null;
  artifactDigest?: string | null;
  basis: Array<{ field: string; expected: string | null; observed: string | null; source: string }>;
  limitations: string[];
}

export interface Incident {
  id: string;
  signalId: string;
  associationId: string;
  createdAt: string;
  originTaskId: string;
  originRevisionId: string;
  originManifestId?: string | null;
  originScopeVersion?: number;
  taskId: string;
  route: 'original-task' | 'new-task';
  scopeVersion: number;
  title: string;
  expected: string;
  actual: string;
  scenario: string;
  status: 'open' | 'resolved';
  resolutionRevisionId?: string | null;
  verificationId?: string | null;
  repairValidationId?: string | null;
  resolvedAt?: string | null;
  stale: boolean;
}

export interface IncidentReverification {
  id: string;
  taskId: string;
  incidentId: string;
  requestId: string;
  actor: string;
  reason: string;
  previousScopeVersion: number;
  scopeVersion: number;
  createdAt: string;
}

export interface InvestigationEvidence {
  id: string;
  incidentId: string;
  taskId: string;
  scopeVersion: number;
  requestId: string;
  kind: 'reproduction' | 'repair-validation' | 'effect-readback';
  origin: 'external-report' | 'collector' | 'browser-execution';
  createdAt: string;
  revisionId: string;
  sourceDigest: string;
  buildOperationId?: string | null;
  artifactDigest?: string | null;
  recipeId: string;
  executorId?: string;
  outcome: string;
  facts: Record<string, unknown>;
  evidence: SignalEvidence[];
  limitations: string[];
  baselineEvidenceId?: string | null;
  browserReportTaskId?: string;
  browserReportId?: string;
  browserReportDigest?: string;
}

export interface IncidentData {
  incidents: Incident[];
  signals: SignalObservation[];
  associations: SignalAssociation[];
  investigations: InvestigationEvidence[];
  reverifications: IncidentReverification[];
}

export interface CreateSignalInput {
  sourceId: 'manual-feedback';
  sourceEventId: string;
  requestId: string;
  occurredAt: string;
  title: string;
  summary: string;
  severity: string;
  scenario: string;
  expected: string;
  actual: string;
  evidence: SignalEvidence[];
  versionHint: SignalVersionHint;
}

export interface RouteSignalInput {
  requestId: string;
  route: 'original-task' | 'new-task';
  taskId: string;
  version: number;
  newTask?: CreateTaskInput;
}

export interface CreateInvestigationInput {
  version: number;
  requestId: string;
  kind: 'reproduction' | 'repair-validation' | 'effect-readback';
  revisionId: string;
  buildOperationId?: string;
  recipeId: string;
  baselineEvidenceId?: string;
  outcome?: 'reproduced' | 'not-reproduced' | 'passed' | 'failed' | 'unknown';
  facts?: { viewportWidth?: number; scrollWidth?: number; clientWidth?: number };
  evidence?: SignalEvidence[];
  limitations?: string[];
}

export interface CreateReverificationInput {
  version: number;
  requestId: string;
  actor: string;
  reason: string;
}

export interface ImportBrowserInvestigationInput {
  version: number;
  requestId: string;
  kind: 'reproduction' | 'repair-validation';
  reportId: string;
  baselineEvidenceId?: string;
}

export interface ExecutionProject {
  id: string;
  name: string;
  repositoryKey?: string;
  targetIds: string[];
  executorId: string;
  accessScope?: string;
  limitations: string[];
}

export interface RegisteredExecutor {
  id: string;
  name?: string;
  label?: string;
  kind?: string;
  mode?: string;
  status?: string;
  limitations?: string[];
}

export interface ExecutionResource {
  id?: string;
  key?: string;
  name?: string;
  resourceKey?: string;
  executorId?: string;
  kind?: string;
  limitations?: string[];
}

export interface PlanRecipe {
  id: string;
  name?: string;
  label?: string;
  description?: string;
  limitations?: string[];
  registeredDeliveries?: Array<{ id: string; title: string; kind: 'historical-read-only' }>;
}

export interface ExecutionClaim {
  id: string;
  taskId: string;
  planId?: string | null;
  operationId?: string | null;
  resourceKey: string;
  ownerInstanceId: string;
  ownerPid?: number | null;
  state: 'held' | 'unknown' | 'released';
  createdAt: string;
  lastObservedAt: string;
  processes: Array<Record<string, unknown>>;
  releaseEvidence?: unknown;
}

export interface CrossProjectPlan {
  id: string;
  taskId: string;
  scopeVersion: number;
  requestId: string;
  recipeId: string;
  deliveryId: string;
  workspaceId: string;
  createdAt: string;
  digest: string;
  sources: Array<{
    targetId: string; projectKey: string; baselineMode: string; head: string | null;
    branch: string | null; digest: string; dirty: unknown[];
  }>;
  steps: Array<{
    key: string; projectKey: string; targetId: string; actionId: string;
    needs: string[]; consumes: unknown[]; produces: string[];
  }>;
  stale: boolean;
  status: string;
  canRun: boolean;
  canRecover: boolean;
  canCancel: boolean;
  blockers: string[];
}

export interface PlanArtifact {
  artifactId?: string;
  id?: string;
  digest: string;
  kind?: string;
  bytes?: number;
}

export interface PlanAttempt {
  id: string;
  planId: string;
  taskId: string;
  requestId: string;
  resumeOfAttemptId?: string | null;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  createdAt: string;
  finishedAt: string | null;
  steps: Array<{
    stepKey: string; status: string; consumed: PlanArtifact[]; produced: PlanArtifact[];
    receiptId?: string | null; error?: string | null; ownerKnownStopped: boolean;
    reusedFromAttemptId?: string; log?: string; exitCode?: number | null;
  }>;
  error: string | null;
  usage: { durationMs: number | null; cost: number | null };
}

export interface ExecutionPlanDetail {
  plan: CrossProjectPlan;
  attempts: PlanAttempt[];
  claims: ExecutionClaim[];
}

export interface CreateExecutionPlanInput {
  version: number;
  requestId: string;
  recipeId: string;
  deliveryId: string;
}

export type AcceptanceStatus = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').acceptanceStatusSchema>;
export type AcceptanceEvidenceRef = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').acceptanceEvidenceRefSchema>;
export type AcceptanceEvidence = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').acceptanceEvidenceSchema>;
export type AcceptanceChecklist = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').acceptanceChecklistSchema>;
export type AcceptanceJudgment = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').acceptanceJudgmentSchema>;
export type AcceptanceReceipt = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').acceptanceReceiptSchema>;
export type AcceptanceData = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').acceptanceDataSchema>;
export type ConfirmAcceptanceInput = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').confirmAcceptanceInputSchema>;
export type JudgeAcceptanceInput = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').judgeAcceptanceInputSchema>;
export type AcceptanceWriteResult = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').acceptanceWriteResultSchema>;
export type RepairStage = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').repairStageSchema>;
export type RepairState = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').repairStateSchema>;
export type RepairFailure = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').repairFailureSchema>;
export type AcceptanceRepair = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').acceptanceRepairSchema>;
export type RepairOptions = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').repairOptionsSchema>;
export type StartRepairInput = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').startRepairInputSchema>;
export type RepairReceipt = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').repairReceiptSchema>;
export type ProjectCheckDefinition = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').projectCheckDefinitionSchema>;
export type ProjectCheckBuildRef = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').projectCheckBuildRefSchema>;
export type ProjectCheckRef = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').projectCheckRefSchema>;
export type ProjectCheckProof = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').projectCheckProofSchema>;
export type ProjectCheckCandidate = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').projectCheckListCandidateSchema>;
export type ProjectCheckAdoption = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').projectCheckAdoptionSchema>;
export type TaskProjectCheckRun = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').taskProjectCheckRunSchema>;
export type TaskProjectChecks = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').taskProjectChecksSchema>;
export type ActivateProjectSetupInput = import('../contracts/codec.ts').Infer<typeof import('../contracts/workbench.ts').activateProjectSetupInputSchema>;
