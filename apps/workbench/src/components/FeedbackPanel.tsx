import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Plus, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { projectArtifact, projectKey } from '../project-scope';
import type {
  CreateInvestigationInput, CreateReverificationInput, CreateSignalInput, EngineeringData, Incident, IncidentData,
  IncidentReverification, ObservationSource, ReleaseManifest, RouteSignalInput, SignalAssociation, SignalObservation, Task,
  ImportBrowserInvestigationInput,
} from '../types';
import { EmptyState, formatTime } from './shared';
import { clearSaved, EvidenceReferences, Facts, FactStatus, factLabel, loadSaved, stage5Error, unknownResponse } from './stage5-shared';
import { BrowserInvestigationImport } from './BrowserInvestigationImport';
import {
  clearBrowserFeedbackDraft, matchesBrowserFeedbackManifest, readBrowserFeedbackDraft,
  type BrowserFeedbackDraft,
} from '../feedback-draft';

const emptyData: IncidentData = { incidents: [], signals: [], associations: [], investigations: [], reverifications: [] };
const emptyEngineering: EngineeringData = { revisions: [], operations: [], feedback: [] };
type PendingAction =
  | { kind: 'manual'; input: CreateSignalInput }
  | { kind: 'collect'; sourceId: string; input: { requestId: string; manifestId?: string } }
  | { kind: 'route'; signalId: string; input: RouteSignalInput }
  | { kind: 'reverify'; incidentId: string; input: CreateReverificationInput }
  | { kind: 'browser-report'; incidentId: string; input: ImportBrowserInvestigationInput }
  | { kind: 'investigate'; incidentId: string; input: CreateInvestigationInput };
function savedAction(key: string) {
  const value = loadSaved<PendingAction>(key);
  return value && ['manual', 'collect', 'route', 'reverify', 'investigate', 'browser-report'].includes(value.kind)
    && typeof value.input?.requestId === 'string' ? value : null;
}

export function FeedbackPanel({ task, onTaskUpdated, onOpenTask }: {
  task: Task; onTaskUpdated: (task: Task) => void; onOpenTask: (taskId: string) => void;
}) {
  const storageKey = projectKey(`marchingon.pending-investigation.v1.${task.id}`);
  const [sources, setSources] = useState<ObservationSource[]>([]);
  const [signals, setSignals] = useState<SignalObservation[]>([]);
  const [associations, setAssociations] = useState<SignalAssociation[]>([]);
  const [data, setData] = useState<IncidentData>(emptyData);
  const [engineering, setEngineering] = useState<EngineeringData>(emptyEngineering);
  const [originEngineering, setOriginEngineering] = useState<EngineeringData>(emptyEngineering);
  const [manifests, setManifests] = useState<ReleaseManifest[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState(() => readBrowserFeedbackDraft(task.id) ? 'manual-feedback' : '');
  const [manifestId, setManifestId] = useState('');
  const [selectedSignalId, setSelectedSignalId] = useState('');
  const [selectedIncidentId, setSelectedIncidentId] = useState('');
  const [busy, setBusy] = useState('');
  const [loading, setLoading] = useState(true);
  const [dataReady, setDataReady] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [sourceError, setSourceError] = useState('');
  const [signalError, setSignalError] = useState('');
  const [originError, setOriginError] = useState('');
  const [resolveUncertain, setResolveUncertain] = useState(false);
  const [reload, setReload] = useState(0);
  const [manualSavedEventId, setManualSavedEventId] = useState('');
  const [pending, setPending] = useState<PendingAction | null>(() => savedAction(storageKey));
  const mounted = useRef(true);
  const updateTask = useRef(onTaskUpdated);
  updateTask.current = onTaskUpdated;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setDataReady(false);
    Promise.all([
      api.getIncidents(task.id, controller.signal), api.getEngineering(task.id, controller.signal),
      api.getReleases(task.id, controller.signal), api.getTask(task.id),
    ]).then(([nextData, nextEngineering, release, nextTask]) => {
      if (controller.signal.aborted) return;
      setData(nextData); setEngineering(nextEngineering); setManifests(release.manifests);
      updateTask.current(nextTask); setError(''); setDataReady(true);
      setResolveUncertain(false);
    }).catch(cause => { if (!controller.signal.aborted) setError(stage5Error(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [task.id, task.scopeVersion, reload]);

  useEffect(() => {
    const controller = new AbortController();
    api.getObservationSources(controller.signal).then(next => {
      if (!controller.signal.aborted) { setSources(next); setSourceError(''); }
    }).catch(cause => { if (!controller.signal.aborted) setSourceError(stage5Error(cause)); });
    api.getSignals(controller.signal).then(next => {
      if (!controller.signal.aborted) { setSignals(next.signals); setAssociations(next.associations); setSignalError(''); }
    }).catch(cause => { if (!controller.signal.aborted) setSignalError(stage5Error(cause)); });
    return () => controller.abort();
  }, [reload]);

  const source = sources.find(item => item.id === selectedSourceId)
    || sources.find(item => item.id !== 'manual-feedback' && !item.internalOnly) || sources[0];
  const manifest = manifests.find(item => item.id === manifestId) || manifests[0];
  const signal = signals.find(item => item.id === selectedSignalId)
    || signals.find(item => data.signals.some(related => related.id === item.id)) || signals[0];
  const association = associations.find(item => item.signalId === signal?.id);
  const incident = data.incidents.find(item => item.id === selectedIncidentId)
    || data.incidents.find(item => item.taskId === task.id && item.status === 'open' && item.stale)
    || data.incidents[0];
  const writableIncident = incident?.taskId === task.id;
  const blocked = loading || !dataReady || Boolean(busy) || Boolean(pending) || resolveUncertain || task.status === 'archived';
  const originTaskId = incident?.originTaskId;

  useEffect(() => {
    setOriginEngineering(emptyEngineering); setOriginError('');
    if (!originTaskId) return;
    if (originTaskId === task.id) { setOriginEngineering(engineering); return; }
    const controller = new AbortController();
    api.getEngineering(originTaskId, controller.signal).then(next => {
      if (!controller.signal.aborted) setOriginEngineering(next);
    }).catch(cause => { if (!controller.signal.aborted) setOriginError(stage5Error(cause)); });
    return () => controller.abort();
  }, [originTaskId, task.id, engineering]);

  async function execute(action: PendingAction) {
    if (busy || task.status === 'archived') return;
    setBusy(action.kind); setError(''); setNotice('');
    try {
      // 写调用之前保留完整原请求，响应丢失时只能核对同一次操作。
      sessionStorage.setItem(storageKey, JSON.stringify(action)); setPending(action);
      if (action.kind === 'manual' || action.kind === 'collect') {
        const result = action.kind === 'manual' ? await api.createSignal(action.input)
          : await api.collectObservation(action.sourceId, action.input);
        if (action.kind === 'manual') clearBrowserFeedbackDraft(task.id, action.input.sourceEventId);
        if (!mounted.current) return;
        if (action.kind === 'manual') setManualSavedEventId(action.input.sourceEventId);
        setSelectedSignalId(result.signal.id);
        setNotice(`已保存来源观测。当前结果：${factLabel(result.signal.state)}；关联：${factLabel(result.association.status)}。`);
      } else if (action.kind === 'route') {
        const result = await api.routeSignal(action.signalId, action.input);
        updateTask.current(result.task);
        if (!mounted.current) return;
        setSelectedIncidentId(result.incident.id);
        setNotice(result.incident.route === 'new-task' ? '已建立关联新任务，原目标与发布记录保留。请打开处理任务继续。' : '已将反馈关联回原任务。');
      } else {
        const result = action.kind === 'reverify'
          ? await api.reverifyIncident(task.id, action.incidentId, action.input)
          : action.kind === 'browser-report'
            ? await api.importBrowserInvestigation(task.id, action.incidentId, action.input)
            : await api.createInvestigation(task.id, action.incidentId, action.input);
        updateTask.current(result.task);
        if (!mounted.current) return;
        if ('reverification' in result) {
          setSelectedIncidentId(action.incidentId);
          setNotice(`已记录范围 ${result.reverification.scopeVersion} 的重新核实。旧调查证据仍保留，需按当前范围重新复现。`);
        } else setNotice(`已记录${factLabel(result.investigation.kind)}：${factLabel(result.investigation.outcome)}。来源为${factLabel(result.investigation.origin)}。`);
      }
      clearSaved(storageKey); setPending(null); setReload(value => value + 1);
    } catch (cause) {
      if (!mounted.current) return;
      if (!unknownResponse(cause)) { clearSaved(storageKey); setPending(null); }
      setError(stage5Error(cause));
    } finally { if (mounted.current) setBusy(''); }
  }

  async function resolveIncident(input: { resolutionRevisionId: string; verificationId: string; repairValidationId: string }) {
    if (!incident || blocked) return;
    setBusy('resolve'); setError(''); setNotice('');
    try {
      const result = await api.resolveIncident(task.id, incident.id, { version: task.version, ...input });
      updateTask.current(result.task);
      if (!mounted.current) return;
      setNotice('已记录技术处理依据。业务验收与实际采用仍待核实。'); setReload(value => value + 1);
    } catch (cause) { if (mounted.current) { if (unknownResponse(cause)) setResolveUncertain(true); setError(stage5Error(cause)); } }
    finally { if (mounted.current) setBusy(''); }
  }

  return <section className="feedback-panel" aria-label="反馈与调查">
    <div className="panel-heading"><div><h2>反馈与调查</h2><p>保留来源、版本和原场景，让发现能够回到明确的处理任务。</p></div>
      <button className="button" type="button" disabled={loading || Boolean(busy)} onClick={() => setReload(value => value + 1)}><RefreshCw size={16} />刷新记录</button></div>
    <ol className="engineering-flow" aria-label="反馈处理顺序"><li>读取来源</li><li>核对版本</li><li>明确归属</li><li>复现与返修</li><li>原场景复验</li></ol>
    <div className="release-boundary"><strong>技术处理与业务验收分别留证</strong><p>人工反馈、本机浏览器实测、云端观测和健康回读保留各自来源。版本身份链已核实也不能证明发布导致了问题。</p><p>发布清单也可固定开发预览版本；清单存在不表示已执行发布。业务验收与生产发布仍需各自依据。</p></div>
    {loading ? <p className="engineering-boundary" role="status">正在读取任务调查记录…</p> : null}
    {error ? <p className="form-error release-message" role="alert">{error}</p> : null}
    {notice ? <p className="release-notice" role="status">{notice}</p> : null}
    {resolveUncertain ? <p className="uncertain-request" role="status">技术处理保存的回执未知。请使用“刷新记录”核对原问题状态，再继续操作。</p> : null}
    {pending ? <div className="uncertain-request" role="status"><strong>原请求回执需要核对</strong><p>已保留请求 {pending.input.requestId}。继续使用相同输入与标识，不重新创建反馈、任务或报告。</p>
      <button type="button" className="button" disabled={Boolean(busy) || task.status === 'archived'} onClick={() => execute(pending)}>核对同一次请求</button></div> : null}

    <section className="engineering-section"><h3>1. 读取真实来源</h3>
      {sourceError ? <p className="form-error" role="alert">{sourceError}</p> : null}
      <label className="form-field"><span>已登记来源</span><select value={source?.id || ''} disabled={Boolean(busy) || !sources.length} onChange={event => setSelectedSourceId(event.target.value)}>
        {!sources.length ? <option value="">尚未取得来源能力</option> : null}
        {sources.map(item => <option key={item.id} value={item.id}>{item.name} · {factLabel(item.environment)}</option>)}</select></label>
      {source ? <><p className="record-labels"><span>{factLabel(source.kind)}</span><span>{factLabel(source.environment)}</span><span>{source.readOnly ? '只读来源' : '人工登记'}</span></p>
        <ul className="release-limitations">{source.limitations.map(item => <li key={item}>{item}</li>)}</ul>
        {source.requiresManifest ? <label className="form-field release-selector"><span>要核对的本任务发布清单</span><select value={manifest?.id || ''} disabled={blocked} onChange={event => setManifestId(event.target.value)}>
          {!manifests.length ? <option value="">本任务尚无发布清单</option> : null}{manifests.map(item => <option key={item.id} value={item.id}>{item.title} · {formatTime(item.createdAt)}</option>)}</select></label> : null}
        {source.id !== 'manual-feedback' && !source.internalOnly ? <div className="engineering-actions"><button className="button" type="button" disabled={blocked || Boolean(source.requiresManifest && !manifest)}
          onClick={() => execute({ kind: 'collect', sourceId: source.id, input: { requestId: crypto.randomUUID(), ...(source.requiresManifest && manifest ? { manifestId: manifest.id } : {}) } })}><RefreshCw size={16} />{busy === 'collect' ? '正在读取…' : '读取登记来源'}</button></div>
          : source.internalOnly ? <p className="engineering-boundary">此来源仅由服务端在对应核验流程中读取，没有公共采集入口。</p> : null}
      </> : null}
      <ManualFeedback task={task} manifests={manifests} savedEventId={manualSavedEventId} disabled={blocked || Boolean(sourceError) || !sources.some(item => item.id === 'manual-feedback')} onSave={input => execute({ kind: 'manual', input })} />
    </section>

    <section className="engineering-section"><h3>2. 来源事实与版本依据</h3>
      {signalError ? <p className="form-error" role="alert">{signalError}</p> : null}
      {signals.length ? <><label className="form-field"><span>查看来源观测</span><select value={signal?.id || ''} onChange={event => setSelectedSignalId(event.target.value)}>
        {signals.map(item => <option key={item.id} value={item.id}>{item.title} · {formatTime(item.observedAt)}</option>)}</select></label>
        {signal ? <SignalRecord signal={signal} association={association} /> : null}
      </> : <EmptyState title="尚无来源记录">读取已登记的真实来源，或登记可定位的人工反馈。没有记录不代表业务没有异常。</EmptyState>}
    </section>

    <section className="engineering-section"><h3>3. 明确反馈去向</h3>
      <p className="form-description">原目标未达成时回到原任务；新增目标建立关联任务，保留原目标、原成果与发布事实。</p>
      {signal && association?.status === 'exact' && association.taskId === task.id
        ? <><RouteFeedback key={signal.id} task={task} signal={signal} disabled={blocked || data.incidents.some(item => item.signalId === signal.id) || ![signal.scenario, signal.expected, signal.actual].every(value => value?.trim())} onSave={input => execute({ kind: 'route', signalId: signal.id, input })} />
          {![signal.scenario, signal.expected, signal.actual].every(value => value?.trim()) ? <p className="engineering-boundary">这条观测尚无具体反馈场景、预期及实际结果。请依据真实报告登记反馈，再明确目标去向。</p> : null}</>
        : <p className="engineering-boundary">需先取得关联到当前原任务的准确版本身份链。候选或未关联的观测不能直接创建返修去向。</p>}
      {data.incidents.length ? <label className="form-field release-selector"><span>查看处理记录</span><select value={incident?.id || ''} onChange={event => setSelectedIncidentId(event.target.value)}>{data.incidents.map(item => <option key={item.id} value={item.id}>{item.title} · {item.route === 'new-task' ? '新目标' : '原目标'} · {factLabel(item.status)}</option>)}</select></label> : null}
      {incident ? <article className="record"><div className="record-heading"><h4>{incident.title}</h4><FactStatus state={incident.status} /></div>
        <div className="record-labels"><span>{incident.route === 'new-task' ? '新增目标，关联新任务' : '原验收缺口，回原任务'}</span><span>业务待验</span>{incident.stale ? <span className="stale-label">范围已变化</span> : null}</div>
        <p className="preserve-lines">{incident.scenario}</p><dl className="feedback-comparison"><div><dt>预期</dt><dd>{incident.expected}</dd></div><div><dt>实际</dt><dd>{incident.actual}</dd></div></dl>
        <div className="engineering-actions"><button type="button" className="button" onClick={() => onOpenTask(incident.originTaskId)}>查看原任务</button>
          {!writableIncident ? <button type="button" className="button primary" onClick={() => onOpenTask(incident.taskId)}>打开处理任务</button> : null}</div>
        <dl className="engineering-facts"><div><dt>原成果</dt><dd><code>{incident.originRevisionId}</code></dd></div><div><dt>原清单</dt><dd><code>{incident.originManifestId || '未关联'}</code></dd></div></dl>
        {data.reverifications.filter(item => item.incidentId === incident.id).length ? <details className="engineering-details">
          <summary>查看重新核实历史</summary>
          <div className="record-list">{data.reverifications.filter(item => item.incidentId === incident.id).map(item =>
            <ReverificationRecord key={item.id} record={item} />)}</div>
        </details> : null}
      </article> : <p className="engineering-boundary">当前任务尚无已分流的调查记录。</p>}
    </section>

    <section className="engineering-section"><h3>4. 原场景复现与修复对照</h3>
      {originError ? <p className="form-error" role="alert">{originError}</p> : null}
      {incident ? <>
        {writableIncident && incident.stale && incident.status === 'open' ? <ReverifyIncidentForm
          key={`${incident.id}:${task.scopeVersion}`} task={task} disabled={blocked}
          onSave={input => execute({ kind: 'reverify', incidentId: incident.id, input })} /> : null}
        <InvestigationRecords incident={incident} data={data} />
        {writableIncident ? <>
          {incident.status === 'open' ? <BrowserInvestigationImport key={`browser-${incident.id}`} task={task} incident={incident} data={data}
            disabled={blocked || incident.stale} onSave={input => execute({ kind: 'browser-report', incidentId: incident.id, input })} /> : null}
          <details className="engineering-details"><summary>当前结果回读与外部 390px 报告</summary><InvestigationForm key={incident.id} task={task} incident={incident} data={data} engineering={engineering} originEngineering={originEngineering}
            disabled={blocked || incident.stale} onSave={input => execute({ kind: 'investigate', incidentId: incident.id, input })} /></details>
        </> : <p className="engineering-boundary">请在关联的处理任务中登记复现、修复及验证，原成果归属保持不变。</p>}
      </> : <p className="engineering-boundary">先明确反馈去向，再保留原版复现与新版本验证。通用回归通过不能代替原场景复验。</p>}
    </section>

    <section className="engineering-section"><h3>5. 技术处理依据与业务待验</h3>
      {incident?.status === 'resolved' ? <div className="release-boundary"><strong>技术处理已有依据 · 业务待验</strong><p>修复成果 <code>{incident.resolutionRevisionId}</code></p><p>检查 <code>{incident.verificationId}</code> · 原场景复验 <code>{incident.repairValidationId}</code></p><p>实际采用、真实业务负责人验收和生产发布均需独立证据。</p></div>
        : incident && writableIncident ? <ResolveIncident incident={incident} engineering={engineering} data={data} disabled={blocked || incident.stale} onResolve={resolveIncident} />
          : <p className="engineering-boundary">业务验收尚未核实。技术检查、外部报告或本机结果均不会自动生成业务批准。</p>}
    </section>
  </section>;
}

function SignalRecord({ signal, association }: { signal: SignalObservation; association?: SignalAssociation }) {
  return <article className="record"><div className="record-heading"><h4>{signal.title}</h4><FactStatus state={signal.state} /></div>
    <div className="record-labels"><span>{factLabel(signal.kind)}</span><span>{factLabel(signal.environment)}</span><span>{factLabel(signal.classification)}</span><span>{factLabel(signal.origin)}</span></div>
    <p className="preserve-lines">{signal.summary}</p>
    <dl className="engineering-facts"><div><dt>来源对象</dt><dd>{signal.sourceId} / {signal.sourceEventId}</dd></div><div><dt>实际读取时间</dt><dd>{formatTime(signal.observedAt)}</dd></div><div><dt>来源发生时间</dt><dd>{signal.occurredAt ? formatTime(signal.occurredAt) : '来源未提供'}</dd></div><div><dt>版本关联</dt><dd>{factLabel(association?.status)}</dd></div></dl>
    {association ? <><p className="engineering-boundary">身份链核实范围以以下依据为准；不表示这个版本导致了异常。</p>
      <dl className="engineering-facts"><div><dt>关联任务</dt><dd><code>{association.taskId || '未关联'}</code></dd></div><div><dt>关联成果</dt><dd><code>{association.revisionId || '未核实'}</code></dd></div><div><dt>源码指纹</dt><dd><code>{association.sourceDigest || '未核实'}</code></dd></div><div><dt>制品指纹</dt><dd><code>{association.artifactDigest || '未核实'}</code></dd></div></dl>
      <details className="engineering-details"><summary>版本关联依据</summary><ul className="release-checks">{association.basis.map((item, index) => <li key={`${item.field}-${index}`}><strong>{item.field}</strong><p>预期：{String(item.expected ?? '未知')}<br />观测：{String(item.observed ?? '未知')}<br />来源：{item.source}</p></li>)}</ul></details>
      <ul className="release-limitations">{association.limitations.map(item => <li key={item}>{item}</li>)}</ul></> : null}
    <details className="engineering-details"><summary>查看来源事实与证据引用</summary><Facts facts={signal.facts} /><EvidenceReferences evidence={signal.evidence} /></details>
    <ul className="release-limitations">{signal.limitations.map(item => <li key={item}>{item}</li>)}</ul>
  </article>;
}

function ManualFeedback({ task, manifests, savedEventId, disabled, onSave }: {
  task: Task; manifests: ReleaseManifest[]; savedEventId: string; disabled: boolean; onSave: (input: CreateSignalInput) => void;
}) {
  const [draft, setDraft] = useState(() => readBrowserFeedbackDraft(task.id));
  const [open, setOpen] = useState(Boolean(draft));
  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [scenario, setScenario] = useState('');
  const [expected, setExpected] = useState('');
  const [actual, setActual] = useState('');
  const [eventId, setEventId] = useState('');
  const [occurredAt, setOccurredAt] = useState('');
  const [reference, setReference] = useState('');
  const [sha256, setSha256] = useState('');
  const [manifestId, setManifestId] = useState('');
  const [revisionId, setRevisionId] = useState('');
  const [sourceDigest, setSourceDigest] = useState('');
  const [artifactDigest, setArtifactDigest] = useState('');
  useEffect(() => {
    if (draft && savedEventId === draft.sourceEventId) { setDraft(null); setOpen(false); }
  }, [draft, savedEventId]);
  const manifest = manifests.find(item => item.id === manifestId);
  const ready = [title, summary, scenario, expected, actual, eventId, reference, occurredAt].every(value => value.trim()) && /^[a-f0-9]{64}$/i.test(sha256);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || !ready) return;
    onSave({ sourceId: 'manual-feedback', sourceEventId: eventId.trim(), requestId: crypto.randomUUID(),
      occurredAt: new Date(occurredAt).toISOString(), title: title.trim(), summary: summary.trim(), severity: 'warning',
      scenario: scenario.trim(), expected: expected.trim(), actual: actual.trim(), evidence: [{ reference: reference.trim(), sha256: sha256.toLowerCase() }],
      versionHint: manifest ? { taskId: task.id, manifestId: manifest.id, manifestDigest: manifest.digest,
        revisionId: revisionId.trim(), sourceDigest: sourceDigest.trim(), artifactDigest: artifactDigest.trim() } : {},
    });
  }
  return <div className="feedback-composer"><button className="button" type="button" aria-expanded={open} aria-controls="manual-signal-form" onClick={() => setOpen(value => !value)}><Plus size={16} />{open ? '收起人工反馈' : '登记人工反馈'}</button>
    {open && draft ? <BrowserFeedbackForm draft={draft} manifests={manifests} disabled={disabled} onSave={onSave} />
      : open ? <form id="manual-signal-form" className="engineering-form" onSubmit={submit}><p className="form-description">人工记录只代表报告内容。版本声明需与来源报告一致，清单存在不会自动升级为准确关联。引用不会被读取或执行。</p>
      <label className="form-field"><span>来源事件标识</span><input required maxLength={200} value={eventId} disabled={disabled} onChange={event => setEventId(event.target.value)} placeholder="报告或反馈的稳定标识，重复事件沿用" /></label>
      <label className="form-field"><span>标题</span><input required maxLength={200} value={title} disabled={disabled} onChange={event => setTitle(event.target.value)} /></label>
      <label className="form-field"><span>报告中的实际发生时间</span><input required type="datetime-local" value={occurredAt} disabled={disabled} onChange={event => setOccurredAt(event.target.value)} /></label>
      {[['反馈摘要', summary, setSummary], ['复现场景', scenario, setScenario], ['预期结果', expected, setExpected], ['实际结果', actual, setActual]].map(([label, value, setter]) => <label className="form-field" key={String(label)}><span>{String(label)}</span><textarea required rows={2} maxLength={5000} value={String(value)} disabled={disabled} onChange={event => (setter as (value: string) => void)(event.target.value)} /></label>)}
      <label className="form-field"><span>证据引用</span><input required value={reference} maxLength={2000} disabled={disabled} onChange={event => setReference(event.target.value)} /></label>
      <label className="form-field"><span>证据 SHA-256</span><input required pattern="[a-fA-F0-9]{64}" value={sha256} disabled={disabled} onChange={event => setSha256(event.target.value)} /></label>
      <label className="form-field"><span>报告声明关联的清单（可不关联）</span><select value={manifestId} disabled={disabled} onChange={event => setManifestId(event.target.value)}><option value="">暂不关联版本</option>{manifests.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}</select></label>
      {manifest ? <><p className="engineering-boundary">请按报告原文填写以下版本声明。服务端将与所选清单重新核对。</p>
        <label className="form-field"><span>报告中的成果 ID</span><input required value={revisionId} disabled={disabled} onChange={event => setRevisionId(event.target.value)} /></label>
        <label className="form-field"><span>报告中的源码指纹</span><input required pattern="[a-fA-F0-9]{64}" value={sourceDigest} disabled={disabled} onChange={event => setSourceDigest(event.target.value)} /></label>
        <label className="form-field"><span>报告中的产物指纹</span><input required pattern="[a-fA-F0-9]{64}" value={artifactDigest} disabled={disabled} onChange={event => setArtifactDigest(event.target.value)} /></label></> : null}
      <button type="submit" className="button primary" disabled={disabled || !ready}>保存人工反馈</button>
    </form> : null}
  </div>;
}

function BrowserFeedbackForm({ draft, manifests, disabled, onSave }: {
  draft: BrowserFeedbackDraft; manifests: ReleaseManifest[]; disabled: boolean; onSave: (input: CreateSignalInput) => void;
}) {
  const [manifestId, setManifestId] = useState('');
  const candidates = manifests.filter(item => matchesBrowserFeedbackManifest(draft, item));
  const manifest = candidates.find(item => item.id === manifestId);
  return <form id="manual-signal-form" className="engineering-form" onSubmit={event => {
    event.preventDefault();
    if (disabled || !manifest) return;
    onSave({
      sourceId: 'manual-feedback', sourceEventId: draft.sourceEventId, requestId: crypto.randomUUID(),
      occurredAt: draft.occurredAt, title: draft.title, summary: draft.summary, severity: 'warning',
      scenario: draft.scenario, expected: draft.expected, actual: draft.actual,
      evidence: [{ reference: draft.reference, sha256: draft.sha256 }],
      versionHint: { taskId: draft.taskId, manifestId: manifest.id, manifestDigest: manifest.digest,
        revisionId: draft.revisionId, sourceDigest: draft.sourceDigest, artifactDigest: draft.artifactDigest },
    });
  }}>
    <div className="release-boundary"><strong>浏览器报告已带入，等待确认保存</strong><p>{draft.summary}</p><p>此反馈属于本机开发预览。清单只用于固定版本，不表示执行过发布；保存后仍是人工登记，复现与复验另行留证。</p></div>
    <h4>{draft.title}</h4>
    <p className="record-labels"><span>{formatTime(draft.occurredAt)}</span><span>成果 {draft.revisionId.slice(0, 8)}</span><span>构建 {draft.buildOperationId.slice(0, 8)}</span></p>
    <dl className="engineering-facts"><div><dt>复现场景</dt><dd>{draft.scenario}</dd></div><div><dt>预期结果</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{draft.expected}</dd></div><div><dt>实际结果</dt><dd style={{ whiteSpace: 'pre-wrap' }}>{draft.actual}</dd></div></dl>
    <label className="form-field"><span>与原始报告版本匹配的已固定清单</span><select required value={manifestId} disabled={disabled} onChange={event => setManifestId(event.target.value)}>
      <option value="">请选择本次反馈对应的清单</option>{candidates.map(item => <option key={item.id} value={item.id}>{item.title} · {formatTime(item.createdAt)}</option>)}
    </select></label>
    {!candidates.length ? <p className="engineering-boundary">暂无匹配清单。请在发布交付中先固定这份报告的成果和构建版本；无需执行发布。草稿会保留在当前浏览器会话。</p> : null}
    <details className="engineering-details"><summary>查看已自动带入的来源与版本依据</summary>
      <dl className="engineering-facts"><div><dt>来源事件</dt><dd><code>{draft.sourceEventId}</code></dd></div><div><dt>报告发生时间</dt><dd>{draft.occurredAt}</dd></div><div><dt>原始报告</dt><dd><a href={projectArtifact(draft.reference)} target="_blank" rel="noreferrer">打开 report.json</a></dd></div><div><dt>原始字节 SHA-256</dt><dd><code>{draft.sha256}</code></dd></div><div><dt>成果 ID</dt><dd><code>{draft.revisionId}</code></dd></div><div><dt>源码指纹</dt><dd><code>{draft.sourceDigest}</code></dd></div><div><dt>产物指纹</dt><dd><code>{draft.artifactDigest}</code></dd></div></dl>
      <p className="engineering-boundary">指纹按下载的原始报告字节计算。保存时，服务端会将版本声明与所选清单重新核对。</p>
    </details>
    <button type="submit" className="button primary" disabled={disabled || !manifest}>保存人工反馈</button>
  </form>;
}

function RouteFeedback({ task, signal, disabled, onSave }: {
  task: Task; signal: SignalObservation; disabled: boolean; onSave: (input: RouteSignalInput) => void;
}) {
  const [route, setRoute] = useState<'original-task' | 'new-task'>('original-task');
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [acceptance, setAcceptance] = useState('');
  const [owner, setOwner] = useState('');
  return <form className="engineering-form" onSubmit={event => {
    event.preventDefault(); if (disabled) return;
    onSave({ requestId: crypto.randomUUID(), route, taskId: task.id, version: task.version,
      ...(route === 'new-task' ? { newTask: { projectId: task.projectId, title, goal, acceptance, owner, source: `signal:${signal.id}` } } : {}) });
  }}>
    <label className="form-field"><span>处理去向</span><select value={route} disabled={disabled} onChange={event => setRoute(event.target.value as typeof route)}>
      <option value="original-task">原目标缺口：回到当前原任务</option><option value="new-task">新增目标：创建关联任务</option></select></label>
    {route === 'new-task' ? <><label className="form-field"><span>新任务标题</span><input required maxLength={200} value={title} disabled={disabled} onChange={event => setTitle(event.target.value)} /></label>
      <label className="form-field"><span>新目标</span><textarea required value={goal} disabled={disabled} onChange={event => setGoal(event.target.value)} /></label>
      <label className="form-field"><span>验收条件</span><textarea required value={acceptance} disabled={disabled} onChange={event => setAcceptance(event.target.value)} /></label>
      <label className="form-field"><span>登记负责人（未核实组织身份）</span><input required value={owner} disabled={disabled} onChange={event => setOwner(event.target.value)} /></label></> : null}
    <button type="submit" className="button" disabled={disabled}>{route === 'new-task' ? '创建并关联新任务' : '关联回原任务'}</button>
  </form>;
}

function InvestigationRecords({ incident, data }: { incident: Incident; data: IncidentData }) {
  const records = data.investigations.filter(item => item.incidentId === incident.id);
  return records.length ? <div className="record-list">{records.map(item => <article className="record" key={item.id}>
    <div className="record-heading"><h4>{factLabel(item.kind)}</h4><FactStatus state={item.outcome} /></div>
    <div className="record-labels"><span>{factLabel(item.origin)}</span><span>{formatTime(item.createdAt)}</span><span>场景 {item.recipeId}</span>
      <span>范围 {item.scopeVersion}{incident.stale || item.scopeVersion !== incident.scopeVersion ? ' · 历史依据' : ''}</span></div>
    <p className="engineering-boundary">{item.origin === 'external-report' ? '外部执行报告；工作台未托管这次浏览器操作。'
      : item.origin === 'browser-execution' ? '本机浏览器工具实际执行；已核对固定场景、版本身份和截图指纹。'
        : '由固定采集器回读；只证明本次返回的实际身份与可访问性。'}</p>
    <dl className="engineering-facts"><div><dt>成果版本</dt><dd><code>{item.revisionId}</code></dd></div><div><dt>代码指纹</dt><dd><code>{item.sourceDigest}</code></dd></div><div><dt>产物指纹</dt><dd><code>{item.artifactDigest || '未关联'}</code></dd></div><div><dt>原场景复现依据</dt><dd><code>{item.baselineEvidenceId || '此条为原始复现或尚未关联'}</code></dd></div></dl>
    {item.origin === 'browser-execution' ? <details className="engineering-details"><summary>查看逐项实测与截图依据</summary><Facts facts={item.facts} /><EvidenceReferences evidence={item.evidence} /></details>
      : <><Facts facts={item.facts} /><EvidenceReferences evidence={item.evidence} /></>}
    <ul className="release-limitations">{item.limitations.map(value => <li key={value}>{value}</li>)}</ul>
  </article>)}</div> : <p className="engineering-boundary">尚无复现或验证报告。请保留旧版失败场景的可定位证据。</p>;
}

function ReverificationRecord({ record }: { record: IncidentReverification }) {
  return <article className="record">
    <div className="record-heading"><h4>范围 {record.scopeVersion} 重新核实</h4><span>{formatTime(record.createdAt)}</span></div>
    <p className="preserve-lines">{record.reason}</p>
    <p className="record-labels"><span>登记人声明：{record.actor}</span><span>原范围 {record.previousScopeVersion}</span></p>
  </article>;
}

function ReverifyIncidentForm({ task, disabled, onSave }: {
  task: Task; disabled: boolean; onSave: (input: CreateReverificationInput) => void;
}) {
  const [actor, setActor] = useState('');
  const [reason, setReason] = useState('');
  return <form className="engineering-form" onSubmit={event => {
    event.preventDefault();
    if (disabled || !actor.trim() || !reason.trim()) return;
    onSave({ version: task.version, requestId: crypto.randomUUID(), actor: actor.trim(), reason: reason.trim() });
  }}>
    <div className="release-boundary"><strong>任务范围已变化，原问题仍阻断发布</strong>
      <p>重新核实只把问题关联到当前范围，不会把旧调查当作当前证据。保存后需要按当前范围重新复现及验证。</p></div>
    <label className="form-field"><span>重新核实人（本机声明）</span><input required maxLength={200} value={actor} disabled={disabled} onChange={event => setActor(event.target.value)} /></label>
    <label className="form-field"><span>为何仍适用于当前范围</span><textarea required maxLength={2000} rows={3} value={reason} disabled={disabled} onChange={event => setReason(event.target.value)} /></label>
    <button type="submit" className="button primary" disabled={disabled || !actor.trim() || !reason.trim()}>按当前范围重新核实</button>
  </form>;
}

function InvestigationForm({ task, incident, data, engineering, originEngineering, disabled, onSave }: {
  task: Task; incident: Incident; data: IncidentData; engineering: EngineeringData; originEngineering: EngineeringData;
  disabled: boolean; onSave: (input: CreateInvestigationInput) => void;
}) {
  const [kind, setKind] = useState<CreateInvestigationInput['kind']>(() => incident.status === 'resolved' ? 'effect-readback' : 'reproduction');
  const [revisionId, setRevisionId] = useState('');
  const [buildId, setBuildId] = useState('');
  const [baselineId, setBaselineId] = useState('');
  const [outcome, setOutcome] = useState('reproduced');
  const [scrollWidth, setScrollWidth] = useState('');
  const [reference, setReference] = useState('');
  const [sha256, setSha256] = useState('');
  const [limitations, setLimitations] = useState('');
  const candidates = kind === 'reproduction' ? originEngineering.revisions.filter(item => item.id === incident.originRevisionId)
    : engineering.revisions.filter(item => !item.stale && item.scopeVersion === task.scopeVersion);
  const revision = candidates.find(item => item.id === revisionId) || candidates[0];
  const records = kind === 'reproduction' ? originEngineering : engineering;
  const builds = records.operations.filter(item => item.revisionId === revision?.id && item.actionId === 'build' && item.status === 'succeeded' && item.result?.artifactDigest);
  const build = builds.find(item => item.id === buildId) || builds[0];
  const baselines = data.investigations.filter(item => item.incidentId === incident.id && item.kind === 'reproduction' && item.outcome === 'reproduced'
    && item.scopeVersion === incident.scopeVersion && (kind === 'effect-readback' || item.recipeId === 'demo-mobile-390'));
  const baseline = baselines.find(item => item.id === baselineId) || baselines[0];
  const external = kind !== 'effect-readback';
  const ready = Boolean(revision && build && (kind !== 'repair-validation' || baseline)
    && (incident.status !== 'resolved' || kind === 'effect-readback')
    && (!external || reference.trim() && /^[a-f0-9]{64}$/i.test(sha256) && scrollWidth !== '' && Number.isFinite(Number(scrollWidth))));
  return <form className="engineering-form" onSubmit={event => {
    event.preventDefault(); if (disabled || !ready || !revision || !build) return;
    onSave({ version: task.version, requestId: crypto.randomUUID(), kind, revisionId: revision.id, buildOperationId: build.id,
      recipeId: kind === 'effect-readback' && baseline ? baseline.recipeId : 'demo-mobile-390', ...(kind !== 'reproduction' && baseline ? { baselineEvidenceId: baseline.id } : {}),
      ...(external ? { outcome: outcome as CreateInvestigationInput['outcome'], facts: { viewportWidth: 390, clientWidth: 390, scrollWidth: Number(scrollWidth) },
        evidence: [{ reference: reference.trim(), sha256: sha256.toLowerCase() }], limitations: limitations.split('\n').map(line => line.trim()).filter(Boolean) } : {}),
    });
  }}>
    <label className="form-field"><span>调查动作</span><select value={kind} disabled={disabled} onChange={event => { const value = event.target.value as typeof kind; setKind(value); setOutcome(value === 'reproduction' ? 'reproduced' : 'passed'); setRevisionId(''); setBuildId(''); }}>
      <option value="reproduction" disabled={incident.status === 'resolved'}>导入旧版复现报告</option><option value="repair-validation" disabled={incident.status === 'resolved'}>导入新版本原场景复验报告</option><option value="effect-readback">回读当前自有实例的实际版本</option></select></label>
    <p className="form-description">{external ? '报告场景固定为 390px 横向溢出检查。请填写外部浏览器实际读到的尺寸，工作台会按规则核对；不会代跑浏览器。' : '服务端通过已登记实例读取版本和健康，不接受自报成功、任意地址或正文。'}</p>
    <div className="form-columns"><label className="form-field"><span>{kind === 'reproduction' ? '原任务成果' : '本任务新成果'}</span><select value={revision?.id || ''} disabled={disabled} onChange={event => setRevisionId(event.target.value)}>{!candidates.length ? <option value="">尚无可用成果</option> : null}{candidates.map(item => <option key={item.id} value={item.id}>{item.digest.slice(0, 12)} · {formatTime(item.createdAt)}</option>)}</select></label>
      <label className="form-field"><span>固定成功构建</span><select value={build?.id || ''} disabled={disabled} onChange={event => setBuildId(event.target.value)}>{!builds.length ? <option value="">尚无成功构建</option> : null}{builds.map(item => <option key={item.id} value={item.id}>{item.result?.artifactDigest?.slice(0, 12)} · {formatTime(item.createdAt)}</option>)}</select></label></div>
    {kind !== 'reproduction' ? <label className="form-field"><span>原场景复现依据</span><select value={baseline?.id || ''} disabled={disabled} onChange={event => setBaselineId(event.target.value)}>{!baselines.length ? <option value="">需要在当前范围登记原版复现</option> : null}{baselines.map(item => <option key={item.id} value={item.id}>{formatTime(item.createdAt)} · {item.id.slice(0, 12)}</option>)}</select></label> : null}
    {external ? <><label className="form-field"><span>报告结论</span><select value={outcome} disabled={disabled} onChange={event => setOutcome(event.target.value)}>{kind === 'reproduction' ? <><option value="reproduced">已复现</option><option value="not-reproduced">未复现</option></> : <><option value="passed">原场景通过</option><option value="failed">原场景失败</option></>}<option value="unknown">未知</option></select></label>
      <label className="form-field"><span>390px 视口下实际内容宽度（px）</span><input required type="number" min="1" value={scrollWidth} disabled={disabled} onChange={event => setScrollWidth(event.target.value)} /></label>
      <label className="form-field"><span>外部报告引用</span><input required maxLength={2000} value={reference} disabled={disabled} onChange={event => setReference(event.target.value)} /></label>
      <label className="form-field"><span>报告 SHA-256</span><input required pattern="[a-fA-F0-9]{64}" value={sha256} disabled={disabled} onChange={event => setSha256(event.target.value)} /></label>
      <label className="form-field"><span>报告限制（每行一项）</span><textarea value={limitations} disabled={disabled} onChange={event => setLimitations(event.target.value)} /></label></> : null}
    <button className="button" type="submit" disabled={disabled || !ready}>{external ? '保存外部执行报告' : '读取当前结果'}</button>
  </form>;
}

function ResolveIncident({ incident, engineering, data, disabled, onResolve }: {
  incident: Incident; engineering: EngineeringData; data: IncidentData; disabled: boolean;
  onResolve: (input: { resolutionRevisionId: string; verificationId: string; repairValidationId: string }) => void;
}) {
  const [validationId, setValidationId] = useState('');
  const validations = data.investigations.filter(item => item.incidentId === incident.id && item.scopeVersion === incident.scopeVersion
    && item.kind === 'repair-validation' && item.outcome === 'passed');
  const validation = validations.find(item => item.id === validationId) || validations[0];
  const verification = engineering.operations.find(item => item.revisionId === validation?.revisionId && item.actionId === 'verify' && item.status === 'succeeded' && !item.stale);
  return <div><p className="form-description">需要不同代码指纹的新成果、同版本成功回归以及关联原复现的场景通过报告；保存前服务端会重新核对当前源码。</p>
    <label className="form-field"><span>原场景复验通过的报告</span><select value={validation?.id || ''} disabled={disabled} onChange={event => setValidationId(event.target.value)}>{!validations.length ? <option value="">尚无原场景通过报告</option> : null}{validations.map(item => <option key={item.id} value={item.id}>{formatTime(item.createdAt)} · {item.sourceDigest.slice(0, 12)}</option>)}</select></label>
    <p className="engineering-boundary">同版本回归：{verification ? `${formatTime(verification.finishedAt || verification.createdAt)} · ${verification.id}` : '尚无成功依据'}。业务验收仍待核实。</p>
    <div className="engineering-actions"><button className="button" type="button" disabled={disabled || !validation || !verification} onClick={() => { if (validation && verification) onResolve({ resolutionRevisionId: validation.revisionId, verificationId: verification.id, repairValidationId: validation.id }); }}><Check size={16} />记录技术处理结果</button></div>
  </div>;
}
