import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, Camera, Check, ExternalLink, Play, Plus, RefreshCw, Square } from 'lucide-react';
import { api, ApiError } from '../api';
import { projectKey } from '../project-scope';
import { repairDraftLimit, saveRepairDraft } from '../repair-draft';
import type { ImplementationHandoff } from '../implementation-handoff';
import type {
  Bundle, EngineeringData, EngineeringFeedback, EngineeringOperation, EngineeringRevision,
  ExecutionTarget, CodetreeDiscovery, StartEngineeringOperationInput, Task,
} from '../types';
import { EmptyState, formatTime } from './shared';
import { QuiverReadbackPanel } from './QuiverReadbackPanel';
import './engineering-panel.css';

const emptyEngineering: EngineeringData = { revisions: [], operations: [], feedback: [] };
const isActive = (operation: EngineeringOperation) => operation.status === 'queued' || operation.status === 'running';
const operationLabels: Record<EngineeringOperation['status'], string> = {
  queued: '准备中', running: '执行中', succeeded: '操作成功', failed: '操作失败', cancelled: '已停止', interrupted: '已中断',
};
const actionLabels: Record<string, string> = {
  verify: '运行回归检查', build: '构建成果', preview: '启动预览', 'preview.stop': '停止预览',
};
const pendingKey = (id: string) => projectKey(`marchingon.pending-engineering.v1.${id}`);
const draftKey = (task: Task) => projectKey(`marchingon.engineering-draft.v1.${task.id}.${task.scopeVersion}`);
type EngineeringDraft = {
  targetId: string; bundleId: string; revisionId: string; implementationRef: string;
  implementationEdited: boolean; handoffRunId: string; capturedRunId: string; capturedRevisionId: string;
  handoff: ImplementationHandoff | null;
};
const emptyDraft: EngineeringDraft = {
  targetId: '', bundleId: '', revisionId: '', implementationRef: '', implementationEdited: false, handoffRunId: '',
  capturedRunId: '', capturedRevisionId: '',
  handoff: null,
};
const currentBundle = (bundle: Bundle, task: Task) => !bundle.stale && !bundle.freshnessStale && bundle.scopeVersion === task.scopeVersion;

function readDraft(task: Task): EngineeringDraft {
  try {
    const value = JSON.parse(sessionStorage.getItem(draftKey(task)) || 'null');
    const handoff = value?.handoff;
    const validHandoff = handoff?.taskId === task.id && handoff.scopeVersion === task.scopeVersion
      && ['runId', 'bundleId', 'targetId', 'summary'].every(key => typeof handoff[key] === 'string')
      && (handoff.appliedAt === null || typeof handoff.appliedAt === 'string');
    return value?.schemaVersion === 1 && value.taskId === task.id && value.scopeVersion === task.scopeVersion
      && ['targetId', 'bundleId', 'revisionId', 'implementationRef', 'handoffRunId'].every(key => typeof value[key] === 'string')
      && value.implementationRef.length <= 500 && typeof value.implementationEdited === 'boolean'
      ? { ...value, capturedRunId: typeof value.capturedRunId === 'string' ? value.capturedRunId : '',
        capturedRevisionId: typeof value.capturedRevisionId === 'string' ? value.capturedRevisionId : '',
        handoff: validHandoff ? handoff : null } : emptyDraft;
  } catch { return emptyDraft; }
}

function handoffReference(handoff: ImplementationHandoff) {
  const provenance = [
    `实现运行：${handoff.runId}`,
    `原上下文：${handoff.bundleId}`,
    `应用时间：${handoff.appliedAt ? formatTime(handoff.appliedAt) : '未记录'}`,
  ].join('\n');
  return `${provenance}\n${handoff.summary.slice(0, Math.max(0, 499 - provenance.length))}`;
}

function readPending(id: string): StartEngineeringOperationInput | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(pendingKey(id)) || 'null');
    return value && Number.isSafeInteger(value.version) && value.version > 0
      && typeof value.targetId === 'string' && typeof value.actionId === 'string'
      && typeof value.requestId === 'string'
      && (value.revisionId === undefined || typeof value.revisionId === 'string') ? value : null;
  } catch { return null; }
}

function clearPending(id: string, requestId: string) {
  try {
    if (readPending(id)?.requestId === requestId) sessionStorage.removeItem(pendingKey(id));
  } catch {
    // 已取得服务回执时，浏览器缓存清理失败不能否认实际操作。
  }
}

function mergeEngineering(current: EngineeringData, incoming: EngineeringData): EngineeringData {
  const operations = new Map(current.operations.map(operation => [operation.id, operation]));
  for (const operation of incoming.operations) {
    const previous = operations.get(operation.id);
    // 防止迟到的轮询把已确认终态退回执行中。
    operations.set(operation.id, previous && !isActive(previous) && isActive(operation)
      ? { ...previous, stale: previous.stale || operation.stale } : operation);
  }
  return {
    ...incoming,
    operations: [...operations.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  };
}

function localPreviewUrl(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

type EngineeringPanelProps = {
  task: Task; inheritedTargetId?: string; onTaskUpdated: (task: Task) => void; onOpenImplementation?: () => void;
  implementationHandoff?: ImplementationHandoff | null; onOpenContexts?: () => void;
  returnedBundleId?: string; onConsumeBundle?: () => void; onOpenVerification?: (revisionId: string) => void;
};

export function EngineeringPanel(props: EngineeringPanelProps) {
  // 范围变更后重建本地编辑状态，避免上一范围的草稿和异步回读混入新范围。
  return <EngineeringWorkspace key={`${props.task.id}:${props.task.scopeVersion}`} {...props} />;
}

function EngineeringWorkspace({ task, inheritedTargetId, onTaskUpdated, onOpenImplementation, implementationHandoff, onOpenContexts, returnedBundleId, onConsumeBundle, onOpenVerification }: EngineeringPanelProps) {
  const [targets, setTargets] = useState<ExecutionTarget[]>([]);
  const [bundles, setBundles] = useState<Bundle[]>([]);
  const [data, setData] = useState<EngineeringData>(emptyEngineering);
  const [codetree, setCodetree] = useState<CodetreeDiscovery | null>(null);
  const [codetreeError, setCodetreeError] = useState('');
  const [draft, setDraft] = useState(() => readDraft(task));
  const [draftWarning, setDraftWarning] = useState('');
  const { bundleId, revisionId, implementationRef } = draft;
  const targetId = task.projectBinding ? inheritedTargetId || '' : draft.targetId;
  const availableHandoff = implementationHandoff || draft.handoff;
  const scopedHandoff = availableHandoff?.taskId === task.id && availableHandoff.scopeVersion === task.scopeVersion
    ? availableHandoff : null;
  const matchingHandoff = scopedHandoff?.targetId === targetId ? scopedHandoff : null;
  const [loading, setLoading] = useState(true);
  const [recordsAvailable, setRecordsAvailable] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  const [uncertain, setUncertain] = useState<StartEngineeringOperationInput | null>(() => readPending(task.id));
  const mounted = useRef(true);
  const loadSequence = useRef(0);
  const updateTask = useRef(onTaskUpdated);
  updateTask.current = onTaskUpdated;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    try {
      sessionStorage.setItem(draftKey(task), JSON.stringify({ ...draft, schemaVersion: 1, taskId: task.id, scopeVersion: task.scopeVersion }));
      setDraftWarning('');
    } catch {
      setDraftWarning('浏览器暂时无法保存草稿。当前输入仍在页面中，切换前请先保留实现依据。');
    }
  }, [task.id, task.scopeVersion, draft]);

  useEffect(() => {
    const controller = new AbortController();
    const sequence = ++loadSequence.current;
    setLoading(true);
    Promise.all([
      api.listExecutionTargets(controller.signal), api.getEngineering(task.id, controller.signal),
      api.listBundles(task.id, controller.signal), api.getTask(task.id),
    ]).then(([nextTargets, nextData, nextBundles, nextTask]) => {
      if (controller.signal.aborted || sequence !== loadSequence.current) return;
      setTargets(nextTargets);
      setBundles(nextBundles);
      setData(current => mergeEngineering(current, nextData));
      setRecordsAvailable(true);
      updateTask.current(nextTask);
      setDraft(current => ({
        ...current,
        targetId: scopedHandoff && current.handoffRunId !== scopedHandoff.runId && nextTargets.some(target => target.id === scopedHandoff.targetId)
          ? scopedHandoff.targetId : nextTargets.some(target => target.id === current.targetId) ? current.targetId : nextTargets[0]?.id || '',
        // 失效选择保持可见，避免刷新时把用户核对中的来源偷偷替换成另一份。
        bundleId: current.bundleId || nextBundles.find(bundle => currentBundle(bundle, task))?.id || '',
      }));
      setError('');
      setUncertain(input => {
        if (input && nextData.operations.some(operation => operation.requestId === input.requestId)) {
          clearPending(task.id, input.requestId);
          return null;
        }
        return input;
      });
    }).catch(cause => {
      if (!controller.signal.aborted) {
        setRecordsAvailable(false);
        setError(cause instanceof Error ? cause.message : '研发记录暂时无法读取。');
      }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [task.id, task.scopeVersion, reload, scopedHandoff?.targetId, scopedHandoff?.runId]);

  useEffect(() => {
    if (!matchingHandoff || loading || busy || uncertain) return;
    setDraft(current => current.handoffRunId === matchingHandoff.runId ? current.handoff ? current : { ...current, handoff: matchingHandoff } : {
      ...current,
      handoffRunId: matchingHandoff.runId,
      handoff: matchingHandoff,
      implementationRef: current.implementationEdited ? current.implementationRef : handoffReference(matchingHandoff),
      bundleId: current.implementationEdited && current.bundleId ? current.bundleId : matchingHandoff.bundleId,
      revisionId: data.revisions.find(revision => revision.targetId === matchingHandoff.targetId && !revision.stale
        && revision.scopeVersion === task.scopeVersion && (!matchingHandoff.appliedAt || revision.createdAt >= matchingHandoff.appliedAt)
        && revision.implementationRef.split('\n').includes(`实现运行：${matchingHandoff.runId}`))?.id || '',
    });
  }, [matchingHandoff, loading, busy, uncertain, data.revisions, task.scopeVersion]);

  useEffect(() => {
    if (!returnedBundleId || loading || !recordsAvailable) return;
    // 采用本次明确选中的包，失效时让原有选择提示解释问题。
    setDraft(current => ({ ...current, bundleId: returnedBundleId }));
    onConsumeBundle?.();
  }, [returnedBundleId, loading, recordsAvailable, onConsumeBundle]);

  useEffect(() => {
    const controller = new AbortController();
    api.getCodetree(controller.signal).then(result => {
      if (!controller.signal.aborted) { setCodetree(result); setCodetreeError(''); }
    }).catch(cause => {
      if (!controller.signal.aborted) setCodetreeError(cause instanceof Error ? cause.message : 'codetree 查询暂不可用。');
    });
    return () => controller.abort();
  }, [reload]);

  const shouldPoll = data.operations.some(operation => isActive(operation)
    || operation.actionId === 'preview' && operation.result?.previewAvailable === true);
  useEffect(() => {
    if (!shouldPoll) return;
    let timer: number;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const incoming = await api.getEngineering(task.id, controller.signal);
        if (!controller.signal.aborted) setData(current => mergeEngineering(current, incoming));
      } catch (cause) {
        if (!controller.signal.aborted && !(cause instanceof DOMException && cause.name === 'AbortError')) {
          setError('操作记录暂时无法刷新。执行端可能仍在运行，请恢复连接后核对同一次操作。');
        }
      } finally { if (!controller.signal.aborted) timer = window.setTimeout(poll, 1800); }
    };
    timer = window.setTimeout(poll, 1000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [task.id, shouldPoll]);

  const target = targets.find(item => item.id === targetId);
  const compactEnvironment = Boolean(task.projectBinding && target?.available);
  const revisions = data.revisions.filter(revision => revision.targetId === targetId);
  const selectedRevisionId = revisions.some(revision => revision.id === revisionId) ? revisionId : revisions[0]?.id || '';
  const selectedRevision = revisions.find(revision => revision.id === selectedRevisionId);
  const selectedBundle = bundles.find(bundle => bundle.id === bundleId);
  const targetBusy = data.operations.some(operation => operation.targetId === targetId && isActive(operation));
  const activePreview = data.operations.some(operation => operation.targetId === targetId
    && operation.actionId === 'preview' && operation.status === 'succeeded'
    && operation.result?.previewAvailable === true);
  const previewBuild = data.operations.some(operation => operation.actionId === 'build'
    && operation.revisionId === selectedRevisionId && operation.status === 'succeeded'
    && !operation.stale && Boolean(operation.result?.artifactDigest));
  const actionBusy = loading || Boolean(busy);
  const locked = actionBusy || task.status === 'archived';
  const currentRevision = selectedRevision && !selectedRevision.stale && selectedRevision.scopeVersion === task.scopeVersion;
  const handoffRevision = matchingHandoff ? revisions.find(revision => !revision.stale && revision.scopeVersion === task.scopeVersion
    && (!selectedBundle || !currentBundle(selectedBundle, task) || revision.bundleId === bundleId)
    && (!matchingHandoff.appliedAt || revision.createdAt >= matchingHandoff.appliedAt)
    && (revision.implementationRef.split('\n').includes(`实现运行：${matchingHandoff.runId}`)
      || draft.capturedRunId === matchingHandoff.runId && draft.capturedRevisionId === revision.id)) : null;
  const handoffNeedsCapture = Boolean(recordsAvailable && matchingHandoff && (!handoffRevision
    || selectedBundle && !currentBundle(selectedBundle, task)));
  const canCapture = Boolean(recordsAvailable && target?.available && selectedBundle && currentBundle(selectedBundle, task)
    && implementationRef.trim() && task.goal.trim() && task.acceptance.trim() && !targetBusy && !uncertain
    && (!scopedHandoff || matchingHandoff));
  const sourceBundle = matchingHandoff ? bundles.find(bundle => bundle.id === matchingHandoff.bundleId) : null;
  const sourceNeedsUpdate = Boolean(matchingHandoff && !loading && (!sourceBundle || !currentBundle(sourceBundle, task)));
  const bundleNeedsUpdate = Boolean(!selectedBundle || !currentBundle(selectedBundle, task));
  const operations = [...data.operations].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const currentOperations = operations.filter(operation => operation.targetId === targetId && operation.revisionId === selectedRevisionId);
  const steps = [
    { id: 'verify', title: '回归检查' }, { id: 'build', title: '构建成果' }, { id: 'preview', title: '打开预览' },
  ].map(step => ({ ...step, operation: currentOperations.find(operation => operation.actionId === step.id),
    action: target?.actions.find(action => action.id === step.id) }));
  const latestFailure = currentRevision && !handoffNeedsCapture ? steps.map(step => step.operation).find(operation => operation
    && !operation.stale && operation.status === 'failed') : undefined;
  const nextStep = currentRevision && !handoffNeedsCapture ? steps.find(step => step.action && (!step.operation || step.operation.stale
    || step.operation.status !== 'succeeded' || step.id === 'preview' && !step.operation.result?.previewAvailable)) : undefined;
  const previewOperation = steps.find(step => step.id === 'preview')?.operation;
  const currentPreviewUrl = recordsAvailable && currentRevision && !handoffNeedsCapture && previewOperation?.status === 'succeeded' && !previewOperation.stale
    && previewOperation.result?.previewAvailable ? localPreviewUrl(previewOperation.result.previewUrl) : null;
  const highlightedIds = new Set(steps.flatMap(step => step.operation ? [step.operation.id] : []));
  const highlightedOperations = operations.filter(operation => highlightedIds.has(operation.id) || isActive(operation));
  const historyOperations = operations.filter(operation => !highlightedIds.has(operation.id) && !isActive(operation));
  const historyFailures = historyOperations.filter(operation => operation.status === 'failed' || operation.status === 'interrupted').length;

  function actionDisabled(actionId: string) {
    const action = target?.actions.find(item => item.id === actionId);
    return actionBusy || !recordsAvailable || !action || action.available === false || Boolean(uncertain) || targetBusy
      || (task.status === 'archived' && actionId !== 'preview.stop')
      || (actionId === 'preview' && !previewBuild)
      || (actionId === 'preview.stop' ? !activePreview || !selectedRevision : !target?.available || !currentRevision);
  }

  function repairDisabled(operation: EngineeringOperation) {
    return task.status === 'archived' || Boolean(uncertain) || operation.stale
      || !data.revisions.some(revision => revision.id === operation.revisionId && !revision.stale && revision.scopeVersion === task.scopeVersion);
  }

  function adoptHandoff() {
    if (!matchingHandoff || locked || uncertain) return;
    setDraft(current => ({ ...current, implementationRef: handoffReference(matchingHandoff),
      implementationEdited: false, handoffRunId: matchingHandoff.runId }));
  }

  async function refreshData() {
    const [nextData, nextTask] = await Promise.all([api.getEngineering(task.id), api.getTask(task.id)]);
    if (!mounted.current) return;
    setData(current => mergeEngineering(current, nextData));
    onTaskUpdated(nextTask);
  }

  async function capture() {
    if (locked || !canCapture) return;
    setBusy('capture'); setError(''); setNotice('');
    try {
      const result = await api.createRevision(task.id, { version: task.version, targetId, bundleId, implementationRef: implementationRef.trim() });
      onTaskUpdated(result.task);
      if (!mounted.current) return;
      setData(current => ({ ...current, revisions: [result.revision, ...current.revisions.filter(item => item.id !== result.revision.id)] }));
      setDraft(current => ({ ...current, revisionId: result.revision.id, implementationEdited: false,
        capturedRunId: matchingHandoff?.runId || '', capturedRevisionId: matchingHandoff ? result.revision.id : '' }));
      setNotice('已保存当前代码成果的指纹。后续检查和预览将引用这个版本。');
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '成果快照未确认，请刷新记录后核对。');
    } finally { if (mounted.current) setBusy(''); }
  }

  async function startAction(actionId: string, retry?: StartEngineeringOperationInput) {
    if (actionBusy || (task.status === 'archived' && actionId !== 'preview.stop')) return;
    const input = retry || { version: task.version, targetId, revisionId: selectedRevisionId, actionId, requestId: crypto.randomUUID() };
    setBusy(`start:${actionId}`); setError(''); setNotice('');
    let dispatched = false;
    try {
      sessionStorage.setItem(pendingKey(task.id), JSON.stringify(input));
      dispatched = true;
      const result = await api.startEngineeringOperation(task.id, input);
      clearPending(task.id, input.requestId);
      onTaskUpdated(result.task);
      if (!mounted.current) return;
      setData(current => mergeEngineering(current, { ...current, operations: [result.operation] }));
      setUncertain(null);
      setNotice('操作已登记，页面关闭后仍可查看结果。');
    } catch (cause) {
      if (!mounted.current) return;
      setError(!dispatched ? '浏览器未能保存请求标识，尚未启动操作。请允许会话存储后重试。'
        : cause instanceof Error ? cause.message : '操作状态尚未确认。');
      if (dispatched && (!(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500 || cause.code === 'INVALID_RESPONSE')) setUncertain(input);
      else { clearPending(task.id, input.requestId); setUncertain(null); }
    } finally { if (mounted.current) setBusy(''); }
  }

  async function cancel(operation: EngineeringOperation) {
    if (actionBusy) return;
    setBusy(`cancel:${operation.id}`); setError(''); setNotice('');
    try {
      const result = await api.cancelEngineeringOperation(task.id, operation.id);
      if (!mounted.current) return;
      setData(current => mergeEngineering(current, { ...current, operations: [result] }));
      setNotice(isActive(result) ? '停止请求已发送，请等待执行端确认。' : '操作状态已更新，历史记录保留。');
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : '停止操作未确认。'); }
    finally { if (mounted.current) setBusy(''); }
  }

  const handleFeedbackSaved = async (updated: Task) => {
    onTaskUpdated(updated);
    await refreshData();
  };

  function handoffFailure(operation: EngineeringOperation) {
    const revision = data.revisions.find(item => item.id === operation.revisionId);
    if (operation.status !== 'failed' || operation.stale || uncertain
      || !revision || revision.stale || revision.scopeVersion !== task.scopeVersion || task.status === 'archived') return;
    const prefix = [
      `请依据当前任务的目标与验收条件处理${actionLabels[operation.actionId] || '工程操作'}的失败。`,
      `操作：${operation.id}`,
      `成果：${revision.id}`,
      `源码指纹：${revision.digest}`,
      `退出码：${operation.exitCode ?? '未返回'}`,
      `执行错误：${(operation.error || '见实际检查输出').slice(0, 300)}`,
      '以下为服务端脱敏日志摘录；保留末尾内容，完整输出见上述操作记录：',
      '',
    ].join('\n');
    const draft = prefix + (operation.log || '该操作未返回命令输出。').slice(-Math.max(0, repairDraftLimit - prefix.length));
    try {
      saveRepairDraft(task.id, draft);
      setError('');
      onOpenImplementation?.();
    } catch {
      setError('浏览器暂时无法保存返修依据，尚未切换。请保留操作编号后进入代码实现。');
    }
  }

  return <section className="engineering-workspace" aria-labelledby="engineering-heading">
    <div className="panel-heading">
      <div><h2 id="engineering-heading">实现与验证</h2><p>把代码成果、预览、检查与返修留在同一任务中。技术检查与业务验收分别记录。</p></div>
      <button className="button" type="button" disabled={locked} onClick={() => setReload(value => value + 1)}><RefreshCw size={15} />刷新现场</button>
    </div>
    <ol className="engineering-flow" aria-label="研发工作顺序"><li>1 记录成果</li><li>2 检查与预览</li><li>3 反馈与返修</li></ol>

      {uncertain ? <div className="uncertain-request" role="status"><p>上次操作的返回结果未确认。先核对同一次请求，避免重复执行。</p><button className="button" type="button" disabled={actionBusy || (task.status === 'archived' && uncertain.actionId !== 'preview.stop')} onClick={() => void startAction(uncertain.actionId, uncertain)}>核对同一次操作请求</button></div> : null}
      {error ? <div className="form-error" role="alert"><p>{error}</p><button className="text-button" type="button" disabled={Boolean(busy)} onClick={() => setReload(value => value + 1)}>刷新记录并核对</button></div> : null}
      {notice ? <p className="inline-notice" role="status">{notice}</p> : null}

    <section className="engineering-current" aria-labelledby="current-engineering-heading">
      <h3 id="current-engineering-heading">当前成果与下一步</h3>
      {scopedHandoff && !matchingHandoff && !loading ? <div className="engineering-pending-capture" role="status">
        <strong>代码交接与当前现场不一致</strong><p>实现运行 {scopedHandoff.runId} 来自 {scopedHandoff.targetId}，当前现场为 {targetId || '待核对'}。交接内容尚未用于记录成果。</p>
        {task.projectBinding ? <p>请先核对项目的固定配置，不能将这次变更记到另一现场。</p>
          : targets.some(item => item.id === scopedHandoff.targetId) ? <button type="button" className="text-button" disabled={locked || Boolean(uncertain)} onClick={() => setDraft(current => ({ ...current, targetId: scopedHandoff.targetId, revisionId: '' }))}>切换到交接现场</button>
            : <p>交接现场尚未登记，请先核对可用目标。</p>}
      </div> : null}
      {handoffNeedsCapture ? <div className="engineering-pending-capture" role="status"><strong>本次代码变更尚未记录为成果</strong>
        <p>实现运行 {matchingHandoff?.runId.slice(0, 8)} 已应用。先记录新成果，再检查本次变更；下方所选旧版本的结果与预览保留供回查。</p>
      </div> : null}
      <label className="form-field"><span>操作所用成果{handoffNeedsCapture ? ' · 历史版本' : ''}</span><select value={selectedRevisionId} disabled={locked || Boolean(uncertain)} onChange={event => setDraft(current => ({ ...current, revisionId: event.target.value }))}>
        {!revisions.length ? <option value="">先记录代码成果</option> : null}
        {revisions.map(revision => <option key={revision.id} value={revision.id}>{formatTime(revision.createdAt)} · {revision.digest.slice(0, 8)}{revision.stale ? ' · 已过期' : ''}</option>)}
      </select></label>
      {selectedRevision ? <p className="form-hint">范围修订 {selectedRevision.scopeVersion} · {selectedRevision.files.length} 个文件 · <code>{selectedRevision.digest.slice(0, 16)}</code></p> : null}
      {selectedRevision?.stale ? <p className="run-warning">成果与当前任务范围不一致，请重新记录成果。历史检查不会覆盖新版本。</p> : null}
      <div className="engineering-next" aria-label="当前成果的检查与预览">
        <ol className="engineering-step-summary">{steps.map(step => {
          const operation = step.operation;
          const label = loading ? '正在读取' : !recordsAvailable ? '待核实' : handoffNeedsCapture ? '本次变更待记录' : !selectedRevision ? '待记录成果'
            : !currentRevision || operation?.stale ? '需基于当前版本重验'
              : !operation ? '尚未运行'
                : step.id === 'preview' && operation.status === 'succeeded' ? operation.result?.previewAvailable ? '可打开' : '已停止或不可用'
                  : operationLabels[operation.status];
          return <li key={step.id} data-state={!recordsAvailable || handoffNeedsCapture || operation?.stale || !currentRevision ? 'stale' : operation?.status || 'pending'}>
            <span>{step.title}</span><strong>{label}</strong>
            {operation && !handoffNeedsCapture ? <small>{formatTime(operation.createdAt)} · {operation.id.slice(0, 8)}</small> : null}
          </li>;
        })}</ol>
        <div className="engineering-next-action" role="status">
          <div><strong>{loading ? '正在核对当前成果' : uncertain ? '先核对上次操作' : !recordsAvailable ? '研发记录待核实'
            : targetBusy ? '正在执行，结果会自动更新' : handoffNeedsCapture ? '先记录这次代码变更' : !currentRevision ? '先记录当前成果'
              : latestFailure ? '当前成果有失败需要处理' : nextStep ? `下一步：${nextStep.title}`
                : currentPreviewUrl ? '当前成果可以试用' : '检查记录已返回'}</strong>
            <p>{uncertain ? '回执尚未确认，核对同一次请求后才能继续。' : !recordsAvailable ? '暂时无法读取完整依据，请刷新现场后继续。'
              : handoffNeedsCapture ? '已应用的变更需要自己的成果版本，旧版通过结果不能覆盖本次修改。'
                : latestFailure ? latestFailure.error || '查看下方完整记录，携带失败依据继续返修。'
                : currentPreviewUrl ? '回归结果、预览试用与业务验收分别保留。'
                  : '每次操作都引用上方选中的成果；运行后在这里接续下一步。'}</p>
          </div>
          {!loading && recordsAvailable && !uncertain && !targetBusy ? !currentRevision || handoffNeedsCapture
            ? (canCapture ? <button type="button" className="button primary" disabled={locked} onClick={() => void capture()}><Camera size={15} />{busy === 'capture' ? '正在记录…' : '记录这次成果'}</button>
               : <button type="button" className="button primary" disabled={locked} onClick={bundleNeedsUpdate && onOpenContexts ? onOpenContexts : () => document.getElementById('revision-heading')?.focus()}>{bundleNeedsUpdate && onOpenContexts ? '更新上下文' : '补全成果依据'}<ArrowRight size={15} /></button>)
              : latestFailure && onOpenImplementation
                ? <button type="button" className="button primary" disabled={actionBusy || repairDisabled(latestFailure)} onClick={() => handoffFailure(latestFailure)}>带着失败依据返修<ArrowRight size={15} /></button>
                : nextStep ? <button type="button" className="button primary" disabled={actionDisabled(nextStep.id)} onClick={() => void startAction(nextStep.id)}><Play size={15} />{nextStep.action?.label}</button>
                  : currentPreviewUrl ? <div className="engineering-continuation">
                     <a className="button" href={currentPreviewUrl} target="_blank" rel="noopener noreferrer">试用当前成果<ExternalLink size={15} /></a>
                     {onOpenVerification ? <button type="button" className="button primary" onClick={() => onOpenVerification(selectedRevisionId)}>验证此成果<ArrowRight size={15} /></button> : null}
                   </div> : null : null}
        </div>
        {canCapture && (!currentRevision || handoffNeedsCapture) ? <p className="engineering-capture-basis">将关联上下文包 <code>{selectedBundle?.id.slice(0, 8)}</code> 和下方实现依据。<button type="button" className="text-button" onClick={() => document.getElementById('revision-heading')?.focus()}>核对或编辑依据</button></p> : null}
        {currentPreviewUrl && nextStep ? <a className="engineering-existing-preview text-button" href={currentPreviewUrl} target="_blank" rel="noopener noreferrer">打开现有预览<ExternalLink size={14} /></a> : null}
      </div>
    </section>

    <section className="engineering-environment" aria-labelledby="target-heading">
      <div className="engineering-environment-heading"><h3 id="target-heading">代码现场</h3>{compactEnvironment ? <span><strong>{target?.name}</strong> · 已核对 · 继承配置 v{task.projectBinding?.revision}</span> : null}</div>
      <details className="engineering-environment-details" open={!compactEnvironment}>
      <summary>{compactEnvironment ? '查看现场、分支与环境详情' : '登记现场与可用性'}</summary>
      {task.projectBinding ? <div className="setup-inherited-field"><span>已继承代码现场与固定工具</span><strong>{target?.name || '正在读取固定配置…'}</strong><small>来自项目配置 v{task.projectBinding.revision}</small></div> : <label className="form-field"><span>登记目标</span><select value={targetId} disabled={locked || Boolean(uncertain)} onChange={event => setDraft(current => ({ ...current, targetId: event.target.value, revisionId: '' }))}>
        {!targets.length ? <option value="">尚未发现登记目标</option> : null}
        {targets.map(item => <option key={item.id} value={item.id}>{item.name}{item.available ? '' : ' · 暂不可用'}</option>)}
      </select></label>}
      {target ? <>
        <div className="record-heading"><strong>{target.name}</strong><span className={`result ${target.available ? 'result-pass' : 'result-unverified'}`}>{target.available ? '现场已核对' : '现场待核实'}</span></div>
        {target.error ? <p className="run-error" role="status">{target.error}</p> : null}
        <dl className="engineering-facts"><div><dt>登记分支</dt><dd><code>{target.expectedBranch || '未指定'}</code></dd></div><div><dt>准备方式</dt><dd>{originLabel(target.origin)}</dd></div></dl>
        <details className="engineering-details"><summary>现场位置与基线</summary><p><code>{target.rootPath}</code></p><p>基线 <code>{target.baseHead || '未核实'}</code></p></details>
      </> : <p className="form-hint">{loading ? '正在读取真实登记范围…' : '服务端尚未登记可执行目标。'}</p>}
      <details className="engineering-details">
        <summary>codetree 环境发现 · {codetree?.status === 'ok' ? `${codetree.features.length} 个已登记环境` : codetreeError || codetree?.error ? '暂不可用' : '正在查询'}</summary>
        <p className="form-hint">codetree 用于发现代码环境；当前登记目标由 Git 单独核实。发现列表不表示所有环境都可用于本任务。</p>
        {codetree?.version ? <p className="form-hint">codetree {codetree.version} · {formatTime(codetree.observedAt)}</p> : null}
        {codetreeError || codetree?.error ? <p className="run-error">{codetreeError || codetree?.error}</p> : null}
        {codetree?.features.map(feature => <div className="codetree-feature" key={feature.dirName}><strong>{feature.name}</strong><span><code>{feature.branch || '分支未知'}</code></span><small>{feature.mainProject ? codetreeState(feature.mainProject.isDirty, feature.mainProject.error) : '未登记主项目'} · {feature.modules.length} 个模块</small></div>)}
      </details>
      </details>
      {!compactEnvironment && target?.error ? <p className="run-error" role="status">{target.error}</p> : null}
    </section>

    <section className="engineering-section" aria-labelledby="revision-heading">
      <h3 id="revision-heading" tabIndex={-1}>记录代码成果</h3>
      <p className="form-description">实现由开发 Agent 或开发者在登记现场完成。记录实际代码指纹后，再运行检查与预览。</p>
      {matchingHandoff ? <aside className="engineering-handoff" aria-label="本次代码变更的交接依据">
        <strong>接续已应用的代码变更</strong><p className="preserve-lines">{matchingHandoff.summary || '变更已应用，请核对运行依据并补充说明。'}</p>
        <details className="engineering-details"><summary>查看原始实现来源</summary>
          <dl className="engineering-facts"><div><dt>实现运行</dt><dd><code>{matchingHandoff.runId}</code></dd></div>
            <div><dt>应用时间</dt><dd>{matchingHandoff.appliedAt ? formatTime(matchingHandoff.appliedAt) : '未记录'}</dd></div>
            <div><dt>原上下文包</dt><dd><code>{matchingHandoff.bundleId}</code></dd></div>
            <div><dt>代码现场</dt><dd><code>{matchingHandoff.targetId}</code></dd></div></dl>
        </details>
        {draft.implementationEdited && implementationRef !== handoffReference(matchingHandoff) ? <div className="engineering-handoff-choice">
          <span>已保留你编辑的实现依据。</span><button type="button" className="text-button" disabled={locked || Boolean(uncertain)} onClick={adoptHandoff}>改用这次变更的依据</button>
        </div> : null}
        {sourceNeedsUpdate ? <div className="engineering-context-warning" role="status">
          <p>实现时的原上下文已过期或暂时无法核对，原始来源仍保留。{bundleNeedsUpdate ? '请更新上下文，再记录新成果。' : '当前已选新的有效上下文，新成果会引用这份资料。'}</p>
          {onOpenContexts ? <button type="button" className="text-button" onClick={onOpenContexts}>{bundleNeedsUpdate ? '更新上下文' : '核对新的上下文'}<ArrowRight size={14} /></button> : null}
        </div> : null}
      </aside> : null}
      <label className="form-field"><span>关联上下文包</span><select value={bundleId} disabled={locked || Boolean(uncertain)} onChange={event => setDraft(current => ({ ...current, bundleId: event.target.value }))}>
        <option value="">选择当前上下文快照</option>
        {bundleId && !selectedBundle ? <option value={bundleId} disabled>原上下文暂不可用 · {bundleId.slice(0, 8)}</option> : null}
        {bundles.map(bundle => <option key={bundle.id} value={bundle.id} disabled={!currentBundle(bundle, task)}>{formatTime(bundle.createdAt)} · {bundle.digest.slice(0, 8)}{!currentBundle(bundle, task) ? ' · 已过期' : ''}</option>)}
      </select></label>
      <label className="form-field"><span>实现依据 <span className="optional">变更说明、执行记录或审查来源</span></span>
        <textarea value={implementationRef} maxLength={500} disabled={locked} onChange={event => setDraft(current => ({ ...current, implementationRef: event.target.value, implementationEdited: true }))} placeholder="说明这一版改了什么，以及由谁或哪次执行完成。" />
      </label>
      {draftWarning ? <p className="run-warning" role="status">{draftWarning}</p> : <p className="form-hint">实现依据与版本选择已保存在本次浏览器会话，切换页面后可继续。</p>}
      <button className="button" type="button" disabled={locked || !canCapture} onClick={() => void capture()}><Camera size={16} />{busy === 'capture' ? '正在记录…' : '记录当前成果'}</button>
      {!loading && bundleNeedsUpdate ? <p className="run-warning">请先选择当前范围的有效上下文。{onOpenContexts ? <button type="button" className="text-button" onClick={onOpenContexts}>前往上下文</button> : '可在“上下文”页更新资料。'}</p> : null}
      {task.status === 'archived' ? <p className="run-warning">任务已归档，成果和反馈只读；仍可停止已有操作或预览。</p> : null}
    </section>

    <section className="engineering-section" aria-labelledby="tools-heading">
      <h3 id="tools-heading">检查与预览</h3>
      <details className="engineering-details engineering-individual-actions">
        <summary>单项操作与重新运行 · {target?.actions.length || 0} 项</summary>
        <div className="engineering-actions">
        {target?.actions.map(action => <button key={action.id} className="button" type="button"
          disabled={actionDisabled(action.id)}
          onClick={() => void startAction(action.id)} title={action.description}>
          {action.id === 'preview.stop' ? <Square size={15} /> : <Play size={15} />}{busy === `start:${action.id}` ? '正在登记…' : action.label}
        </button>)}
        </div>
      </details>
      {targetBusy ? <p className="run-warning">这个目标有操作正在执行，完成或停止后再继续。</p> : null}
      {currentRevision && !previewBuild ? <p className="form-hint">先构建当前成果，再启动它的独立预览。</p> : null}
      <p className="engineering-boundary">预览使用本地测试数据，检查真实前端行为；不代表后端联调或业务验收通过。</p>
      <div className="engineering-operations">
        {highlightedOperations.length ? <><h4>{handoffNeedsCapture ? '所选历史成果的最新记录与进行中的操作' : '所选成果的最新记录与进行中的操作'}</h4>{highlightedOperations.map(operation => <OperationRecord key={operation.id} operation={operation} targets={targets} revisions={data.revisions} busy={actionBusy} onCancel={cancel}
          onRepair={onOpenImplementation ? handoffFailure : undefined} repairDisabled={repairDisabled(operation)} />)}</>
          : <EmptyState title="当前成果尚未运行工程操作">保存成果版本后，从上方下一步运行检查、构建或预览。</EmptyState>}
        {historyOperations.length ? <details className="engineering-details engineering-operation-history">
          <summary>其他操作记录 · {historyOperations.length} 条{historyFailures ? ` · ${historyFailures} 条失败或中断` : ''}</summary>
          {historyOperations.map(operation => <OperationRecord key={operation.id} operation={operation} targets={targets} revisions={data.revisions} busy={actionBusy} onCancel={cancel}
            onRepair={onOpenImplementation ? handoffFailure : undefined} repairDisabled={repairDisabled(operation)} />)}
        </details> : null}
      </div>
    </section>

    <QuiverReadbackPanel key={task.id} task={task} onTaskUpdated={onTaskUpdated} />

    <section className="engineering-section" aria-labelledby="feedback-heading">
      <h3 id="feedback-heading">反馈与返修</h3>
      <p className="form-description">定位到具体版本、页面和场景。返修后需要新版本的成功检查，才能记录为已处理。</p>
      <FeedbackComposer task={task} revisions={data.revisions.filter(revision => !revision.stale && revision.scopeVersion === task.scopeVersion)} onSaved={handleFeedbackSaved} />
      {data.feedback.length ? data.feedback.map(feedback => <FeedbackRecord key={feedback.id} feedback={feedback} task={task} data={data} onSaved={handleFeedbackSaved} />)
        : <p className="form-hint">还没有反馈。独立检查发现的问题会保留对应的旧成果版本。</p>}
    </section>

    <details className="engineering-details engineering-history"><summary>成果历史 · {data.revisions.length} 个版本</summary>
      {data.revisions.map(revision => <RevisionRecord key={revision.id} revision={revision} />)}
    </details>
  </section>;
}

function originLabel(origin: string) {
  return ({ 'registered-existing-checkout': '登记的已有代码现场', existing_worktree: '复用已有工作树', codex_worktree: '独立工作树', codetree: 'codetree 登记环境' } as Record<string, string>)[origin] || '服务端登记现场';
}

function codetreeState(dirty: boolean | null, error?: string | null) {
  return error ? `状态未知：${error}` : dirty === true ? '有未提交修改' : dirty === false ? '工作区干净' : '状态未知';
}

function RevisionRecord({ revision }: { revision: EngineeringRevision }) {
  return <article className="record"><div className="record-heading"><h4><code>{revision.digest.slice(0, 12)}</code></h4>{revision.stale ? <span className="result result-unverified">已过期</span> : null}</div>
    <p className="preserve-lines">{revision.implementationRef}</p>
    <div className="record-labels"><span>{formatTime(revision.createdAt)}</span><span>范围修订 {revision.scopeVersion}</span><span>{revision.files.length} 个文件</span></div>
    <details className="engineering-details"><summary>文件与版本依据</summary><p>HEAD <code>{revision.head || '尚无提交'}</code></p><p>基线 <code>{revision.baseHead || '未核实'}</code></p><p>指纹 <code>{revision.digest}</code></p>
      <ul className="engineering-file-list">{revision.changedFiles.map((file, index) => <li key={`${file.path}-${index}`}><code>{file.status}</code><span>{file.path}</span></li>)}</ul>
    </details>
  </article>;
}

function OperationRecord({ operation, targets, revisions, busy, onCancel, onRepair, repairDisabled }: {
  operation: EngineeringOperation; targets: ExecutionTarget[]; revisions: EngineeringRevision[]; busy: boolean; onCancel: (operation: EngineeringOperation) => Promise<void>;
  onRepair?: (operation: EngineeringOperation) => void; repairDisabled?: boolean;
}) {
  const revision = revisions.find(item => item.id === operation.revisionId);
  const target = targets.find(item => item.id === operation.targetId);
  const label = target?.actions.find(action => action.id === operation.actionId)?.label || actionLabels[operation.actionId] || operation.actionId;
  const preview = localPreviewUrl(operation.result?.previewUrl);
  return <article className="run-record">
    <div className="record-heading"><h4>{label}<span className="run-id">{operation.id.slice(0, 8)}</span></h4><span className={`result ${operation.status === 'failed' ? 'result-fail' : isActive(operation) ? 'result-unverified' : ''}`}>{operationLabels[operation.status]}</span></div>
    <div className="record-labels"><span>{formatTime(operation.createdAt)}</span><span>{target?.name || operation.targetId}</span><span>成果 {revision?.digest.slice(0, 12) || operation.revisionId?.slice(0, 8) || '未关联'}</span>{operation.stale ? <span className="stale-label">已过期 · 需基于当前版本重验</span> : null}</div>
    {isActive(operation) ? <div className="run-progress"><p>操作已持久登记，当前页面定期读取实际状态。</p><button className="button" type="button" disabled={busy} onClick={() => void onCancel(operation)}><Square size={15} />停止本次操作</button></div> : null}
    {operation.error ? <p className="run-error">{operation.error}</p> : null}
    {operation.result?.report ? <p className="preserve-lines engineering-report">{operation.result.report}</p> : null}
    {operation.status === 'failed' && onRepair ? <div className="engineering-actions">
      <button type="button" className="button primary" disabled={busy || repairDisabled} onClick={() => onRepair(operation)}>{operation.actionId === 'verify' ? '带着回归结果返修' : '带着失败依据返修'}<ArrowRight size={15} /></button>
      <span className="form-hint">{repairDisabled ? '需要先核对当前任务范围与成果版本。' : '携带实际失败记录和日志，进入代码实现后再决定是否启动 Agent。'}</span>
    </div> : null}
    {operation.actionId === 'preview' ? <div className="preview-access">
      {operation.result?.previewAvailable === true && !operation.stale && preview
        ? <a className="button" href={preview} target="_blank" rel="noopener noreferrer"><ExternalLink size={15} />打开此版本预览</a>
        : <span className="result result-unverified">预览当前不可用</span>}
      <span>本地测试数据 · 独立窗口</span>
    </div> : null}
    <details className="engineering-details"><summary>操作记录与输出</summary>
      <dl className="engineering-facts"><div><dt>开始时间</dt><dd>{operation.startedAt ? formatTime(operation.startedAt) : '尚未开始'}</dd></div><div><dt>结束时间</dt><dd>{operation.finishedAt ? formatTime(operation.finishedAt) : '尚未结束'}</dd></div><div><dt>退出码</dt><dd>{operation.exitCode ?? '不适用 / 未返回'}</dd></div>{operation.result?.artifactDigest ? <div><dt>产物指纹</dt><dd><code>{operation.result.artifactDigest}</code></dd></div> : null}</dl>
      {operation.log ? <pre className="engineering-log">{operation.log}</pre> : <p className="form-hint">没有可展示的命令输出。</p>}
    </details>
  </article>;
}

function FeedbackComposer({ task, revisions, onSaved }: { task: Task; revisions: EngineeringRevision[]; onSaved: (task: Task) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [revisionId, setRevisionId] = useState('');
  const [location, setLocation] = useState('');
  const [scenario, setScenario] = useState('');
  const [expected, setExpected] = useState('');
  const [actual, setActual] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const selected = revisions.some(item => item.id === revisionId) ? revisionId : revisions[0]?.id || '';
  const button = useRef<HTMLButtonElement>(null);
  const ready = selected && [location, scenario, expected, actual].every(value => value.trim()) && task.status !== 'archived';
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || saving) return;
    setSaving(true); setError('');
    try {
      const result = await api.createFeedback(task.id, { version: task.version, revisionId: selected, location, scenario, expected, actual });
      await onSaved(result.task);
      setOpen(false); setLocation(''); setScenario(''); setExpected(''); setActual('');
      button.current?.focus();
    } catch (cause) { setError(cause instanceof Error ? cause.message : '反馈未保存，请刷新后核对。'); }
    finally { setSaving(false); }
  }
  return <div className="feedback-composer">
    <button ref={button} className="button" type="button" disabled={!revisions.length || task.status === 'archived'} aria-expanded={open} aria-controls="feedback-form" onClick={() => setOpen(value => !value)}><Plus size={16} />{open ? '收起反馈表单' : '记录定位反馈'}</button>
    {open ? <form id="feedback-form" className="engineering-form" onSubmit={event => void submit(event)}>
      <label className="form-field"><span>发现问题的成果</span><select value={selected} disabled={saving} onChange={event => setRevisionId(event.target.value)}>
        {!revisions.length ? <option value="">需要当前任务范围的成果版本</option> : null}
        {revisions.map(revision => <option key={revision.id} value={revision.id}>{formatTime(revision.createdAt)} · {revision.digest.slice(0, 8)}</option>)}
      </select></label>
      <label className="form-field"><span>页面或代码位置</span><input value={location} maxLength={2000} required disabled={saving} onChange={event => setLocation(event.target.value)} placeholder="页面、操作入口或代码位置" /></label>
      <label className="form-field"><span>复现场景</span><textarea value={scenario} maxLength={5000} required disabled={saving} onChange={event => setScenario(event.target.value)} /></label>
      <div className="form-columns"><label className="form-field"><span>预期结果</span><textarea value={expected} maxLength={5000} required disabled={saving} onChange={event => setExpected(event.target.value)} /></label><label className="form-field"><span>实际结果</span><textarea value={actual} maxLength={5000} required disabled={saving} onChange={event => setActual(event.target.value)} /></label></div>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      <button className="button primary" type="submit" disabled={saving || !ready}>{saving ? '正在保存…' : '保存反馈'}</button>
    </form> : null}
  </div>;
}

function FeedbackRecord({ feedback, task, data, onSaved }: { feedback: EngineeringFeedback; task: Task; data: EngineeringData; onSaved: (task: Task) => Promise<void> }) {
  const [verificationId, setVerificationId] = useState('');
  const [actor, setActor] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const original = data.revisions.find(revision => revision.id === feedback.revisionId);
  const candidates = data.operations.filter(operation => operation.actionId === 'verify' && operation.status === 'succeeded' && !operation.stale
    && operation.revisionId !== feedback.revisionId
    && data.revisions.some(revision => revision.id === operation.revisionId && !revision.stale
      && revision.scopeVersion === task.scopeVersion && revision.targetId === original?.targetId
      && revision.createdAt > (original?.createdAt || feedback.createdAt)
      && revision.digest !== original?.digest));
  const selected = candidates.find(operation => operation.id === verificationId) || candidates[0];
  const locked = saving || task.status === 'archived';
  const canResolve = !locked && Boolean(selected?.revisionId) && (!feedback.stale || Boolean(actor.trim() && reason.trim()));
  async function resolve() {
    if (!selected?.revisionId || !canResolve) return;
    setSaving(true); setError('');
    try {
      const result = await api.resolveFeedback(task.id, feedback.id, { version: task.version, resolutionRevisionId: selected.revisionId, verificationId: selected.id,
        ...(feedback.stale ? { scopeReview: { actor, reason } } : {}) });
      await onSaved(result.task);
    } catch (cause) { setError(cause instanceof Error ? cause.message : '反馈状态未确认，请刷新后核对。'); }
    finally { setSaving(false); }
  }
  return <article className="record feedback-record">
    <div className="record-heading"><h4>{feedback.location}</h4><span className={`result ${feedback.status === 'resolved' ? '' : 'result-unverified'}`}>{feedback.status === 'resolved' ? '已记录修复' : '待返修'}</span></div>
    <div className="record-labels"><span>发现于 {original?.digest.slice(0, 12) || feedback.revisionId.slice(0, 8)}</span><span>{formatTime(feedback.createdAt)}</span>{feedback.stale ? <span className="stale-label">任务范围已变化</span> : null}</div>
    <p className="preserve-lines">{feedback.scenario}</p>
    <dl className="feedback-comparison"><div><dt>预期</dt><dd className="preserve-lines">{feedback.expected}</dd></div><div><dt>实际</dt><dd className="preserve-lines">{feedback.actual}</dd></div></dl>
    {feedback.status === 'resolved' ? <><p className="form-hint">修复成果 {data.revisions.find(revision => revision.id === feedback.resolutionRevisionId)?.digest.slice(0, 12) || feedback.resolutionRevisionId?.slice(0, 8)} · 检查 {feedback.verificationId?.slice(0, 8)}</p>
        {feedback.scopeReview ? <p className="form-hint preserve-lines">范围 {feedback.scopeReview.scopeVersion} 复查 · {feedback.scopeReview.actor}（本机声明）：{feedback.scopeReview.reason}</p> : null}</>
      : <div className="feedback-resolution">
        {feedback.stale && task.status !== 'archived' ? <>
          <p className="form-hint">在当前范围复查原定位场景。保存时保留原反馈、复查声明和新成果回归。</p>
          <label className="form-field"><span>范围复查人（本机声明）</span><input maxLength={200} value={actor} disabled={locked} onChange={event => setActor(event.target.value)} /></label>
          <label className="form-field"><span>原问题仍适用的理由与新成果复查依据</span><textarea rows={3} maxLength={2000} value={reason} disabled={locked} onChange={event => setReason(event.target.value)} /></label>
        </> : null}
        <label className="form-field"><span>返修后的成功检查</span><select value={selected?.id || ''} disabled={locked || !candidates.length} onChange={event => setVerificationId(event.target.value)}>
          {!candidates.length ? <option value="">需要新成果版本通过回归检查</option> : null}
          {candidates.map(operation => <option key={operation.id} value={operation.id}>{formatTime(operation.createdAt)} · {data.revisions.find(revision => revision.id === operation.revisionId)?.digest.slice(0, 8)}</option>)}
        </select></label>
        <button className="button" type="button" disabled={!canResolve} onClick={() => void resolve()}><Check size={15} />{saving ? '正在保存…' : feedback.stale ? '记录复查与修复结果' : '记录修复结果'}</button>
        {error ? <p className="form-error" role="alert">{error}</p> : null}
      </div>}
  </article>;
}
