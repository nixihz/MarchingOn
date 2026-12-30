import { useEffect, useRef, useState } from 'react';
import { Link2 } from 'lucide-react';
import { ApiError, request } from '../api';
import type { Project, Task } from '../types';

export function TaskLink({ task, destinations }: { task: Task; destinations: Project[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(''), 5000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  if (!task.taskPath || !task.taskCode) return null;
  const path = task.taskPath;
  const link = location.origin + path;
  const visibility = task.visibility === 'private' ? '仅创建者可打开，复制链接不会授予访问权。' : '只有原本有权的成员可打开。';
  const movable = destinations.length > 0 && task.visibility === 'private' && task.status === 'draft' &&
    !task.workOnly && !task.projectBinding && task.events.every(event => ['task.created', 'task.updated', 'task.moved'].includes(event.type));

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied('已复制 Issue 链接');
    } catch { setCopied('请手动复制 ' + link); }
  }

  async function move(targetProjectId: string) {
    setBusy(true);
    setError('');
    try {
      const result = await request<{ task: Task }>(`/api/tasks/${encodeURIComponent(task.id)}/move`, {
        method: 'POST', body: JSON.stringify({ targetProjectId, version: task.version }),
      });
      if (result.task.id !== task.id || result.task.projectId !== targetProjectId) throw new Error('请重新打开原链接核对 Issue 归属。');
      location.assign(path);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status < 500 ? cause.message : '未能确认移动结果，请先核对 Issue 归属。');
      setBusy(false);
    }
  }

  return <>
    <button className="text-button task-code" aria-label={`复制 Issue 链接 ${task.taskCode}`} title={visibility} onClick={copy}>
      <Link2 size={15} aria-hidden="true" />{task.taskCode}
    </button>
    {copied && <span role="status"><span>{copied}</span> <span>{visibility}</span></span>}
    {movable && <>
      <button className="text-button" onClick={() => { setError(''); dialog.current?.showModal(); }}>移动到项目</button>
      <dialog ref={dialog} className="task-dialog" aria-labelledby="move-title" onCancel={event => { if (busy) event.preventDefault(); }}>
        <form onSubmit={event => {
          event.preventDefault();
          if (!busy) void move(String(new FormData(event.currentTarget).get('target')));
        }}>
          <div className="dialog-header"><h2 id="move-title">移动到项目</h2></div>
          <div className="dialog-body">
            <label className="form-field"><span>目标项目</span><select name="target" required disabled={busy}>
              {destinations.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            <p>移动后，{task.taskCode} 仍为个人可见，编号和短链接保持不变。</p>
            {error && <p className="form-error" role="alert">{error} <a href={path}>重新打开 Issue 核对</a></p>}
          </div>
          <div className="dialog-footer">
            <button type="button" className="button" onClick={() => dialog.current?.close()} disabled={busy}>取消</button>
            <button className="button primary" disabled={busy || Boolean(error)}>{busy ? '正在移动…' : '确认移动'}</button>
          </div>
        </form>
      </dialog>
    </>}
  </>;
}
