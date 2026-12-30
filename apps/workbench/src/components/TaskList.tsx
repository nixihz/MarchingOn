import { summarizeWork } from '../../contracts/work-records';
import { Search } from 'lucide-react';
import type { Task } from '../types';
import { Status } from './shared';

const filters = [['all', '全部'], ['active', '进行中'], ['pending', '待处理'], ['completed', '已完成'], ['archived', '已归档']] as const;
export type TaskFilter = typeof filters[number][0];

export function TaskList({ tasks, selectedId, search, filter, onSearch, onFilter, onSelect, loading }: {
  tasks: Task[]; selectedId: string | null; search: string; filter: TaskFilter;
  onSearch: (value: string) => void; onFilter: (value: TaskFilter) => void;
  onSelect: (id: string) => void; loading: boolean;
}) {
  const query = search.trim().toLocaleLowerCase();
  const exactNumber = /^#\d+$/.test(query);
  const archivedOnly = filter === 'archived';
  const emptyMessage = !tasks.length ? '还没有 Issue，从一个明确目标开始。'
    : archivedOnly && !query ? '暂无已归档 Issue。' : '没有符合条件的 Issue。';
  const filtered = tasks.map(task => ({ task, work: summarizeWork(task) }))
    .sort((a, b) => a.work.rank - b.work.rank)
    .filter(({ task, work }) => {
      const number = task.taskNumber?.toString();
      const matches = exactNumber ? query.slice(1) === number
        : !query || query === number || query === task.taskCode?.toLowerCase() || [task.title, task.goal, task.owner].some(value => value.toLocaleLowerCase().includes(query));
      if (!matches) return false;
      if (filter === 'completed' || archivedOnly) return task.status === filter;
      if (filter === 'active') return work.rank === 3 && (task.status === 'active' || Boolean(work.latest));
      if (filter === 'pending') return work.rank < 3;
      return true;
    });
  return <section className="task-list" aria-labelledby="task-list-title">
    <div className="list-top">
      <h1 id="task-list-title">我的 Issue</h1>
      <label className="search-field">
        <Search size={18} aria-hidden="true" />
        <span className="sr-only">搜索 Issue</span>
        <input type="search" placeholder="搜索 Issue 或编号" value={search} onChange={event => onSearch(event.target.value)} />
      </label>
      <div className="filters" role="group" aria-label="Issue 筛选">
        {filters.map(([value, label]) => (
          <button key={value} type="button" aria-pressed={filter === value} onClick={() => onFilter(value)}>{label}</button>
        ))}
      </div>
    </div>
    <div className="task-rows" aria-busy={loading}>
      {loading ? <p className="list-message" role="status">正在读取 Issue…</p> : filtered.length ? filtered.map(({ task, work }) => (
        <button key={task.id} type="button" className={`task-row${selectedId === task.id ? ' selected' : ''}`}
          onClick={() => onSelect(task.id)} aria-current={selectedId === task.id ? 'true' : undefined}>
          <strong>{task.title}</strong>
          <span className="task-row-meta">
            <span>{task.taskNumber != null && `${task.taskCode ?? `#${task.taskNumber}`} · `}{task.owner || '负责人待指定'}</span>
            <Status status={work.rank === 3 && work.latest ? 'active' : task.status} />
            {work.rank < 3 && <span className="status status-blocked">{work.group}</span>}
          </span>
          {work.unresolved.length > 0 ? <span className="work-preview">{work.unresolved[0].reason} · {work.unresolved[0].text}</span>
            : work.latest && <span className="work-preview">{work.latest.text}</span>}
        </button>
      )) : <p className="list-message">{emptyMessage}</p>}
    </div>
    {filter === 'all' && <p className="list-footnote">优先显示待决定、待验收或已阻塞的 Issue。</p>}
  </section>;
}
