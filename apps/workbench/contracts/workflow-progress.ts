import type { Infer } from './codec.ts';
import type { acceptanceDataSchema } from './workbench.ts';
import type { ContextTargetOptions } from './context-targets.ts';
import type { DeliveryOutcomeView } from './delivery-outcome.ts';
import { deliveryEntryFor, deliveryProgressPresentation, type DeliveryEntry } from './delivery-progress.ts';
import { feedbackStageState, selectWorkflowNextStep, type WorkflowStageState, type ImplementationEntry } from './workflow-next-step.ts';

type Scoped = { stale: boolean; scopeVersion: number; freshnessStale?: boolean };
type Recorded = { id: string; createdAt: string };
type Task = { id: string; owner: string; goal: string; acceptance: string; status: string; version: number; scopeVersion: number;
  decisions: (Scoped & { answer: string | null })[]; evidence: (Scoped & { artifactVersion: string; result: string })[] };
type Bundle = Scoped & Recorded & { sources: unknown[]; warnings: string[] };
type Run = Scoped & Recorded & { bundleId: string; role: string; parentRunId: string | null; status: string; error: string | null };
type ImplementationProgress = Scoped & Recorded & { targetId: string; status: string; applyStatus: string; fileCount: number;
  appliedAt: string | null; finishedAt: string | null };
type EngineeringRevision = Scoped & Recorded & { targetId: string; digest: string; files: unknown[] };
type EngineeringData = {
  revisions: EngineeringRevision[];
  operations: (Recorded & { revisionId: string | null; actionId: string; stale: boolean; status: string; error: string | null;
    result: { artifactDigest?: string; previewUrl?: string; previewAvailable?: boolean } | null })[];
  feedback: (Scoped & { status: string; scenario: string })[];
};
type VerificationEntry = { id: string; revisionId: string; scenarioId: 'demo-list-recovery' | 'demo-mobile-layout' };
type BrowserVerificationReport = Scoped & Recorded & VerificationEntry & { sourceDigest: string; artifactDigest: string;
  status: string; outcome: string; error: string | null; checks: { label: string; passed: boolean }[] };
type IncidentData = {
  incidents: (Scoped & { taskId: string; originTaskId: string; status: string })[];
  investigations: (Recorded & { taskId: string; revisionId: string; sourceDigest: string; artifactDigest?: string | null;
    kind: string; incidentId: string; recipeId: string; outcome: string })[];
};
type AcceptanceData = Infer<typeof acceptanceDataSchema>;
type PendingWorkflowRequest = { kind: 'apply'; runId: string } | { kind: 'start'; requestId: string };

type ReadResult<T> = { value: T | null; error: string | null };
export type WorkflowData = {
  bundles: ReadResult<Bundle[]>;
  contextTargets: ReadResult<ContextTargetOptions>;
  runs: ReadResult<Run[]>;
  implementations: ReadResult<ImplementationProgress[]>;
  engineering: ReadResult<EngineeringData>;
  delivery: ReadResult<DeliveryOutcomeView>;
  incidents: ReadResult<IncidentData>;
  browser: ReadResult<BrowserVerificationReport[]>;
  acceptance: ReadResult<AcceptanceData>;
};
export type Stage = {
  id: string; title: string; owner: string; state: WorkflowStageState; label: string;
  summary: string; details: string[]; action: string;
  tab?: 'contexts' | 'agent' | 'decisions' | 'evidence' | 'implementation' | 'engineering' | 'verification' | 'acceptance' | 'feedback';
  deliveryEntry?: DeliveryEntry;
  implementationEntry?: ImplementationEntry;
  verificationEntry?: VerificationEntry;
  edit?: boolean; reuse?: boolean; needsDecision?: boolean; needsReverification?: boolean;
};
export const emptyRead = { value: null, error: null };
export const emptyWorkflowData: WorkflowData = {
  bundles: emptyRead, contextTargets: emptyRead, runs: emptyRead, implementations: emptyRead, engineering: emptyRead, delivery: emptyRead,
  incidents: emptyRead, browser: emptyRead, acceptance: emptyRead,
};
const newest = <T extends { createdAt: string }>(records: T[]) =>
  [...records].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
const active = (status: string) => status === 'running' || status === 'queued';
const runLabels: Record<string, string> = {
  queued: '等待执行', running: '执行中', succeeded: '已完成', failed: '执行失败',
  cancelled: '已停止', interrupted: '执行中断',
};
const runLabel = (status: string) => runLabels[status] || '状态待核实';
const fresh = <T extends { stale: boolean; scopeVersion: number; freshnessStale?: boolean }>(value: T, task: Task) =>
  !value.stale && !value.freshnessStale && value.scopeVersion === task.scopeVersion;
const shortId = (id: string) => id.slice(0, 8);

export function needsContextTargets(task: Task, bundles: ReadResult<Bundle[]>) {
  return bundles.value !== null && !bundles.value.some(bundle => fresh(bundle, task));
}

function contextStep(task: Task, data: WorkflowData, bundle: Bundle | undefined, bundlesUnknown: boolean, materialsOnly: boolean): Stage {
  const base = { id: 'context', title: '准备上下文', owner: '上下文工具', tab: 'contexts' as const };
  if (bundlesUnknown) return { ...base, state: 'unknown', label: '待核实', action: '核对上下文记录',
    summary: '先核对当前任务的上下文包。', details: [data.bundles.error || '正在读取上下文记录。'] };
  if (bundle) return { ...base, state: 'done', label: '已装配', action: '查看上下文与来源',
    summary: `已保留 ${bundle.sources.length} 条有来源的资料，供本次任务使用。`,
    details: [`上下文包 ${shortId(bundle.id)}`, ...bundle.warnings.slice(0, 2)] };
  const options = data.contextTargets.value;
  const readiness = options?.taskVersion === task.version ? options.readiness : null;
  const details = ['没有当前范围的上下文包；历史资料仍保留。'];
  if (!readiness) return { ...base, state: 'unknown', label: '待核实', action: materialsOnly ? '核对资料来源' : '核对上下文项目',
    summary: '暂时无法核对当前任务的上下文目标。', details: [...details, data.contextTargets.error || '请刷新进度后重新核对。'] };
  if (readiness.kind === 'blocked') return { ...base, state: 'blocked', label: materialsOnly ? '暂无资料' : '上下文受阻',
    action: materialsOnly ? '查看资料来源' : '查看上下文阻塞',
    summary: readiness.message, details };
  if (readiness.kind === 'select') return { ...base, state: 'pending', label: materialsOnly ? '待选资料' : '待选项目',
    action: materialsOnly ? '选择资料版本' : '选择上下文项目',
    summary: readiness.message, details };
  return { ...base, state: 'pending', label: '待准备', action: '准备项目上下文',
    summary: '在任务继承的项目范围内查找候选，再核对来源和缺口。', details };
}

export function settled<T>(value: PromiseSettledResult<T | null>): ReadResult<T> {
  return value.status === 'fulfilled' ? { value: value.value, error: null }
    : { value: null, error: value.reason instanceof Error ? value.reason.message : '记录暂时无法读取。' };
}
export function accepted(acceptance: AcceptanceData | null, task: Task) {
  return Boolean(acceptance && acceptance.taskVersion === task.version && !acceptance.checklistStale
    && acceptance.summary.total > 0 && acceptance.summary.pass === acceptance.summary.total);
}

export function localPreviewUrl(value: string | undefined | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

type ImplementationStep = Pick<Stage, 'state' | 'label' | 'summary' | 'details' | 'action' | 'implementationEntry'>;

function implementationStep(task: Task, runs: ImplementationProgress[], pending: PendingWorkflowRequest | null, revision?: EngineeringRevision): ImplementationStep | null {
  const originalApplication = pending?.kind === 'apply' ? pending : null;
  const unresolvedApplication = newest(runs.filter(run => run.applyStatus === 'unknown'))
    ?? newest(runs.filter(run => run.applyStatus === 'applying'));
  const applicationRunId = originalApplication?.runId ?? unresolvedApplication?.id;
  if (applicationRunId) {
    const original = runs.find(run => run.id === applicationRunId);
    const applying = original?.applyStatus === 'applying';
    return {
      state: applying ? 'running' : 'unknown',
      label: applying ? '正在应用' : '应用回执待核对',
      summary: '先核对原操作，不会再次写入文件。',
      details: [`实现记录 ${shortId(applicationRunId)}`, ...(original && !fresh(original, task) ? ['原操作属于旧范围，仍可查看。'] : [])],
      action: '核对原应用请求', implementationEntry: { kind: 'receipt', runId: applicationRunId },
    };
  }
  if (pending?.kind === 'start') return {
    state: 'unknown', label: '生成回执待核对', summary: '先找到原生成请求，不重复启动 Agent。',
    details: [`请求 ${pending.requestId}`],
    action: '核对原生成请求', implementationEntry: { kind: 'receipt' },
  };
  const latest = newest(runs.filter(run => fresh(run, task)));
  if (!latest) return null;
  const details = [`实现记录 ${shortId(latest.id)}`];
  const implementationEntry: ImplementationEntry = { kind: 'run', runId: latest.id };
  if (active(latest.status)) return {
    state: 'running', label: '正在生成', summary: '运行记录会自动更新，可以查看实际执行进度。',
    details, action: '查看生成进度', implementationEntry,
  };
  if (latest.status === 'succeeded' && latest.applyStatus === 'pending' && latest.fileCount) return {
    state: 'pending', label: '变更待审阅', summary: `已有 ${latest.fileCount} 个文件的变更，先审阅差异，再决定是否应用。`,
    details, action: '审阅这次变更', implementationEntry,
  };
  if (revision?.targetId === latest.targetId && revision.createdAt >= (latest.appliedAt || latest.finishedAt || latest.createdAt)) return null;
  if (latest.applyStatus === 'applied') return {
    state: 'pending', label: '变更已应用', summary: '代码已写入演练现场，下一步记录成果，再检查与预览。',
    details, action: '查看应用结果', implementationEntry,
  };
  if (latest.applyStatus === 'failed' || latest.status === 'failed' || latest.status === 'interrupted') return {
    state: 'blocked', label: latest.applyStatus === 'failed' ? '应用未完成' : latest.status === 'failed' ? '生成失败' : '生成中断',
    summary: '本次运行未完成，先核对原因再继续。',
    details, action: '查看这次运行', implementationEntry,
  };
  return null;
}

export function workflowProgress(task: Task, data: WorkflowData, pending: PendingWorkflowRequest | null = null, loading = false, materialsOnly = false) {
  const bundles = data.bundles.value?.filter(bundle => fresh(bundle, task)) ?? [];
  const bundle = newest(bundles);
  const pendingDecisions = task.decisions.filter(item => fresh(item, task) && !item.answer);
  const goal: Stage = {
    id: 'goal', title: '明确目标', owner: 'Builder', state: task.goal.trim() && task.acceptance.trim() ? 'done' : 'pending',
    label: task.goal.trim() && task.acceptance.trim() ? '已约定' : '待补充',
    summary: '先说清要改变什么，以及怎样才算完成。',
    details: [task.owner ? `结果负责人：${task.owner}` : '结果负责人待指定', `任务范围修订 ${task.scopeVersion}`],
    action: '编辑目标与验收', edit: true,
  };
  const context = contextStep(task, data, bundle, loading || data.bundles.value === null, materialsOnly);
  if (materialsOnly) {
    const count = pendingDecisions.length;
    const stages: Stage[] = [goal, context, {
      id: 'work', title: count ? '处理待决定事项' : '记录工作成果', owner: 'Builder',
      state: count ? 'blocked' : 'available', label: count ? `${count} 项待决定` : '按需记录',
      summary: '此项目未登记工程运行配置。可在外部 Agent 中接续任务，并将成果和验证依据记回当前项目。',
      details: [`本次范围已登记 ${task.evidence.filter(item => fresh(item, task)).length} 条人工证据`],
      action: count ? '查看待决定事项' : '查看与登记证据', tab: count ? 'decisions' : 'evidence', needsDecision: count > 0,
    }];
    return { stages, ...selectWorkflowNextStep(stages), bundle, revision: undefined, analyst: undefined, reviewer: undefined,
      operations: [], latestScenarios: [], delivery: null };
  }
  const runs = data.runs.value?.filter(run => fresh(run, task) && run.bundleId === bundle?.id) ?? [];
  const analyst = newest(runs.filter(run => run.role === 'analyst'));
  const reviewer = newest(runs.filter(run => run.role === 'reviewer' && run.parentRunId === analyst?.id));
  const revisions = data.engineering.value?.revisions.filter(revision => fresh(revision, task)) ?? [];
  const revision = newest(revisions);
  const operations = data.engineering.value?.operations.filter(operation => !operation.stale && operation.revisionId === revision?.id) ?? [];
  const build = newest(operations.filter(operation => operation.actionId === 'build'));
  const regression = newest(operations.filter(operation => operation.actionId === 'verify'));
  const preview = newest(operations.filter(operation => operation.actionId === 'preview'));
  const browserReports = data.browser.value?.filter(item => fresh(item, task) && item.revisionId === revision?.id
    && item.sourceDigest === revision?.digest && item.artifactDigest === build?.result?.artifactDigest) ?? [];
  const latestScenarios = [...new Set(browserReports.map(item => item.scenarioId))]
    .flatMap(scenarioId => newest(browserReports.filter(item => item.scenarioId === scenarioId)) ?? []);
  const browserPassed = latestScenarios.filter(item => item.status === 'succeeded' && item.outcome === 'passed');
  const browserFailed = latestScenarios.filter(item => !active(item.status) && item.outcome === 'failed');
  const browserUnconfirmed = latestScenarios.filter(item => !active(item.status) && item.outcome === 'unknown');
  const browserRunning = latestScenarios.some(item => active(item.status));
  const openFeedback = data.engineering.value?.feedback.filter(item => item.status === 'open') ?? [];
  const staleEngineeringFeedback = openFeedback.filter(item => !fresh(item, task)).length;
  const versionEvidence = task.evidence.filter(item => fresh(item, task)
    && revision && [revision.id, revision.digest].includes(item.artifactVersion));
  const sceneEvidence = versionEvidence.filter(item => item.result === 'pass');
  const conflictingEvidence = versionEvidence.filter(item => item.result === 'fail');
  const repairReports = data.incidents.value?.investigations.filter(item => item.taskId === task.id && item.revisionId === revision?.id
    && item.sourceDigest === revision?.digest && item.artifactDigest === build?.result?.artifactDigest
    && item.kind === 'repair-validation') ?? [];
  const reportKeys = [...new Set(repairReports.map(item => `${item.incidentId}:${item.recipeId}`))];
  const latestRepairs = reportKeys.flatMap(key => newest(repairReports.filter(item => `${item.incidentId}:${item.recipeId}` === key)) ?? []);
  const investigations = latestRepairs.filter(item => item.outcome === 'passed');
  const repairFailures = latestRepairs.filter(item => item.outcome === 'failed');
  const unknown = (key: keyof WorkflowData) => loading || data[key].value === null;
  const contextUnknown = unknown('bundles');
  const planUnknown = unknown('runs') || contextUnknown;
  const engineeringUnknown = unknown('engineering');
  const feedbackUnknown = unknown('incidents');
  const verificationUnknown = engineeringUnknown || feedbackUnknown || unknown('browser');
  const verificationFailed = openFeedback.length || browserFailed.length || conflictingEvidence.length || repairFailures.length;
  const verificationEntry = browserRunning ? undefined
    : newest(browserFailed) ?? (verificationFailed ? undefined : newest(browserUnconfirmed));
  const implementation = implementationStep(task, data.implementations.value ?? [], pending, revision);
  const buildUnknown = engineeringUnknown || (!revision && unknown('implementations'));
  const taskIncidents = data.incidents.value?.incidents.filter(item => item.taskId === task.id) ?? [];
  const incidents = taskIncidents.filter(item => fresh(item, task));
  const linkedIncidents = data.incidents.value?.incidents.filter(item => item.originTaskId === task.id && item.taskId !== task.id) ?? [];
  const unresolved = incidents.filter(item => item.status === 'open');
  const staleUnresolved = taskIncidents.filter(item => item.status === 'open' && !fresh(item, task));
  const feedbackStage = feedbackStageState({
    unknown: feedbackUnknown,
    open: unresolved.length,
    staleOpen: staleUnresolved.length,
    total: incidents.length + staleUnresolved.length,
  });
  const planRunning = [analyst, reviewer].some(run => run && active(run.status));
  const planFailed = [analyst, reviewer].some(run => run?.status === 'failed' || run?.status === 'interrupted');
  const engineeringRunning = operations.some(operation => active(operation.status));
  const engineeringFailed = [build, regression, preview].some(operation => operation?.status === 'failed');
  const identity = revision ? `成果 ${shortId(revision.id)} · ${revision.files.length} 个文件` : '还没有当前范围的成果版本';
  const acceptance = data.acceptance.value;
  const acceptanceUnknown = unknown('acceptance') || acceptance?.taskVersion !== task.version;
  const acceptanceComplete = !acceptanceUnknown && accepted(acceptance, task);
  const delivery = acceptanceComplete && data.delivery.value?.taskVersion === task.version ? data.delivery.value : null;
  const deliveryStatus = deliveryProgressPresentation[delivery?.progress.kind ?? (acceptanceComplete ? 'unavailable' : 'prepare-handoff')];
  const [deliverySummary, ...deliveryReasons] = delivery?.progress.reasons ?? [acceptanceComplete
    ? data.delivery.error || '请重新核对当前任务的交付记录。'
    : '逐项验收当前成果后，再固定业务发布交接。'];
  const stages: Stage[] = [
    goal, context,
    {
      id: 'plan', title: '方案与取舍', owner: 'Agent + Builder',
      state: planUnknown ? 'unknown' : planRunning ? 'running' : pendingDecisions.length || planFailed ? 'blocked'
        : analyst?.status === 'succeeded' && reviewer?.status === 'succeeded' ? 'done' : 'pending',
      label: planUnknown ? '待核实' : planRunning ? '分析中' : pendingDecisions.length ? '待决定'
        : planFailed ? '需处理' : analyst?.status === 'succeeded' && reviewer?.status === 'succeeded' ? '已检查' : '待分析',
      summary: pendingDecisions.length ? `有 ${pendingDecisions.length} 项取舍需要作出决定。`
        : reviewer?.status === 'succeeded' ? '同一上下文的方案已独立检查，业务取舍仍由人决定。'
          : 'Agent 提出方案，另一角色检查；必要决定留在原任务。',
      details: planUnknown ? [data.runs.error || data.bundles.error || '正在读取实际运行记录。']
        : [analyst ? `分析：${analyst.status === 'succeeded' ? '已返回结果' : analyst.error || runLabel(analyst.status)}` : '尚未运行当前上下文的分析',
          reviewer ? `独立方案检查：${reviewer.status === 'succeeded' ? '已返回结果' : reviewer.error || runLabel(reviewer.status)}` : '独立方案检查待运行'],
      action: pendingDecisions.length ? '处理必要决定' : '打开 Agent 工作记录', tab: pendingDecisions.length ? 'decisions' : 'agent',
      needsDecision: pendingDecisions.length > 0,
    },
    {
      id: 'build', title: '实现与预览', owner: '编程 Agent + 工具',
      state: buildUnknown ? 'unknown' : engineeringRunning ? 'running' : engineeringFailed ? 'blocked'
        : preview?.status === 'succeeded' && preview.result?.previewAvailable ? 'done' : 'pending',
      label: buildUnknown ? '待核实' : engineeringRunning ? '执行中' : engineeringFailed ? '需处理'
        : preview?.result?.previewAvailable ? '可试用' : revision ? '已有成果' : '待实现',
      summary: preview?.result?.previewAvailable ? '当前成果已有可操作预览，可以直接试用。'
        : '查看代码变更，运行检查和构建，再打开同一版本的预览。',
      details: buildUnknown ? [data.engineering.error || data.implementations.error || '正在读取实现与工程记录。']
        : [identity, build ? `构建：${build.status === 'succeeded' ? '已保存固定产物' : build.error || runLabel(build.status)}` : '当前成果尚未成功构建'],
      action: buildUnknown ? '核对实现记录' : revision || task.status === 'archived' ? '查看代码实现与变更' : '开始代码实现',
      tab: 'implementation', ...implementation,
    },
    {
      id: 'verify', title: '验证与返修', owner: '验证工具 + Builder',
      state: verificationUnknown ? 'unknown' : browserRunning ? 'running'
        : verificationFailed ? 'blocked' : browserUnconfirmed.length ? 'unknown'
          : browserPassed.length || sceneEvidence.length || investigations.length ? 'done' : 'pending',
      label: verificationUnknown ? '待核实' : browserRunning ? '验证中'
        : verificationFailed ? '待返修' : browserUnconfirmed.length ? '待核实'
          : browserPassed.length ? '场景通过' : sceneEvidence.length || investigations.length ? '已留证' : '待场景验证',
      summary: staleEngineeringFeedback ? `${staleEngineeringFeedback} 项工程定位反馈的范围已变化，需要明确复查并关联新成果的通过回归。`
        : openFeedback.length ? `${openFeedback.length} 项问题尚未关闭，返修后需验证新成果。`
        : browserFailed.length ? `${browserFailed.length} 个固定场景尚未通过，查看实际页面和失败依据。`
          : conflictingEvidence.length || repairFailures.length ? '当前成果仍有明确失败记录，需核对依据并处理，不能用旧通过结论替代。'
          : browserUnconfirmed.length ? `${browserUnconfirmed.length} 个固定场景未取得结论，请核对执行记录。`
            : browserPassed.length ? `${browserPassed.length} 个固定浏览器场景已通过，Builder 仍需亲自验收。`
            : sceneEvidence.length || investigations.length ? '当前成果已有验证依据，打开原记录核对执行来源与业务结论。'
          : '用真实页面复现场景；发现问题后返修，再验证同一场景。',
      details: verificationUnknown ? [data.browser.error || data.engineering.error || data.incidents.error || '正在读取验证记录。']
        : [regression?.status === 'succeeded' ? '固定回归已通过；它不代替业务验收。' : '固定回归尚未通过。',
        ...(openFeedback.length ? openFeedback.slice(0, 2).map(item => item.scenario)
          : browserFailed.length ? browserFailed.flatMap(item => item.checks.filter(check => !check.passed).map(check => check.label)).slice(0, 2)
            : browserUnconfirmed.length ? browserUnconfirmed.slice(0, 2).map(item => item.error || `验证报告 ${shortId(item.id)} · 结果未确认`)
              : [`浏览器通过 ${browserPassed.length} 个场景 · 人工记录 ${sceneEvidence.length} 条`])],
      action: staleEngineeringFeedback ? '核对过期工程反馈' : verificationEntry && !verificationFailed ? '核对验证报告' : '打开浏览器验证',
      tab: staleEngineeringFeedback ? 'engineering' : 'verification',
      verificationEntry: staleEngineeringFeedback ? undefined : verificationEntry,
    },
    {
      id: 'acceptance', title: '任务验收', owner: 'Builder',
      state: acceptanceUnknown ? 'unknown' : acceptance?.summary.fail ? 'blocked' : acceptanceComplete ? 'done' : 'pending',
      label: acceptanceUnknown ? '待核实' : acceptanceComplete ? '当前成果已验收' : acceptance?.summary.fail ? '存在未通过项'
        : acceptance?.checklistStale ? '清单已过期' : acceptance?.checklist ? '待逐项判断' : '待确认清单',
      summary: acceptanceComplete ? 'Builder 已对当前成果逐项保存通过判断，可打开核对依据与历史。'
        : '确认任务验收清单，对照当前成果与已有证据逐项保存业务判断。',
      details: acceptanceUnknown ? [data.acceptance.error || '正在读取当前成果的验收记录。']
        : [`通过 ${acceptance?.summary.pass ?? 0} 项 · 未通过 ${acceptance?.summary.fail ?? 0} 项 · 未验证 ${acceptance?.summary.unverified ?? 0} 项 · 需人工判断 ${acceptance?.summary.needs_judgment ?? 0} 项`,
          '技术检查、业务验收和发布批准分别记录；验收不会自动启动返修或发布。'],
      action: '打开任务验收', tab: 'acceptance',
    },
    {
      id: 'release', title: '交接、线上验收与采用', owner: 'Builder + 发布负责人',
      state: deliveryStatus.state, label: deliveryStatus.label, summary: deliverySummary,
      details: [...deliveryReasons, ...(delivery?.currentHandoffId ? [`交接 ${shortId(delivery.currentHandoffId)}`] : []),
        'Conduit 本机演练单独记录，不代替业务交接。'],
      action: deliveryStatus.action,
      deliveryEntry: deliveryEntryFor(delivery),
    },
    {
      id: 'feedback', title: '反馈与调查', owner: 'Builder + 工具',
      state: feedbackStage.state,
      label: feedbackStage.label,
      summary: staleUnresolved.length ? `${staleUnresolved.length} 项未关闭问题的范围已变化，重新核实后才能继续当前范围调查。`
        : unresolved.length ? `${unresolved.length} 项反馈问题需要继续调查。`
        : incidents.length ? '当前范围的反馈问题已技术关闭，业务采用需单独验收。'
          : '反馈关联具体版本，原问题回到原任务，新目标另建关联任务。',
      details: feedbackUnknown ? [data.incidents.error || '正在读取调查记录。']
        : [`当前范围问题 ${incidents.length} 项`, ...(staleUnresolved.length ? [`另有 ${staleUnresolved.length} 项未关闭问题待范围复核`] : []),
          `另有 ${linkedIncidents.length} 项新目标已转到关联任务`,
          `本任务复现、复验与回读记录 ${data.incidents.value?.investigations.filter(item => item.taskId === task.id).length ?? 0} 条`],
      action: '查看反馈与版本', tab: 'feedback',
      needsReverification: staleUnresolved.length > 0,
    },
    {
      id: 'reuse', title: '沉淀与复用', owner: '维护者',
      state: 'available', label: '按需维护',
      summary: '将本次发现整理为知识维护建议，评审后用于后续任务。',
      details: ['知识、Agent / Skill 评测和项目模板在复用中心统一维护。', '任务完成不会自动把经验标为可复用。'],
      action: '打开知识维护', reuse: true,
    },
  ];
  return { stages, ...selectWorkflowNextStep(stages), revision, bundle, analyst, reviewer, operations, latestScenarios, delivery };
}
