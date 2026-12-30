import { WorkHistory } from './WorkHistory';
import { lazy, useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import { ArrowLeft, Download, Maximize2, Minimize2, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { TaskLink } from './TaskLink';
import type { Project, Task } from '../types';
import { EmptyState, Source, Status, formatTime } from './shared';
import { api } from '../api';
import { useRead } from './reuse/shared';
import type { DeliveryEntry } from '../../contracts/delivery-progress.ts';
import type { VerificationEntry } from '../implementation-api';
import type { ImplementationHandoff } from '../implementation-handoff';
import { readReviewedPlan, saveReviewedPlan, type ImplementationEntry, type ReviewedPlanSelection } from '../implementation-session';
import { materialStageGroups, taskStageFor, taskStageGroups as allStages, type DetailAction, type TaskStageGroup, type TaskTab } from '../task-navigation';
import { DeferredContent } from './DeferredContent';
import { TaskBrief } from './TaskBrief';
import { WorkflowPanel } from './WorkflowPanel';
import './task-navigation.css';

const ContextBundles = lazy(() => import('./ContextBundles').then(module => ({ default: module.ContextBundles })));
const BundleRecord = lazy(() => import('./ContextBundles').then(module => ({ default: module.BundleRecord })));
const AgentRuns = lazy(() => import('./AgentRuns').then(module => ({ default: module.AgentRuns })));
const EngineeringPanel = lazy(() => import('./EngineeringPanel').then(module => ({ default: module.EngineeringPanel })));
const ReleasePanel = lazy(() => import('./ReleasePanel').then(module => ({ default: module.ReleasePanel })));
const ManualReleasePanel = lazy(() => import('./ManualReleasePanel').then(module => ({ default: module.ManualReleasePanel })));
const FeedbackPanel = lazy(() => import('./FeedbackPanel').then(module => ({ default: module.FeedbackPanel })));
const ExecutionPanel = lazy(() => import('./ExecutionPanel').then(module => ({ default: module.ExecutionPanel })));
const TaskConfigPanel = lazy(() => import('./ProjectSetup').then(module => ({ default: module.TaskConfigPanel })));
const ImplementationPanel = lazy(() => import('./ImplementationPanel').then(module => ({ default: module.ImplementationPanel })));
const BrowserVerificationPanel = lazy(() => import('./ImplementationPanel').then(module => ({ default: module.BrowserVerificationPanel })));
const AcceptancePanel = lazy(() => import('./AcceptancePanel').then(module => ({ default: module.AcceptancePanel })));

type TaskEntry =
  | { kind: 'delivery'; delivery: DeliveryEntry }
  | { kind: 'implementation'; implementation: ImplementationEntry }
  | { kind: 'verification'; report: VerificationEntry };

export function TaskDetail({ task, destinations, readOnly = false, managed = false, canDeleteLegacy = false, onAction, onTaskUpdated, onOpenTask, onOpenProject, onOpenReuse, onInspect, onExport, onBack, inspecting, exporting, initialTab = 'overview' }: {
  destinations: Project[];
  canDeleteLegacy?: boolean;
  task: Task; readOnly?: boolean; managed?: boolean; onAction: (action: DetailAction) => void; onInspect: () => void;
  onTaskUpdated: (task: Task) => void;
  onOpenTask: (taskId: string) => void;
  onOpenProject: () => void;
  onOpenReuse?: () => void;
  onExport: () => void; onBack: () => void; inspecting: boolean; exporting: boolean;
  initialTab?: TaskTab;
}) {
  const taskStageGroups: readonly TaskStageGroup[] = managed ? materialStageGroups : allStages;
  const [tab, setTab] = useState<TaskTab>(() => taskStageGroups.some(group => group.tabs.some(item => item.id === initialTab)) ? initialTab : 'overview');
  const [focused, setFocused] = useState(false);
  const [contextReturn, setContextReturn] = useState<number | null>(null);
  const [engineeringBundle, setEngineeringBundle] = useState<{ scope: number; id: string } | null>(null);
  const [verificationRevision, setVerificationRevision] = useState<{ scope: number; id: string } | null>(null);
  const [entry, setEntry] = useState<TaskEntry | null>(null);
  const [implementationHandoff, setImplementationHandoff] = useState<ImplementationHandoff | null>(null);
  const [reviewedPlan, setReviewedPlan] = useState(() => readReviewedPlan(task.id));
  const [planStorageError, setPlanStorageError] = useState(false);
  const effective = useRead(useCallback(async (signal: AbortSignal) => managed ? null : api.getTaskEffectiveConfig(task.id, signal), [managed, task.id, task.version]));
  const groupRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const sectionRefs = useRef<Partial<Record<TaskTab, HTMLButtonElement | null>>>({});
  const lastTabs = useRef<Partial<Record<TaskStageGroup['id'], TaskTab>>>({});
  const pendingFocus = useRef(false);
  const group = taskStageFor(tab, taskStageGroups);
  useEffect(() => {
    if (!pendingFocus.current) return;
    pendingFocus.current = false;
    const control = sectionRefs.current[tab] || groupRefs.current[taskStageGroups.indexOf(group)];
    control?.focus({ preventScroll: true });
    control?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tab, group, taskStageGroups]);
  function openTab(next: TaskTab, destination: TaskEntry | null = null) {
    const nextGroup = taskStageFor(next, taskStageGroups);
    if (!nextGroup.tabs.some(section => section.id === next)) return;
    setEntry(destination);
    if (next !== 'contexts') setContextReturn(null);
    lastTabs.current[nextGroup.id] = next;
    if (next === tab) {
      pendingFocus.current = false;
      (sectionRefs.current[next] || groupRefs.current[taskStageGroups.indexOf(nextGroup)])?.focus({ preventScroll: true });
      return;
    }
    pendingFocus.current = !destination;
    setTab(next);
  }
  function openGroup(index: number, focus = false) {
    setEntry(null);
    const nextGroup = taskStageGroups[index];
    pendingFocus.current = false;
    const next = lastTabs.current[nextGroup.id] ?? nextGroup.tabs[0].id;
    if (next !== 'contexts') setContextReturn(null);
    setTab(next);
    if (focus) groupRefs.current[index]?.focus();
  }
  function openConfig() { openTab('config'); }
  function changeReviewedPlan(selection: ReviewedPlanSelection | null) {
    setReviewedPlan(selection);
    try {
      saveReviewedPlan(task.id, selection);
      setPlanStorageError(false);
    } catch { setPlanStorageError(true); }
  }
  const pendingCount = task.decisions.filter(decision => !decision.answer && !decision.stale).length;

  function renderPanel(): ReactElement {
    switch (tab) {
      case 'overview':
        return <>
          <WorkflowPanel task={task} materialsOnly={managed} onOpen={openTab} onOpenDelivery={delivery => openTab('manual-release', { kind: 'delivery', delivery })}
            onOpenImplementation={implementation => openTab('implementation', { kind: 'implementation', implementation })}
            onOpenVerification={report => openTab('verification', { kind: 'verification', report })}
            onEdit={() => onAction({ type: 'edit' })} onOpenReuse={onOpenReuse} />
          {!managed && <details className="workflow-inspection"><summary>检查代码环境</summary><Overview task={task} onInspect={onInspect} inspecting={inspecting} /></details>}
        </>;
      case 'config':
        return <TaskConfigPanel task={task} config={effective.data} loading={effective.loading} error={effective.error} onRefresh={effective.reload} onOpenProject={onOpenProject}
          onAdopted={(updated, nextConfig) => { onTaskUpdated(updated); effective.setData(nextConfig); }} />;
      case 'contexts':
        return <>
          <ContextBundles task={task} materialsOnly={managed} onReviewProject={task.projectBinding ? openConfig : onOpenProject} onTaskUpdated={onTaskUpdated} onOpenAgent={managed ? undefined : () => openTab('agent')}
            onReturnToEngineering={contextReturn === task.scopeVersion ? id => { setEngineeringBundle({ scope: task.scopeVersion, id }); openTab('engineering'); } : undefined} />
          <section className="manual-contexts">
            <PanelHeading title="补充上下文" description="记录尚未进入登记资料的业务信息、引用与缺口。新快照会包含这些记录。" action="补充上下文" onAction={() => onAction({ type: 'context' })} />
            {task.contexts.length ? <div className="record-list">{task.contexts.map(context => <article className="record" key={context.id}>
              <div className="record-heading"><h3>{context.title}</h3><button type="button" className="icon-button danger" aria-label={`移除上下文：${context.title}`} onClick={() => onAction({ type: 'delete-context', context })}><Trash2 size={16} /></button></div>
              <Source value={context.source} /><p className="preserve-lines">{context.notes}</p><small>添加于 {formatTime(context.createdAt)}</small>
            </article>)}</div> : <EmptyState title="上下文还待补齐">先添加业务说明、代码入口或规范引用。资料会保留在当前 Issue 中。</EmptyState>}
          </section>
        </>;
      case 'engineering':
        return <EngineeringPanel task={task} inheritedTargetId={effective.data?.config?.engineering.targetId} onTaskUpdated={onTaskUpdated}
          onOpenImplementation={() => openTab('implementation')} implementationHandoff={implementationHandoff}
          onOpenContexts={() => { setContextReturn(task.scopeVersion); openTab('contexts'); }}
          returnedBundleId={engineeringBundle?.scope === task.scopeVersion ? engineeringBundle.id : undefined}
          onConsumeBundle={() => setEngineeringBundle(null)}
          onOpenVerification={id => { setVerificationRevision({ scope: task.scopeVersion, id }); openTab('verification'); }} />;
      case 'implementation':
        return <ImplementationPanel task={task} entry={entry?.kind === 'implementation' ? entry.implementation : null} onTaskUpdated={onTaskUpdated}
          reviewedPlan={reviewedPlan} planStorageError={planStorageError} onRemoveReviewedPlan={() => changeReviewedPlan(null)}
          onOpenDecisions={() => openTab('decisions')}
          onOpenEngineering={handoff => { setImplementationHandoff(handoff || null); openTab('engineering'); }} />;
      case 'verification':
        return <BrowserVerificationPanel task={task} onOpenImplementation={() => openTab('implementation')} onOpenFeedback={() => openTab('feedback')}
          initialReport={entry?.kind === 'verification' ? entry.report : undefined}
          initialRevisionId={verificationRevision?.scope === task.scopeVersion ? verificationRevision.id : undefined}
          onOpenAcceptance={() => openTab('acceptance')} />;
      case 'acceptance':
        return <AcceptancePanel task={task} onTaskUpdated={onTaskUpdated}
          onOpenRelease={() => openTab('manual-release')}
          onOpenEvidence={kind => openTab(kind === 'engineering' ? 'engineering' : kind === 'browser' ? 'verification' : 'evidence')} />;
      case 'manual-release':
        return <ManualReleasePanel task={task} entry={entry?.kind === 'delivery' ? entry.delivery : null} onTaskUpdated={onTaskUpdated} onOpen={openTab} />;
      case 'release':
        return <ReleasePanel task={task} onTaskUpdated={onTaskUpdated} />;
      case 'feedback':
        return <FeedbackPanel task={task} onTaskUpdated={onTaskUpdated} onOpenTask={onOpenTask} />;
      case 'execution':
        return <ExecutionPanel task={task} onTaskUpdated={onTaskUpdated} />;
      case 'agent':
        return <AgentRuns task={task} onTaskUpdated={onTaskUpdated} onUseReviewedPlan={selection => {
          changeReviewedPlan(selection); openTab('implementation');
        }} />;
      case 'evidence':
        return <section>
          <PanelHeading title="验收证据" description="此处为人工登记的依据，不代表系统已自动验证。" action="登记证据" onAction={() => onAction({ type: 'evidence' })} />
          {task.evidence.length ? <div className="record-list">{task.evidence.map(evidence => <article className={`record${evidence.stale ? ' stale-record' : ''}`} key={evidence.id}>
            <div className="record-heading"><h3>{evidence.title}</h3><span className={`result result-${evidence.result}`}>{evidence.result === 'pass' ? '记录为通过' : evidence.result === 'fail' ? '记录为失败' : '待核实'}</span></div>
            <div className="record-labels"><span>人工登记</span><span>成果版本：<code>{evidence.artifactVersion}</code></span>{evidence.stale ? <span className="stale-label">已过期 · Issue 范围已变化</span> : <span>范围修订 {evidence.scopeVersion}</span>}</div>
            <Source value={evidence.source} /><p className="preserve-lines">{evidence.notes}</p><small>登记于 {formatTime(evidence.createdAt)}</small>
          </article>)}</div> : <EmptyState title="还没有验收依据">记录实际报告或成果的来源与版本。没有证据时，Issue 不能被视为已验证。</EmptyState>}
        </section>;
      case 'decisions':
        return <section>
          <PanelHeading title="需要处理的决定" description="把问题与依据放在一起，保留作出决定的人和适用范围。" action="提出决定" onAction={() => onAction({ type: 'decision' })} />
          {task.decisions.length ? <div className="record-list">{task.decisions.map(decision => <article className={`record${decision.stale ? ' stale-record' : ''}`} key={decision.id}>
            <div className="record-heading"><h3>{decision.question}</h3><span className={`result ${decision.stale ? 'result-unverified' : decision.answer ? 'result-pass' : 'result-unverified'}`}>{decision.stale ? '已过期' : decision.answer ? '已决定' : '待决定'}</span></div>
            <p className="preserve-lines">{decision.context || '未补充背景'}</p>
            {decision.answer ? <div className="decision-answer"><p className="preserve-lines">{decision.answer}</p><small>{decision.resolvedBy} · {decision.resolvedAt ? formatTime(decision.resolvedAt) : ''}</small></div>
              : decision.stale ? <p className="muted">Issue 范围已变化，请基于当前范围重新提出决定。</p>
                : <button className="button" type="button" onClick={() => onAction({ type: 'resolve', decision })}>处理这个决定</button>}
            <small>提出于 {formatTime(decision.createdAt)} · 范围修订 {decision.scopeVersion}</small>
          </article>)}</div> : <EmptyState title="暂时没有待决定事项">遇到业务取舍或资料缺口时，写下问题和背景，再交由适当的人判断。</EmptyState>}
        </section>;
      case 'activity':
        return <section>
          <PanelHeading title="Issue 活动" description="由服务记录的实际修改与检查。" />
          {task.events.length ? <ol className="timeline">{[...task.events].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(event => <li key={event.id}><span className="timeline-dot" aria-hidden="true" /><div><p>{event.message}</p><time dateTime={event.createdAt}>{formatTime(event.createdAt)}</time></div></li>)}</ol>
            : <EmptyState title="还没有活动">Issue 的实际修改与检查会记录在这里。</EmptyState>}
        </section>;
    }
  }

  return <article className="task-detail" aria-labelledby="task-title" data-focused={focused}>
    <button type="button" className="mobile-back text-button" onClick={onBack}><ArrowLeft size={17} />返回 Issue 列表</button>
    <header className="detail-header">
      <div className="detail-heading">
        <div className="title-line"><h1 id="task-title" tabIndex={-1}>{task.title}</h1>{(!task.workOnly || task.status !== 'draft') && <Status status={task.status} />}</div>
        <div className="task-meta"><TaskLink key={task.taskPath} task={task} destinations={destinations} /><span>{task.visibility === 'private' ? '个人可见' : '原工作台可见'}</span><span>负责人 <strong>{task.owner || '待指定'}</strong></span><span>修订 <strong>{task.version}</strong></span>
          {task.workOnly ? <span>个人工作记录</span> : managed ? <span>未登记工程运行配置</span> : <button type="button" className="text-button task-config-link" onClick={openConfig}>{task.projectBinding ? `已继承项目配置 v${task.projectBinding.revision}` : '未绑定项目配置'}</button>}</div>
      </div>
      <div className="detail-actions">
        {!task.workOnly && <button type="button" className="button workflow-focus-toggle" aria-pressed={focused} onClick={() => setFocused(value => !value)}>{focused ? <Minimize2 size={16} /> : <Maximize2 size={16} />}{focused ? '退出聚焦' : '聚焦 Issue'}</button>}
        <button type="button" className="button" disabled={readOnly} onClick={() => onAction({ type: 'edit' })}><Pencil size={16} />编辑 Issue</button>
        <button type="button" className="button" disabled={exporting} onClick={onExport}><Download size={16} />{exporting ? '正在导出…' : '导出 Issue'}</button>
        {!readOnly && (task.visibility === 'private' || canDeleteLegacy) && <button type="button" className="button danger" onClick={() => onAction({ type: 'delete-task' })}><Trash2 size={16} />删除 Issue</button>}
      </div>
    </header>
    {task.projectBinding && (effective.error || effective.data?.status === 'drifted' || effective.data?.status === 'disabled') ? <div className="task-config-alert" role="status">
      <span>{effective.error ? '生效配置暂时无法核对。' : effective.data?.status === 'disabled' ? '项目配置已停用，已有记录保留。' : '项目配置或运行条件已变化。'}</span>
      <button type="button" className="text-button" onClick={openConfig}>查看原因</button>
    </div> : null}
    <div className="task-context-strip">
      <TaskBrief goal={task.goal} acceptance={task.acceptance} source={task.source} onEdit={readOnly ? undefined : () => onAction({ type: 'edit' })} />
      {!task.workOnly && <div className="task-context-links">
        <button type="button" onClick={() => openTab('contexts')}>补充资料 <strong>{task.contexts.length}</strong></button>
        <button type="button" onClick={() => openTab('evidence')}>人工证据 <strong>{task.evidence.length}</strong></button>
        <button type="button" className={pendingCount ? 'has-pending' : ''} onClick={() => openTab('decisions')}>待决定 <strong>{pendingCount}</strong></button>
      </div>}
    </div>
    {task.workOnly && task.events.some(event => event.type === 'bundle.created') &&
      <TemplateMaterials key={task.id} task={task} />}
    <WorkHistory task={task} readOnly={readOnly} onUpdated={onTaskUpdated} />
    {!task.workOnly && <>
    <div className="tabs task-stage-tabs" role="tablist" aria-label="Issue 阶段">
      {taskStageGroups.map((item, index) => <button key={item.id} ref={el => { groupRefs.current[index] = el; }}
        id={`stage-${item.id}`} role="tab" type="button" aria-selected={group.id === item.id}
        aria-controls="task-stage-panel" tabIndex={group.id === item.id ? 0 : -1}
        onClick={() => openGroup(index)} onKeyDown={event => {
          let next: number | undefined;
          if (event.key === 'ArrowRight') next = (index + 1) % taskStageGroups.length;
          if (event.key === 'ArrowLeft') next = (index + taskStageGroups.length - 1) % taskStageGroups.length;
          if (event.key === 'Home') next = 0;
          if (event.key === 'End') next = taskStageGroups.length - 1;
          if (next !== undefined) { event.preventDefault(); openGroup(next, true); }
        }}>{item.label}</button>)}
    </div>
    <div id="task-stage-panel" role="tabpanel" aria-labelledby={`stage-${group.id}`} tabIndex={0}>
      {group.tabs.length > 1 ? <div className="task-section-bar">
        <nav aria-label={`${group.label}中的操作`} className="task-section-nav">
          {group.tabs.map(({ id, label }) => <button type="button" key={id} id={`section-${id}`} ref={el => { sectionRefs.current[id] = el; }}
            aria-current={tab === id ? 'page' : undefined} onClick={() => openTab(id)}>
            {label}{id === 'decisions' && pendingCount ? <span className="tab-count">{pendingCount}</span> : null}
          </button>)}
        </nav>
        <p>{group.description}</p>
      </div> : null}
      <div className="tab-panel" id="task-panel">
        <DeferredContent key={tab} loading="正在加载当前面板…">{renderPanel()}</DeferredContent>
      </div>
    </div>
    </>}
  </article>;
}

function TemplateMaterials({ task }: { task: Task }) {
  const read = useRead(useCallback((signal: AbortSignal) => api.listBundles(task.id, signal), [task.id, task.version]));
  return <section className="work-history" aria-label="模板资料快照">
    <h2>模板资料快照</h2>
    {read.error ? <p role="alert">{read.error} <button className="text-button" onClick={read.reload}>重新读取</button></p>
      : read.loading ? <p role="status">正在读取资料…</p>
        : <DeferredContent loading="正在打开快照…">
          {read.data?.map(bundle => <BundleRecord key={bundle.id} bundle={bundle} currentScope={task.scopeVersion} />)}
        </DeferredContent>}
  </section>;
}

function PanelHeading({ title, description, action, onAction }: { title: string; description: string; action?: string; onAction?: () => void }) {
  return <div className="panel-heading"><div><h2>{title}</h2><p>{description}</p></div>{action ? <button className="button" type="button" onClick={onAction}><Plus size={16} />{action}</button> : null}</div>;
}

function Overview({ task, onInspect, inspecting }: { task: Task; onInspect: () => void; inspecting: boolean }) {
  const inspection = task.inspection;
  return <>
    <section className="inspection-box" aria-label="代码环境">
      <div className="inspection-header"><h2>代码环境</h2><button className="button primary" type="button" disabled={inspecting} onClick={onInspect}><RefreshCw size={16} />{inspecting ? '正在检查…' : '检查代码环境'}</button></div>
      {!inspection ? <p className="inspection-status">尚未检查</p> : inspection.status === 'unavailable' ? <div className="inspection-error"><strong>检查暂不可用</strong><p>{inspection.message || '无法确定当前代码状态。'}</p></div> : <>
        <dl className="inspection-facts"><div><dt>分支</dt><dd>{inspection.branch || '未知'}</dd></div><div><dt>提交</dt><dd><code>{inspection.head ? inspection.head.slice(0, 12) : '尚无提交'}</code></dd></div><div><dt>工作区</dt><dd>{inspection.dirty === true ? `有未提交修改（${inspection.changedFiles.length} 项）` : inspection.dirty === false ? '工作区干净' : '状态未知'}</dd></div></dl>
        {inspection.changedFiles.length ? <details className="changed-files"><summary>查看修改路径</summary><ul>{inspection.changedFiles.map((file, index) => <li key={`${file.path}-${index}`}><code>{file.status}</code><span>{file.path}</span></li>)}</ul></details> : null}
        {inspection.dirty || !inspection.head ? <p className="inspection-caution">当前代码尚未形成可独立引用的完整提交版本。</p> : null}
      </>}
      <p className="inspection-note">只读取当前项目的 Git 状态，不代表运行环境或 Agent 已就绪。{inspection ? <span>检查于 {formatTime(inspection.observedAt)}</span> : null}</p>
    </section>
  </>;
}
