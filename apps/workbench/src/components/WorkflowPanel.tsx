import { useEffect, useRef, useState } from 'react';
import { ArrowRight, BookOpen, Check, Circle, CircleAlert, ExternalLink, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { browserVerificationApi, implementationApi } from '../implementation-api';
import { implementationRequestId, readPendingImplementation, restorePendingImplementation } from '../implementation-session';
import type { Task } from '../types';
import type { TaskTab } from '../task-navigation';
import type { DeliveryEntry } from '../../contracts/delivery-progress.ts';
import type { ImplementationEntry } from '../../contracts/workflow-next-step.ts';
import { accepted, emptyWorkflowData, localPreviewUrl, needsContextTargets, settled, workflowProgress, type Stage, type WorkflowData } from '../../contracts/workflow-progress.ts';
import { formatTime } from './shared';
import './workflow.css';

export function WorkflowPanel({ task, materialsOnly = false, onOpen, onOpenDelivery, onOpenImplementation, onOpenVerification, onEdit, onOpenReuse }: {
  task: Task; materialsOnly?: boolean; onOpen: (tab: TaskTab) => void; onOpenDelivery: (entry: DeliveryEntry) => void;
  onOpenImplementation: (entry: ImplementationEntry) => void; onOpenVerification: (entry: NonNullable<Stage['verificationEntry']>) => void;
  onEdit: () => void; onOpenReuse?: () => void;
}) {
  const [data, setData] = useState<WorkflowData>(emptyWorkflowData);
  const [pending, setPending] = useState(() => readPendingImplementation(task.id));
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [observedAt, setObservedAt] = useState<string | null>(null);
  const [observedTaskVersion, setObservedTaskVersion] = useState<string | null>(null);
  const sequence = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const current = ++sequence.current;
    setLoading(true);
    // 分别处理来源错误，避免某个服务不可用时把空数组误报成阶段完成。
    void Promise.allSettled([
      api.listBundles(task.id, controller.signal), materialsOnly ? null : api.listRuns(task.id, controller.signal),
      materialsOnly ? null : api.getEngineering(task.id, controller.signal),
      materialsOnly ? null : api.getIncidents(task.id, controller.signal),
      materialsOnly ? null : browserVerificationApi.list(task.id, controller.signal),
      materialsOnly ? null : api.getAcceptance(task.id, controller.signal),
      materialsOnly ? null : implementationApi.progress(task.id, controller.signal),
    ]).then(async ([bundles, runs, engineering, incidents, browser, acceptance, implementations]) => {
      if (controller.signal.aborted || current !== sequence.current) return;
      const checkedBundles = settled(bundles);
      const checkedAcceptance = settled(acceptance);
      const [contextTargets, delivery] = await Promise.allSettled([
        needsContextTargets(task, checkedBundles) ? api.getContextTargets(task.id, controller.signal) : null,
        accepted(checkedAcceptance.value, task) ? api.getDeliveryOutcomes(task.id, controller.signal) : null,
      ]);
      if (controller.signal.aborted || current !== sequence.current) return;
      setData({ bundles: checkedBundles, contextTargets: settled(contextTargets), runs: settled(runs), engineering: settled(engineering),
        delivery: settled(delivery), incidents: settled(incidents), browser: settled(browser), acceptance: checkedAcceptance,
        implementations: settled(implementations) });
      setPending(restorePendingImplementation(task.id));
      setObservedAt(new Date().toISOString());
      setObservedTaskVersion(`${task.id}:${task.version}`);
      setLoading(false);
    });
    return () => { controller.abort(); sequence.current += 1; };
  }, [task.id, task.version, reload, materialsOnly]);
  const awaitingCurrentTask = observedTaskVersion !== `${task.id}:${task.version}`;
  const request = pending?.kind === 'start' ? { kind: 'start' as const, requestId: implementationRequestId(pending) } : pending;
  const recommendation = workflowProgress(task, data, request, awaitingCurrentTask, materialsOnly);
  const { stages, revision, operations } = recommendation;
  const suggested = recommendation.suggested || stages[0];
  const selected = stages.find(stage => stage.id === selectedId) || suggested;
  const checkingNext = awaitingCurrentTask && !selected.implementationEntry;
  const errors = Object.values(data).flatMap(item => item.error ? [item.error] : []);
  const preview = operations.filter(operation => operation.actionId === 'preview' && operation.status === 'succeeded' && operation.result?.previewAvailable)
    .sort((first, second) => second.createdAt.localeCompare(first.createdAt))[0];
  const previewUrl = awaitingCurrentTask ? null : localPreviewUrl(preview?.result?.previewUrl);
  const hasActive = stages.some(stage => stage.state === 'running');
  useEffect(() => {
    if (!hasActive || loading) return;
    const timer = window.setTimeout(() => setReload(value => value + 1), 3000);
    return () => window.clearTimeout(timer);
  }, [hasActive, loading, observedAt]);
  function open(stage: Stage) {
    if (stage.edit) onEdit();
    else if (stage.reuse) onOpenReuse?.();
    else if (stage.deliveryEntry) onOpenDelivery(stage.deliveryEntry);
    else if (stage.implementationEntry) onOpenImplementation(stage.implementationEntry);
    else if (stage.verificationEntry) onOpenVerification(stage.verificationEntry);
    else if (stage.tab) onOpen(stage.tab);
  }
  return <div className="workflow-panel">
    <div className="workflow-intro">
      <div><span className="workflow-eyebrow">围绕同一个目标推进</span><h2>Issue 推进</h2></div>
      <button type="button" className="button" onClick={() => setReload(value => value + 1)} disabled={loading}>
        <RefreshCw size={15} />{loading ? '正在核对…' : '刷新进度'}
      </button>
    </div>
    <div className="workflow-body" aria-busy={checkingNext}>
      <section className={`workflow-current workflow-state-${selected.state}`} aria-labelledby="workflow-current-title" aria-live="polite">
        <div className="workflow-current-top"><span className="workflow-eyebrow">{selected.id === suggested.id ? '建议下一步' : '查看这一步'}</span>
          <span className="workflow-current-status">{selected.state === 'done' ? <Check size={14} /> : <Circle size={12} />}{selected.label}</span></div>
        <h3 id="workflow-current-title">{selected.title}</h3>
        <button type="button" className="button primary workflow-primary-action" onClick={() => open(selected)}
          disabled={checkingNext || (selected.reuse && !onOpenReuse)}>{selected.reuse ? <BookOpen size={17} /> : null}{checkingNext ? '正在核对下一步…' : selected.action}<ArrowRight size={17} /></button>
        <p className="workflow-summary">{selected.summary}</p>
        <ul className="workflow-evidence">{selected.details.map((detail, index) => <li key={index}>{detail}</li>)}</ul>
        {selected.id === 'build' && !selected.implementationEntry ? <button type="button" className="text-button workflow-return" onClick={() => onOpen('engineering')}>检查、构建与启动预览 <ArrowRight size={14} /></button> : null}
        {selected.reuse && !onOpenReuse ? <p className="workflow-hint">请从侧栏打开「复用中心」。</p> : null}
        {previewUrl ? <a className="workflow-preview" href={previewUrl} target="_blank" rel="noreferrer">
          <span><strong>试用当前成果</strong><small>成果 {revision?.id.slice(0, 8)} · 本机预览</small></span><ExternalLink size={18} />
        </a> : null}
        {selected.id !== suggested.id ? <button type="button" className="text-button workflow-return" onClick={() => setSelectedId(null)}>回到建议下一步</button> : null}
        {selected.id === suggested.id && recommendation.earlierPending.length ? <div className="workflow-hint">
          <p>先处理当前步骤。以下记录仍待补齐，原状态与历史保留：</p>
          {recommendation.earlierPending.map(stage => <p key={stage.id}><button type="button" className="text-button" onClick={() => open(stage)}>补齐{stage.title}<ArrowRight size={13} /></button></p>)}
        </div> : null}
      </section>
      <nav className="workflow-steps" aria-label="Issue 推进步骤">
        <ol>{stages.map((stage, index) => <li key={stage.id}>
          <button type="button" onClick={() => setSelectedId(stage.id)} aria-current={selected.id === stage.id ? 'step' : undefined}
            className={`workflow-step workflow-state-${stage.state}`} data-workflow-step={stage.id}>
            <span className="workflow-step-marker" aria-hidden="true">{stage.state === 'done' ? <Check size={16} />
              : stage.state === 'blocked' ? <CircleAlert size={16} /> : String(index + 1).padStart(2, '0')}</span>
            <span className="workflow-step-name">{stage.title}<small>{stage.owner}</small></span>
            <span className="workflow-step-status">{stage.label}</span>
          </button>
        </li>)}</ol>
      </nav>
    </div>
    {errors.length && !loading ? <div className="workflow-read-error" role="alert">
      部分记录暂时无法核对，对应步骤显示「待核实」。<details><summary>查看原因</summary><ul>{[...new Set(errors)].map(error => <li key={error}>{error}</li>)}</ul></details>
    </div> : null}
    <p className="workflow-observed">状态来自当前 Issue 的实际记录。{observedAt ? `最近核对：${formatTime(observedAt)}。` : ''}场景验证、业务验收和生产交付分别留证。</p>
  </div>;
}
