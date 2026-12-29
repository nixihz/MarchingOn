import { useCallback, useState } from 'react';
import { api } from '../../api';
import type { KnowledgeSource } from '../../types';
import { EmptyState, formatTime } from '../shared';
import { Facts, Field, RawDetails, ReadStatus, WriteStatus, fingerprint, requestId, useRead, useWrite } from './shared';

const labels: Record<KnowledgeSource['status'], string> = {
  unreviewed: '待评审', current: '当前版本已评审', changed: '来源已变化', unavailable: '不可读取',
  expired: '评审已到期', 'needs-update': '需要更新', withdrawn: '已撤回',
};
const originLabel = (value: string) => value === 'workspace' ? 'workspace 共用资料' : value === 'project' ? '当前项目资料' : value;

export function KnowledgePanel({ canEdit, onOpenTask }: { canEdit: boolean; onOpenTask: (id: string) => void }) {
  const load = useCallback((signal: AbortSignal) => api.getKnowledge(signal), []);
  const read = useRead(load);
  const [selectedId, setSelectedId] = useState('');
  const source = read.data?.sources.find(item => item.id === selectedId) || read.data?.sources[0];
  return <>
    <div className="panel-heading"><div><h2>知识维护</h2><p>{canEdit ? '先采集固定来源，再针对该次内容评审。可读取不代表内容已核对。' : '当前项目角色可查看知识来源、评审和使用记录。'}</p></div><ReadStatus {...read} /></div>
    {read.data?.sources.length ? <div className="reuse-split">
      <nav className="reuse-list" aria-label="知识来源">
        {read.data.sources.map(item => <button key={item.id} type="button" aria-current={source?.id === item.id ? 'true' : undefined}
          onClick={() => setSelectedId(item.id)}><strong>{item.title}</strong><span>{labels[item.status]}</span><small>{originLabel(item.origin)} · {fingerprint(item.sha256)}</small></button>)}
      </nav>
      {source ? <KnowledgeDetail key={source.id} source={source} canEdit={canEdit} unavailable={Boolean(read.error) || read.loading} onReload={read.reload} onOpenTask={onOpenTask} /> : null}
    </div> : !read.loading ? <EmptyState title="尚未登记知识来源">只有服务端登记的来源可以采集；不会读取表单输入的任意文件。</EmptyState> : null}
  </>;
}

function KnowledgeDetail({ source, canEdit, unavailable, onReload, onOpenTask }: {
  source: KnowledgeSource; canEdit: boolean; unavailable: boolean; onReload: () => void; onOpenTask: (id: string) => void;
}) {
  const [decision, setDecision] = useState<'approved' | 'needs-update' | 'withdrawn'>('approved');
  const [maintainer, setMaintainer] = useState(source.maintainer || '');
  const [reviewer, setReviewer] = useState('');
  const [reason, setReason] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [summary, setSummary] = useState('');
  const [evidence, setEvidence] = useState('');
  const [kind, setKind] = useState('missing');
  const loadImpact = useCallback((signal: AbortSignal) => api.getKnowledgeImpact(source.id, signal), [source.id, source.version]);
  const impact = useRead(loadImpact);
  const write = useWrite(`knowledge:${source.id}`, async (action, input) => {
    if (action === '采集来源') await api.captureKnowledge(source.id, input as Parameters<typeof api.captureKnowledge>[1]);
    if (action === '提交评审') await api.reviewKnowledge(source.id, input as Parameters<typeof api.reviewKnowledge>[1]);
    if (action === '登记维护建议') await api.proposeKnowledge(source.id, input as Parameters<typeof api.proposeKnowledge>[1]);
    onReload();
  });
  const disabled = unavailable || write.busy || Boolean(write.pending);
  const observation = source.currentObservation;
  const canReview = observation && observation.sha256 === source.sha256 && source.available;
  return <div className="reuse-detail">
    <header className="record-heading"><h3>{source.title}</h3><span className={`result ${source.status === 'current' ? 'result-pass' : 'result-unverified'}`}>{labels[source.status]}</span></header>
    <Facts items={[['来源', source.path], ['资料归属', originLabel(source.origin)], ['当前内容指纹', source.sha256 || source.error || '不可读取'],
      ['维护者声明', source.maintainer || '待登记'], ['修订', source.version]]} />
    {source.reasons?.length ? <ul className="warning-list">{source.reasons.map((item, i) => <li key={i}>{item}</li>)}</ul> : null}
    {canEdit && <WriteStatus write={write} />}
    <section className="reuse-section"><h4>{canEdit ? '1. 固定本次来源' : '来源采集'}</h4><p className="form-hint">采集只保存该来源的事实，不改变原始资料。</p>
      <button type="button" className="button" disabled={!canEdit || disabled || !source.available}
        onClick={() => void write.execute('采集来源', { version: source.version, requestId: requestId() })}>{write.busy ? '处理中…' : '采集当前来源'}</button>
      {observation ? <p className="reuse-caption">当前采集 {observation.id} · {fingerprint(observation.sha256)} · {formatTime(observation.createdAt)}</p> : null}
    </section>
    {canEdit && <form className="reuse-section" onSubmit={event => {
      event.preventDefault();
      if (disabled || !canReview) return;
      void write.execute('提交评审', {
        version: source.version, requestId: requestId(), observationId: observation.id, decision,
        reason, maintainer, reviewer, ...(expiresAt ? { expiresAt: new Date(expiresAt).toISOString() } : {}),
      });
    }}>
      <h4>2. 评审固定内容</h4><p className="form-hint">{canReview ? '结论只适用于上面的内容指纹。维护者与评审人均为本机声明。' : '请先采集当前可读取的来源，旧采集不能用于本次评审。'}</p>
      <div className="form-columns"><Field label="评审结论"><select value={decision} onChange={event => setDecision(event.target.value as typeof decision)}>
        <option value="approved">通过当前版本</option><option value="needs-update">需要更新</option><option value="withdrawn">撤回使用</option>
      </select></Field><Field label="评审人声明"><input required value={reviewer} onChange={event => setReviewer(event.target.value)} /></Field></div>
      <div className="form-columns"><Field label="维护者声明"><input required={decision === 'approved'} value={maintainer} onChange={event => setMaintainer(event.target.value)} /></Field>
        <Field label="评审有效期" hint="通过时必填；到期后需重新核对。"><input required={decision === 'approved'} type="datetime-local" value={expiresAt} onChange={event => setExpiresAt(event.target.value)} /></Field></div>
      <Field label="适用范围与评审依据"><textarea required rows={3} value={reason} onChange={event => setReason(event.target.value)} placeholder="说明哪些内容已核对、用于什么场景，以及核对依据。" /></Field>
      <button type="submit" className="button primary" disabled={disabled || !canReview}>提交评审</button>
    </form>}
    {canEdit && <details className="reuse-section"><summary>登记维护建议</summary>
      <form className="reuse-inner-form" onSubmit={event => { event.preventDefault(); if (observation) void write.execute('登记维护建议', {
        version: source.version, requestId: requestId(), observationId: observation.id, kind, summary, evidence,
      }); }}>
        <Field label="建议类型"><select value={kind} onChange={event => setKind(event.target.value)}>
          <option value="missing">补充缺失内容</option><option value="conflict">解决内容冲突</option><option value="changed">更新变化内容</option><option value="experience">沉淀实践经验</option>
        </select></Field>
        <Field label="维护建议"><textarea rows={3} required value={summary} onChange={event => setSummary(event.target.value)} /></Field>
        <Field label="依据"><textarea rows={2} value={evidence} onChange={event => setEvidence(event.target.value)} /></Field>
        <button type="submit" className="button" disabled={disabled || !observation}>登记维护建议</button>
      </form>
    </details>}
    <section className="reuse-section"><h4>使用关系</h4>
      {impact.error ? <p className="form-error" role="alert">{impact.error}</p> : null}
      {impact.data?.references.length ? impact.data.references.map(ref => <div className="reuse-reference" key={`${ref.taskId}:${ref.bundleId}`}>
        <button type="button" className="text-button" onClick={() => onOpenTask(ref.taskId)}>打开关联任务</button>
        <span>上下文 {ref.bundleId} · {ref.sourceStale ? '来源已变化' : '来源指纹匹配'} · {ref.scopeStale ? '任务范围已变化' : '任务范围匹配'}</span>
      </div>) : <p className="form-hint">{impact.loading ? '正在读取引用…' : '尚无已保存的上下文包引用。'}</p>}
    </section>
    <RawDetails title={`历史采集与评审（${source.reviews.length} 次评审）`} value={{ observations: source.observations, reviews: source.reviews, proposals: source.proposals }} />
  </div>;
}
