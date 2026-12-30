import type { ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import type { TaskStatus } from '../types';

export const statusLabels: Record<TaskStatus, string> = {
  draft: '待推进',
  active: '进行中',
  blocked: '待处理',
  completed: '已完成',
  archived: '已归档',
};

export function Status({ status }: { status: TaskStatus }) {
  return <span className={`status status-${status}`}>{statusLabels[status]}</span>;
}

export function formatTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).format(date);
}

export function Source({ value }: { value: string }) {
  let href: string | null = null;
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' || url.protocol === 'https:') href = url.href;
  } catch {
    // 本地路径和其他引用仅作为资料显示，不能变成执行入口。
  }
  return href
    ? <a className="source-link" href={href} target="_blank" rel="noopener noreferrer">{value}<ExternalLink size={13} aria-hidden="true" /></a>
    : <span className="source-text">{value || '未填写来源'}</span>;
}

export function EmptyState({ title, children, action }: {
  title: string; children: ReactNode; action?: ReactNode;
}) {
  return <div className="empty-state"><h3>{title}</h3><p>{children}</p>{action}</div>;
}
