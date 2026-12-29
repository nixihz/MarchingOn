import { recordLabels, summarizeWork } from '../../contracts/work-records';
import type { Task } from '../types';
import { formatTime, Source } from './shared';

export function WorkHistory({ task }: { task: Task }) {
  if (!task.records?.length) return null;
  const { latest, group, next, blockers, conflicts, basis } = summarizeWork(task);
  return <section className="work-history" aria-label="工作接续">
    <strong>{latest || conflicts.length ? group : '历史工作记录'}</strong>
    {latest && !['blocker', 'next_step'].includes(latest.kind) &&
      <p>{recordLabels[latest.kind]} · {latest.text}</p>}
    {conflicts.map(topic => <p key={topic} className="work-conflict">决定有冲突，需核对「{topic}」</p>)}
    {[...blockers, ...next].map(item => <p key={item.id}>{recordLabels[item.kind]} · {item.text}</p>)}
    {basis && <small>手册 v{basis.manualVersion} · {basis.workflowId} v{basis.workflowVersion}</small>}
    <details>
      <summary>全部工作记录（{task.records.length}）</summary>
      <ol>{[...task.records].reverse().map(item => <li key={item.id}>
        <small>{recordLabels[item.kind]} · {formatTime(item.createdAt)}
          {item.scopeVersion !== task.scopeVersion && ' · 旧范围'}
          {item.replaces && ' · ' + (item.resolved ? '已处理' : '修订') + '「' +
            task.records?.find(original => original.id === item.replaces)?.text + '」'}</small>
        <p>{item.topic && item.topic + ' · '}{item.text}</p>
        {item.reason && <p>依据 · {item.reason}</p>}
        {item.reference && <Source value={item.reference} />}
      </li>)}</ol>
    </details>
  </section>;
}
