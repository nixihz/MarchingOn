import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, ClipboardList, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../api';
import { projectKey } from '../project-scope';
import type {
  ShipyardRunInspection, ShipyardRuns, ShipyardTargets, CreateReleaseLinkInput,
  EngineeringData, ConduitStep, ReleaseCapabilities, ReleaseData, ReleaseObservation, Task,
} from '../types';
import { EmptyState, Source, formatTime } from './shared';

import './ReleasePanel.css';

const stepNames = ['固定清单', '实际预检', '本机演练确认', '执行回读'] as const;
const emptyReleases: ReleaseData = { manifests: [], links: [], preflights: [], observations: [] };
const emptyEngineering: EngineeringData = { revisions: [], operations: [], feedback: [] };
const pendingKey = (taskId: string) => projectKey(`marchingon.pending-release-link.v1.${taskId}`);
const confirmKey = (taskId: string) => projectKey(`marchingon.pending-release-confirm.v1.${taskId}`);
const stateLabels: Record<string, string> = {
  pass: '通过', fail: '未通过', unknown: '未知', pending: '待核对', 'not-applicable': '不适用',
  idle: '待执行', queued: '等待中', running: '执行中', accepted: '已接收',
  succeeded: '成功', failed: '失败', blocked: '受阻', waiting: '等待中',
  ready: '可执行', confirmed: '已确认', cancelled: '已取消', skipped: '已跳过',
  creating: '关联中', linked: '已关联',
};
const stepLabels: Record<string, string> = { preflight: '产物预检', activate: '本机激活', verify: '激活后验证' };
const stateLabel = (value: string | null | undefined) => value ? stateLabels[value] || value : '未知';
const orchestrationLabel = (value: string | undefined) => value === 'running' ? '编排已启用'
  : value === 'paused' ? '编排已暂停' : value === 'stopped' ? '编排已停止' : `编排状态：${value || '未知'}`;
const isUncertain = (cause: unknown) => cause instanceof ApiError
  && (cause.status === 0 || cause.status >= 500 || cause.code === 'INVALID_RESPONSE');
const errorMessage = (cause: unknown) => cause instanceof Error ? cause.message : '操作未完成，请刷新记录后核对。';

function readPending(taskId: string): CreateReleaseLinkInput | null {
  try {
    const input = JSON.parse(sessionStorage.getItem(pendingKey(taskId)) || 'null');
    return input && Number.isSafeInteger(input.version) && typeof input.manifestId === 'string'
      && typeof input.requestId === 'string' ? input : null;
  } catch { return null; }
}

function clearPending(taskId: string, requestId: string) {
  try {
    if (readPending(taskId)?.requestId === requestId) sessionStorage.removeItem(pendingKey(taskId));
  } catch {
    // 已取得服务回执时，缓存清理失败不能否认真实关联。
  }
}

function pendingConfirmation(taskId: string): string {
  try { return sessionStorage.getItem(confirmKey(taskId)) || ''; } catch { return ''; }
}

function clearPendingConfirmation(taskId: string) {
  try { sessionStorage.removeItem(confirmKey(taskId)); } catch {
    // 已读取到原生确认记录，缓存失败不应把实际状态退回未知。
  }
}

function localInstanceUrl(value: string | null | undefined) {
  try {
    const url = new URL(value || '');
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function stepsOf(observation: ReleaseObservation | undefined): ConduitStep[] {
  return observation?.detail?.steps || observation?.detail?.revision?.steps || [];
}

function CheckState({ state }: { state: string | null | undefined }) {
  const tone = state === 'pass' || state === 'succeeded' ? 'pass'
    : state === 'fail' || state === 'failed' ? 'fail' : 'unverified';
  return <span className={`result result-${tone}`}>{stateLabel(state)}</span>;
}

export function ReleasePanel({ task, onTaskUpdated }: { task: Task; onTaskUpdated: (task: Task) => void }) {
  const [capabilities, setCapabilities] = useState<ReleaseCapabilities | null>(null);
  const [data, setData] = useState<ReleaseData>(emptyReleases);
  const [engineering, setEngineering] = useState<EngineeringData>(emptyEngineering);
  const [revisionId, setRevisionId] = useState('');
  const [buildId, setBuildId] = useState('');
  const [manifestId, setManifestId] = useState('');
  const [title, setTitle] = useState(task.title);
  const [summary, setSummary] = useState('');
  const [rollback, setRollback] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  const [confirmed, setConfirmed] = useState(false);
  const [uncertainConfirm, setUncertainConfirm] = useState(() => pendingConfirmation(task.id));
  const [uncertainLink, setUncertainLink] = useState<CreateReleaseLinkInput | null>(() => readPending(task.id));
  const mounted = useRef(true);
  const updateTask = useRef(onTaskUpdated);
  updateTask.current = onTaskUpdated;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    Promise.all([
      api.getReleaseCapabilities(controller.signal), api.getReleases(task.id, controller.signal),
      api.getEngineering(task.id, controller.signal), api.getTask(task.id),
    ]).then(([nextCapabilities, nextData, nextEngineering, nextTask]) => {
      if (controller.signal.aborted) return;
      setCapabilities(nextCapabilities); setData(nextData); setEngineering(nextEngineering);
      updateTask.current(nextTask);
      setError('');
      const pendingLinkId = pendingConfirmation(task.id);
      if (pendingLinkId && nextData.observations.some(item => item.linkId === pendingLinkId
        && stepsOf(item).some(step => step.key === 'activate' && (step.confirmations?.length || step.attempts?.length)))) {
        clearPendingConfirmation(task.id); setUncertainConfirm('');
      }
      setUncertainLink(input => {
        if (input && nextData.links.some(link => link.requestId === input.requestId && link.status === 'linked')) {
          clearPending(task.id, input.requestId);
          return null;
        }
        return input;
      });
    }).catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [task.id, task.scopeVersion, reload]);

  const revisions = engineering.revisions.filter(item => !item.stale && item.scopeVersion === task.scopeVersion);
  const selectedRevision = revisions.find(item => item.id === revisionId) || revisions[0];
  const builds = engineering.operations.filter(operation => operation.revisionId === selectedRevision?.id
    && operation.actionId === 'build' && operation.status === 'succeeded' && !operation.stale
    && Boolean(operation.result?.artifactDigest));
  const selectedBuild = builds.find(item => item.id === buildId) || builds[0];
  const manifest = data.manifests.find(item => item.id === manifestId)
    || data.manifests.find(item => item.id === uncertainLink?.manifestId)
    || data.manifests.find(item => data.links.some(link => link.manifestId === item.id && link.id === uncertainConfirm))
    || data.manifests.find(item => item.revisionId === selectedRevision?.id && item.buildOperationId === selectedBuild?.id && !item.stale)
    || (!selectedRevision ? data.manifests[0] : undefined);
  const preflight = data.preflights.filter(item => item.manifestId === manifest?.id)
    .sort((a, b) => b.observedAt.localeCompare(a.observedAt))[0];
  const link = data.links.filter(item => item.manifestId === manifest?.id)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const observation = data.observations.filter(item => item.linkId === link?.id)
    .sort((a, b) => b.observedAt.localeCompare(a.observedAt))[0];
  const steps = stepsOf(observation);
  const activation = steps.find(step => step.key === 'activate');
  const currentManifest = Boolean(manifest && !manifest.stale && manifest.scopeVersion === task.scopeVersion);
  const preflightPassed = Boolean(preflight?.eligible && preflight.manifestDigest === manifest?.digest
    && preflight.checks.some(check => check.key === 'source.snapshot' && check.state === 'pass'));
  const linked = link?.status === 'linked' && Boolean(link.deliveryId);
  const currentConduitRevision = Boolean(observation?.detail?.revision?.no
    && observation.detail.revision.no === link?.revisionNo
    && observation.detail.revision.flow_sha256 === link?.flowSha);
  const canConfirm = Boolean(currentManifest && linked && currentConduitRevision
    && !observation?.error && activation?.can_confirm
    && steps.some(step => step.key === 'preflight' && step.effective_state === 'succeeded')
    && uncertainConfirm !== link?.id);
  const locked = loading || Boolean(busy) || task.status === 'archived';
  const preflightStep = steps.find(step => step.key === 'preflight');
  const verifyStep = steps.find(step => step.key === 'verify');
  const activationStarted = Boolean(activation?.attempts?.length || activation?.confirmations?.length);
  const shouldPoll = Boolean(linked && (!observation || !preflightStep?.effective_state
    || steps.some(step => ['queued', 'running', 'accepted', 'unknown'].includes(step.effective_state || ''))
    || activationStarted && activation?.effective_state !== 'failed'
      && !['succeeded', 'failed', 'cancelled'].includes(verifyStep?.effective_state || '')));
  const linkId = link?.id;
  const stepHeadings = useRef<(HTMLHeadingElement | null)[]>([]);

  function nextStep(): [number | null, string] {
    if (loading) return [null, '正在读取当前任务的交付依据。'];
    if (uncertainLink) return [null, '核对同一次关联请求，不要重新创建交付。'];
    if (uncertainConfirm) return [null, '选择原清单并回读 Conduit，核对已有确认请求。'];
    if (error) return [null, '先核对下方错误与原记录，再决定如何继续。'];
    if (task.status === 'archived') return [null, '任务已归档，仅可查看历史记录。'];
    if (!currentManifest) {
      if (!selectedRevision) return [0, '先在研发页记录当前范围的成果快照。'];
      if (!selectedBuild) return [0, '所选成果还没有可引用的成功构建，请先构建该版本。'];
      return [0, '核对成果与成功构建，填写变更说明和回退方案后固定清单。'];
    }
    if (link) {
      if (!linked) return [2, '核对原 Conduit 关联的状态和请求标识，不要重复创建交付。'];
      if (canConfirm) return [2, '核对所选清单和 Conduit 修订，再显式确认本机演练。'];
      return [3, '查看所选清单的 Conduit 回读，核对执行状态和当前可访问性。'];
    }
    if (!preflightPassed) return [1, preflight ? '核对预检阻断项和清单指纹，处理后重新预检。' : '为所选清单运行本机演练预检。'];
    return [2, capabilities?.configured ? '核对预检依据，再创建本机演练交付。' : '当前未配置 Conduit，暂不能创建本机演练交付。'];
  }
  const [suggestedStep, guidance] = nextStep();

  useEffect(() => { setConfirmed(false); setUncertainConfirm(pendingConfirmation(task.id)); }, [task.id, linkId]);

  function storeObservation(incoming: ReleaseObservation) {
    setData(current => ({
      ...current,
      observations: [incoming, ...current.observations.filter(item => item.id !== incoming.id)],
    }));
    const activationStep = stepsOf(incoming).find(step => step.key === 'activate');
    if (pendingConfirmation(task.id) === incoming.linkId
      && (activationStep?.confirmations?.length || activationStep?.attempts?.length)) {
      clearPendingConfirmation(task.id); setUncertainConfirm('');
    }
  }

  useEffect(() => {
    if (!shouldPoll || !linkId || busy) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const incoming = await api.readbackRelease(task.id, linkId, controller.signal);
        if (!controller.signal.aborted) {
          storeObservation(incoming);
          if (incoming.error) setError(`Conduit 回读未完成：${incoming.error}`);
        }
      } catch (cause) {
        if (!controller.signal.aborted) setError(`回读暂不可用：${errorMessage(cause)} 请核对执行记录。`);
      } finally { if (!controller.signal.aborted) timer = window.setTimeout(poll, 2500); }
    };
    timer = window.setTimeout(poll, observation ? 2500 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [task.id, linkId, shouldPoll, busy, Boolean(observation)]);

  async function refreshData() {
    const [nextData, nextTask] = await Promise.all([api.getReleases(task.id), api.getTask(task.id)]);
    if (!mounted.current) return;
    setData(nextData); updateTask.current(nextTask);
  }

  async function createManifest(event: FormEvent) {
    event.preventDefault();
    if (locked || !selectedRevision || !selectedBuild || uncertainLink) return;
    setBusy('manifest'); setError(''); setNotice('');
    try {
      const result = await api.createReleaseManifest(task.id, {
        version: task.version, revisionId: selectedRevision.id, buildOperationId: selectedBuild.id,
        title: title.trim(), changeSummary: summary.trim(), rollbackPlan: rollback.trim(),
      });
      if (!mounted.current) return;
      updateTask.current(result.task); setManifestId(result.manifest.id);
      setData(current => ({ ...current, manifests: [result.manifest, ...current.manifests] }));
      setNotice('已固定发布清单及代码、产物指纹。下一步核对实际预检。');
    } catch (cause) { if (mounted.current) setError(errorMessage(cause)); }
    finally { if (mounted.current) setBusy(''); }
  }

  async function runPreflight() {
    if (locked || !manifest || !currentManifest) return;
    setBusy('preflight'); setError(''); setNotice('');
    try {
      const result = await api.preflightRelease(task.id, { version: task.version, manifestId: manifest.id });
      if (!mounted.current) return;
      updateTask.current(result.task);
      setData(current => ({ ...current, preflights: [result.preflight, ...current.preflights] }));
      setNotice(result.preflight.eligible ? '已取得本机演练预检结果，请核对每项依据。' : '预检发现阻断项，请核对下方检查结果。');
    } catch (cause) { if (mounted.current) setError(errorMessage(cause)); }
    finally { if (mounted.current) setBusy(''); }
  }

  async function createLink(input?: CreateReleaseLinkInput) {
    if (locked || !manifest || !currentManifest || !preflightPassed) return;
    const next = input || { version: task.version, manifestId: manifest.id, requestId: crypto.randomUUID() };
    setBusy('link'); setError(''); setNotice('');
    try {
      // 先保存请求标识，丢失回执时才能核对同一次外部关联。
      sessionStorage.setItem(pendingKey(task.id), JSON.stringify(next));
      setUncertainLink(next);
      const result = await api.createReleaseLink(task.id, next);
      if (!mounted.current) return;
      updateTask.current(result.task);
      setData(current => ({ ...current, links: [result.link, ...current.links.filter(item => item.id !== result.link.id)] }));
      if (result.link.status === 'linked' && !result.link.error && result.link.revisionNo && result.link.flowSha) {
        clearPending(task.id, next.requestId); setUncertainLink(null);
        setNotice('已关联真实 Conduit 演练交付，执行情况以回读为准。');
      } else setError(result.link.error || '外部关联状态尚未确认。请核对同一次请求。');
    } catch (cause) {
      if (!mounted.current) return;
      if (!isUncertain(cause)) { clearPending(task.id, next.requestId); setUncertainLink(null); }
      setError(errorMessage(cause));
      await refreshData().catch(() => {});
    } finally { if (mounted.current) setBusy(''); }
  }

  async function readback() {
    if (!link || busy) return;
    setBusy('readback'); setError(''); setNotice('');
    try {
      const incoming = await api.readbackRelease(task.id, link.id);
      if (!mounted.current) return;
      storeObservation(incoming);
      if (incoming.error) setError(`Conduit 回读未完成：${incoming.error}`);
      else setNotice('已读取 Conduit 当前修订、执行与文档；状态以本次观测时间为准。');
      await refreshData();
    } catch (cause) { if (mounted.current) setError(errorMessage(cause)); }
    finally { if (mounted.current) setBusy(''); }
  }

  async function confirm() {
    if (locked || !canConfirm || !confirmed || !manifest || !link || !observation?.detail?.revision) return;
    setBusy('confirm'); setError(''); setNotice('');
    try {
      // 浏览器离开页签后仍须先回读原生记录，不能重发未知的确认。
      sessionStorage.setItem(confirmKey(task.id), link.id);
      setUncertainConfirm(link.id);
      const result = await api.confirmRelease(task.id, link.id, {
        version: task.version, expectedRevision: observation.detail.revision.no, manifestDigest: manifest.digest,
      });
      if (!mounted.current) return;
      updateTask.current(result.task); storeObservation(result.observation); setConfirmed(false);
      clearPendingConfirmation(task.id); setUncertainConfirm('');
      if (result.observation.error) setError(`确认后的回读未完成：${result.observation.error}`);
      else setNotice('已取得 Conduit 的演练确认回执；实际激活结果请查看执行步骤。');
    } catch (cause) {
      if (!mounted.current) return;
      if (!isUncertain(cause)) { clearPendingConfirmation(task.id); setUncertainConfirm(''); }
      setError(errorMessage(cause));
    } finally { if (mounted.current) setBusy(''); }
  }

  return <section className="release-panel" aria-label="发布交付">
    <div className="panel-heading"><div><h2>发布交付 · Conduit</h2><p>将固定成果交给 Conduit，保留预检、确认和实际执行的依据。</p></div>
      <button type="button" className="button" disabled={Boolean(busy) || loading} onClick={() => setReload(value => value + 1)}><RefreshCw size={16} />刷新记录</button></div>
    <div className="release-guide"><p><strong>下一步：</strong>{guidance}</p>
      <ol aria-label="发布步骤">{stepNames.map((name, index) => <li key={name}>
        <button type="button" className="button" aria-current={suggestedStep === index ? 'step' : undefined}
          onClick={() => stepHeadings.current[index]?.focus()}>{name}</button>
      </li>)}</ol>
    </div>
    <div className="release-boundary">
      <div className="record-heading"><strong>本机演练 · local-demo</strong><span className="result result-unverified">业务上线未开放</span></div>
      <p>复用 Conduit 的交付、修订、确认与执行能力。本次激活真实构建的本机产物，使用本地测试数据。</p>
      <p>确认身份：<strong>{capabilities?.identity?.label || '尚未读取'}</strong> · 本地替身（local surrogate），不代表真实业务负责人。</p>
      <p className="engineering-boundary">Conduit 连接：{capabilities ? capabilities.conduit.connected ? '已读到服务' : '未连通' : '尚未读取'}{capabilities?.conduit.error || capabilities?.error ? ` · ${capabilities.conduit.error || capabilities.error}` : ''}</p>
      {capabilities?.limitations?.length ? <ul>{capabilities.limitations.map(item => <li key={item}>{item}</li>)}</ul> : null}
    </div>
    {loading ? <p className="form-description" role="status">正在读取发布能力与任务记录…</p> : null}
    {error ? <p className="form-error release-message" role="alert">{error}</p> : null}
    {notice ? <p className="release-notice" role="status">{notice}</p> : null}
    {task.status === 'archived' ? <p className="engineering-boundary">任务已归档，保留记录供查看；不能创建清单、预检或确认。</p> : null}
    {uncertainLink ? <div className="uncertain-request" role="status"><strong>外部关联需要核对</strong>
      <p>继续使用已保存的请求标识，不创建另一份交付。<code>{uncertainLink.requestId}</code></p>
      <button type="button" className="button" disabled={locked || !preflightPassed || uncertainLink.manifestId !== manifest?.id}
        onClick={() => createLink(uncertainLink)}>核对同一次关联请求</button></div> : null}

    <section className="engineering-section"><h3 tabIndex={-1} ref={node => { stepHeadings.current[0] = node; }}>1. 固定发布清单</h3>
      {!loading && (!selectedRevision || !selectedBuild) ? <EmptyState title="还缺可引用的构建成果">先在“研发”页记录当前范围的成果快照，并成功构建该版本。清单将引用实际代码与产物指纹。</EmptyState> : null}
      <form onSubmit={createManifest} className="release-form">
        <div className="form-columns">
          {revisions.length === 1 && selectedRevision ? <div className="form-field release-fixed-source"><strong>成果快照 · 唯一匹配</strong><span>{formatTime(selectedRevision.createdAt)}</span><code>{selectedRevision.digest}</code></div> : <label className="form-field"><span>成果快照</span><select value={selectedRevision?.id || ''} disabled={locked || !revisions.length}
            onChange={event => { setRevisionId(event.target.value); setBuildId(''); }}>
            {!revisions.length ? <option value="">暂无当前成果快照</option> : null}
            {revisions.map(item => <option key={item.id} value={item.id}>{formatTime(item.createdAt)} · {item.digest.slice(0, 12)}</option>)}</select></label>}
          {builds.length === 1 && selectedBuild ? <div className="form-field release-fixed-source"><strong>成功构建 · 唯一匹配</strong><span>{formatTime(selectedBuild.createdAt)}</span><code>{selectedBuild.result?.artifactDigest}</code></div> : <label className="form-field"><span>成功构建</span><select value={selectedBuild?.id || ''} disabled={locked || !builds.length}
            onChange={event => setBuildId(event.target.value)}>
            {!builds.length ? <option value="">该快照暂无成功构建</option> : null}
            {builds.map(item => <option key={item.id} value={item.id}>{formatTime(item.createdAt)} · {item.result?.artifactDigest?.slice(0, 12)}</option>)}</select></label>}
        </div>
        <label className="form-field"><span>清单标题 <span className="required-mark">*</span></span><input required maxLength={200} value={title} onChange={event => setTitle(event.target.value)} disabled={locked} /></label>
        <label className="form-field"><span>变更说明 <span className="required-mark">*</span></span><textarea required rows={3} maxLength={10000} value={summary} onChange={event => setSummary(event.target.value)} disabled={locked} placeholder="说明该成果解决的问题、改动范围和本次演练要验证的行为。" /></label>
        <label className="form-field"><span>回退方案 <span className="required-mark">*</span></span><textarea required rows={3} maxLength={10000} value={rollback} onChange={event => setRollback(event.target.value)} disabled={locked} placeholder="写清失败时如何停止本机演练、恢复哪个已知版本，以及核对方式。" /></label>
        <button type="submit" className="button" disabled={locked || !selectedBuild || !title.trim() || !summary.trim() || !rollback.trim() || Boolean(uncertainLink)}><ClipboardList size={16} />{busy === 'manifest' ? '正在固定…' : '固定发布清单'}</button>
      </form>
      {data.manifests.length ? <label className="form-field release-selector"><span>查看已固定的清单</span><select value={manifest?.id || ''} onChange={event => setManifestId(event.target.value)} disabled={Boolean(busy)}>
        <option value="">自动匹配所选成果与构建</option>
        {data.manifests.map(item => <option key={item.id} value={item.id}>{item.title} · {formatTime(item.createdAt)}{item.stale ? ' · 已过期' : ''}</option>)}</select></label> : null}
      {manifest ? <article className="record release-manifest">
        <div className="record-heading"><h4>{manifest.title}</h4>{currentManifest ? <span className="record-labels">范围修订 {manifest.scopeVersion}</span> : <span className="stale-label">已过期 · 请基于当前范围重新固定</span>}</div>
        <p className="preserve-lines">{manifest.changeSummary}</p>
        <details className="engineering-details"><summary>清单内容与完整指纹</summary>
          <dl className="engineering-facts"><div><dt>代码指纹</dt><dd><code>{manifest.sourceDigest}</code></dd></div><div><dt>产物指纹</dt><dd><code>{manifest.artifactDigest}</code></dd></div>
            <div><dt>清单指纹</dt><dd><code>{manifest.digest}</code></dd></div><div><dt>固定时间</dt><dd>{formatTime(manifest.createdAt)}</dd></div></dl>
          <h5>回退方案</h5><p className="preserve-lines">{manifest.rollbackPlan}</p>
          <h5>原始核对清单</h5><p className="engineering-boundary">这些条目保留待核对状态，实际机器检查在下一步单独记录。</p>
          <ul className="release-checks">{manifest.checklist.map(check => <li key={check.key}><div><strong>{check.label}</strong><CheckState state={check.state} /></div><p>{check.evidence || '尚无依据'}</p></li>)}</ul>
        </details>
      </article> : null}
    </section>

    <section className="engineering-section"><h3 tabIndex={-1} ref={node => { stepHeadings.current[1] = node; }}>2. 核对实际预检</h3>
      <p className="form-description">逐项读取当前代码、构建与运行条件。通过仅允许本机演练，真实云发布的缺口保留在下方。</p>
      <button type="button" className="button" disabled={locked || !currentManifest} onClick={runPreflight}><RefreshCw size={16} />{busy === 'preflight' ? '正在预检…' : '运行本机演练预检'}</button>
      {preflight ? <article className="record release-preflight"><div className="record-heading"><h4>本机演练预检结果</h4><CheckState state={preflight.eligible ? 'pass' : 'fail'} /></div>
        <small>观测于 {formatTime(preflight.observedAt)} · 对应清单 {preflight.manifestDigest.slice(0, 12)}</small>
        <ul className="release-checks">{preflight.checks.map(check => <li key={check.key}><div><strong>{check.label}</strong><CheckState state={check.state} /></div><p>{check.detail || check.evidence || check.message || '未返回检查依据'}</p></li>)}</ul>
        {preflight.limitations.length ? <ul className="release-limitations">{preflight.limitations.map(item => <li key={item}>{item}</li>)}</ul> : null}
        {!preflightPassed && preflight.eligible ? <p className="form-error">缺少成功的代码快照检查，暂不能关联演练。</p> : null}
      </article> : <p className="engineering-boundary">尚未取得这份清单的预检结果。</p>}
    </section>

    <section className="engineering-section"><h3 tabIndex={-1} ref={node => { stepHeadings.current[2] = node; }}>3. 关联 Conduit 与本机演练确认</h3>
      {!link ? <><p className="form-description">预检通过后，创建真实 Conduit 交付。Conduit 负责修订、确认和执行，工作台只保留关联与观测。</p>
        <button type="button" className="button primary" disabled={locked || !currentManifest || !preflightPassed || Boolean(uncertainLink) || !capabilities?.configured}
          onClick={() => createLink()}>{busy === 'link' ? '正在关联…' : '创建本机演练交付'}</button></> : <>
        <div className="record-heading"><strong>外部关联：{stateLabel(link.status)}</strong><button type="button" className="button" disabled={Boolean(busy)} onClick={readback}><RefreshCw size={16} />{busy === 'readback' ? '正在回读…' : '回读 Conduit'}</button></div>
        <dl className="engineering-facts"><div><dt>Conduit 交付</dt><dd><code>{link.deliveryId || '尚未确认'}</code></dd></div><div><dt>关联修订</dt><dd>{link.revisionNo ?? '尚未确认'} · <code>{link.flowSha || '流程指纹未知'}</code></dd></div><div><dt>请求标识</dt><dd><code>{link.requestId}</code></dd></div><div><dt>关联方式</dt><dd>本机演练 · 复用 Conduit 内核</dd></div></dl>
        {link.error ? <p className="form-error">{link.error}</p> : null}
        {observation && !currentConduitRevision ? <p className="form-error">当前 Conduit 修订或流程指纹与工作台关联不一致。请核对外部变化；确认入口已锁定。</p> : null}
        {uncertainConfirm === link.id ? <div className="uncertain-request" role="status">本机演练确认结果尚待核对。仅使用“回读 Conduit”查看原生确认和执行记录，不重复发送确认。</div> : null}
        {canConfirm ? <div className="release-confirm">
          <p><strong>以本地替身确认修订 {observation?.detail?.revision?.no}</strong></p><p>确认将通过 Conduit 激活这份清单引用的本机产物。当前身份为 {capabilities?.identity?.label || '未知'}。</p>
          <label className="release-checkbox"><input type="checkbox" checked={confirmed} disabled={locked} onChange={event => setConfirmed(event.target.checked)} /><span>我已核对清单、当前修订与预检，同意进行本机演练。</span></label>
          <button type="button" className="button primary" disabled={locked || !confirmed} onClick={confirm}><Check size={16} />{busy === 'confirm' ? '正在提交确认…' : '确认本机演练'}</button>
        </div> : linked ? <p className="engineering-boundary">确认入口依赖当前修订、原生可确认状态及成功的产物预检。已确认、受阻或状态未知时，请查看下面的执行依据。</p> : null}
      </>}
    </section>

    <section className="engineering-section"><h3 tabIndex={-1} ref={node => { stepHeadings.current[3] = node; }}>4. 执行回读与交付文档</h3>
      {observation ? <>
        <p className="engineering-boundary">最近观测：{formatTime(observation.observedAt)} · Conduit 修订 {observation.detail?.revision?.no ?? '未知'} · {orchestrationLabel(observation.detail?.orchestration_state)}</p>
        {observation.error ? <p className="form-error" role="alert">{observation.error}</p> : null}
        {observation.currentAvailability ? <div className="release-availability">
          <div className="record-heading"><strong>本机演练实例</strong><CheckState state={observation.currentAvailability.available ? 'pass' : observation.currentAvailability.state || 'unknown'} /></div>
          <p>{observation.currentAvailability.summary || '实例可访问性以本次观测为准。'}</p>
          {observation.currentAvailability.available && localInstanceUrl(observation.currentAvailability.url) ? <p><Source value={localInstanceUrl(observation.currentAvailability.url)!} /></p> : null}
          <p className="engineering-boundary">成果版本：<code>{observation.currentAvailability.revisionId || '未返回'}</code> · 产物指纹：<code>{observation.currentAvailability.artifactDigest || '未返回'}</code></p>
        </div> : null}
        <div className="release-steps">{steps.map(step => <article className="record" key={step.key}>
          <div className="record-heading"><h4>{stepLabels[step.key] || step.key}</h4><CheckState state={step.effective_state} /></div>
          <p className="record-labels"><code>{step.capability || '能力未知'}</code><span>{step.target || '目标未知'}</span><span>{step.level || '级别未知'}</span></p>
          {[...(step.action_blockers || []), ...(step.execution_blockers || [])].length ? <ul className="release-limitations">{[...new Set([...(step.action_blockers || []), ...(step.execution_blockers || [])])].map(blocker => <li key={blocker}>{blocker}</li>)}</ul> : null}
          {step.attempts?.map((attempt, index) => <div className="release-attempt" key={attempt.id || index}><p>执行尝试 {attempt.attempt_no ?? index + 1} · {stateLabel(attempt.state)}</p>{attempt.external_ref ? <Source value={attempt.external_ref} /> : <p className="muted">尚无外部引用</p>}</div>)}
          {step.confirmations?.map((confirmation, index) => <p className="release-confirmation" key={confirmation.id || index}>本机确认：{confirmation.confirmed_by_name || confirmation.confirmed_by || '身份未知'} · {confirmation.conclusion || '结论未知'}{confirmation.created_at ? ` · ${formatTime(confirmation.created_at)}` : ''}</p>)}
        </article>)}</div>
        {!steps.length ? <p className="engineering-boundary">尚未取得原生步骤，不能据此判断执行成功。</p> : null}
        {observation.documents?.map((document, index) => <details className="engineering-details" key={document.id || index}><summary>交付文档 · 修订 {document.revision_no ?? '未知'}{document.source_changed || document.source_revision_changed ? ' · 来源已变化' : ''}</summary>
          <p className="record-labels">源指纹：<code>{document.source_sha || '未知'}</code> · 生成时间：{document.generated_at ? formatTime(document.generated_at) : '未知'}</p>
          <pre className="engineering-log release-document">{document.markdown || '未返回文档正文'}</pre>
          <p className="engineering-boundary">审阅记录：{document.reviews?.length || 0} 条。文档审阅不等于本次业务发布批准。</p></details>)}
        {observation.report?.markdown ? <details className="engineering-details"><summary>查看 Conduit 交付报告原文</summary><pre className="engineering-log release-document">{observation.report.markdown}</pre></details> : null}
      </> : <p className="engineering-boundary">尚无执行观测。创建关联后将回读真实 Conduit 步骤；没有回执时保持未知。</p>}
    </section>

    <section className="engineering-section"><h3>真实业务发布的待核实项</h3>
      <p className="form-description">Shipyard 已接入历史只读观测。本次任务未取得真实云发布授权，历史门槛状态不代表本次批准。</p>
      <ul className="release-limitations">{(capabilities?.realReleaseBlockers?.length ? capabilities.realReleaseBlockers : [
        '真实业务负责人及其身份授权尚未核实。',
        '业务制品不可变指纹、Tag 与 checkout SHA 的对应关系尚未核实。',
        '生产环境串行发布条件尚未核实。',
      ]).map(item => <li key={item}>{item}</li>)}</ul>
    </section>
    <ShipyardHistory />
  </section>;
}

function ShipyardHistory() {
  const [targets, setTargets] = useState<ShipyardTargets | null>(null);
  const [targetId, setTargetId] = useState('');
  const [runs, setRuns] = useState<ShipyardRuns | null>(null);
  const [inspection, setInspection] = useState<ShipyardRunInspection | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    const initial = new AbortController();
    api.getShipyardTargets(initial.signal).then(result => {
      if (initial.signal.aborted) return;
      setTargets(result); setTargetId(result.targets[0]?.id || '');
      if (result.error) setError(result.error);
    }).catch(cause => { if (!initial.signal.aborted) setError(errorMessage(cause)); });
    return () => { initial.abort(); controller.current?.abort(); };
  }, []);

  async function load(executionNumber?: string) {
    if (!targetId || busy) return;
    const active = new AbortController();
    controller.current?.abort(); controller.current = active;
    setBusy(executionNumber || 'list'); setError('');
    if (executionNumber) setInspection(null);
    else { setRuns(null); setInspection(null); }
    try {
      if (executionNumber) {
        const result = await api.getShipyardRun(targetId, executionNumber, active.signal);
        if (!active.signal.aborted) { setInspection(result); if (result.error) setError(result.error); }
      } else {
        const result = await api.getShipyardRuns(targetId, active.signal);
        if (!active.signal.aborted) { setRuns(result); if (result.error) setError(result.error); }
      }
    } catch (cause) { if (!active.signal.aborted) setError(errorMessage(cause)); }
    finally { if (!active.signal.aborted) setBusy(''); }
  }

  const configuration = inspection?.configuration || runs?.configuration
    || targets?.targets.find(target => target.id === targetId)?.configuration;
  const configurationObservedAt = inspection?.configuration ? inspection.observedAt
    : runs?.configuration ? runs.observedAt : targets?.observedAt;

  return <section className="engineering-section release-cloud"><h3>Shipyard 历史运行 · 只读</h3>
    <p className="form-description">查看真实流水线与部署的历史观测，用于核实发布规则。这里没有启动、批准或回滚操作。</p>
    <label className="form-field"><span>真实发布目标</span><select value={targetId} disabled={Boolean(busy) || !targets?.targets.length} onChange={event => { setTargetId(event.target.value); setRuns(null); setInspection(null); setError(''); }}>
      {!targets?.targets.length ? <option value="">尚无可用目标</option> : null}
      {targets?.targets.map(target => <option key={target.id} value={target.id}>{target.name} · {target.environment}</option>)}</select></label>
    {configuration ? <p className="engineering-boundary">
      配置观测{configurationObservedAt ? `（${formatTime(configurationObservedAt)}）` : ''}：noParallel={String(configuration.noParallel ?? 'unknown')}；
      concurrencyEnabled={String(configuration.concurrencyEnabled ?? 'unknown')}。
      这些值必须结合真实发布规则核实，不能据此假定生产串行已满足。
    </p> : null}
    <button type="button" className="button" disabled={Boolean(busy) || !targetId} onClick={() => load()}><RefreshCw size={16} />{busy === 'list' ? '正在读取历史…' : '读取历史运行'}</button>
    {error ? <p className="form-error release-message" role="alert">{error}</p> : null}
    {runs ? <><p className="engineering-boundary">{runs.observedAt ? `观测于 ${formatTime(runs.observedAt)} · ` : ''}{runs.complete === false ? '列表不完整，不能据此推断没有其他运行。' : '仅代表已读取到的历史运行。'}</p>
      <div className="release-run-list" role="region" aria-label="已读取的历史运行">{[...runs.runs].sort((a, b) => Number(b.executionNumber) - Number(a.executionNumber)).map(run => <button type="button" className="release-run-row" key={run.executionNumber} disabled={Boolean(busy)} onClick={() => load(String(run.executionNumber))}>
        <span>历史运行 #{run.executionNumber}</span><span>{stateLabel(run.state)} · 原始 {run.nativeStatus || '未知'}</span><span className="release-run-time">{run.startTime ? formatTime(run.startTime) : '时间未知'}</span>
      </button>)}</div>{!runs.runs.length ? <p className="engineering-boundary">本次未读取到历史运行。{runs.status === 'unavailable' ? '查询失败不能证明没有运行。' : ''}</p> : null}</> : null}
    {busy && busy !== 'list' ? <p className="engineering-boundary" role="status">正在读取历史运行详情…</p> : null}
    {inspection?.run ? <article className="record release-cloud-detail">
      <div className="record-heading"><h4>历史运行 #{inspection.run.executionNumber}</h4><span className="result result-unverified">历史观测 · 本次未发布</span></div>
      <p>状态：{stateLabel(inspection.run.state)} · 原始状态：{inspection.run.nativeStatus || '未知'}</p>
      <p className="engineering-boundary">观测于 {formatTime(inspection.observedAt)}。历史人工门槛的状态不能证明由谁批准，也不能授权本次发布。</p>
      {inspection.run.externalRef ? <Source value={inspection.run.externalRef} /> : null}
      {inspection.run.sources?.map((source, index) => <div className="release-attempt" key={source.sign || index}><p>{source.repo || '仓库未知'} · {source.branch || '分支未知'}</p><p>精确 checkout SHA：{source.commitId || '未核实'}</p><p className="engineering-boundary">{source.commitMeaning || '源提交记录不等于本次 checkout。'}</p>
        {source.commitCandidates?.length ? <details className="engineering-details"><summary>源提交记录集合（不能作为 checkout 证明）</summary><pre className="engineering-log">{source.commitCandidates.join('\n')}</pre></details> : null}</div>)}
      {inspection.run.stages?.map((stage, index) => <div className="release-attempt" key={stage.key || index}><strong>{stage.name || stage.key || '未命名阶段'} · {stateLabel(stage.state)}</strong>
        <ul className="release-history-jobs">{stage.jobs?.map((job, jobIndex) => <li key={job.sign || jobIndex}>{job.name || '未命名步骤'} · {stateLabel(job.state)} · 原始 {job.nativeStatus || '未知'}{job.manualGate ? <span> · 历史人工门槛</span> : null}</li>)}</ul></div>)}
      {inspection.deployments?.map((deployment, index) => <div className="release-attempt" key={deployment.id || index}><strong>历史部署 {deployment.version || deployment.changeOrderSn || '版本未知'}</strong><p>{deployment.environment || '环境未知'} · {stateLabel(deployment.state)}</p>
        {deployment.artifacts?.map((artifact, artifactIndex) => <p className="engineering-boundary" key={artifact.key || artifactIndex}>制品：{artifact.reference || '引用未知'} · 不可变指纹：{artifact.digest || '未核实'} · 不可变性：{artifact.immutable === true ? '已记录' : '未证明'}</p>)}</div>)}
      <ul className="release-limitations">{inspection.limitations.map(item => <li key={item}>{item}</li>)}</ul>
    </article> : null}
  </section>;
}
