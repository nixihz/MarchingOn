import { basisLabel, WorkBasisReview } from './WorkBasisReview';
import { ChevronRight, Circle } from 'lucide-react';
import { recordLabels, summarizeWork, type WorkRecord } from '../../contracts/work-records';
import type { Task } from '../types';
import { formatTime, Source } from './shared';

function RecordContent({ item, task, pending = false }: { item: WorkRecord; task: Task; pending?: boolean }) {
  const original = task.records?.find(record => record.id === item.replaces);
  return <article className="work-record">
    <div className="work-record-meta">
      <span className="work-record-kind" data-kind={item.kind}>{recordLabels[item.kind]}</span>
      {pending && item.attention && <span>{item.attention === 'acceptance' ? '待验收' : '待决定'}</span>}
      <time dateTime={item.createdAt}>{formatTime(item.createdAt)}</time>
      {item.scopeVersion !== task.scopeVersion && <span className="work-record-stale">旧范围</span>}
      {item.replaces && <span>{item.acceptanceResult === 'passed' ? '验收通过' : item.acceptanceResult === 'failed' ? '验收未通过' : item.resolved ? '已关闭' : '修订'}</span>}
    </div>
    {item.basisChange && <p>{basisLabel(item.basisChange.from)} → {basisLabel(item.basisChange.to)}
      {item.basisChange.choice === 'retain' && item.basisChange.comparedWith && ` · 当时主干 ${basisLabel(item.basisChange.comparedWith)}`}</p>}
    {item.topic && <h3>{item.topic}</h3>}
    <p className="work-record-text">{item.text}</p>
    {(item.reason || item.reference || original) && <dl className="work-record-facts">
      {item.reason && <div><dt>依据</dt><dd>{item.reason}</dd></div>}
      {item.reference && <div><dt>引用</dt><dd><Source value={item.reference} /></dd></div>}
      {original && <div><dt>原记录</dt><dd>{original.text}</dd></div>}
    </dl>}
  </article>;
}

export function WorkHistory({ task, readOnly, onUpdated }: { task: Task; readOnly: boolean; onUpdated: (task: Task) => void }) {
  const { latest, records, group, rank, next, blockers, conflicts, basis, unresolved } = summarizeWork(task);
  if (!task.records?.length && !unresolved.length) return null;
  const hasCurrent = latest || unresolved.length > 0;
  const actions = [...blockers, ...next];
  const current = records.filter(item => item.kind !== 'blocker' && item.kind !== 'next_step'
    && (item.kind !== 'decision' || !item.topic || !conflicts.includes(item.topic))).at(-1);
  const visibleIds = new Set([current?.id, ...actions.map(item => item.id)]);
  const history = [...(task.records ?? [])].reverse().filter(item => !visibleIds.has(item.id));
  return <section className="work-history" aria-label="工作记录">
    <header className="work-history-header">
      <div><h2>工作记录</h2><span className="work-history-count">{task.records?.length ?? 0} 条</span></div>
      <span className={`status work-history-status ${hasCurrent
        ? rank < 3 ? 'status-blocked' : rank === 3 ? 'status-active' : rank === 4 ? 'status-completed' : 'status-archived'
        : ''}`}><Circle size={12} aria-hidden="true" />{hasCurrent ? group : '仅历史记录'}</span>
    </header>
    {current && <div className="work-current">
      <h3 className="work-section-label">最新记录</h3>
      <RecordContent item={current} task={task} />
    </div>}
    {(unresolved.length > 0 || actions.length > 0) && <div className="work-attention">
      <h3 className="work-section-label">待跟进</h3>
      {unresolved.filter(item => !item.id || !visibleIds.has(item.id)).map((item, i) =>
        <p key={item.id ?? i} className="work-conflict">{item.reason} · {item.text}</p>)}
      {actions.map(item => <RecordContent key={item.id} item={item} task={task} pending />)}
    </div>}
    {basis && <><p className="work-basis">接续依据 <span>{basisLabel(basis)}</span></p>
      <WorkBasisReview task={task} onUpdated={onUpdated} writable={!readOnly && task.visibility === 'private' && task.status !== 'archived'} /></>}
    {history.length > 0 && <details className="work-history-disclosure">
      <summary>
        <ChevronRight size={16} aria-hidden="true" />
        <span className="work-history-show">查看{current || actions.length ? '其他' : '历史'}记录</span>
        <span className="work-history-hide">收起历史记录</span>
        <span className="work-history-count">{history.length} 条</span>
      </summary>
      <ol className="work-record-timeline">{history.map(item => <li key={item.id}>
        <RecordContent item={item} task={task} />
      </li>)}</ol>
    </details>}
  </section>;
}
