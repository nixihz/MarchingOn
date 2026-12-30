import { useCallback, useState } from 'react';
import { Plus } from 'lucide-react';
import { api, request } from '../../api';
import { pageProjectId } from '../../project-scope';
import type { KnowledgeSource } from '../../types';
import { integer, requestIdSchema, s, text } from '../../../contracts/codec';
import { EmptyState, formatTime } from '../shared';
import { Facts, Field, RawDetails, ReadStatus, WriteStatus, fingerprint, requestId, useRead, useWrite } from './shared';
import { MaintenanceDialog, MaintenanceReason, reasonInput } from './MaintenanceDialog';

const labels: Record<KnowledgeSource['status'], string> = {
  unreviewed: '待评审', current: '当前版本已评审', changed: '来源已变化', unavailable: '不可读取',
  expired: '评审已到期', 'needs-update': '需要更新', withdrawn: '已撤回', conflict: '存在冲突',
};
const originLabel = (value: string) => value === 'workspace' ? 'workspace 共用资料' : value === 'project' ? '当前项目资料' : value;
type DocumentAction = { kind: 'create' } | { kind: 'edit' | 'delete'; source: KnowledgeSource };
const documentFields = { title: text(200), content: s.string, requestId: requestIdSchema };
const newDocument = s.object(documentFields, true);
const revision = s.object({ ...documentFields, version: integer(1) }, true);

export function KnowledgePanel({ canEdit, canReport, onOpenTask }: { canEdit: boolean; canReport: boolean; onOpenTask: (id: string) => void }) {
  const load = useCallback((signal: AbortSignal) => api.getKnowledge(signal), []);
  const read = useRead(load);
  const [selectedId, setSelectedId] = useState(() => new URLSearchParams(location.search).get('source') ?? '');
  const [action, setAction] = useState<DocumentAction | null>(null);
  const source = read.data?.sources.find(item => item.id === selectedId) || read.data?.sources[0];
  const unavailable = Boolean(read.error) || read.loading;
  return <>
    <div className="panel-heading"><div><h2>知识维护</h2><p>{canEdit ? '新建项目文档，或采集已接入的资料。核对原文后，按当前修订评审。' : '当前项目角色可查看知识来源、评审和使用记录。'}</p></div><ReadStatus {...read} /></div>
    {(canEdit || read.data?.sources.length) ? <div className="reuse-split">
      <nav className="reuse-list" aria-label="知识来源">
        {canEdit && <button className="reuse-create" type="button" aria-label="新建项目文档" disabled={unavailable} onClick={() => setAction({ kind: 'create' })}>
          <strong><Plus size={16} />新建项目文档</strong><small>保存原文后可提交评审。</small>
        </button>}
        {read.data?.sources.map(item => <button key={item.id} type="button" aria-current={source?.id === item.id ? 'true' : undefined}
          onClick={() => setSelectedId(item.id)}><strong>{item.title}</strong><span>{labels[item.status]}</span><small>{originLabel(item.origin)} · {fingerprint(item.sha256)}</small></button>)}
      </nav>
      {source ? <KnowledgeDetail key={source.id} source={source} canEdit={canEdit} canReport={canReport} unavailable={unavailable} onReload={read.reload}
        onAction={setAction} onOpenTask={onOpenTask} />
        : !read.loading && <EmptyState title="尚未登记知识来源">新建一份项目文档，或到「项目接入」关联只读资料。</EmptyState>}
    </div> : !read.loading ? <EmptyState title="尚未登记知识来源">请联系项目维护者登记资料。</EmptyState> : null}
    {canEdit && action && <DocumentDialog action={action} onClose={() => setAction(null)} onSaved={id => {
      setAction(null); setSelectedId(id ?? ''); read.reload();
    }} />}
  </>;
}

function DocumentDialog({ action, onClose, onSaved }: {
  action: DocumentAction; onClose: () => void; onSaved: (sourceId?: string) => void;
}) {
  const source = action.kind === 'create' ? undefined : action.source;
  const deleting = action.kind === 'delete';
  const loadOriginal = action.kind === 'edit' && source?.status !== 'withdrawn' && source?.status !== 'conflict';
  const read = useRead(useCallback(async (signal: AbortSignal) => {
    if (!loadOriginal || !source) return null;
    const current = await api.getKnowledgeContent(source.id, signal);
    if (current.source.version !== source.version) throw new Error('文档已变化。请取消，刷新记录后再编辑。');
    return current.content;
  }, [loadOriginal, source]));
  const write = useWrite(`knowledge-document:${action.kind}:${source?.id ?? 'new'}`, async (_operation, input) => {
    if (deleting && source) {
      await api.deleteKnowledgeDocument(source.id, reasonInput.parse(input));
      onSaved();
    } else if (source) {
      const { version, ...document } = revision.parse(input);
      const result = await api.saveKnowledgeDocument(document, { id: source.id, version });
      onSaved(result.observation.sourceId);
    } else {
      const result = await api.saveKnowledgeDocument(newDocument.parse(input));
      onSaved(result.observation.sourceId);
    }
  });
  const title = deleting ? '删除项目文档' : source ? '修订项目文档' : '新建项目文档';
  const waiting = loadOriginal && read.data === null;
  return <MaintenanceDialog title={title} version={source?.version} write={write} onClose={onClose}
    description={deleting ? <>将从知识目录删除「{source?.title}」的正文。已评审、有建议或被引用的文档须撤回使用。</>
      : source ? <>保存会生成新修订，需重新评审。已有 Issue 保留原资料快照。</> : <>正文对本项目成员可见，单篇最多 64 KiB。</>}
    submit={deleting ? '确认删除文档' : source ? '保存新修订' : '保存文档'} destructive={deleting} disabled={waiting}
    onSubmit={form => {
      const base = { version: source?.version, requestId: requestId() };
      const input = deleting ? { ...base, reason: form.get('reason') }
        : { title: form.get('title'), content: form.get('content'), requestId: base.requestId, ...(source ? { version: source.version } : {}) };
      void write.execute(title, input);
    }}>
    {deleting ? <MaintenanceReason /> : waiting
      ? read.error ? <p role="alert" className="form-error">{read.error}</p> : <p role="status">正在读取当前原文…</p>
      : <>
        {!loadOriginal && source && <p className="form-hint">当前正文已暂停读取。请根据已核对的来源填写完整的新正文。</p>}
        <Field label="文档标题"><input name="title" required maxLength={200} defaultValue={source?.title} /></Field>
        <Field label="文档正文"><textarea name="content" rows={8} required defaultValue={read.data ?? ''}
          onInput={event => {
            const input = event.currentTarget;
            input.setCustomValidity(new TextEncoder().encode(input.value).byteLength > 65536 ? '正文大小超过 64 KiB。' : '');
          }} /></Field>
      </>}
  </MaintenanceDialog>;
}

function KnowledgeContent({ source }: { source: KnowledgeSource }) {
  const read = useRead(useCallback((signal: AbortSignal) => api.getKnowledgeContent(source.id, signal), [source.id]));
  if (read.error) return <p role="alert">{read.error} <button className="text-button" onClick={read.reload}>重新读取</button></p>;
  if (!read.data || read.loading) return <p role="status">正在读取原文…</p>;
  const { source: current, content } = read.data;
  if (current.version !== source.version || current.path !== source.path || current.sha256 !== source.sha256)
    return <p role="alert">资料已变化，请刷新记录后核对原文。</p>;
  return <pre role="region" aria-label={`${source.title}的当前原文`} tabIndex={0}>{content}</pre>;
}

function KnowledgeDetail({ source, canEdit, canReport, unavailable, onReload, onOpenTask, onAction }: {
  source: KnowledgeSource; canEdit: boolean; canReport: boolean; unavailable: boolean; onReload: () => void; onOpenTask: (id: string) => void;
  onAction: (action: DocumentAction) => void;
}) {
  const [decision, setDecision] = useState<'approved' | 'needs-update' | 'withdrawn'>('approved');
  const [maintainer, setMaintainer] = useState(source.maintainer || '');
  const [reviewer, setReviewer] = useState('');
  const [reason, setReason] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [summary, setSummary] = useState('');
  const [evidence, setEvidence] = useState('');
  const [kind, setKind] = useState('missing');
  const [showContent, setShowContent] = useState(false);
  const loadImpact = useCallback((signal: AbortSignal) => api.getKnowledgeImpact(source.id, signal), [source.id, source.version]);
  const impact = useRead(loadImpact);
  const write = useWrite(`knowledge:${source.id}`, async (action, input) => {
    if (action === '采集来源') await api.captureKnowledge(source.id, input as Parameters<typeof api.captureKnowledge>[1]);
    if (action === '提交评审') await api.reviewKnowledge(source.id, input as Parameters<typeof api.reviewKnowledge>[1]);
    if (action === '登记维护建议') await api.proposeKnowledge(source.id, input as Parameters<typeof api.proposeKnowledge>[1]);
    if (action === '报告资料缺口') await request(`/api/knowledge/${source.id}/report`, { method: 'POST', body: JSON.stringify(input) });
    onReload();
    impact.reload();
  });
  const disabled = unavailable || write.busy || Boolean(write.pending);
  const observation = source.currentObservation;
  const canReview = observation && observation.sha256 === source.sha256 && source.available;
  const canDelete = source.editable && !source.reviews.length && !source.proposals.length && impact.data
    && !impact.data.references.length && !impact.data.workflowSteps?.length && !impact.data.work?.length && !impact.data.templates?.length && !impact.data.instances?.length;
  return <div className="reuse-detail">
    <header className="record-heading"><h3>{source.title}</h3><span className={`result ${source.status === 'current' ? 'result-pass' : 'result-unverified'}`}>{labels[source.status]}</span></header>
    <Facts items={[['来源', source.path], ['资料归属', originLabel(source.origin)], ['当前内容指纹', source.sha256 || source.error || '不可读取'],
      ['维护者声明', source.maintainer || '待登记'], ['修订', source.version]]} />
    {source.reasons?.length ? <ul className="warning-list">{source.reasons.map((item, i) => <li key={i}>{item}</li>)}</ul> : null}
    {source.origin === 'project' && source.available && source.status !== 'withdrawn' && source.status !== 'conflict' &&
      <details className="source-snapshot" onToggle={event => setShowContent(event.currentTarget.open)}>
        <summary>查看当前原文</summary>
        {showContent && !unavailable && <KnowledgeContent key={`${source.version}:${source.sha256}`} source={source} />}
      </details>}
    {canEdit && source.editable && <div className="reuse-actions">
      <button type="button" className="button" disabled={disabled} onClick={() => onAction({ kind: 'edit', source })}>修订文档</button>
      {canDelete && <button type="button" className="button danger" disabled={disabled || impact.loading || Boolean(impact.error)}
        onClick={() => onAction({ kind: 'delete', source })}>删除文档</button>}
    </div>}
    {(canEdit || canReport) && <WriteStatus write={write} />}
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
    {canReport && <details className="reuse-section"><summary>报告资料缺口</summary>
      <form className="reuse-inner-form" onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        void write.execute('报告资料缺口', {
          version: source.version, requestId: requestId(), summary: form.get('summary'), confirmed: form.get('shared') === 'on',
        });
      }}>
        <p className="form-hint">说明会进入此来源的维护建议。请描述缺口和影响，去掉个人 Issue、私有原文和凭据。</p>
        <Field label="可公开说明"><textarea name="summary" required maxLength={1000} rows={3} /></Field>
        <label><input name="shared" type="checkbox" required />我确认说明可向当前项目成员公开</label>
        <button className="button" disabled={disabled}>提交缺口说明</button>
      </form>
    </details>}
    <section className="reuse-section"><h4>使用关系</h4>
      {impact.error ? <p className="form-error" role="alert">{impact.error}</p> : null}
      {impact.data?.workflowSteps?.map(step => <p className="reuse-reference" key={`${step.workflowId}:${step.stepId}:${step.entryId}`}>
        <a href={'/workflows?' + new URLSearchParams({ project: pageProjectId() ?? '', workflow: step.workflowId })}>{step.workflowTitle}</a>
        <span>流程 v{step.workflowVersion} · 步骤 {step.stepId} · 条目 {step.entryId}</span>
      </p>)}
      {impact.data?.work?.map(item => <div className="reuse-reference" key={`${item.taskId}:${item.scopeVersion}:${item.basis.manualVersion}:${item.basis.workflowVersion}:${item.basis.workflowId}`}>
        <button type="button" className="text-button" onClick={() => onOpenTask(item.taskId)}>打开 {item.taskCode ?? item.taskTitle}</button>
        <span>范围 v{item.scopeVersion} · 手册 v{item.basis.manualVersion} · {item.basis.workflowId} v{item.basis.workflowVersion}</span>
      </div>)}
      {impact.data?.templates?.map(template => <p className="reuse-reference" key={template.id}>模板「{template.name}」 · v{template.revision}</p>)}
      {impact.data?.references.length ? impact.data.references.map(ref => <div className="reuse-reference" key={`${ref.taskId}:${ref.bundleId}`}>
        <button type="button" className="text-button" onClick={() => onOpenTask(ref.taskId)}>打开关联任务</button>
        <span>上下文 {ref.bundleId} · {ref.sourceStale ? '来源已变化' : '来源指纹匹配'} · {ref.scopeStale ? '任务范围已变化' : '任务范围匹配'}</span>
      </div>) : <p className="form-hint">{impact.loading ? '正在读取引用…' : '尚无已保存的上下文包引用。'}</p>}
    </section>
    <RawDetails title={`历史采集与评审（${source.reviews.length} 次评审）`} value={{ observations: source.observations, reviews: source.reviews, proposals: source.proposals }} />
  </div>;
}
