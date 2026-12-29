import { useCallback, useEffect, useRef, useState, type Ref } from 'react';
import { ArrowRight, Check, CheckCircle2, Code2, FileCode2, Minus, Monitor, Play, Plus, RefreshCw, ShieldCheck, X, XCircle } from 'lucide-react';
import { api, ApiError } from '../api';
import { projectKey } from '../project-scope';
import {
  browserVerificationApi, implementationApi,
  type BrowserScenario, type BrowserVerificationReport, type ImplementationFile,
  type ImplementationRun, type ImplementationTarget, type ReviewedPlanRead, type VerificationEntry,
} from '../implementation-api';
import type { Bundle, EngineeringData, Task } from '../types';
import { saveRepairDraft } from '../repair-draft';
import {
  consumeImplementationInstruction, prepareImplementationHandoff, readImplementationInstruction, saveImplementationInstruction,
  type ImplementationHandoff,
} from '../implementation-handoff';
import {
  clearPendingImplementation, implementationRequestId, matchesImplementationReceipt, readImplementationRunId, readPendingImplementation,
  restorePendingImplementation, sameImplementationRequest, saveImplementationRunId, savePendingImplementation,
  type ImplementationEntry, type PendingImplementation, type ReviewedPlanSelection,
} from '../implementation-session';
import { prepareBrowserFeedbackDraft, saveBrowserFeedbackDraft } from '../feedback-draft';
import { EmptyState, formatTime } from './shared';
import './implementation-panel.css';

const activeRun = (run: ImplementationRun) => run.status === 'queued' || run.status === 'running' || run.applyStatus === 'applying';
const activeReport = (report: BrowserVerificationReport) => report.status === 'queued' || report.status === 'running';
const message = (cause: unknown, fallback: string) => cause instanceof Error ? cause.message : fallback;
const uncertainError = (cause: unknown) => !(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500 || cause.code === 'INVALID_RESPONSE';
const sorted = <T extends { createdAt: string }>(records: T[]) => [...records].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
const merge = <T extends { id: string; createdAt: string }>(records: T[], incoming: T) =>
  sorted([incoming, ...records.filter(item => item.id !== incoming.id)]);

function mergeImplementationRuns(current: ImplementationRun[], incoming: ImplementationRun[]) {
  const byId = new Map(current.map(run => [run.id, run]));
  for (const run of incoming) {
    const previous = byId.get(run.id);
    byId.set(run.id, previous && previous.events.length > run.events.length ? { ...previous, stale: previous.stale || run.stale } : run);
  }
  return sorted([...byId.values()]);
}

type PlanReadback = { selection: ReviewedPlanSelection; scopeVersion: number; reload: number; result: ReviewedPlanRead };

function runLabel(run: ImplementationRun) {
  if (run.applyStatus === 'applied') return '变更已应用';
  if (run.applyStatus === 'applying') return '正在应用';
  if (run.applyStatus === 'unknown') return '应用结果待核对';
  if (run.applyStatus === 'failed') return '应用未完成';
  return { queued: '等待执行', running: 'Agent 正在生成', succeeded: '变更待审阅', failed: '生成失败', interrupted: '运行已中断' }[run.status];
}

export function ImplementationPanel({ task, entry, onTaskUpdated, onOpenEngineering, reviewedPlan, planStorageError, onRemoveReviewedPlan, onOpenDecisions }: {
  task: Task;
  entry: ImplementationEntry | null;
  onTaskUpdated: (task: Task) => void;
  onOpenEngineering: (handoff?: ImplementationHandoff) => void;
  reviewedPlan: ReviewedPlanSelection | null;
  planStorageError: boolean;
  onRemoveReviewedPlan: () => void;
  onOpenDecisions: () => void;
}) {
  const [targets, setTargets] = useState<ImplementationTarget[]>([]);
  const [bundles, setBundles] = useState<Bundle[]>([]);
  const [runs, setRuns] = useState<ImplementationRun[]>([]);
  const [targetId, setTargetId] = useState('');
  const [bundleId, setBundleId] = useState('');
  const [instructionDraft, setInstructionDraft] = useState(() => readImplementationInstruction(task.id, task.scopeVersion));
  const instruction = instructionDraft.text;
  const [draftError, setDraftError] = useState('');
  const [pending, setPending] = useState(() => readPendingImplementation(task.id));
  const [selectedRunId, setSelectedRunId] = useState(() => entry?.runId
    ?? (pending?.kind === 'apply' ? pending.runId : readImplementationRunId(task.id)));
  const [planReadback, setPlanReadback] = useState<PlanReadback | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  const [missing, setMissing] = useState<{ command: PendingImplementation; taskVersion: number } | null>(null);
  const panelHeading = useRef<HTMLHeadingElement>(null);
  const requestHeading = useRef<HTMLHeadingElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const landed = useRef(false);
  const focusReadback = useRef(false);
  const currentScope = useRef(task.scopeVersion);
  currentScope.current = task.scopeVersion;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    setInstructionDraft(readImplementationInstruction(task.id, task.scopeVersion));
    setDraftError('');
  }, [task.id, task.scopeVersion]);

  const selectRun = useCallback((runId: string) => {
    setSelectedRunId(runId);
    try { saveImplementationRunId(task.id, runId); } catch {}
  }, [task.id]);

  const confirmReceipt = useCallback((command: PendingImplementation, run: ImplementationRun, recovered: boolean) => {
    if (!sameImplementationRequest(readPendingImplementation(task.id), command)) return false;
    selectRun(run.id);
    if (command.kind === 'start' && command.draft && !run.stale && command.draft.scopeVersion === currentScope.current
      && (!recovered || !command.draft.repairSource)) {
      try {
        const { scopeVersion, repairSource, revision } = command.draft;
        const consumed = consumeImplementationInstruction(task.id, scopeVersion, command.input.instruction || '', repairSource, revision);
        if (consumed) setInstructionDraft(consumed);
      } catch { setDraftError('运行已登记，但无法清理已提交草稿。再次生成前请核对补充说明。'); }
    }
    clearPendingImplementation(task.id, command);
    setPending(current => sameImplementationRequest(current, command) ? null : current);
    setMissing(current => current && sameImplementationRequest(current.command, command) ? null : current);
    return true;
  }, [selectRun, task.id]);

  const reconcileReceipts = useCallback((records: ImplementationRun[], explicit = false) => {
    const saved = readPendingImplementation(task.id);
    const receipt = saved && records.find(run => matchesImplementationReceipt(task.id, saved, run));
    if (!explicit && saved?.kind === 'start' && entry?.kind === 'receipt' && entry.runId) return false;
    if (saved && receipt && confirmReceipt(saved, receipt, true)) {
      setNotice(saved.kind === 'start' ? '已读回原生成请求，并选中对应的实现记录。' : '已读回原应用请求，请查看对应记录的实际状态。');
      return true;
    }
    return false;
  }, [confirmReceipt, entry, task.id]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setPending(restorePendingImplementation(task.id));
    Promise.allSettled([
      implementationApi.targets(controller.signal),
      implementationApi.list(task.id, controller.signal),
      api.listBundles(task.id, controller.signal),
      api.getTask(task.id),
    ]).then(results => {
      if (controller.signal.aborted) return;
      const [targetRead, runRead, bundleRead, taskRead] = results;
      const nextTargets = targetRead.status === 'fulfilled' ? targetRead.value : [];
      const nextBundles = bundleRead.status === 'fulfilled' ? bundleRead.value : [];
      const currentBundles = nextBundles.filter(bundle => !bundle.stale && bundle.scopeVersion === task.scopeVersion);
      setTargets(nextTargets);
      setBundles(nextBundles);
      setTargetId(current => nextTargets.some(target => target.id === current)
        ? current : nextTargets.find(target => target.available)?.id || nextTargets[0]?.id || '');
      setBundleId(current => currentBundles.some(bundle => bundle.id === current) ? current : currentBundles[0]?.id || '');
      if (runRead.status === 'fulfilled') {
        setRuns(current => mergeImplementationRuns(current, runRead.value));
        reconcileReceipts(runRead.value);
      }
      if (taskRead.status === 'fulfilled') onTaskUpdated(taskRead.value);
      const failedRead = results.find(result => result.status === 'rejected');
      setLoadError(failedRead ? message(failedRead.reason, '部分代码实现资料暂时无法读取。') : '');
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [task.id, task.scopeVersion, reload, onTaskUpdated, reconcileReceipts]);

  useEffect(() => {
    if (!reviewedPlan) return;
    const controller = new AbortController();
    const save = (result: ReviewedPlanRead) => {
      if (!controller.signal.aborted) setPlanReadback({ selection: reviewedPlan, scopeVersion: task.scopeVersion, reload, result });
    };
    implementationApi.reviewedPlan(task.id, reviewedPlan, controller.signal).then(save).catch(cause => {
      save({ kind: 'blocked', reason: `暂时无法核对原方案依据。${message(cause, '请刷新记录后重试。')}` });
    });
    return () => controller.abort();
  }, [task.id, task.scopeVersion, reviewedPlan, reload]);

  const hasActive = runs.some(activeRun);
  useEffect(() => {
    if (!hasActive) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const next = await implementationApi.list(task.id, controller.signal);
        if (!controller.signal.aborted) {
          setRuns(current => mergeImplementationRuns(current, next));
          reconcileReceipts(next);
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(message(cause, '运行状态暂时无法刷新，请核对原运行。'));
      } finally { if (!controller.signal.aborted) timer = window.setTimeout(poll, 1500); }
    };
    timer = window.setTimeout(poll, 1000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [task.id, hasActive, reconcileReceipts]);

  const target = targets.find(item => item.id === targetId);
  const originalPlan = planReadback && planReadback.selection === reviewedPlan && planReadback.scopeVersion === task.scopeVersion
    && planReadback.reload === reload ? planReadback.result : null;
  const planProblem = reviewedPlan && reviewedPlan.scopeVersion !== task.scopeVersion
    ? `这份检查属于范围修订 ${reviewedPlan.scopeVersion}，当前为 ${task.scopeVersion}。已保留原选择，不能用于生成。`
    : originalPlan?.kind === 'blocked' ? originalPlan.reason : '';
  const scopeDecisions = task.decisions.filter(decision => decision.scopeVersion === task.scopeVersion);
  const answeredDecisions = scopeDecisions.filter(decision => decision.answer !== null);
  const hasPendingDecision = answeredDecisions.length !== scopeDecisions.length;
  const awaitingDecision = Boolean(reviewedPlan && reviewedPlan.scopeVersion === task.scopeVersion && hasPendingDecision);
  const bundle = reviewedPlan
    ? originalPlan?.kind === 'current' && !planProblem ? originalPlan.bundle : undefined
    : bundles.find(item => item.id === bundleId);
  const selected = runs.find(run => run.id === selectedRunId)
    ?? (entry?.runId || pending?.kind === 'apply' ? undefined : runs[0]);
  const isStale = selected && (selected.stale || selected.scopeVersion !== task.scopeVersion);
  const planChanged = (run: ImplementationRun) => {
    const decisionIds = run.reviewedPlan?.decisionIds;
    return Boolean(decisionIds && (hasPendingDecision || decisionIds.length !== scopeDecisions.length
      || scopeDecisions.some((decision, index) => decision.id !== decisionIds[index])));
  };
  const inputsAvailable = (targetId: string, bundleId: string) => targets.some(item => item.id === targetId && item.available)
    && bundles.some(item => item.id === bundleId && !item.stale && item.scopeVersion === task.scopeVersion);
  const applicable = (run: ImplementationRun) => run.status === 'succeeded' && run.applyStatus === 'pending' && !run.applyRequestId
    && run.files.length > 0 && !run.stale && run.scopeVersion === task.scopeVersion && !planChanged(run)
    && inputsAvailable(run.targetId, run.bundleId);
  const applyPlanChanged = selected && !isStale && selected.applyStatus === 'pending' && planChanged(selected);
  const readOnly = task.status === 'archived' || runs.some(run => run.applyStatus === 'unknown');
  const unavailable = loading || busy || readOnly || Boolean(loadError);
  const locked = unavailable || Boolean(pending);
  const canStart = Boolean(target?.available && bundle && !bundle.stale && bundle.scopeVersion === task.scopeVersion
    && task.goal.trim() && task.acceptance.trim() && !hasActive && !awaitingDecision);
  const canApply = selected && !hasActive && applicable(selected);
  const originalMissing = pending && missing && sameImplementationRequest(pending, missing.command);
  const canResubmit = Boolean(originalMissing && missing.taskVersion === task.version && !unavailable && !hasActive && pending
    && (pending.kind === 'apply' ? runs.some(run => run.id === pending.runId && applicable(run))
      : inputsAvailable(pending.input.targetId, pending.input.bundleId)
        && (!pending.draft || pending.draft.scopeVersion === task.scopeVersion)
        && Boolean(task.goal.trim() && task.acceptance.trim())
        && (!pending.input.reviewRunId || (reviewedPlan?.reviewRunId === pending.input.reviewRunId
          && originalPlan?.kind === 'current' && !planProblem && !awaitingDecision))));
  const handoff = selected && task.status !== 'archived' ? prepareImplementationHandoff(task, selected) : undefined;

  useEffect(() => {
    if (loading || (!focusReadback.current && (!entry || landed.current))) return;
    landed.current = true;
    focusReadback.current = false;
    const targetsRequest = entry?.kind === 'receipt' && (pending?.kind === 'apply' ? pending.runId === entry.runId : !entry.runId);
    const heading = (targetsRequest ? requestHeading.current : null) ?? resultHeading.current ?? panelHeading.current;
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: 'start' });
  }, [entry, loading, pending]);

  function updateInstruction(text: string) {
    const next = { ...instructionDraft, text, revision: crypto.randomUUID() };
    setInstructionDraft(next);
    try {
      saveImplementationInstruction(task.id, task.scopeVersion, next);
      setDraftError('');
    } catch { setDraftError('浏览器暂时无法保存草稿；切换前请保留补充说明。'); }
  }

  function startProposal() {
    if (locked || !canStart || !bundle) return;
    const submitted = instruction.trim();
    const draft = { ...instructionDraft, revision: instructionDraft.revision || crypto.randomUUID() };
    try {
      saveImplementationInstruction(task.id, task.scopeVersion, draft);
      setInstructionDraft(draft);
      setDraftError('');
    } catch {
      setDraftError('浏览器无法保存这次补充说明，本次生成尚未发出。');
      return;
    }
    void dispatch({
      kind: 'start',
      input: { targetId, bundleId: bundle.id, requestId: crypto.randomUUID(),
        ...(submitted ? { instruction: submitted } : {}),
        ...(reviewedPlan ? { reviewRunId: reviewedPlan.reviewRunId } : {}) },
      draft: { scopeVersion: task.scopeVersion, revision: draft.revision, repairSource: draft.repairSource },
    });
  }

  async function checkReceipt(command: PendingImplementation) {
    if (busy || loading) return;
    const taskId = task.id;
    const saved = readPendingImplementation(taskId);
    if (!sameImplementationRequest(saved, command)) {
      setPending(saved);
      return;
    }
    setBusy(true); setError(''); setNotice(''); setMissing(null);
    try {
      const read = command.kind === 'start' ? implementationApi.list(taskId)
        : implementationApi.get(taskId, command.runId).then(run => {
          if (run?.id !== command.runId || run.taskId !== taskId) {
            throw new ApiError(0, 'INVALID_RESPONSE', '读取的实现记录与原请求不符。');
          }
          return [run];
        }).catch(cause => {
          if (cause instanceof ApiError && cause.status === 404 && cause.code === 'implementation_not_found') return [];
          throw cause;
        });
      const [records, latestTask] = await Promise.all([read, api.getTask(taskId)]);
      if (!mounted.current || !sameImplementationRequest(readPendingImplementation(taskId), command)) return;
      if (command.kind === 'apply') selectRun(command.runId);
      setRuns(current => mergeImplementationRuns(
        command.kind === 'apply' && records.length === 0 ? current.filter(run => run.id !== command.runId) : current, records));
      const receipt = records.find(run => matchesImplementationReceipt(taskId, command, run));
      if (receipt) focusReadback.current = reconcileReceipts([receipt], true);
      else setMissing({ command, taskVersion: latestTask.version });
      onTaskUpdated(latestTask);
    } catch (cause) {
      if (mounted.current) setError(`暂时无法核对原请求。${message(cause, '请稍后再核对。')}`);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function dispatch(command: PendingImplementation, resubmit = false) {
    if (busy || loading) return;
    const taskId = task.id;
    const saved = readPendingImplementation(taskId);
    if (resubmit ? !canResubmit || !sameImplementationRequest(saved, command) : Boolean(saved)) {
      setPending(saved);
      return;
    }
    setBusy(true); setError(''); setNotice(''); setMissing(null);
    let sent = false;
    try {
      savePendingImplementation(taskId, command);
      sent = true;
      const run = command.kind === 'start'
        ? await implementationApi.start(taskId, command.input)
        : await implementationApi.apply(taskId, command.runId, command.requestId);
      if (!matchesImplementationReceipt(taskId, command, run)) throw new ApiError(0, 'INVALID_RESPONSE', '服务回执与原请求不一致，请核对同一次请求。');
      if (!mounted.current) return;
      setRuns(current => mergeImplementationRuns(current, [run]));
      if (confirmReceipt(command, run, false)) {
        setNotice(command.kind === 'start' ? '运行已登记。变更建议返回后，可以查看实际代码差异。'
          : run.applyStatus === 'applied' ? '代码已写入演练现场。接下来捕获成果，再运行检查、构建与预览。'
            : '已读回本次应用状态，请根据下方记录继续处理。');
      }
      try {
        const latest = await api.getTask(taskId);
        if (mounted.current) onTaskUpdated(latest);
      } catch {
        if (mounted.current) setNotice('操作已取得回执，任务摘要暂未刷新。可刷新记录核对。');
      }
    } catch (cause) {
      if (!mounted.current) return;
      const rejected = sent && !uncertainError(cause);
      const mayBeInFlight = resubmit && cause instanceof ApiError
        && ['implementation_busy', 'implementation_not_applicable', 'execution_claim_blocked'].includes(cause.code);
      if (rejected && !mayBeInFlight) {
        if (command.kind === 'start') clearPendingImplementation(taskId, command);
        else setReload(value => value + 1);
      }
      setPending(readPendingImplementation(taskId));
      setError(sent ? message(cause, '操作回执暂未确认。') : '浏览器无法保存请求标识，本次操作尚未发出。');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return <section className="implementation-panel" aria-labelledby="implementation-heading">
    <div className="panel-heading">
      <div><h2 id="implementation-heading" ref={panelHeading} tabIndex={-1}>代码实现</h2><p>让 Agent 依据任务与上下文提出代码变更，审阅后应用到演练现场。</p></div>
      <button type="button" className="button" disabled={loading || busy} onClick={() => { setError(''); setMissing(null); setReload(value => value + 1); }}><RefreshCw size={15} />刷新记录</button>
    </div>
    <p className="implementation-scope"><Code2 size={16} />真实模型生成 · 明确文件范围 · 应用后再验证</p>
    {pending ? <section className="uncertain-request implementation-request" aria-labelledby="implementation-request-heading">
      <h3 id="implementation-request-heading" ref={requestHeading} tabIndex={-1}>核对原{pending.kind === 'start' ? '生成' : '应用'}请求</h3>
      <p role="status">{originalMissing ? <strong>未找到原请求</strong>
        : `这次${pending.kind === 'start' ? '生成' : '应用'}的回执尚未确认。`}</p>
      <p>请求标识 <code>{implementationRequestId(pending)}</code>{pending.kind === 'apply' ? <> · 实现记录 <code title={pending.runId}>{pending.runId.slice(0, 8)}</code></> : null}</p>
      <p>{originalMissing ? canResubmit ? '重新提交会沿用原标识，服务会在执行前再次核对条件。'
        : task.status === 'archived' ? '任务已归档，只能核对原请求。' : '当前不能重新提交，已保留原标识。'
        : '核对只读取原记录，不会再次执行。'}</p>
      <div className="implementation-actions">
        <button type="button" className="button" disabled={busy || loading} onClick={() => void checkReceipt(pending)}>核对同一次请求</button>
        {canResubmit ? <button type="button" className="button primary" onClick={() => void dispatch(pending, true)}>重新提交</button> : null}
      </div>
    </section> : null}
    {notice ? <p className="inline-notice" role="status">{notice}</p> : null}
    {loadError ? <div className="form-error" role="alert">{loadError}</div> : null}
    {error ? <div className="form-error" role="alert">{error}</div> : null}
    <div className="implementation-composer">
      {reviewedPlan ? <section className="implementation-plan" aria-labelledby="implementation-plan-heading" data-blocked={Boolean(planProblem || awaitingDecision)}>
        <div className="implementation-plan-heading">
          <h3 id="implementation-plan-heading">本次方案依据</h3>
          <button className="text-button" type="button" disabled={busy || Boolean(pending)} onClick={onRemoveReviewedPlan}>移除方案依据</button>
        </div>
        <dl className="implementation-plan-ids">
          <div><dt>独立检查</dt><dd><code title={reviewedPlan.reviewRunId}>{reviewedPlan.reviewRunId.slice(0, 8)}</code></dd></div>
          <div><dt>原分析</dt><dd><code title={reviewedPlan.analysisRunId}>{reviewedPlan.analysisRunId.slice(0, 8)}</code></dd></div>
          <div><dt>范围修订</dt><dd>{reviewedPlan.scopeVersion}</dd></div>
        </dl>
        {originalPlan?.summary ? <p className="preserve-lines">{originalPlan.summary}</p> : null}
        <p className={planProblem || awaitingDecision ? 'run-warning' : 'form-hint'} role="status">
          {planProblem || (!originalPlan ? '正在核对原分析、独立检查和上下文包。'
            : awaitingDecision ? '当前范围还有待决定事项。请先记录答复，再生成代码变更。'
              : '生成时使用这次检查、原分析、原上下文包及当前范围已回答的决定。')}
        </p>
        {awaitingDecision && !planProblem ? <button type="button" className="text-button" onClick={onOpenDecisions}>查看待决定事项</button> : null}
        {originalPlan?.kind === 'current' && !planProblem ? <details className="implementation-plan-notes">
          <summary>核对原分析与已记录答复</summary>
          <p className="preserve-lines"><strong>原分析摘要：</strong>{originalPlan.analysisSummary}</p>
          {answeredDecisions.length ? <dl className="implementation-plan-source">
            {answeredDecisions.map(decision => <div key={decision.id}>
              <dt>{decision.question}</dt><dd className="preserve-lines">{decision.answer}</dd>
              <small>{decision.resolvedBy}{decision.resolvedAt ? ` · ${formatTime(decision.resolvedAt)}` : ''}</small>
            </div>)}
          </dl> : <p className="form-hint">当前范围尚无已记录的答复。</p>}
        </details> : null}
      </section> : null}
      {planStorageError ? <p className="run-warning" role="status">浏览器无法保存方案依据的变更。刷新后可能需要重新选择。</p> : null}
      <div className="form-columns">
        <label className="form-field"><span>实现现场</span><select value={targetId} onChange={event => setTargetId(event.target.value)} disabled={locked || hasActive}>
          {!targets.length ? <option value="">尚无登记的演练现场</option> : null}
          {targets.map(item => <option key={item.id} value={item.id} disabled={!item.available}>{item.name}{!item.available ? ' · 暂不可用' : ''}</option>)}
        </select></label>
        <label className="form-field"><span>上下文包</span><select value={reviewedPlan?.bundleId || bundleId} onChange={event => setBundleId(event.target.value)} disabled={Boolean(reviewedPlan) || locked || hasActive}>
          {reviewedPlan ? <option value={reviewedPlan.bundleId}>原上下文包 · {reviewedPlan.bundleId.slice(0, 8)}</option> : <>
            <option value="">请先准备上下文</option>
            {bundles.map(item => <option key={item.id} value={item.id} disabled={item.stale || item.scopeVersion !== task.scopeVersion}>{formatTime(item.createdAt)} · {item.digest.slice(0, 8)}{item.stale ? ' · 已过期' : ''}</option>)}
          </>}
        </select></label>
      </div>
      {target ? <details className="form-hint"><summary>查看本次可修改范围 · {target.files.length} 个文件</summary><code className="implementation-target-path">{target.rootPath}</code><ul>{target.files.map(path => <li key={path}><code>{path}</code></li>)}</ul><p>变更只应用到此演练副本。真实业务发布仍按原流程处理。</p></details> : null}
      {target?.error ? <p className="run-warning">{target.error}</p> : null}
      <label className="form-field"><span>实现或返修补充说明 <small>可选 · 切换页面保留草稿</small></span><textarea value={instruction} maxLength={2000} onChange={event => updateInstruction(event.target.value)} disabled={locked || hasActive} placeholder="例如：根据浏览器验证发现，修复离页后旧请求回写的问题。" /></label>
      {draftError ? <p className="run-warning" role="status">{draftError}</p> : null}
      <div className="implementation-actions">
        <button type="button" className="button primary" disabled={locked || !canStart} onClick={startProposal}><Play size={15} />{busy ? '正在登记…' : '生成代码变更'}</button>
        <span>{hasActive ? '已有运行正在执行，结果会自动刷新。' : '保留模型运行、来源版本和实际差异。'}</span>
      </div>
    </div>
    {runs.length || selectedRunId ? <div className="implementation-workspace">
      {runs.length ? <aside className="implementation-history" aria-label="代码实现记录"><h3>实现记录</h3>{runs.map(run => <button type="button" key={run.id} aria-pressed={run.id === selected?.id} onClick={() => selectRun(run.id)}>
        <strong>{runLabel(run)}</strong><small>{formatTime(run.createdAt)}</small><small>{run.id.slice(0, 8)} · {run.files.length} 个文件{run.stale || run.scopeVersion !== task.scopeVersion ? ' · 旧范围' : ''}</small>
      </button>)}</aside> : null}
      {selected ? <div className="implementation-result">
        <div className="implementation-result-header"><div><h3 ref={resultHeading} tabIndex={-1}>{runLabel(selected)}</h3><div className="record-labels"><span>实现记录 {selected.id.slice(0, 8)}</span><span>Codex{selected.model ? ` · ${selected.model}` : ''}</span><span>范围修订 {selected.scopeVersion}</span><span>上下文 {selected.bundleId.slice(0, 8)}</span></div></div>
          {selected.applyStatus === 'applied' ? <span className="result result-pass"><Check size={13} />代码已应用</span> : <span className={`result ${selected.status === 'failed' || selected.applyStatus === 'failed' ? 'result-fail' : 'result-unverified'}`}>{selected.files.length} 个文件</span>}
        </div>
        {isStale ? <div className="implementation-message" data-tone="warning"><strong>任务范围已变化</strong><p>保留当时的建议与差异，请基于当前上下文重新生成。</p></div> : null}
        {applyPlanChanged ? <div className="implementation-message" data-tone="warning"><strong>生成后的人工决定已变化</strong>
          <p>这份变更仍可查看。核对当前决定后，需重新生成才能应用。</p>
          <button type="button" className="text-button" onClick={onOpenDecisions}>查看当前决定</button>
        </div> : null}
        {activeRun(selected) ? <div className="implementation-message" role="status"><strong>{selected.applyStatus === 'applying' ? '正在应用已审阅的变更' : 'Agent 正在读取本次输入并生成变更'}</strong><p>{selected.events.at(-1)?.message || '等待执行端返回实际运行事件。'}</p></div> : null}
        {selected.applyStatus === 'unknown' ? <div className="implementation-message" data-tone="warning" role="status"><strong>应用结果未知，不能重新提交</strong>
          <p>{selected.error?.message || '请核对原运行与文件现场。'}</p>
          {selected.applyRequestId ? <code className="implementation-fingerprint">请求标识 {selected.applyRequestId}</code> : null}
        </div> : selected.error ? <div className="implementation-message" data-tone="error" role="alert"><strong>{selected.error.message}</strong><p>本次记录已保留。核对原因后，再决定是否发起新的实现尝试。</p></div> : null}
        {selected.summary ? <p className="implementation-rationale preserve-lines">{selected.summary}</p> : null}
        {selected.reviewedPlan ? <details className="implementation-events" key={selected.id}>
          <summary>生成时的方案来源 · 独立检查 {selected.reviewedPlan.reviewRunId.slice(0, 8)}</summary>
          <dl className="implementation-plan-source">
            <div><dt>独立检查</dt><dd><code>{selected.reviewedPlan.reviewRunId}</code><small>结果指纹</small><code>{selected.reviewedPlan.reviewResultDigest}</code></dd></div>
            <div><dt>原分析</dt><dd><code>{selected.reviewedPlan.analysisRunId}</code><small>结果指纹</small><code>{selected.reviewedPlan.analysisResultDigest}</code></dd></div>
            <div><dt>上下文包</dt><dd><code>{selected.bundleId}</code></dd></div>
            <div><dt>当时纳入的人工决定</dt><dd>{selected.reviewedPlan.decisionIds.length
              ? <>{selected.reviewedPlan.decisionIds.map(id => <code key={id}>{id}</code>)}<small>决定指纹</small><code>{selected.reviewedPlan.decisionsDigest}</code></>
              : '无'}</dd></div>
          </dl>
        </details> : null}
        {selected.inputFiles?.length ? <details className="implementation-events">
          <summary>本次实际输入 · {selected.inputFiles.filter(file => file.access === 'write').length} 个可修改文件 · {selected.inputFiles.filter(file => file.access === 'read').length} 项只读依据</summary>
          <ul>{selected.inputFiles.map(file => <li key={file.path}><strong>{file.access === 'read' ? '只读依据' : '可修改文件'}</strong><code>{file.path}</code><small>{file.bytes.toLocaleString()} 字节 · {file.sha256.slice(0, 16)}</small></li>)}</ul>
        </details> : null}
        {selected.files.length ? <FileDiff key={selected.id} files={selected.files} /> : null}
        {selected.applyStatus === 'applied' ? <div className="implementation-message"><strong>已写入实际演练文件</strong><p>{selected.appliedAt ? `${formatTime(selected.appliedAt)} · ` : ''}{handoff ? '继续时自动带入本次变更说明、运行和上下文来源，核对后记录成果。' : '这是历史应用记录，可以查看已有成果；继续实现需使用当前任务范围。'}</p><div className="implementation-actions"><button type="button" className="button primary" onClick={() => onOpenEngineering(handoff)}>{handoff ? '继续检查这次变更' : '查看已有成果'}<ArrowRight size={15} /></button></div></div> : selected.status === 'succeeded' && selected.applyStatus === 'pending' && selected.files.length ? <div className="implementation-actions">
          <button type="button" className="button primary" disabled={locked || !canApply} onClick={() => void dispatch({ kind: 'apply', runId: selected.id, requestId: crypto.randomUUID() })}><Check size={15} />应用这次变更</button><span>先审阅差异；应用成功不代表检查或验收通过。</span>
        </div> : null}
        {selected.limitations.length ? <details className="implementation-events"><summary>本次限制与待核实事项</summary><ul>{selected.limitations.map((item, index) => <li key={index}>{item}</li>)}</ul></details> : null}
        <details className="implementation-events"><summary>实际运行记录 · {selected.events.length} 条</summary><ol>{selected.events.map((event, index) => <li key={`${event.createdAt}-${index}`}><time>{formatTime(event.createdAt)}</time><span>{event.message}</span></li>)}</ol>
          {selected.applyRequestId && selected.applyStatus !== 'unknown' ? <code className="implementation-fingerprint">应用请求 {selected.applyRequestId}</code> : null}
          {selected.skillVersion ? <code className="implementation-fingerprint">方法版本 {selected.skillVersion}</code> : null}
        </details>
      </div> : <div className="implementation-result"><h3 ref={resultHeading} tabIndex={-1}>{loading ? '正在读取实现记录' : '未读到原实现记录'}</h3>
        <p className="form-hint">{loading ? '保留原记录选择。' : '没有改选其他建议。可以刷新记录，或在历史中选择要查看的建议。'}</p>
      </div>}
    </div> : <EmptyState title={loading ? '正在读取实现记录' : '让任务成为可以审阅的代码'}>生成后，这里会展示 Agent 提出的文件差异。应用变更后，再进入研发检查与预览。</EmptyState>}
  </section>;
}

function FileDiff({ files }: { files: ImplementationFile[] }) {
  const [filePath, setFilePath] = useState(files[0]?.path || '');
  const [full, setFull] = useState(false);
  const file = files.find(item => item.path === filePath) || files[0];
  if (!file) return null;
  const before = file.beforeContent.split('\n');
  const after = file.afterContent.split('\n');
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix
    && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix += 1;
  const start = full ? 0 : Math.max(0, prefix - 3);
  const pane = (side: 'before' | 'after', lines: string[]) => {
    const end = full ? lines.length : Math.min(lines.length, lines.length - suffix + 3);
    return <div className="implementation-code-pane" data-side={side}>
      <div className="implementation-code-label">{side === 'before' ? <Minus size={13} /> : <Plus size={13} />}<strong>{side === 'before' ? '修改前' : 'Agent 建议'}</strong></div>
      <div className="implementation-code-scroll" tabIndex={0} aria-label={side === 'before' ? '修改前代码，可滚动' : '建议代码，可滚动'}>
        {start > 0 ? <div className="implementation-code-omitted">前 {start} 行未变化</div> : null}
        {lines.slice(start, end).map((line, index) => <div className="implementation-code-line" data-changed={index + start >= prefix && index + start < lines.length - suffix} key={index + start}>
          <span className="implementation-code-number" aria-hidden="true">{index + start + 1}</span><code className="implementation-code-text">{line || ' '}</code>
        </div>)}
        {end < lines.length ? <div className="implementation-code-omitted">后 {lines.length - end} 行未变化</div> : null}
      </div>
    </div>;
  };
  return <>
    <div className="implementation-file-tabs" aria-label="变更文件">{files.map(item => <button type="button" key={item.path} aria-pressed={item.path === file.path} onClick={() => setFilePath(item.path)}><FileCode2 size={14} /><span>{item.path}</span></button>)}</div>
    <div className="implementation-diff"><div className="implementation-diff-toolbar"><strong>{file.path}</strong><button type="button" className="text-button" onClick={() => setFull(value => !value)}>{full ? '只看变更附近' : '查看完整文件'}</button></div>
      <div className="implementation-diff-columns">{pane('before', before)}{pane('after', after)}</div>
    </div>
    <p className="implementation-rationale">{file.rationale}</p>
    <details className="form-hint"><summary>查看文件版本</summary><code className="implementation-fingerprint">修改前 SHA-256 {file.beforeSha256}</code><code className="implementation-fingerprint">建议版本 SHA-256 {file.afterSha256}</code></details>
  </>;
}

const scenarios: Array<{ id: BrowserScenario; label: string; description: string }> = [
  { id: 'demo-list-recovery', label: '列表失败与恢复', description: '实际查询业务错误、网络错误、恢复和空结果，检查列表状态。' },
  { id: 'demo-mobile-layout', label: '390px 手机布局', description: '打开固定成果页面，测量实际页面宽度并保存截图。' },
];
type PendingVerification = { revisionId: string; scenarioId: BrowserScenario; startedAt: string };
const verificationPendingKey = (taskId: string) => projectKey(`marchingon.pending-browser-verification.v1.${taskId}`);
function readVerificationPending(taskId: string): PendingVerification | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(verificationPendingKey(taskId)) || 'null');
    return typeof value?.revisionId === 'string' && typeof value?.startedAt === 'string'
      && scenarios.some(scenario => scenario.id === value.scenarioId) ? value : null;
  } catch { return null; }
}
function clearVerificationPending(taskId: string) {
  try { sessionStorage.removeItem(verificationPendingKey(taskId)); } catch {
    // 报告已取得时，保留服务端事实。
  }
}

export function BrowserVerificationPanel({ task, initialRevisionId, initialReport, onOpenImplementation, onOpenFeedback, onOpenAcceptance }: {
  task: Task; initialRevisionId?: string; initialReport?: VerificationEntry;
  onOpenImplementation?: () => void; onOpenFeedback?: () => void; onOpenAcceptance?: () => void;
}) {
  const [engineering, setEngineering] = useState<EngineeringData>({ revisions: [], operations: [], feedback: [] });
  const [reports, setReports] = useState<BrowserVerificationReport[]>([]);
  const [revisionId, setRevisionId] = useState('');
  const [scenarioId, setScenarioId] = useState<BrowserScenario>('demo-list-recovery');
  const [selectedId, setSelectedId] = useState('');
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState<PendingVerification | null>(() => readVerificationPending(task.id));
  const verificationHeading = useRef<HTMLHeadingElement>(null);
  const reportHeading = useRef<HTMLHeadingElement>(null);
  const landedReport = useRef(false);
  const currentTask = useRef(task.id);
  currentTask.current = task.id;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    setStarting(false); setReports([]); setSelectedId(initialReport?.id || '');
    setRevisionId(initialReport?.revisionId ?? initialRevisionId ?? '');
    setScenarioId(initialReport?.scenarioId ?? 'demo-list-recovery');
    setEngineering({ revisions: [], operations: [], feedback: [] });
  }, [task.id, task.scopeVersion, initialRevisionId, initialReport]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setPending(readVerificationPending(task.id));
    Promise.all([api.getEngineering(task.id, controller.signal), browserVerificationApi.list(task.id, controller.signal)])
      .then(([nextEngineering, nextReports]) => {
        if (controller.signal.aborted) return;
        setEngineering(nextEngineering);
        setReports(sorted(nextReports));
        setRevisionId(current => current || nextEngineering.revisions.find(item => !item.stale && item.scopeVersion === task.scopeVersion)?.id || '');
        setSelectedId(current => current === initialReport?.id || nextReports.some(report => report.id === current) ? current : '');
        setError('');
        const saved = readVerificationPending(task.id);
        if (saved && nextReports.some(report => report.revisionId === saved.revisionId && report.scenarioId === saved.scenarioId && report.createdAt >= saved.startedAt)) {
          clearVerificationPending(task.id); setPending(null);
        }
      }).catch(cause => {
        if (!controller.signal.aborted) setError(message(cause, '浏览器验证记录暂时无法读取。'));
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [task.id, task.scopeVersion, initialRevisionId, initialReport, reload]);

  const hasActive = reports.some(activeReport);
  useEffect(() => {
    if (!hasActive) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const next = await browserVerificationApi.list(task.id, controller.signal);
        if (!controller.signal.aborted) setReports(current => sorted(next.map(report => {
          const previous = current.find(item => item.id === report.id);
          return previous && !activeReport(previous) && activeReport(report) ? previous : report;
        })));
      } catch (cause) {
        if (!controller.signal.aborted) setError(message(cause, '验证仍可能在执行，请刷新后核对同一报告。'));
      } finally { if (!controller.signal.aborted) timer = window.setTimeout(poll, 1500); }
    };
    timer = window.setTimeout(poll, 1000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [task.id, hasActive]);

  const revision = engineering.revisions.find(item => item.id === revisionId);
  const preview = engineering.operations.find(operation => operation.revisionId === revisionId && operation.actionId === 'preview'
    && operation.status === 'succeeded' && !operation.stale && operation.result?.previewAvailable);
  const selected = selectedId ? reports.find(report => report.id === selectedId)
    : reports.find(report => report.revisionId === revisionId && report.scenarioId === scenarioId);
  const canStart = revision && !revision.stale && revision.scopeVersion === task.scopeVersion && preview
    && !loading && !starting && !hasActive && !pending && task.status !== 'archived';

  useEffect(() => {
    if (!initialReport || loading || landedReport.current) return;
    landedReport.current = true;
    const heading = reportHeading.current ?? verificationHeading.current;
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: 'start' });
  }, [initialReport, loading]);

  async function start() {
    if (!canStart) return;
    const taskId = task.id;
    const command = { revisionId, scenarioId, startedAt: new Date().toISOString() };
    setStarting(true); setError('');
    let sent = false;
    try {
      sessionStorage.setItem(verificationPendingKey(taskId), JSON.stringify(command));
      sent = true;
      const report = await browserVerificationApi.start(taskId, revisionId, scenarioId);
      clearVerificationPending(taskId);
      if (!mounted.current || currentTask.current !== taskId) return;
      setPending(null);
      setReports(current => merge(current, report));
      setSelectedId(report.id);
    } catch (cause) {
      if (!mounted.current || currentTask.current !== taskId) return;
      setError(sent ? message(cause, '验证启动回执暂未确认。') : '浏览器无法保存请求标识，本次验证尚未发出。');
      if (sent && uncertainError(cause)) setPending(command);
      else { clearVerificationPending(taskId); setPending(null); }
    } finally { if (mounted.current && currentTask.current === taskId) setStarting(false); }
  }

  return <section className="browser-verification-panel" aria-labelledby="browser-verification-heading">
    <div className="panel-heading"><div><h2 id="browser-verification-heading" ref={verificationHeading} tabIndex={-1}>独立浏览器验证</h2><p>在真实预览中操作页面，保存断言、截图和对应成果版本。</p></div><button type="button" className="button" disabled={loading || starting} onClick={() => setReload(value => value + 1)}><RefreshCw size={15} />刷新记录</button></div>
    <p className="implementation-scope"><Monitor size={16} />真实浏览器执行 · 固定验收场景 · 原始截图可查</p>
    <div className="implementation-composer">
      <div className="form-columns">
        <label className="form-field"><span>待验证成果</span><select value={revisionId} onChange={event => { setRevisionId(event.target.value); setSelectedId(''); }} disabled={loading || starting || hasActive || Boolean(pending)}>
          <option value="">选择待验证成果</option>{revisionId && !revision ? <option value={revisionId} disabled>{revisionId.slice(0, 8)} · 暂未读到成果</option> : null}{engineering.revisions.map(item => <option key={item.id} value={item.id} disabled={item.stale || item.scopeVersion !== task.scopeVersion}>{formatTime(item.createdAt)} · {item.id.slice(0, 8)}{item.stale ? ' · 已过期' : ''}</option>)}
        </select></label>
        <label className="form-field"><span>验收场景</span><select value={scenarioId} onChange={event => { setScenarioId(event.target.value as BrowserScenario); setSelectedId(''); }} disabled={loading || starting || hasActive || Boolean(pending)}>{scenarios.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      </div>
      <p className="form-hint">{scenarios.find(item => item.id === scenarioId)?.description}</p>
      {revision && !preview ? <p className="run-warning">当前成果没有可访问的自有预览。请先在研发页构建并启动这个版本。</p> : null}
      <div className="implementation-actions"><button type="button" className="button primary" disabled={!canStart} onClick={() => void start()}><Play size={15} />{starting ? '正在登记…' : '运行浏览器验证'}</button><span>{hasActive ? '浏览器正在执行，报告会自动刷新。' : '固定场景结果与业务验收分别记录。'}</span></div>
    </div>
    {!initialReport && initialRevisionId && revisionId === initialRevisionId && revision && !revision.stale && revision.scopeVersion === task.scopeVersion ? <p className="form-hint">已带入检查与预览中的成果 <code>{revision.id.slice(0, 8)}</code>。可按需切换成果或场景。</p> : null}
    {error ? <div className="form-error" role="alert">{error}</div> : null}
    {pending ? <div className="uncertain-request" role="status"><p>这次验证的启动回执尚未确认。请刷新记录查找对应成果与场景，暂不发起新的验证。</p><button type="button" className="button" disabled={loading || starting} onClick={() => setReload(value => value + 1)}>刷新并核对报告</button></div> : null}
    {!reports.length ? <EmptyState title={loading ? '正在读取验证报告' : '用实际操作检验成果'}>启动后，这里会出现真实检查结果和浏览器截图。未执行的场景不会显示为通过。</EmptyState> : <div className="implementation-workspace">
      <aside className="implementation-history" aria-label="浏览器验证记录"><h3>验证记录</h3>{reports.map(report => <button type="button" key={report.id} aria-pressed={report.id === selected?.id} onClick={() => setSelectedId(report.id)}>
        <strong>{scenarios.find(item => item.id === report.scenarioId)?.label || report.scenarioId}</strong><small>{formatTime(report.createdAt)}</small><small>{activeReport(report) ? '正在执行' : report.outcome === 'passed' ? '场景通过' : report.outcome === 'failed' ? '发现问题' : '结果未确认'} · {report.revisionId.slice(0, 8)}{report.stale ? ' · 旧范围' : ''}</small>
      </button>)}</aside>
      {selected ? <BrowserReport key={selected.id} report={selected} task={task} headingRef={reportHeading} onOpenImplementation={onOpenImplementation} onOpenFeedback={onOpenFeedback} onOpenAcceptance={onOpenAcceptance} />
         : <EmptyState title={selectedId ? '未读到所选验证报告' : '所选成果和场景暂无报告'}>可以刷新记录，或从历史中选择报告。</EmptyState>}
    </div>}
  </section>;
}

function fact(value: unknown) {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '未取得';
  return JSON.stringify(value);
}

function BrowserReport({ report, task, headingRef, onOpenImplementation, onOpenFeedback, onOpenAcceptance }: {
  report: BrowserVerificationReport; task: Task; headingRef: Ref<HTMLHeadingElement>;
  onOpenImplementation?: () => void; onOpenFeedback?: () => void; onOpenAcceptance?: () => void;
}) {
  const [screenshotName, setScreenshotName] = useState('');
  const [handoffError, setHandoffError] = useState('');
  const [preparingFeedback, setPreparingFeedback] = useState(false);
  const screenshot = report.screenshots.find(item => item.fileName === screenshotName) || report.screenshots[0];
  const stale = report.stale || report.scopeVersion !== task.scopeVersion;
  const running = activeReport(report);
  const title = running ? '浏览器正在操作实际页面' : report.outcome === 'passed' ? '固定场景验证通过' : report.outcome === 'failed' ? '发现需要返修的问题' : '本次结果尚未确认';
  function handoffRepair() {
    const findings = report.checks.filter(check => !check.passed)
      .map(check => `${check.label}：预期 ${fact(check.expected)}；实际 ${fact(check.actual)}`).join('\n');
    const draft = `请依据本任务的目标与验收条件修复浏览器验证发现。\n报告：${report.id}\n成果：${report.revisionId}\n场景：${report.scenarioId}\n${findings}`.slice(0, 2000);
    try {
      saveRepairDraft(task.id, draft);
      setHandoffError('');
      onOpenImplementation?.();
    } catch {
      setHandoffError('浏览器暂时无法保存返修依据，请保留报告编号后进入代码实现。');
    }
  }
  async function handoffFeedback() {
    if (preparingFeedback) return;
    setPreparingFeedback(true); setHandoffError('');
    try {
      const draft = await prepareBrowserFeedbackDraft(report);
      saveBrowserFeedbackDraft(draft);
      onOpenFeedback?.();
    } catch (cause) {
      setHandoffError(message(cause, '浏览器暂时无法保存反馈草稿，请重试。'));
    } finally { setPreparingFeedback(false); }
  }
  return <div className="implementation-result">
    <div className="implementation-result-header"><div><h3 ref={headingRef} tabIndex={-1}>{scenarios.find(item => item.id === report.scenarioId)?.label || report.scenarioId}</h3><div className="record-labels"><span>成果 {report.revisionId.slice(0, 8)}</span><span>构建 {report.buildOperationId.slice(0, 8)}</span><span>范围修订 {report.scopeVersion}</span></div></div><span className={`result ${report.outcome === 'passed' ? 'result-pass' : report.outcome === 'failed' ? 'result-fail' : 'result-unverified'}`}>{running ? '执行中' : report.outcome === 'passed' ? '场景通过' : report.outcome === 'failed' ? '场景未通过' : '待核实'}</span></div>
    {stale ? <div className="implementation-message" data-tone="warning"><strong>这份报告对应旧范围</strong><p>历史结果仍可查看，当前任务需要重新核实成果和验收场景。</p></div> : null}
    <div className="verification-summary" data-outcome={report.outcome}>{running ? <Monitor size={32} /> : report.outcome === 'passed' ? <CheckCircle2 size={32} /> : report.outcome === 'failed' ? <XCircle size={32} /> : <ShieldCheck size={32} />}<div><h3>{title}</h3><p>{running ? '结果来自实际页面操作与测量，完成后自动读回。'
      : report.outcome === 'unknown' ? '未取得场景结论，请先核对执行记录，不据此返修。'
        : `${report.checks.filter(check => check.passed).length} / ${report.checks.length} 项断言通过 · 不替代业务负责人验收`}</p></div></div>
    {!stale && !running && report.outcome === 'passed' && onOpenAcceptance ? <div className="implementation-actions"><button type="button" className="button" onClick={onOpenAcceptance}>查看任务验收<ArrowRight size={15} /></button></div> : null}
    {report.error ? <div className="implementation-message" data-tone={report.outcome === 'unknown' ? 'warning' : 'error'} role="alert">{report.error}</div> : null}
    {report.checks.length ? <ul className="verification-check-list">{report.checks.map((check, index) => <li key={`${check.id}-${index}`} data-passed={check.passed}>{check.passed ? <Check size={18} /> : <X size={18} />}<div><strong>{check.label}</strong><div className="verification-check-facts"><span>预期：{fact(check.expected)}</span><span>实际：{fact(check.actual)}</span></div></div></li>)}</ul> : null}
    {screenshot ? <>
      <div className="verification-screenshot-tabs" aria-label="浏览器截图">{report.screenshots.map(item => <button type="button" key={item.fileName} aria-pressed={item.fileName === screenshot.fileName} onClick={() => setScreenshotName(item.fileName)}>{item.label}</button>)}</div>
      <figure className="verification-screenshot"><a href={browserVerificationApi.artifact(task.id, report.id, screenshot.fileName)} target="_blank" rel="noreferrer"><img src={browserVerificationApi.artifact(task.id, report.id, screenshot.fileName)} alt={`实际浏览器截图：${screenshot.label}`} loading="lazy" /></a><figcaption><span>{screenshot.label} · 点击查看原图</span><span>SHA-256 {screenshot.sha256.slice(0, 12)}</span></figcaption></figure>
    </> : null}
    {report.outcome === 'failed' ? <div className="implementation-actions">
      {onOpenImplementation ? <button type="button" className="button primary" disabled={stale || preparingFeedback} onClick={handoffRepair}>带着发现继续返修<ArrowRight size={15} /></button> : null}
      {onOpenFeedback ? <button type="button" className="button" disabled={preparingFeedback || running || Boolean(report.errorCode)} onClick={handoffFeedback}>{preparingFeedback ? '正在读取原始报告…' : '将报告登记为反馈'}<ArrowRight size={15} /></button> : null}
    </div> : null}
    {handoffError ? <p className="form-error" role="alert">{handoffError}</p> : null}
    <details className="implementation-events"><summary>版本与执行依据</summary><code className="implementation-fingerprint">源码 {report.sourceDigest}</code><code className="implementation-fingerprint">构建产物 {report.artifactDigest}</code><p>报告 {report.id}</p><p>开始 {report.startedAt ? formatTime(report.startedAt) : '待执行'} · 结束 {report.finishedAt ? formatTime(report.finishedAt) : '尚未结束'}</p>{report.limitations.length ? <ul>{report.limitations.map((item, index) => <li key={index}>{item}</li>)}</ul> : null}</details>
  </div>;
}
