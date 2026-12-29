import { useCallback, useRef, useState, type FormEvent } from 'react';
import { Check, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { api, ApiError } from '../api';
import { projectKey } from '../project-scope';
import { acceptanceCommandSchema, matchAcceptanceReceipt, matchAcceptanceWrite, type AcceptanceCommand } from '../../contracts/workbench.ts';
import type {
  AcceptanceData, AcceptanceEvidence, AcceptanceStatus, AcceptanceWriteResult,
  AcceptanceEvidenceRef, Task,
} from '../types';
import { formatTime } from './shared';
import { useRead } from './reuse/shared';
import { RepairPanel } from './RepairPanel';
import { TaskProjectChecksPanel } from './ProjectChecks';
import './acceptance-panel.css';

type ChecklistDraft = {
  sourceAcceptance: string; scopeVersion: number; confirmedBy: string;
  items: Array<{ key: string; text: string }>;
};
type JudgmentDraft = {
  checklistId: string; itemId: string; itemText: string; revisionId: string;
  verdict: AcceptanceStatus; judgedBy: string; rationale: string; evidence: AcceptanceEvidenceRef[];
};
type PendingRequest = AcceptanceCommand;
type DraftCache = {
  schema: 1; checklist: ChecklistDraft | null; judgments: Record<string, JudgmentDraft>;
  pending: PendingRequest | null;
};
const statusLabels: Record<AcceptanceStatus, string> = {
  pass: '通过', fail: '未通过', unverified: '未验证', needs_judgment: '需人工判断',
};
const statuses: AcceptanceStatus[] = ['unverified', 'needs_judgment', 'pass', 'fail'];
const evidenceKinds = { engineering: '工程检查', browser: '浏览器验证', manual: '人工登记' };
const emptyCache = (): DraftCache => ({ schema: 1, checklist: null, judgments: {}, pending: null });
const storageKey = (id: string) => projectKey(`marchingon:acceptance:v1:${id}`);
const draftKey = (checklistId: string, itemId: string) => `${checklistId}:${itemId}`;
const evidenceKey = (ref: AcceptanceEvidenceRef) => `${ref.kind}:${ref.id}`;
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : '操作失败，请稍后重试。';
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isStatus = (value: unknown): value is AcceptanceStatus => statuses.some(status => status === value);
const isRef = (value: unknown): value is AcceptanceEvidenceRef => isRecord(value) && typeof value.id === 'string'
  && (value.kind === 'engineering' || value.kind === 'browser' || value.kind === 'manual');
const isRefs = (value: unknown): value is AcceptanceEvidenceRef[] => Array.isArray(value) && value.every(isRef);
function isChecklistDraft(value: unknown): value is ChecklistDraft {
  return isRecord(value) && typeof value.sourceAcceptance === 'string' && typeof value.scopeVersion === 'number'
    && typeof value.confirmedBy === 'string' && Array.isArray(value.items)
    && value.items.every(item => isRecord(item) && typeof item.key === 'string' && typeof item.text === 'string');
}
function isJudgmentDraft(value: unknown): value is JudgmentDraft {
  return isRecord(value) && typeof value.checklistId === 'string' && typeof value.itemId === 'string'
    && typeof value.itemText === 'string' && typeof value.revisionId === 'string' && isStatus(value.verdict)
    && typeof value.judgedBy === 'string' && typeof value.rationale === 'string' && isRefs(value.evidence);
}
function isPending(value: unknown): value is PendingRequest {
  try { acceptanceCommandSchema.parse(value); return true; } catch { return false; }
}
function readDraft(taskId: string): DraftCache {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey(taskId)) || 'null');
    if (isRecord(value) && value.schema === 1 && (value.checklist === null || isChecklistDraft(value.checklist))
      && isRecord(value.judgments) && Object.values(value.judgments).every(isJudgmentDraft)
      && (value.pending === null || isPending(value.pending))) {
      const judgments: Record<string, JudgmentDraft> = {};
      for (const [key, draft] of Object.entries(value.judgments)) if (isJudgmentDraft(draft)) judgments[key] = draft;
      return { schema: 1, checklist: value.checklist, judgments, pending: value.pending };
    }
  } catch { /* 缓存不可读时，仍允许查看服务端已经保存的验收记录。 */ }
  return emptyCache();
}
function splitAcceptance(text: string) {
  return text.split(/\r?\n/).map(line => line.replace(/^\s*(?:(?:[-*+•]|\d+[.)、])\s+)(?:\[[ xX]\]\s*)?/, '').trim()).filter(Boolean);
}
function EvidenceSummary({ evidence }: { evidence: AcceptanceEvidence }) {
  const result = evidence.result === 'pass' ? '通过' : evidence.result === 'fail' ? '失败' : '未核实';
  return <span className="acceptance-evidence-copy">
    <strong>{evidence.title}</strong>
    <span>{evidenceKinds[evidence.kind]} · {evidence.origin === 'manual' ? `人工声明：${result}` : `技术结果：${result}`}</span>
    <small>记录 {evidence.id}</small>
    <span>{evidence.summary}</span>
    {!evidence.available ? <span className="acceptance-warning">不可用于当前判断：{evidence.reason || '证据尚未核实。'}</span> : null}
  </span>;
}

export function AcceptancePanel({ task, onTaskUpdated, onOpenEvidence, onOpenRelease }: {
  task: Task; onTaskUpdated: (task: Task) => void;
  onOpenEvidence?: (kind: AcceptanceEvidence['kind']) => void;
  onOpenRelease?: () => void;
}) {
  const read = useRead(useCallback((signal: AbortSignal) => api.getAcceptance(task.id, signal), [task.id, task.version]));
  const [cache, setCache] = useState<DraftCache>(() => readDraft(task.id));
  const cacheRef = useRef(cache);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [storageError, setStorageError] = useState('');
  const [removeKey, setRemoveKey] = useState<string | null>(null);
  const [receiptMissing, setReceiptMissing] = useState(false);
  const [repairLocked, setRepairLocked] = useState(true);
  const [projectChecks, setProjectChecks] = useState({ required: true, passed: false, locked: true });
  const [repairItem, setRepairItem] = useState<{ id: string; text: string } | null>(null);
  const repairTrigger = useRef<HTMLButtonElement | null>(null);
  const lock = useRef(false);
  const data = read.data?.taskId === task.id ? read.data : null;
  const readOnly = task.status === 'archived' || Boolean(data?.readOnly);
  const current = data?.taskVersion === task.version && !read.loading && !read.error;
  const locked = readOnly || busy || Boolean(cache.pending) || !current || repairLocked || projectChecks.locked;
  const repairUpdated = useCallback((nextTask: Task) => {
    onTaskUpdated(nextTask); read.reload();
  }, [onTaskUpdated, read.reload]);

  function remember(next: DraftCache, required = false) {
    try { localStorage.setItem(storageKey(task.id), JSON.stringify(next)); setStorageError(''); }
    catch {
      if (required) throw new Error('浏览器无法保存本次请求，尚未发送。请恢复本地存储后重试。');
      setStorageError('浏览器暂时无法保存草稿。输入仍保留在本页，关闭页面可能丢失。');
    }
    cacheRef.current = next; setCache(next);
  }
  function editChecklist(next: ChecklistDraft) { remember({ ...cacheRef.current, checklist: next }); }
  function editJudgment(key: string, next: JudgmentDraft) {
    remember({ ...cacheRef.current, judgments: { ...cacheRef.current.judgments, [key]: next } });
  }
  function clearCommitted(command: PendingRequest) {
    const next = { ...cacheRef.current, pending: null };
    if (command.kind === 'checklist') next.checklist = null;
    else {
      next.judgments = { ...next.judgments };
      delete next.judgments[draftKey(command.input.checklistId, command.input.itemId)];
    }
    remember(next); setReceiptMissing(false);
  }
  function accepted(command: PendingRequest, result: AcceptanceWriteResult) {
    matchAcceptanceWrite(task.id, command, result);
    clearCommitted(command); read.setData(result.acceptance); onTaskUpdated(result.task);
    setNotice(command.kind === 'checklist' ? '验收清单已确认，已保存本次条件版本。' : '当前成果的业务判断已保存。');
  }
  async function execute(command: PendingRequest) {
    if (lock.current || readOnly || repairLocked || (cacheRef.current.pending && cacheRef.current.pending.input.requestId !== command.input.requestId)) return;
    try { command = acceptanceCommandSchema.parse(command); }
    catch (cause) { setError(errorText(cause)); return; }
    lock.current = true; setBusy(true); setError(''); setNotice('');
    let dispatched = false;
    try {
      remember({ ...cacheRef.current, pending: command }, true);
      dispatched = true;
      const result = command.kind === 'checklist' ? await api.confirmAcceptance(task.id, command.input)
        : await api.judgeAcceptance(task.id, command.input);
      accepted(command, result);
    } catch (cause) {
      const unknown = dispatched && (!(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500
        || cause.code === 'INVALID_RESPONSE' || cause.code === 'acceptance_changed');
      if (!unknown) remember({ ...cacheRef.current, pending: null });
      setError(unknown ? '这次保存的回执尚未确认，原请求和输入已保留。请先核对同一次请求。'
        : cause instanceof ApiError && cause.status === 409 ? `${cause.message} 输入已保留，请刷新记录后核对当前任务修订。` : errorText(cause));
      setReceiptMissing(false);
    } finally { lock.current = false; setBusy(false); }
  }
  async function checkReceipt() {
    const command = cacheRef.current.pending;
    if (!command || lock.current) return;
    lock.current = true; setBusy(true); setError(''); setNotice('');
    try {
      const result = matchAcceptanceReceipt(task.id, command, await api.getAcceptanceReceipt(task.id, command.input.requestId));
      if (result.receipt) {
        const acceptance = await api.getAcceptance(task.id);
        const recovered = matchAcceptanceWrite(task.id, command, { ...result, acceptance, reused: true });
        clearCommitted(command); read.setData(recovered.acceptance); onTaskUpdated(recovered.task);
        setNotice('已核对回执，本次验收记录已保存。');
      } else {
        onTaskUpdated(result.task);
        setReceiptMissing(true); setNotice('服务端尚无这次请求的保存回执。可以保留原输入和请求标识重试。'); read.reload();
      }
    } catch (cause) { setError(`暂时无法核对回执。${errorText(cause)} 原请求和输入继续保留。`); }
    finally { lock.current = false; setBusy(false); }
  }
  async function refresh() {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError('');
    try { onTaskUpdated(await api.getTask(task.id)); read.reload(); }
    catch (cause) { setError(errorText(cause)); }
    finally { lock.current = false; setBusy(false); }
  }
  function startChecklist() {
    editChecklist({ sourceAcceptance: task.acceptance, scopeVersion: task.scopeVersion,
      confirmedBy: '', items: (splitAcceptance(task.acceptance).length ? splitAcceptance(task.acceptance) : [''])
        .map(text => ({ key: crypto.randomUUID(), text })) });
    setNotice('已从任务验收文字整理草稿，请逐条核对后确认。');
  }
  function confirmChecklist(event: FormEvent) {
    event.preventDefault();
    const draft = cacheRef.current.checklist;
    if (!draft || locked || !data) return;
    void execute({ kind: 'checklist', input: { version: data.taskVersion, requestId: crypto.randomUUID(),
      confirmedBy: draft.confirmedBy.trim(), items: draft.items.map(item => item.text.trim()) } });
  }
  const otherDrafts = Object.entries(cache.judgments).filter(([, draft]) => draft.checklistId !== data?.checklist?.id);
  return <section className="acceptance-panel" aria-label="任务验收">
    <div className="panel-heading"><div><h2>任务验收</h2><p>Builder 对照当前成果逐项判断。技术记录作为依据，业务结论由人确认。</p></div>
      <button type="button" className="button" disabled={busy || read.loading} onClick={() => void refresh()}><RefreshCw size={15} />{read.loading ? '正在核对…' : '刷新验收记录'}</button>
    </div>
    {readOnly ? <p className="acceptance-callout" role="status">任务已归档，验收记录只读。未提交草稿仍保留在当前浏览器。</p> : null}
    {read.error ? <p className="form-error" role="alert">{read.error} 输入已保留，请刷新后重试。</p> : null}
    {data && !current ? <p className="acceptance-callout" role="status">当前验收结论待核实。下方保留上次读取的成果与记录，核对完成前暂停保存。</p> : null}
    {data && !read.loading && data.taskVersion !== task.version ? <p className="acceptance-callout" role="status">任务修订已变化，请刷新验收记录后继续。草稿不会被覆盖。</p> : null}
    {storageError ? <p className="acceptance-warning" role="status">{storageError}</p> : null}
    {error ? <p className="form-error" role="alert">{error}</p> : null}
    {notice ? <p className="acceptance-notice" role="status">{notice}</p> : null}
    {cache.pending ? <div className="acceptance-callout" role="status">
      <p>待核对：{cache.pending.kind === 'checklist' ? '确认清单' : '保存业务判断'}。核对期间保留输入，暂停新的保存。</p>
      <small>请求标识 {cache.pending.input.requestId}</small>
      <div className="acceptance-actions"><button type="button" className="button" disabled={busy} onClick={() => void checkReceipt()}>核对同一次保存请求</button>
        {receiptMissing && !readOnly ? <button type="button" className="button" disabled={busy} onClick={() => { if (cache.pending) void execute(cache.pending); }}>按原请求重试保存</button> : null}</div>
    </div> : null}
    {!data && read.loading ? <p role="status">正在读取当前成果、验收清单与证据…</p> : null}
    {data ? <>
      <section className="acceptance-section">
        <div className="acceptance-section-heading"><div><h3>验收条件</h3><p>{data.checklist ? `已确认第 ${data.checklist.number} 版 · ${data.checklist.confirmedBy} · ${formatTime(data.checklist.confirmedAt)}` : '还没有经 Builder 确认的验收清单。'}</p></div>
          {!readOnly && !cache.checklist ? <button type="button" className="button" disabled={locked} onClick={startChecklist}>{data.checklist ? '整理新清单' : '从任务验收文字整理'}</button> : null}</div>
        {data.checklistStale ? <p className="acceptance-warning">确认后的任务条件已变化，旧清单不计入当前验收。请核对任务文字并重新确认。</p> : null}
        {cache.checklist && !readOnly ? <form className="acceptance-checklist-form" onSubmit={confirmChecklist}>
          <p className="acceptance-callout">确认后，以上条目按顺序合并为任务的统一验收文字。文字变化会更新任务范围，使旧上下文、成果和判断过期；文字不变则只新增清单版本，旧判断仍需对新清单重新确认。</p>
          {cache.checklist.scopeVersion !== task.scopeVersion ? <p className="acceptance-warning">草稿基于范围 {cache.checklist.scopeVersion}，当前范围为 {task.scopeVersion}。请核对条目与最新任务文字。</p> : null}
          <fieldset disabled={locked}><legend className="sr-only">整理验收清单</legend>
            {cache.checklist.items.map((item, index) => <div className="acceptance-draft-row" key={item.key}>
              <label className="form-field"><span>条目 {index + 1}</span><textarea required rows={2} value={item.text} onChange={event => {
                const draft = cacheRef.current.checklist;
                if (draft) editChecklist({ ...draft, items: draft.items.map(row => row.key === item.key ? { ...row, text: event.target.value } : row) });
              }} /></label>
              <button type="button" className="icon-button" aria-label={`删除条目 ${index + 1}`} onClick={() => setRemoveKey(item.key)}><Trash2 size={16} /></button>
              {removeKey === item.key ? <div className="acceptance-remove" role="alert"><p>从草稿删除条目 {index + 1}？已确认的历史清单会保留。</p>
                <button type="button" className="button" onClick={() => { const draft = cacheRef.current.checklist; if (draft) editChecklist({ ...draft, items: draft.items.filter(row => row.key !== item.key) }); setRemoveKey(null); }}>确认删除</button>
                <button type="button" className="text-button" onClick={() => setRemoveKey(null)}>保留条目</button></div> : null}
            </div>)}
            <button type="button" className="text-button" onClick={() => { const draft = cacheRef.current.checklist; if (draft) editChecklist({ ...draft, items: [...draft.items, { key: crypto.randomUUID(), text: '' }] }); }}><Plus size={15} />增加条目</button>
            <label className="form-field acceptance-person"><span>清单确认人</span><input required autoComplete="name" value={cache.checklist.confirmedBy} onChange={event => { const draft = cacheRef.current.checklist; if (draft) editChecklist({ ...draft, confirmedBy: event.target.value }); }} /><small>本机人工声明，用于记录本次确认。</small></label>
            <button className="button primary" type="submit" disabled={!cache.checklist.items.length || cache.checklist.items.some(item => !item.text.trim()) || !cache.checklist.confirmedBy.trim()}><Check size={15} />确认这份验收清单</button>
          </fieldset>
        </form> : data.checklist ? <ol className="acceptance-conditions">{data.checklist.items.map(item => <li key={item.id}>{item.text}</li>)}</ol>
          : <p className="form-hint">先整理验收条件，再对具体成果保存判断。原任务文字会保留在清单来源快照中。</p>}
      </section>
      <TaskProjectChecksPanel key={task.id} task={task} revisionId={data.currentRevision?.id || null}
        blocked={readOnly || busy || Boolean(cache.pending) || !current || repairLocked}
        onChanged={read.reload} onStatusChange={setProjectChecks} />
      <section className="acceptance-section">
        <h3>{current ? '当前成果与业务判断' : '成果与业务判断 · 待核实'}</h3>
        {data.currentRevision ? <div className="acceptance-revision"><p>{current ? '成果' : '上次读取的成果'} <strong>{data.currentRevision.id}</strong> · 范围 {data.currentRevision.scopeVersion} · {formatTime(data.currentRevision.createdAt)}</p>
          <details><summary>查看成果身份</summary><p>代码指纹 {data.currentRevision.digest}</p><p>登记目标 {data.currentRevision.targetId}</p></details></div>
          : <p className="acceptance-callout">当前任务范围还没有成果快照。请先在“检查与预览”记录成果，再回到这里关联证据。</p>}
        {current ? <div className="acceptance-counts" aria-label="当前验收汇总">{statuses.map(status => <span key={status}>{statusLabels[status]} <strong>{data.summary[status]}</strong></span>)}</div> : <p className="form-hint">当前验收汇总待核实。</p>}
        {current && !readOnly && !cache.pending && data.summary.total > 0 && data.summary.pass === data.summary.total && onOpenRelease
          ? <div className="acceptance-actions"><button type="button" className="button" onClick={onOpenRelease}>准备业务发布交接</button></div> : null}
        {!data.items.length ? <p className="form-hint">清单确认后，在这里逐条记录业务判断。</p> : null}
        <div className="acceptance-items">{data.items.map((item, index) => {
          const checklist = data.checklist;
          if (!checklist) return null;
          const key = draftKey(checklist.id, item.id);
          const draft = cache.judgments[key] || { checklistId: checklist.id, itemId: item.id, itemText: item.text,
            revisionId: data.currentRevision?.id || '', verdict: item.judgment?.verdict || 'unverified',
            judgedBy: '', rationale: '', evidence: [] } satisfies JudgmentDraft;
          const boundToCurrent = draft.revisionId === data.currentRevision?.id;
          const selectedEvidence = data.evidence.filter(evidence => draft.evidence.some(ref => evidenceKey(ref) === evidenceKey(evidence)));
          const evidenceUsable = selectedEvidence.length === draft.evidence.length && selectedEvidence.every(evidence => evidence.available);
          const canPass = draft.evidence.length > 0 && evidenceUsable && selectedEvidence.every(evidence => evidence.result === 'pass')
            && (!projectChecks.required || projectChecks.passed);
          const judgmentLocked = locked || !data.currentRevision || data.checklistStale;
          return <article className="acceptance-item" key={key}>
            <div className="acceptance-item-heading"><h4>{index + 1}. {item.text}</h4><span className={`acceptance-status acceptance-status-${current ? item.status : 'unverified'}`}>{current ? statusLabels[item.status] : '待核实'}</span></div>
            {item.judgment ? <div className="acceptance-current-judgment"><p>{current ? '判断人' : '上次读取的判断人'} {item.judgment.judgedBy} · {formatTime(item.judgment.createdAt)}</p><p className="preserve-lines">{item.judgment.rationale}</p>
              <details><summary>核对本次判断的证据 · {item.judgment.evidence.length} 份</summary>{item.judgment.evidence.map(evidence => <div className="acceptance-evidence acceptance-evidence-snapshot" key={evidenceKey(evidence)}><EvidenceSummary evidence={evidence} />
                {onOpenEvidence ? <button type="button" className="text-button acceptance-evidence-link" onClick={() => onOpenEvidence(evidence.kind)}>到{evidenceKinds[evidence.kind]}核对原记录</button> : null}</div>)}</details>
            </div> : <p className="form-hint">{current ? '尚无当前成果的有效业务判断。' : '本条业务判断待重新核对。'}</p>}
            {item.invalidReasons.length ? <ul className="acceptance-warning">{item.invalidReasons.map(reason => <li key={reason}>{reason}</li>)}</ul> : null}
            {!readOnly ? <div className="acceptance-repair-entry"><button type="button" className="button" disabled={locked || !data.currentRevision || data.checklistStale} onClick={event => {
              repairTrigger.current = event.currentTarget; setRepairItem({ id: item.id, text: item.text });
            }}>为本条授权限次返修</button><small>选择明确的技术失败后授权，无需先保存“未通过”的业务判断。</small></div> : null}
            {!readOnly ? <details className="acceptance-judge-form" onToggle={event => { if (event.currentTarget.open && !cacheRef.current.judgments[key]) editJudgment(key, draft); }}>
              <summary>{cache.judgments[key] ? '继续未提交的判断草稿' : item.judgment ? '补充一次业务判断' : '记录业务判断'}</summary>
              <form onSubmit={event => { event.preventDefault(); if (judgmentLocked || !boundToCurrent || !draft.revisionId || !evidenceUsable || (draft.verdict === 'pass' && !canPass)) return;
                void execute({ kind: 'judgment', input: { version: data.taskVersion, requestId: crypto.randomUUID(), checklistId: checklist.id,
                  itemId: item.id, revisionId: draft.revisionId, verdict: draft.verdict, judgedBy: draft.judgedBy.trim(), rationale: draft.rationale.trim(), evidence: draft.evidence } }); }}>
                {!boundToCurrent ? <div className="acceptance-callout"><p>草稿绑定的成果已变化。判断文字仍保留；核对当前成果后，重新选择证据。</p><button className="button" type="button" disabled={judgmentLocked} onClick={() => editJudgment(key, { ...draft, revisionId: data.currentRevision?.id || '', evidence: [] })}>改绑当前成果并重选证据</button></div> : null}
                <fieldset disabled={judgmentLocked || !boundToCurrent}><legend>选择已有证据，可多选</legend>
                  <p className="form-hint">工程检查与浏览器记录显示技术结果。人工证据显示登记人的声明。全部通过也需要明确保存业务判断。</p>
                  {data.evidence.length ? <div className="acceptance-evidence-list">{data.evidence.map(evidence => {
                    const selected = draft.evidence.some(ref => evidenceKey(ref) === evidenceKey(evidence));
                    return <div className={`acceptance-evidence ${!evidence.available ? 'is-unavailable' : ''}`} key={evidenceKey(evidence)}>
                      <label className="acceptance-evidence-choice"><input type="checkbox" disabled={!evidence.available && !selected} checked={selected} onChange={event => editJudgment(key, { ...draft, evidence: event.target.checked ? [...draft.evidence, { kind: evidence.kind, id: evidence.id }] : draft.evidence.filter(ref => evidenceKey(ref) !== evidenceKey(evidence)) })} />
                        <EvidenceSummary evidence={evidence} /></label>
                      {onOpenEvidence ? <button className="text-button acceptance-evidence-link" type="button" onClick={() => onOpenEvidence(evidence.kind)}>到{evidenceKinds[evidence.kind]}核对原记录</button> : null}
                    </div>;
                  })}</div> : <p className="form-hint">尚无可引用记录。可先保存“未验证”或“需人工判断”，稍后补充依据。</p>}
                  {!evidenceUsable ? <div className="acceptance-callout"><p>草稿中有已失效或无法回读的证据，请重新核对后移除。</p><button className="button" type="button" onClick={() => editJudgment(key, { ...draft, evidence: draft.evidence.filter(ref => selectedEvidence.some(evidence => evidence.available && evidenceKey(ref) === evidenceKey(evidence))) })}>移除不可用证据</button></div> : null}
                  <div className="form-columns"><label className="form-field"><span>本次业务判断</span><select value={draft.verdict} onChange={event => { const value = event.target.value; if (isStatus(value)) editJudgment(key, { ...draft, verdict: value }); }}>{statuses.map(status => <option key={status} value={status}>{statusLabels[status]}</option>)}</select></label>
                    <label className="form-field"><span>判断人</span><input required autoComplete="name" value={draft.judgedBy} onChange={event => editJudgment(key, { ...draft, judgedBy: event.target.value })} /><small>本机人工声明</small></label></div>
                  <label className="form-field"><span>判断依据</span><textarea required rows={3} value={draft.rationale} onChange={event => editJudgment(key, { ...draft, rationale: event.target.value })} placeholder="说明实际核对的场景、结果与仍存疑的部分" /></label>
                  {draft.verdict === 'pass' && !canPass ? <p className="acceptance-warning">保存“通过”至少需要一份当前可用且结果为通过的证据；所选证据必须全部满足条件。</p> : null}
                  {draft.verdict === 'pass' && projectChecks.required && !projectChecks.passed ? <p className="acceptance-warning">本任务绑定了项目检查，当前成果的整组检查尚未核实通过。请先在上方运行项目检查。</p> : null}
                  <button className="button primary" type="submit" disabled={!draft.judgedBy.trim() || !draft.rationale.trim() || !evidenceUsable || (draft.verdict === 'pass' && !canPass)}><Check size={15} />保存本条业务判断</button>
                  <p className="form-hint">判断绑定这份清单与当前成果。新成果会使旧判断失效；保存判断不改变任务状态，也不批准发布。</p>
                </fieldset>
              </form>
            </details> : null}
          </article>;
        })}</div>
      </section>
      <RepairPanel key={task.id} task={task} acceptance={data} current={current} selectedItem={repairItem}
        blocked={busy || Boolean(cache.pending)} onLockedChange={setRepairLocked} onTaskUpdated={repairUpdated}
        onClose={() => { setRepairItem(null); repairTrigger.current?.focus(); }} onOpenEvidence={onOpenEvidence} />
      {otherDrafts.length ? <details className="acceptance-history"><summary>其他清单的未提交草稿 · {otherDrafts.length}</summary>{otherDrafts.map(([key, draft]) => <div className="acceptance-history-record" key={key}><strong>{draft.itemText}</strong><p>草稿判断：{statusLabels[draft.verdict]} · {draft.judgedBy || '判断人待填'}</p><p className="preserve-lines">{draft.rationale}</p><small>绑定成果 {draft.revisionId || '尚无成果'}</small></div>)}</details> : null}
      <AcceptanceHistory data={data} current={current} onOpenEvidence={onOpenEvidence} />
    </> : null}
  </section>;
}

function AcceptanceHistory({ data, current, onOpenEvidence }: { data: AcceptanceData; current: boolean; onOpenEvidence?: (kind: AcceptanceEvidence['kind']) => void }) {
  return <details className="acceptance-history"><summary>清单与判断历史 · {data.checklists.length} 份清单，{data.judgments.length} 次判断</summary>
    <p className="form-hint">历史保留当时的判断与证据。失效记录不计入当前验收汇总。</p>
    {data.checklists.map(checklist => <details className="acceptance-history-record" key={checklist.id}><summary>清单第 {checklist.number} 版 · 范围 {checklist.scopeVersion} · {checklist.confirmedBy}</summary>
      <p>{formatTime(checklist.confirmedAt)}</p><ol className="acceptance-conditions">{checklist.items.map(item => <li key={item.id}>{item.text}</li>)}</ol><details><summary>整理前的任务验收文字</summary><p className="preserve-lines">{checklist.sourceAcceptance || '当时未填写验收文字。'}</p></details>
    </details>)}
    {data.judgments.map(judgment => {
      const item = data.checklists.find(checklist => checklist.id === judgment.checklistId)?.items.find(row => row.id === judgment.itemId);
      return <details className="acceptance-history-record" key={judgment.id}><summary>{item?.text || judgment.itemId} · 原判断 {statusLabels[judgment.verdict]} · {judgment.effective ? current ? '当前有效' : '有效性待核实' : '已失效'}</summary>
        <p>{judgment.judgedBy} · {formatTime(judgment.createdAt)} · 成果 {judgment.revisionId}</p><p className="preserve-lines">{judgment.rationale}</p>
        {judgment.invalidReasons.length ? <ul className="acceptance-warning">{judgment.invalidReasons.map(reason => <li key={reason}>{reason}</li>)}</ul> : null}
        {judgment.evidence.map(evidence => <div className="acceptance-evidence acceptance-evidence-snapshot" key={evidenceKey(evidence)}><EvidenceSummary evidence={evidence} />
          {onOpenEvidence ? <button className="text-button acceptance-evidence-link" type="button" onClick={() => onOpenEvidence(evidence.kind)}>到{evidenceKinds[evidence.kind]}核对原记录</button> : null}</div>)}
      </details>;
    })}
  </details>;
}
