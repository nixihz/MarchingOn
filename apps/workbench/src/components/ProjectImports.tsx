import { useCallback, useState, type FormEvent } from 'react';
import { Plus } from 'lucide-react';
import { importableProjectPath, importLimits, type ProjectImport } from '../../contracts/project-imports.ts';
import { containsContextSecret } from '../../contracts/context-file-policy.ts';
import { api, ApiError } from '../api';
import { projectKey } from '../project-scope';
import { Field, ReadStatus, useRead } from './reuse/shared';
import { formatTime } from './shared';
import './project-imports.css';

const pendingKey = () => projectKey('marchingon.pending-project-import.v1');
const message = (cause: unknown) => cause instanceof Error ? cause.message : '暂时无法取得回执。';
const sizeLabel = (bytes: number) => `${Math.ceil(bytes / 1024)} KiB`;
type ChosenFile = { path: string; file: File };
function readPending() {
  try {
    const id = sessionStorage.getItem(pendingKey());
    return id && /^[a-f0-9-]{36}$/.test(id) ? id : null;
  } catch { return null; }
}

export function ProjectImports({ canMaintain = true, onLink }: { canMaintain?: boolean; onLink?: (snapshot: ProjectImport) => void }) {
  const read = useRead(useCallback(async (signal: AbortSignal) => {
    try { return await api.listProjectImports(signal); }
    catch (cause) {
      if (cause instanceof ApiError && cause.code === 'route_not_found') return null;
      throw cause;
    }
  }, []));
  const [pending, setPending] = useState(readPending);
  const [open, setOpen] = useState(Boolean(pending));
  const [canRetry, setCanRetry] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [name, setName] = useState('');
  const [source, setSource] = useState('');
  const [files, setFiles] = useState<ChosenFile[]>([]);
  const total = files.reduce((sum, entry) => sum + entry.file.size, 0);
  const locked = busy || Boolean(pending && !canRetry);
  const canSubmit = !locked && files.length > 0 && name.trim() !== '' && source.trim() !== '';

  function pick(input: HTMLInputElement) {
    const picked = Array.from(input.files ?? []);
    input.value = '';
    if (locked || !picked.length) return;
    setError(''); setNotice('');
    const entries = picked.map(file => ({ path: file.webkitRelativePath || file.name, file }))
      .filter(entry => importableProjectPath(entry.path) && entry.file.size > 0 && entry.file.size <= importLimits.fileBytes);
    const seen = new Set(files.map(entry => entry.path));
    if (entries.some(entry => { if (seen.has(entry.path)) return true; seen.add(entry.path); return false; })) {
      setError('所选文件有重名路径。请移除已有同名文件，或按仓库目录选取以保留相对路径。');
      return;
    }
    if (files.length + entries.length > importLimits.files || total + entries.reduce((sum, entry) => sum + entry.file.size, 0) > importLimits.totalBytes) {
      setError('此次选择超过 128 个文件或 1 MiB。未添加，请选择更小的目录或逐个添加文件。');
      return;
    }
    if (picked.length !== entries.length) setNotice(`已跳过 ${picked.length - entries.length} 个不支持、空白或超限的文件。请核对最终清单。`);
    if (entries.length) setFiles([...files, ...entries]);
  }

  function clearReceipt() {
    try { sessionStorage.removeItem(pendingKey()); } catch { /* 已回读的回执不因本机存储清理失败而失效。 */ }
    setPending(null); setCanRetry(false);
  }
  function receive(project: ProjectImport) {
    read.setData(items => [project, ...(items ?? []).filter(item => item.id !== project.id)]);
    clearReceipt();
    setOpen(false); setName(''); setSource(''); setFiles([]);
    setNotice(project.disabledAt ? '已核对原接入记录，该资料版本已停用。' : `已接入「${project.name}」。在原任务的「上下文」选择该版本即可装配资料。`);
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true); setNotice(''); setError('');
    let dispatched = false;
    try {
      const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      const contents = [];
      for (const { path, file } of files) {
        let content: string;
        try { content = utf8.decode(await file.arrayBuffer()); }
        catch { throw new Error(`无法按 UTF-8 读取「${path}」。请移除后重试。`); }
        if (containsContextSecret(content)) throw new Error(`「${path}」可能含凭据。未上传，请检查后再选取。`);
        contents.push({ path, content });
      }
      const requestId = pending ?? crypto.randomUUID();
      try { sessionStorage.setItem(pendingKey(), requestId); }
      catch { throw new Error('浏览器无法保存原请求标识，本次没有发送。'); }
      setPending(requestId); setCanRetry(false);
      dispatched = true;
      receive((await api.createProjectImport({ requestId, name, source, files: contents, shared: true })).project);
    } catch (cause) {
      if (dispatched && cause instanceof ApiError && cause.status >= 400 && cause.status < 500 && cause.code !== 'request_id_conflict') clearReceipt();
      setError(message(cause));
    } finally { setBusy(false); }
  }
  async function checkReceipt() {
    if (!pending) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const { project } = await api.readProjectImportReceipt(pending);
      if (project) receive(project);
      else { setCanRetry(true); setNotice('尚未查到原记录，可用同一请求标识重新提交原资料。'); }
    } catch (cause) { setError(message(cause)); }
    finally { setBusy(false); }
  }
  async function disable(project: ProjectImport) {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await api.disableProjectImport(project.id);
      read.setData(items => items?.map(item => item.id === project.id ? result.project : item) ?? [result.project]);
      setNotice('已停止新任务使用该资料版本；已有任务快照仍可查阅。');
    } catch (cause) { setError(`${message(cause)} 请刷新项目列表核对状态。`); }
    finally { setBusy(false); }
  }

  if (!read.data && !read.loading && !read.error) return null;
  return <section className="project-imports" aria-labelledby="project-imports-heading">
    <div className="panel-heading"><div><h2 id="project-imports-heading">项目只读资料</h2>
      <p>将所选资料以只读版本共享给当前项目成员。接入资料不会创建项目空间或授予执行权限。</p></div>
      <button className="button primary" type="button" disabled={!canMaintain || !read.data || busy} aria-expanded={open}
        onClick={() => setOpen(value => !value)}><Plus size={16} aria-hidden="true" />{open ? '收起接入表单' : '添加只读资料'}</button></div>
    <ReadStatus loading={read.loading} error={read.error} reload={read.reload} />
    {canMaintain && open ? <form className="project-import-form" onSubmit={submit}>
      <div className="form-columns"><Field label="资料名称"><input required maxLength={100} value={name} disabled={locked} onChange={event => setName(event.target.value)} /></Field>
        <Field label="资料版本说明"><input required maxLength={250} value={source} disabled={locked} onChange={event => setSource(event.target.value)} placeholder="例如分支、提交或评审稿" /></Field></div>
      <div className="form-columns"><Field label="选择资料文件"><input type="file" multiple disabled={locked} onChange={event => pick(event.currentTarget)} /></Field>
        <Field label="按目录选择（保留相对路径）"><input type="file" ref={input => { input?.setAttribute('webkitdirectory', ''); }} multiple
          disabled={locked} onChange={event => pick(event.currentTarget)} /></Field></div>
      <p className="form-hint">可分批添加。最多 128 个 UTF-8 文本，单文件 256 KiB、合计 1 MiB。隐藏目录、生成物和已知敏感路径不接收。</p>
      {files.length ? <details open className="project-import-paths"><summary>核对所选文件 · {files.length} 项 · {sizeLabel(total)}</summary>
        <ul>{files.map(entry => <li key={entry.path}><code>{entry.path}</code><button className="text-button" type="button" disabled={locked}
          aria-label={`移除 ${entry.path}`} onClick={() => setFiles(items => items.filter(item => item.path !== entry.path))}>移除</button></li>)}</ul>
      </details> : null}
      <button className="button primary" type="submit" disabled={!canSubmit}>{pending ? '重试共享只读资料' : '共享只读资料'}</button>
    </form> : null}
    {pending ? <p className="form-hint">保存结果未确认时，先<button className="text-button" type="button" disabled={busy} onClick={() => void checkReceipt()}>核对原接入请求</button>。</p> : null}
    {error ? <p className="form-error" role="alert">{error}</p> : null}
    {notice ? <p className="inline-notice" role="status">{notice}</p> : null}
    {read.data?.length ? <ul className="project-import-list">{read.data.map(project => <li key={project.id}>
      <div className="panel-heading"><div><h3>{project.name}</h3><p>{project.source} · {formatTime(project.createdAt)}</p></div>
        <span className={`result ${project.disabledAt ? 'result-unverified' : 'result-pass'}`}>{project.disabledAt ? '已停用' : '可用 · 只读'}</span></div>
      <details className="project-import-paths"><summary>资料范围 · {project.paths.length} 项 · {sizeLabel(project.bytes)}</summary>
        <p className="form-hint">固定指纹 <code>{project.digest}</code></p><ul>{project.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
      </details>
      {onLink && project.canDisable && !project.disabledAt && <button type="button" className="text-button" disabled={busy} onClick={() => onLink(project)}>关联到项目</button>}
      {canMaintain && project.canDisable ? <details><summary>停用此资料版本</summary><p className="form-hint">停用后，当前项目及关联项目不能再用这份资料装配上下文，已有任务快照保留为历史。</p>
        <button className="button" type="button" disabled={busy} onClick={() => void disable(project)}>确认停用</button></details> : null}
    </li>)}</ul> : null}
  </section>;
}
