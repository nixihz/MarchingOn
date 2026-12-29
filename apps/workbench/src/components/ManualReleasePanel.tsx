import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, Download, RefreshCw } from 'lucide-react';
import { manualReleaseCommandSchema, type ManualReleaseCommand, type ManualReleaseRecord,
  type ReleaseHandoffBasis } from '../../contracts/manual-release.ts';
import { api, downloadReleaseHandoff } from '../api';
import { projectKey } from '../project-scope';
import type { DeliveryEntry } from '../../contracts/delivery-progress.ts';
import type { Task } from '../types';
import { useRead } from './reuse/shared';
import { formatTime } from './shared';
import { clearSaved, factLabel, loadSaved, stage5Error, unknownResponse } from './stage5-shared';
import { DeliveryOutcomePanel } from './DeliveryOutcomePanel';

type Readback = Extract<ManualReleaseRecord, { kind: 'readback' }>;

function loadCommand(key: string) {
  const saved = loadSaved<unknown>(key);
  if (!saved) return null;
  try { return manualReleaseCommandSchema.parse(saved); } catch { return null; }
}

function focusSection(section: DeliveryEntry['section']) {
  const heading = document.getElementById(`delivery-${section}-heading`);
  heading?.focus({ preventScroll: true });
  heading?.scrollIntoView({ block: 'start' });
}

export function ManualReleasePanel({ task, entry, onTaskUpdated, onOpen }: {
  task: Task; entry: DeliveryEntry | null; onTaskUpdated: (task: Task) => void;
  onOpen: (tab: 'acceptance' | 'engineering' | 'config' | 'feedback') => void;
}) {
  const key = projectKey(`marchingon.manual-release.v1.${task.id}`);
  const [pending, setPending] = useState(() => loadCommand(key));
  const [busy, setBusy] = useState<'submit' | 'receipt' | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [enterOtherRun, setEnterOtherRun] = useState(false);
  const [preparedBy, setPreparedBy] = useState('');
  const [releaseContact, setReleaseContact] = useState('');
  const [rollbackPlan, setRollbackPlan] = useState('');
  const locked = useRef(false);
  const landed = useRef(false);
  const runInput = useRef<HTMLInputElement>(null);
  const read = useRead(useCallback(async (signal: AbortSignal) => {
    const view = await api.getManualRelease(task.id, signal);
    if (view.taskVersion !== task.version && !signal.aborted) {
      const updated = await api.getTask(task.id);
      if (!signal.aborted) onTaskUpdated(updated);
    }
    return view;
  }, [task.id, task.version, onTaskUpdated]));
  const { data } = read;
  const fresh = Boolean(data?.taskVersion === task.version && !read.loading && !read.error);
  const ready = fresh && data?.gate.kind === 'ready' ? data.gate : null;
  const readOnly = data?.readOnly || task.status === 'archived';
  const disabled = !fresh || readOnly || Boolean(busy) || Boolean(pending);
  const currentId = ready ? data?.currentHandoffId : null;
  const selected = data?.handoffs.find(item => item.id === (selectedId || currentId)) ?? data?.handoffs.at(-1);
  const recheck = !enterOtherRun && entry?.section === 'readback' && entry.taskVersion === task.version
    && data?.taskVersion === task.version && selected?.id === data?.currentHandoffId
    ? data.readbacks.find(item => item.id === entry.readbackId && item.handoffId === selected?.id) : undefined;

  useEffect(() => {
    if (!entry || landed.current || read.loading) return;
    landed.current = true;
    focusSection(entry.section);
  }, [entry, read.loading]);

  useEffect(() => {
    if (enterOtherRun) runInput.current?.focus();
  }, [enterOtherRun]);

  function confirm(updated: Task, record: ManualReleaseRecord) {
    clearSaved(key); setPending(null); setMissing(false);
    setSelectedId(record.kind === 'handoff' ? record.id : record.handoffId);
    if (record.kind === 'handoff') { setPreparedBy(''); setReleaseContact(''); setRollbackPlan(''); }
    setNotice(record.kind === 'handoff' ? '业务发布交接已固定，未执行发布。'
      : record.observation.kind === 'observed' ? '已保存指定运行的历史回读，生产关联未核实。' : '已记录本次未读到可用结果，未确认外部运行。');
    onTaskUpdated(updated); read.reload();
  }

  async function submit(raw: unknown) {
    if (locked.current || readOnly) return;
    let command: ManualReleaseCommand;
    try { command = manualReleaseCommandSchema.parse(raw); }
    catch { setError('请核对必填内容、文字长度和明确的运行序号。'); return; }
    try { sessionStorage.setItem(key, JSON.stringify(command)); }
    catch { setError('浏览器无法保留本次请求，未发送。'); return; }
    locked.current = true;
    setBusy('submit'); setPending(command); setMissing(false); setError(''); setNotice('');
    try {
      const result = await api.submitManualRelease(task.id, command);
      confirm(result.task, result.record);
    } catch (cause) {
      if (!unknownResponse(cause)) { clearSaved(key); setPending(null); }
      setError(stage5Error(cause));
    } finally { locked.current = false; setBusy(null); }
  }

  async function checkReceipt() {
    if (!pending || locked.current) return;
    locked.current = true;
    setBusy('receipt'); setError(''); setMissing(false);
    try {
      const { task: updated, record } = await api.getManualReleaseReceipt(task.id, pending);
      if (record) confirm(updated, record);
      else setMissing(true);
    } catch (cause) { setError(stage5Error(cause)); }
    finally { locked.current = false; setBusy(null); }
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !ready) return;
    void submit({ kind: 'handoff', requestId: crypto.randomUUID(), version: task.version, expectedBasisDigest: ready.basisDigest,
      preparedBy, releaseContact, rollbackPlan });
  }

  const canReadback = selected && Boolean(data?.readableHandoffIds.includes(selected.id));
  function registerRun(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !canReadback || !selected) return;
    const { executionNumber, recordedBy, ...declared } = Object.fromEntries(new FormData(event.currentTarget));
    const declaration = Object.fromEntries(Object.entries(declared).filter(([, value]) => typeof value === 'string' && value.trim()));
    void submit({ kind: 'readback', version: task.version, requestId: crypto.randomUUID(), handoffId: selected.id,
      executionNumber, recordedBy, declaration });
  }

  const handoffForm = <form className="engineering-form" onSubmit={prepare}>
    <label className="form-field"><span>编制人（本机声明）</span><input required maxLength={200} disabled={disabled}
      value={preparedBy} onChange={event => setPreparedBy(event.target.value)} /></label>
    <label className="form-field"><span>发布联系人</span><input required maxLength={200} disabled={disabled}
      value={releaseContact} onChange={event => setReleaseContact(event.target.value)} /></label>
    <label className="form-field"><span>回退方案</span><textarea required rows={3} maxLength={10000} disabled={disabled}
      value={rollbackPlan} onChange={event => setRollbackPlan(event.target.value)} /></label>
    <div className="engineering-actions"><button className="button primary" type="submit" disabled={disabled}>固定业务发布交接</button></div>
  </form>;

  return <section className="release-panel" aria-label="业务发布交接">
    <div className="panel-heading"><div><h2>业务发布交接</h2><p>把已验收的成果及检查依据固定下来，交给现有流程中的发布负责人。</p></div>
      <button className="button" type="button" disabled={read.loading || Boolean(busy)} onClick={read.reload}><RefreshCw size={16} />刷新交接记录</button></div>
    <div className="release-boundary"><strong>交接和历史回读不代表生产发布</strong>
      <p>工作台不会通知联系人、启动发布或代人批准。任务版本与生产授权未核实。</p>
      {selected ? <button type="button" className="text-button" onClick={() => focusSection('results')}>
        查看交付结果与证据缺口 <ArrowRight size={14} /></button> : null}
    </div>
    {read.loading ? <p className="engineering-boundary" role="status">正在核对交接依据…</p> : null}
    {read.error || error ? <p className="form-error release-message" role="alert">{error || read.error}</p> : null}
    {notice ? <p className="release-notice" role="status">{notice}</p> : null}
    {pending && busy === 'submit' ? <p className="engineering-boundary" role="status">{pending.kind === 'readback' ? '正在查询指定历史运行…' : '正在固定业务发布交接…'}</p> : null}
    {pending && busy !== 'submit' ? <div className="uncertain-request"><p role="status">{busy === 'receipt' ? '正在核对原请求。' : '原请求回执需要核对。'} 请求 <code>{pending.requestId}</code></p>
      {missing ? <p>尚未查到已保存的回执。可以按原输入和标识重试。</p> : null}
      <div className="engineering-actions"><button type="button" className="button" disabled={Boolean(busy)} onClick={() => void checkReceipt()}>核对同一次请求</button>
        {missing && !readOnly ? <button type="button" className="button" disabled={Boolean(busy)} onClick={() => void submit(pending)}>按原请求重试</button> : null}</div>
    </div> : null}

    <section className="engineering-section"><h3 id="delivery-handoff-heading" tabIndex={-1}>1. 核对并固定交接</h3>
      {ready ? <><p className="form-description">{currentId ? '当前依据已有固定交接，可在下方核对或登记运行。' : '当前成果的回归、归档和逐项业务判断已核对。'}</p>
        <p className="record-labels"><span>成果 <code>{ready.basis.revisionId.slice(0, 8)}</code></span>
          <span>本机归档 <code>{ready.basis.artifactDigest.slice(0, 12)}</code></span><span>范围 {ready.basis.scopeVersion}</span></p>
        <BasisDetails basis={ready.basis} />
        {currentId ? <details className="engineering-details"><summary>另存一份交接</summary>
          <p>现有交接及其回读不会被覆盖。</p>{handoffForm}</details> : handoffForm}</> : fresh && data && data.gate.kind !== 'ready'
        ? <><ul className="release-limitations">{data.gate.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
          {!readOnly ? <div className="engineering-actions">
            <button type="button" className="button" onClick={() => onOpen('acceptance')}>任务验收</button>
            <button type="button" className="button" onClick={() => onOpen('engineering')}>检查与预览</button>
            <button type="button" className="button" onClick={() => onOpen('config')}>生效配置</button>
            <button type="button" className="button" onClick={() => onOpen('feedback')}>反馈与调查</button>
          </div> : null}</> : data ? <p className="engineering-boundary">当前依据待核实；下方保留已读取的交接历史。</p> : null}
    </section>

    <section className="engineering-section"><h3 id="delivery-readback-heading" tabIndex={-1}>2. Shipyard 历史回读</h3>
      {selected && data ? <>
        <label className="form-field"><span>选择固定交接</span><select value={selected.id} onChange={event => setSelectedId(event.target.value)}>
          {[...data.handoffs].reverse().map(item => <option key={item.id} value={item.id}>
            {item.id === currentId ? '当前' : fresh && data.gate.kind !== 'unknown' ? '历史' : '当前性待核实'} · 范围 {item.basis.scopeVersion} · {formatTime(item.createdAt)}
          </option>)}
        </select></label>
        <dl className="engineering-facts">
          <div><dt>交接记录</dt><dd><code>{selected.id}</code></dd></div>
          <div><dt>编制人及联系人（声明）</dt><dd>{selected.preparedBy} / {selected.releaseContact}</dd></div>
          <div><dt>回退方案（声明）</dt><dd className="preserve-lines">{selected.rollbackPlan}</dd></div>
          <div><dt>固定目标</dt><dd>{selected.basis.target.name} · {selected.basis.target.id}</dd></div>
        </dl>
        <BasisDetails basis={selected.basis} />
        <div className="engineering-actions"><button type="button" className="button" onClick={() => downloadReleaseHandoff(selected)}>
          <Download size={15} />下载这份交接</button></div>
        {canReadback ? <form key={recheck?.id ?? selected.id} className="engineering-form" onSubmit={registerRun}>
          <label className="form-field"><span>Shipyard 运行序号</span><input ref={runInput} name="executionNumber" required pattern="[1-9][0-9]{0,14}" inputMode="numeric" disabled={disabled}
            defaultValue={recheck?.executionNumber} readOnly={Boolean(recheck)} aria-describedby={recheck ? 'delivery-recheck-hint' : undefined} /></label>
          {recheck ? <div className="engineering-actions"><p className="form-hint" id="delivery-recheck-hint">已带入待复查的原运行。填写本次登记人后，再发起只读查询。</p>
            <button type="button" className="text-button" disabled={disabled} onClick={() => setEnterOtherRun(true)}>改查其他运行</button></div> : null}
          <label className="form-field"><span>回读登记人（本机声明）</span><input name="recordedBy" required maxLength={200} disabled={disabled} /></label>
          <details className="engineering-details"><summary>补充人工声明（选填）</summary>
            <label className="form-field"><span>外部执行人</span><input name="operator" maxLength={200} disabled={disabled} /></label>
            <label className="form-field"><span>外部执行时间（请注明时区）</span><input name="executedAt" maxLength={200} disabled={disabled} /></label>
            <label className="form-field"><span>提交引用</span><input name="commitRef" maxLength={256} disabled={disabled} /></label>
            <label className="form-field"><span>审批引用</span><input name="approvalRef" maxLength={1000} disabled={disabled} /></label>
          </details>
          <div className="engineering-actions"><button type="submit" className="button primary" disabled={disabled}><ArrowRight size={16} />查询并保存历史运行</button></div>
        </form> : <p className="engineering-boundary">{readOnly ? '任务已归档，只能查看已有记录。' : '原交接的目标无法核对，不能改查其他目标。'}</p>}
        <div className="record-list">{data.readbacks.filter(item => item.handoffId === selected.id).reverse()
          .map(item => <ReadbackRecord key={item.id} record={item} />)}</div>
      </> : <p className="engineering-boundary">固定第一份交接后，可绑定一个明确的外部历史运行。</p>}
    </section>
    <DeliveryOutcomePanel task={task} release={data} releaseFresh={fresh} selectedHandoffId={selected?.id}
      onRefresh={read.reload} onTaskUpdated={onTaskUpdated} />
  </section>;
}

function BasisDetails({ basis }: { basis: ReleaseHandoffBasis }) {
  return <details className="engineering-details"><summary>查看成果与检查依据</summary>
    <dl className="engineering-facts">
      <div><dt>成果 ID</dt><dd><code>{basis.revisionId}</code></dd></div>
      <div><dt>源码指纹</dt><dd><code>{basis.sourceDigest}</code></dd></div>
      <div><dt>固定回归 ID</dt><dd><code>{basis.verifyOperationId}</code></dd></div>
      <div><dt>归档构建 ID</dt><dd><code>{basis.buildOperationId}</code></dd></div>
      <div><dt>本机归档指纹</dt><dd><code>{basis.artifactDigest}</code></dd></div>
      <div><dt>项目配置与验收清单</dt><dd>配置 v{basis.binding.revision} · 清单 v{basis.checklistNumber} · {basis.judgments.length} 项通过</dd></div>
    </dl>
    <ul className="release-checks">{basis.judgments.map(item => <li key={item.id}><strong>{item.condition}</strong>
      <p>{item.judgedBy} · {item.rationale}</p><p>{item.evidence.map(ref => `${ref.title} · ${ref.id}`).join('；')}</p></li>)}</ul>
  </details>;
}

function ReadbackRecord({ record }: { record: Readback }) {
  const result = record.observation;
  return <article className="record release-cloud-detail">
    <h4>运行 {record.executionNumber} · {result.kind === 'observed' ? `历史运行${factLabel(result.facts.state)}` : '未读到可用结果'}</h4>
    <p className="engineering-boundary">只读查询时间：{formatTime(result.observedAt)}。不能证明任务已上线。</p>
    {result.kind === 'unavailable' ? <p className="release-message">{result.reason}</p> : <details className="engineering-details"><summary>查看 Shipyard 返回的事实</summary>
      <dl className="engineering-facts">
        <div><dt>历史运行引用</dt><dd><code>{result.facts.externalRef}</code></dd></div>
        <div><dt>原生状态</dt><dd>{result.facts.nativeStatus}</dd></div>
        <div><dt>来源提交候选（非实际 checkout）</dt><dd>{result.facts.sources.flatMap(source => source.commitCandidates).join('、') || '未提供'}</dd></div>
        <div><dt>外部记录的创建时间</dt><dd>{result.facts.createTime ? formatTime(result.facts.createTime) : '未提供'}</dd></div>
        <div><dt>历史人工门槛</dt><dd>{result.facts.gates.map(gate => `${gate.name} · ${gate.nativeStatus}`).join('、') || '未提供'}</dd></div>
        <div><dt>历史部署记录</dt><dd>{result.facts.deployments.map(deployment => `${deployment.changeOrderSn} · ${deployment.nativeStatus}`).join('、') || '未提供'}</dd></div>
        <div><dt>外部制品引用</dt><dd>{result.facts.deployments.flatMap(deployment => deployment.artifacts)
          .map(artifact => `${artifact.reference}（${artifact.immutable ? '包含不可变摘要' : '没有不可变摘要'}）`).join('、') || '未提供'}</dd></div>
      </dl></details>}
    <details className="engineering-details"><summary>查看人工声明</summary>
      <dl className="engineering-facts">
        <div><dt>回读登记人</dt><dd>{record.recordedBy}</dd></div>
        <div><dt>外部执行人</dt><dd>{record.declaration.operator || '未声明'}</dd></div>
        <div><dt>外部执行时间</dt><dd>{record.declaration.executedAt || '未声明'}</dd></div>
        <div><dt>提交引用</dt><dd>{record.declaration.commitRef || '未声明'}</dd></div>
        <div><dt>审批引用</dt><dd>{record.declaration.approvalRef || '未声明'}</dd></div>
      </dl></details>
  </article>;
}
