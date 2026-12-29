import { useCallback, useRef, useState, type FormEvent } from 'react';
import { quiverReadbackCommandSchema, type QuiverReadbackCommand, type QuiverRecord } from '../../contracts/quiver-readback.ts';
import { api, ApiError } from '../api';
import { projectKey } from '../project-scope';
import type { Task } from '../types';
import { formatTime } from './shared';
import { useRead } from './reuse/shared';

const labels = { queued: '排队中', running: '执行中', succeeded: '执行成功', failed: '执行失败', error: '执行异常', skipped: '已跳过' };

function readPending(key: string) {
  try {
    const saved = sessionStorage.getItem(key);
    return saved ? quiverReadbackCommandSchema.parse(JSON.parse(saved)) : null;
  } catch {
    return null;
  }
}

export function QuiverReadbackPanel({ task, onTaskUpdated }: { task: Task; onTaskUpdated: (task: Task) => void }) {
  const key = projectKey(`marchingon:quiver-readback:${task.id}`);
  const read = useRead(useCallback((signal: AbortSignal) => api.getQuiverReadback(task.id, signal), [task.id]));
  const [pending, setPending] = useState(() => readPending(key));
  const [runNumber, setRunNumber] = useState(() => pending ? String(pending.runId) : '');
  const [busy, setBusy] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const lock = useRef(false);
  const view = read.data;

  function clearPending() {
    setPending(null);
    setCanRetry(false);
    try { sessionStorage.removeItem(key); } catch {}
  }

  async function perform(command: QuiverReadbackCommand, kind: 'bind' | 'receipt') {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    let dispatched = false;
    try {
      if (kind === 'bind') {
        sessionStorage.setItem(key, JSON.stringify(command));
        setPending(command);
      }
      dispatched = true;
      const result = kind === 'bind' ? await api.bindQuiverRun(task.id, command) : await api.getQuiverReadbackReceipt(task.id, command);
      if (!result.record) {
        setCanRetry(true);
        read.reload();
        setNotice('本机尚未找到这次绑定的记录。可以沿用原请求重试，只会查询同一条运行。');
        return;
      }
      const record = result.record;
      clearPending();
      read.setData(current => current && { ...current, taskVersion: result.task.version, record, readOnly: true });
      onTaskUpdated(result.task);
      setNotice('已保存靶场历史观测，未触发运行。');
    } catch (cause) {
      const knownRejection = cause instanceof ApiError && (cause.code === 'quiver_read_unavailable'
        || (cause.status >= 400 && cause.status < 500 && cause.code !== 'INVALID_RESPONSE'));
      if (kind === 'bind' && dispatched && knownRejection) {
        clearPending();
        if (cause.status === 409) read.reload();
        setError(cause.message);
      } else {
        setError(!dispatched ? '浏览器无法保存原请求，本次未发出查询。'
          : '还不能确认本机是否已保存。请核对原请求，不需要重新提交运行号。');
      }
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!view?.target || view.readOnly || pending) return;
    const runId = Number(runNumber);
    if (!/^[1-9]\d*$/.test(runNumber) || !Number.isSafeInteger(runId)) {
      setError('请输入靶场显示的正整数运行号。');
      return;
    }
    void perform({ version: view.taskVersion, requestId: crypto.randomUUID(), targetFingerprint: view.target.fingerprint, runId }, 'bind');
  }

  if (!view?.target && !view?.record && !pending && !read.error) return null;

  return <section className="engineering-section" aria-labelledby="quiver-readback-heading">
    <h3 id="quiver-readback-heading">靶场非生产运行</h3>
    <p className="form-description">只读回看已结束的运行。记录不证明当前任务版本已部署，不作为生产审批或业务验收依据。</p>
    {read.error ? <div className="form-error" role="alert">{read.error} <button className="text-button" type="button" onClick={read.reload}>重读本机记录</button></div> : null}
    {view?.record ? <RunReadback record={view.record} stale={view.record.scopeVersion !== task.scopeVersion} /> : null}
    {view?.target && !view.record && task.status === 'archived' ? <p className="form-hint">任务已归档，不能绑定新运行。</p> : null}
    {view?.target && !view.record && !view.readOnly && !pending ? <form className="engineering-form" onSubmit={submit}>
      <p className="form-hint">已登记 {view.target.server} 的工作区 {view.target.workspaceId}、工作流 {view.target.workflowId}。每项试点任务绑定一条运行。</p>
      <label className="form-field"><span>靶场运行号</span>
        <input value={runNumber} onChange={event => setRunNumber(event.target.value)} inputMode="numeric" maxLength={16} required disabled={busy} />
      </label>
      <button type="submit" className="button" disabled={busy || read.loading}>查询并绑定</button>
    </form> : null}
    {busy ? <p role="status" className="form-hint">正在核对运行记录…</p> : null}
    {error ? <p role="alert" className="form-error">{error}</p> : null}
    {notice ? <p role="status" className="form-hint">{notice}</p> : null}
    {pending && !busy ? <div className="engineering-actions">
      <button type="button" className="button" onClick={() => void perform(pending, 'receipt')}>核对原绑定请求</button>
      {canRetry ? <button type="button" className="button" onClick={() => void perform(pending, 'bind')}>按原请求重试查询</button> : null}
    </div> : null}
  </section>;
}

function RunReadback({ record, stale }: { record: QuiverRecord; stale: boolean }) {
  const { target, run, observedAt } = record;
  return <article className="record">
    <div className="record-heading"><h4>靶场运行 #{run.id}</h4><span className="result">{labels[run.state]}</span></div>
    <div className="record-labels"><span>历史观测</span><span>工作区 {target.workspaceId} · 工作流 {target.workflowId}</span>
      {stale ? <span className="stale-label">任务范围已变化</span> : null}</div>
    <p className="form-hint">观测于 <time dateTime={observedAt}>{formatTime(observedAt)}</time></p>
    <details className="engineering-details">
      <summary>查看运行依据与作业</summary>
      <dl className="engineering-facts">
        <div><dt>靶场站点</dt><dd>{target.server}</dd></div>
        <div><dt>工作流配置版本</dt><dd>{run.configRevision}</dd></div>
        <div><dt>提交时间</dt><dd>{formatTime(run.createdAt)}</dd></div>
        <div><dt>结束时间</dt><dd>{formatTime(run.finishedAt)}</dd></div>
      </dl>
      {run.jobs.length ? <ul className="engineering-file-list">{run.jobs.map(job =>
        <li key={job.key}><code>{job.key}</code><span>{labels[job.state]}</span></li>)}</ul>
        : <p className="form-hint">靶场未返回可展示的作业。</p>}
    </details>
  </article>;
}
