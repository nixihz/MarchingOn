import { useCallback } from 'react';
import { request } from '../api';
import type { Publication } from '../mono-model';
import type { Project } from '../types';
import { useRead } from './reuse/shared';
import type { LibraryView } from '../workspace-navigation';

export function WorkspaceStart({ project, open, permissions }: {
  project: Project; open: (view: LibraryView) => void; permissions: () => void;
}) {
  const read = useRead(useCallback((signal: AbortSignal) => request<Publication>(`/api/mono/${project.id}`, { signal }), [project.id]));
  const canEdit = !project.access || project.access.permissions.includes('mono.edit');
  const canWrite = !project.access || project.access.permissions.includes('task.create');
  const checked = !read.loading && !read.error && read.data;
  const needsRules = checked && (!checked.revision || Boolean(checked.setup?.pending.length));
  return <section aria-label="开始使用项目">
    <h2>{needsRules && canEdit ? '先准备项目资料' : '先查规则和流程'}</h2>
    {read.loading && <p role="status">正在核对手册版本…</p>}
    {read.error && <p role="alert">{read.error} <button className="text-button" type="button" onClick={read.reload}>重新读取项目资料</button></p>}
    {needsRules ? <p>{canEdit ? '在项目手册补齐仓库职责和业务规则，再到 Agent 接入页试读。' : '项目资料待维护。请联系维护者补齐手册。'}</p>
      : checked && <p>可以先读资料或在已连接的外部 Agent 中提问，无需创建 Issue。</p>}
    {!canWrite && <p>当前角色只读。需要记录进展时，请向项目负责人申请成员权限。</p>}
    <div className="reuse-actions">
      <button className="button" type="button" onClick={() => open('mono')}>{needsRules && canEdit ? '前往补充资料' : '查阅项目手册'}</button>
      <button className="button" type="button" onClick={() => open('agents')}>核对 Agent 接入</button>
      {!canWrite && <button id="start-permissions" className="button" type="button" onClick={permissions}>核对当前角色</button>}
    </div>
  </section>;
}
