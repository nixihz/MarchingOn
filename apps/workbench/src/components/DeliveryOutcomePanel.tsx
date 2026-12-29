import { useCallback, useRef, useState, type FormEvent } from 'react';
import { Check, RefreshCw } from 'lucide-react';
import {
  deliveryOutcomeCommandSchema, type DeliveryOutcomeCommand, type DeliveryOutcome,
} from '../../contracts/delivery-outcome.ts';
import type { ManualReleaseView } from '../../contracts/manual-release.ts';
import { api } from '../api';
import { projectKey } from '../project-scope';
import { deliveryProgressPresentation } from '../../contracts/delivery-progress.ts';
import type { Task } from '../types';
import { useRead } from './reuse/shared';
import { formatTime } from './shared';
import { clearSaved, factLabel, loadSaved, stage5Error, unknownResponse } from './stage5-shared';

type ExecutionStatus = DeliveryOutcomeCommand['execution']['status'];
type OnlineStatus = DeliveryOutcomeCommand['onlineAcceptance']['status'];
type AdoptionStatus = DeliveryOutcomeCommand['adoption']['status'];
type VersionMatchStatus = NonNullable<DeliveryOutcomeCommand['versionMatch']>['status'];

const executionLabels: Record<ExecutionStatus, string> = {
  succeeded: '已执行成功', failed: '执行失败', unknown: '未核实',
};
const onlineLabels: Record<OnlineStatus, string> = {
  passed: '线上验收通过', failed: '线上验收未通过', unknown: '线上结果未知',
};
const adoptionLabels: Record<AdoptionStatus, string> = {
  adopted: '已实际采用', not_adopted: '尚未采用', unknown: '采用情况未知',
};
const versionMatchLabels: Record<VersionMatchStatus, string> = {
  matched: '人工报告对应', mismatched: '人工报告不一致', unknown: '版本对应未知',
};
const emptyForm = {
  recordedBy: '', readbackId: '', executionStatus: 'unknown' as ExecutionStatus,
  operator: '', executedAt: '', systemRef: '', executionNote: '',
  versionMatchStatus: 'unknown' as VersionMatchStatus, versionSource: '', versionObject: '',
  versionValue: '', versionObservedAt: '', versionEvidence: '',
  onlineStatus: 'unknown' as OnlineStatus, verifiedBy: '', observedAt: '', onlineEvidence: '',
  adoptionStatus: 'unknown' as AdoptionStatus, owner: '', adoptionObservedAt: '', adoptionEvidence: '',
  feedbackIncidentId: '', feedbackNote: '',
};
const pendingKey = (taskId: string) => projectKey(`marchingon.delivery-outcome.v1.${taskId}`);
type OutcomeForm = typeof emptyForm;

function loadCommand(key: string) {
  const saved = loadSaved<unknown>(key);
  if (!saved) return null;
  try { return deliveryOutcomeCommandSchema.parse(saved); } catch { return null; }
}

function outcomeDescription(outcome: DeliveryOutcome) {
  return `${executionLabels[outcome.execution.status]} · ${versionMatchLabels[outcome.versionMatch?.status ?? 'unknown']} · ${onlineLabels[outcome.onlineAcceptance.status]} · ${adoptionLabels[outcome.adoption.status]}`;
}

export function DeliveryOutcomePanel({ task, release, releaseFresh, selectedHandoffId, onRefresh, onTaskUpdated }: {
  task: Task; release: ManualReleaseView | null; releaseFresh: boolean; selectedHandoffId: string | undefined;
  onRefresh: () => void; onTaskUpdated: (task: Task) => void;
}) {
  const key = pendingKey(task.id);
  const [draft, setDraft] = useState<{ handoffId: string; fields: OutcomeForm } | null>(null);
  const [pending, setPending] = useState<DeliveryOutcomeCommand | null>(() => loadCommand(key));
  const [busy, setBusy] = useState<'submit' | 'receipt' | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const lock = useRef(false);
  const read = useRead(useCallback(async (signal: AbortSignal) => {
    const [outcomes, incidents] = await Promise.all([
      api.getDeliveryOutcomes(task.id, signal), api.getIncidents(task.id, signal),
    ]);
    if (outcomes.taskVersion !== task.version && !signal.aborted) {
      const updated = await api.getTask(task.id);
      if (!signal.aborted) onTaskUpdated(updated);
    }
    return { outcomes, incidents };
  }, [task.id, task.version, onTaskUpdated]));
  const data = read.data;
  const selectedHandoff = release?.handoffs.find(item => item.id === selectedHandoffId);
  const handoffReadbacks = release?.readbacks.filter(item => item.handoffId === selectedHandoffId) ?? [];
  const latestByRun = new Map(handoffReadbacks.map(item => [item.executionNumber, item]));
  const readbackOptions = handoffReadbacks.filter(item => latestByRun.get(item.executionNumber) === item);
  const history = data?.outcomes.outcomes.filter(item => item.handoffId === selectedHandoffId).reverse() ?? [];
  const [selectedOutcome, ...earlierOutcomes] = history;
  const incidents = data?.incidents.incidents ?? [];
  const fresh = Boolean(data && data.outcomes.taskVersion === task.version && !read.loading && !read.error);
  const readOnly = Boolean(task.status === 'archived' || data?.outcomes.readOnly);
  const coherent = fresh && releaseFresh && data?.outcomes.currentHandoffId === release?.currentHandoffId;
  const disabled = !coherent || readOnly || Boolean(busy) || Boolean(pending) || !selectedHandoff;
  const form = draft && draft.handoffId === selectedHandoffId ? draft.fields : null;
  const progress = coherent && (!selectedHandoff || data?.outcomes.currentHandoffId === selectedHandoffId)
    ? data?.outcomes.progress : null;

  function openDraft() {
    if (disabled || !selectedHandoff) return;
    const previous = selectedOutcome;
    const boundReadback = handoffReadbacks.find(item => item.id === previous?.readbackId);
    const latest = boundReadback ? latestByRun.get(boundReadback.executionNumber) : previous ? undefined : readbackOptions.at(-1);
    const sameObservation = !boundReadback || boundReadback.id === latest?.id || (boundReadback.observation.kind === 'observed'
      && latest?.observation.kind === 'observed' && boundReadback.observation.facts.providerDigest === latest.observation.facts.providerDigest);
    const readbackId = latest?.id ?? '';
    const fields: OutcomeForm = previous && sameObservation ? {
      recordedBy: '', readbackId,
      executionStatus: previous.execution.status, operator: previous.execution.operator,
      executedAt: previous.execution.executedAt, systemRef: previous.execution.systemRef, executionNote: previous.execution.note,
      versionMatchStatus: previous.versionMatch?.status ?? 'unknown',
      versionSource: previous.versionMatch?.source ?? '', versionObject: previous.versionMatch?.object ?? '',
      versionValue: previous.versionMatch?.version ?? '', versionObservedAt: previous.versionMatch?.observedAt ?? '',
      versionEvidence: previous.versionMatch?.evidence ?? '',
      onlineStatus: previous.onlineAcceptance.status, verifiedBy: previous.onlineAcceptance.verifiedBy,
      observedAt: previous.onlineAcceptance.observedAt, onlineEvidence: previous.onlineAcceptance.evidence,
      adoptionStatus: previous.adoption.status, owner: previous.adoption.owner,
      adoptionObservedAt: previous.adoption.observedAt, adoptionEvidence: previous.adoption.evidence,
      feedbackIncidentId: previous.feedback.incidentId ?? '', feedbackNote: previous.feedback.note,
    } : { ...emptyForm, readbackId };
    setDraft({ handoffId: selectedHandoff.id, fields });
    setNotice(''); setError('');
  }

  function setField<Field extends keyof OutcomeForm>(field: Field, value: OutcomeForm[Field]) {
    setDraft(current => current && current.handoffId === selectedHandoffId
      ? { ...current, fields: { ...current.fields, [field]: value } } : current);
  }

  function selectReadback(readbackId: string) {
    setDraft(current => current && current.handoffId === selectedHandoffId
      ? { ...current, fields: { ...emptyForm, recordedBy: current.fields.recordedBy, readbackId } } : current);
  }

  function confirmed(updated: Task, outcome: DeliveryOutcome) {
    clearSaved(key);
    setPending(null);
    setMissing(false);
    setDraft(current => current?.handoffId === outcome.handoffId ? null : current);
    setNotice('线上验收与采用记录已保存。它仍是人工声明，未改变外部发布系统。');
    onTaskUpdated(updated);
    read.reload();
  }

  async function submit(raw: unknown) {
    if (lock.current || readOnly) return;
    let command: DeliveryOutcomeCommand;
    try { command = deliveryOutcomeCommandSchema.parse(raw); }
    catch { setError('请核对交付结果的必填内容、时间、发布系统记录和反馈去向。'); return; }
    try { sessionStorage.setItem(key, JSON.stringify(command)); }
    catch { setError('浏览器无法保留本次请求，未发送。'); return; }
    lock.current = true;
    setBusy('submit'); setPending(command); setMissing(false); setError(''); setNotice('');
    try {
      const result = await api.submitDeliveryOutcome(task.id, command);
      confirmed(result.task, result.outcome);
    } catch (cause) {
      if (!unknownResponse(cause)) { clearSaved(key); setPending(null); }
      setError(stage5Error(cause));
    } finally { lock.current = false; setBusy(null); }
  }

  async function checkReceipt() {
    if (!pending || lock.current) return;
    lock.current = true;
    setBusy('receipt'); setError(''); setMissing(false);
    try {
      const result = await api.getDeliveryOutcomeReceipt(task.id, pending);
      if (result.outcome) confirmed(result.task, result.outcome);
      else setMissing(true);
    } catch (cause) { setError(stage5Error(cause)); }
    finally { lock.current = false; setBusy(null); }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !selectedHandoff || !form) return;
    void submit({
      version: task.version, requestId: crypto.randomUUID(), handoffId: selectedHandoff.id,
      readbackId: form.readbackId || null, recordedBy: form.recordedBy,
      execution: { status: form.executionStatus, operator: form.operator, executedAt: form.executedAt,
        systemRef: form.systemRef, note: form.executionNote },
      versionMatch: { status: form.versionMatchStatus, source: form.versionSource, object: form.versionObject,
        version: form.versionValue, observedAt: form.versionObservedAt, evidence: form.versionEvidence },
      onlineAcceptance: { status: form.onlineStatus, verifiedBy: form.verifiedBy,
        observedAt: form.observedAt, evidence: form.onlineEvidence },
      adoption: { status: form.adoptionStatus, owner: form.owner,
        observedAt: form.adoptionObservedAt, evidence: form.adoptionEvidence },
      feedback: { kind: form.feedbackIncidentId ? 'incident' : 'none',
        incidentId: form.feedbackIncidentId || null, note: form.feedbackNote },
    });
  }

  const selectedReadback = readbackOptions.find(item => item.id === form?.readbackId);
  const executionMatches = selectedReadback?.observation.kind === 'observed'
    && selectedReadback.observation.facts.state === form?.executionStatus;
  const canSave = form && form.recordedBy.trim()
    && (!form.readbackId || selectedReadback)
    && (form.executionStatus === 'unknown' ? form.executionNote.trim()
      : executionMatches && form.operator.trim() && form.executedAt.trim() && form.systemRef.trim())
    && form.versionEvidence.trim() && (form.versionMatchStatus === 'unknown'
      || (form.versionSource.trim() && form.versionObject.trim() && form.versionValue.trim() && form.versionObservedAt.trim()))
    && form.onlineEvidence.trim() && (form.onlineStatus === 'unknown' || (form.verifiedBy.trim() && form.observedAt.trim()))
    && form.adoptionEvidence.trim() && (form.adoptionStatus === 'unknown' || (form.owner.trim() && form.adoptionObservedAt.trim()))
    && (!form.feedbackIncidentId || form.feedbackNote.trim());

  return <section className="engineering-section delivery-outcome-section" aria-label="线上验收与采用">
    <div className="panel-heading"><div><h3 id="delivery-results-heading" tabIndex={-1}>3. 线上验收与实际采用</h3>
      <p>请发布负责人登记执行与版本依据。请业务负责人分别登记验收和采用情况。</p></div>
      <button className="button" type="button" disabled={read.loading || Boolean(busy)} onClick={() => { onRefresh(); read.reload(); }}>
        <RefreshCw size={15} />{read.loading ? '正在读取…' : '刷新登记结果'}</button></div>
    {progress ? <div className="release-boundary" role="status"><strong>{deliveryProgressPresentation[progress.kind].label}</strong>
      <ul>{progress.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul>
    </div> : null}
    {read.error ? <p className="form-error release-message" role="alert">{read.error}</p> : null}
    {error ? <p className="form-error release-message" role="alert">{error}</p> : null}
    {notice ? <p className="release-notice" role="status">{notice}</p> : null}
    {pending && busy === 'submit' ? <p className="engineering-boundary" role="status">正在保存线上验收与采用记录…</p> : null}
    {pending && busy !== 'submit' ? <div className="uncertain-request"><p role="status">原请求回执需要核对。请求 <code>{pending.requestId}</code></p>
      {missing ? <p>尚未查到已保存的回执，可以按原输入和标识重试。</p> : null}
      <div className="engineering-actions"><button type="button" className="button" disabled={Boolean(busy)} onClick={() => void checkReceipt()}>核对同一次请求</button>
        {missing && !readOnly ? <button type="button" className="button" disabled={Boolean(busy)} onClick={() => void submit(pending)}>按原请求重试</button> : null}</div>
    </div> : null}
    {!selectedHandoff ? <p className="engineering-boundary">先固定一份业务发布交接，再记录外部执行、线上验收和实际采用。</p> : <>
      <p className="engineering-boundary">所选交接 <code>{selectedHandoff.id.slice(0, 8)}</code> · 成果 <code>{selectedHandoff.basis.revisionId.slice(0, 8)}</code>
        {coherent && !progress ? ' · 历史结果，不计入当前任务。' : !coherent ? ' · 当前性待核实。' : null}</p>
      {selectedOutcome ? <OutcomeRecord outcome={selectedOutcome} /> : null}
      {earlierOutcomes.length ? <details className="engineering-details"><summary>查看更早的交付结果（{earlierOutcomes.length}）</summary>
        {earlierOutcomes.map(outcome => <OutcomeRecord key={outcome.id} outcome={outcome} />)}
      </details> : null}
      {readOnly ? <p className="engineering-boundary">任务已归档，只保留可查记录。</p> : !form
        ? <div className="engineering-actions"><button className="button primary" type="button" disabled={disabled} onClick={openDraft}>
          {selectedOutcome ? '补充交付结果' : '登记交付结果'}</button></div>
        : <form className="engineering-form delivery-outcome-form" onSubmit={save}>
        <label className="form-field"><span>结果登记人</span><input required maxLength={200} disabled={disabled}
          value={form.recordedBy} onChange={event => setField('recordedBy', event.target.value)} /></label>
        <label className="form-field"><span>绑定外部历史回读</span><select value={form.readbackId} disabled={disabled}
          onChange={event => selectReadback(event.target.value)}>
          <option value="">不绑定可用回读</option>
          {readbackOptions.map(item => <option key={item.id} value={item.id}>
            运行 {item.executionNumber} · {item.observation.kind === 'observed' ? factLabel(item.observation.facts.state) : '未读到结果'}
          </option>)}
        </select></label>
        <p className="form-hint">{form.readbackId && !selectedReadback ? '所选回读已有更新。请重新选择。' : null}
          改选回读会清空待提交的结果字段，已保存的记录不变。</p>
        <fieldset disabled={disabled}><legend>实际执行</legend>
          <label className="form-field"><span>执行结果</span><select aria-label="执行结果" value={form.executionStatus}
            onChange={event => setField('executionStatus', event.target.value as ExecutionStatus)}>
            {Object.entries(executionLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label className="form-field"><span>实际执行人</span><input maxLength={200} value={form.operator} onChange={event => setField('operator', event.target.value)} /></label>
          <label className="form-field"><span>实际执行时间（请注明时区）</span><input maxLength={200} value={form.executedAt} onChange={event => setField('executedAt', event.target.value)} /></label>
          <label className="form-field"><span>发布系统记录</span><input maxLength={1000} value={form.systemRef} onChange={event => setField('systemRef', event.target.value)} placeholder="变更单、发布单或系统记录编号" /></label>
          <label className="form-field"><span>执行结果说明</span><textarea rows={2} maxLength={5000} required={form.executionStatus === 'unknown'} value={form.executionNote} onChange={event => setField('executionNote', event.target.value)} /></label>
          {form.executionStatus !== 'unknown' && !executionMatches ? <p className="form-hint">请选取该运行的最新可用回读，并核对执行状态。</p> : null}
        </fieldset>
        <fieldset disabled={disabled}><legend>线上版本对应核验</legend>
          <p className="form-description">登记能追溯到这份交接的外部依据。工作台不会把人工报告视为生产核验。</p>
          <label className="form-field"><span>版本对应结果</span><select aria-label="版本对应结果" value={form.versionMatchStatus}
            onChange={event => setField('versionMatchStatus', event.target.value as VersionMatchStatus)}>
            {Object.entries(versionMatchLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          {form.versionMatchStatus !== 'unknown' ? <><label className="form-field"><span>版本对应来源</span><input maxLength={500} value={form.versionSource}
            onChange={event => setField('versionSource', event.target.value)} placeholder="发布系统、线上观测或业务记录来源" /></label>
          <label className="form-field"><span>版本对应对象</span><input maxLength={500} value={form.versionObject}
            onChange={event => setField('versionObject', event.target.value)} placeholder="服务、环境、页面或实际使用对象" /></label>
          <label className="form-field"><span>线上版本或制品标识</span><input maxLength={500} value={form.versionValue}
            onChange={event => setField('versionValue', event.target.value)} placeholder="不可变制品摘要、版本号或可核对的线上标识" /></label>
          <label className="form-field"><span>版本对应核对时间（请注明时区）</span><input maxLength={200} value={form.versionObservedAt}
            onChange={event => setField('versionObservedAt', event.target.value)} /></label></> : null}
          <label className="form-field"><span>版本对应核对依据</span><textarea rows={2} maxLength={5000} required value={form.versionEvidence}
            onChange={event => setField('versionEvidence', event.target.value)} placeholder="写清交接成果、线上版本和核对结果之间的关系。" /></label>
        </fieldset>
        <fieldset disabled={disabled}><legend>线上验收</legend>
          <label className="form-field"><span>线上验收结果</span><select aria-label="线上验收结果" value={form.onlineStatus}
            onChange={event => setField('onlineStatus', event.target.value as OnlineStatus)}>
            {Object.entries(onlineLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label className="form-field"><span>线上验收人</span><input maxLength={200} value={form.verifiedBy} onChange={event => setField('verifiedBy', event.target.value)} /></label>
          <label className="form-field"><span>线上观察时间（请注明时区）</span><input maxLength={200} value={form.observedAt} onChange={event => setField('observedAt', event.target.value)} /></label>
          <label className="form-field"><span>线上验收依据</span><textarea rows={2} maxLength={5000} required value={form.onlineEvidence} onChange={event => setField('onlineEvidence', event.target.value)} placeholder="写清实际用户、场景、结果或未知原因。" /></label>
        </fieldset>
        <fieldset disabled={disabled}><legend>实际采用</legend>
          <label className="form-field"><span>采用结果</span><select aria-label="采用结果" value={form.adoptionStatus}
            onChange={event => setField('adoptionStatus', event.target.value as AdoptionStatus)}>
            {Object.entries(adoptionLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
          <label className="form-field"><span>采用责任人</span><input maxLength={200} value={form.owner} onChange={event => setField('owner', event.target.value)} /></label>
          <label className="form-field"><span>采用观察时间（请注明时区）</span><input maxLength={200} value={form.adoptionObservedAt} onChange={event => setField('adoptionObservedAt', event.target.value)} /></label>
          <label className="form-field"><span>采用依据</span><textarea rows={2} maxLength={5000} required value={form.adoptionEvidence} onChange={event => setField('adoptionEvidence', event.target.value)} placeholder="写清谁已经使用、采用范围或尚未采用的原因。" /></label>
        </fieldset>
        <fieldset disabled={disabled}><legend>后续反馈</legend>
          <label className="form-field"><span>关联反馈问题（选填）</span><select aria-label="关联反馈问题" value={form.feedbackIncidentId}
            onChange={event => setField('feedbackIncidentId', event.target.value)}>
            <option value="">暂不关联</option>
            {incidents.map(incident => <option key={incident.id} value={incident.id}>{incident.title} · {incident.status === 'open' ? '待处理' : '已处理'}</option>)}
          </select></label>
          <label className="form-field"><span>反馈去向说明</span><textarea rows={2} maxLength={5000} value={form.feedbackNote}
            onChange={event => setField('feedbackNote', event.target.value)} placeholder="关联反馈时说明它如何回到原任务或关联任务。" /></label>
        </fieldset>
        <div className="engineering-actions"><button className="button primary" type="submit" disabled={disabled || !canSave}>
          <Check size={15} />保存线上验收与采用记录</button>
          <button className="button" type="button" disabled={Boolean(busy) || Boolean(pending)} onClick={() => setDraft(null)}>取消编辑</button></div>
      </form>}
    </>}
  </section>;
}

function OutcomeRecord({ outcome }: { outcome: DeliveryOutcome }) {
  const { execution, versionMatch, onlineAcceptance, adoption, feedback } = outcome;
  return <article className="record delivery-outcome-summary">
    <div className="record-heading"><h4>交付结果登记</h4><span className="result result-unverified">人工声明</span></div>
    <p>{outcomeDescription(outcome)}</p>
    <p className="engineering-boundary">登记人 {outcome.recordedBy} · {formatTime(outcome.createdAt)}</p>
    <details className="engineering-details"><summary>查看声明与来源</summary>
      <dl className="engineering-facts">
        <div><dt>执行人与发布记录</dt><dd>{[execution.operator, execution.executedAt, execution.systemRef, execution.note].filter(Boolean).join(' · ') || '未登记'}</dd></div>
        <div><dt>线上版本依据</dt><dd>{versionMatch
          ? [versionMatch.source, versionMatch.object, versionMatch.version, versionMatch.observedAt, versionMatch.evidence].filter(Boolean).join(' · ')
          : '未登记版本对应。'}</dd></div>
        <div><dt>线上验收依据</dt><dd>{[onlineAcceptance.verifiedBy, onlineAcceptance.observedAt, onlineAcceptance.evidence].filter(Boolean).join(' · ')}</dd></div>
        <div><dt>采用依据</dt><dd>{[adoption.owner, adoption.observedAt, adoption.evidence].filter(Boolean).join(' · ')}</dd></div>
        <div><dt>反馈去向</dt><dd>{feedback.incidentId ? <code>{feedback.incidentId}</code> : '未关联问题'}{feedback.note ? ` · ${feedback.note}` : ''}</dd></div>
      </dl>
    </details>
  </article>;
}
