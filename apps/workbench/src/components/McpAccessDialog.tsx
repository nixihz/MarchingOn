import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Copy, X } from 'lucide-react';
import { mcpTokenDays, type CreateMcpToken, type IssuedMcpToken, type McpToken } from '../../contracts/mcp-token';
import { api, ApiError } from '../api';
import './mcp-access.css';

const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const mcpUrl = () => `${window.location.origin}/api/mcp`;

function IssuedConfig({ issued }: { issued: IssuedMcpToken }) {
  const [client, setClient] = useState('codex');
  const [feedback, setFeedback] = useState('');
  const [show, setShow] = useState(false);
  const target = useRef<HTMLTextAreaElement>(null);
  const headers = { Authorization: `Bearer ${issued.token}` };
  const config = client === 'codex'
    ? `[mcp_servers.marchingon]\nurl = ${JSON.stringify(mcpUrl())}\nhttp_headers = { Authorization = ${JSON.stringify(headers.Authorization)} }\n`
    : JSON.stringify({ type: 'http', url: mcpUrl(), headers }, null, 2);

  async function copy() {
    try {
      await navigator.clipboard.writeText(config);
      setFeedback('配置已复制。请在「Agent 接入」复制只读核对指令，到当前客户端验证。');
    } catch {
      setShow(true);
      setFeedback('无法自动复制，请手动复制下方配置。');
    }
  }
  useEffect(() => {
    if (show) { target.current?.focus(); target.current?.select(); }
  }, [show]);

  return <section className="mcp-config" aria-label="刚生成的配置">
    <h3>已生成「{issued.credential.name}」</h3>
    <p>完整配置包含 Token，只在本次生成后可复制。不要把它发给他人或提交到仓库。</p>
    <div className="mcp-actions">
      <label>客户端<select value={client} onChange={event => { setClient(event.target.value); setFeedback(''); setShow(false); }}>
        <option value="codex">Codex</option><option value="claude">Claude Code</option>
      </select></label>
      <button className="button primary" type="button" onClick={() => void copy()}><Copy size={16} aria-hidden="true" />复制配置</button>
      <button className="text-button" type="button" onClick={() => setShow(!show)}>{show ? '隐藏配置' : '显示配置'}</button>
    </div>
    {client === 'codex' ? <p>粘贴到 Codex 用户的 <code>~/.codex/config.toml</code>。如果已有同名服务，请替换原配置。</p>
      : <p>在终端运行 <code>claude mcp add-json --scope user marchingon -</code>，粘贴复制的 JSON，再按 <kbd>Ctrl+D</kbd> 提交。如果已有同名服务，请先移除旧配置。</p>}
    {show ? <textarea ref={target} aria-label="MCP 配置" readOnly rows={5} value={config} spellCheck={false} /> : null}
    <div role="status">{feedback}</div>
  </section>;
}

export function McpAccessDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [tokens, setTokens] = useState<McpToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadKey, setLoadKey] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [issued, setIssued] = useState<IssuedMcpToken | null>(null);
  const [name, setName] = useState('');
  const [days, setDays] = useState<CreateMcpToken['days']>('7');

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    api.listMcpTokens(controller.signal).then(result => {
      if (!controller.signal.aborted) { setTokens(result.tokens); setLoaded(true); }
    }).catch(error => {
      if (!controller.signal.aborted) setError(error instanceof ApiError && error.status === 401
        ? '请重新登录托管平台后再管理 MCP Token。' : '无法读取 MCP Token 列表，请重试。');
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [loadKey]);

  function refresh() {
    setError(''); setLoading(true); setLoaded(false); setLoadKey(value => value + 1);
  }
  function close() {
    if (busy) return;
    dialog.current?.close();
    onClose();
  }
  function reportWriteError(reason: unknown, unknown: string) {
    const definite = reason instanceof ApiError && reason.status >= 400 && reason.status < 500;
    if (!definite) setLoaded(false);
    setError(definite ? reason.message : unknown);
  }
  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || loading || !loaded) return;
    setBusy(true); setError(''); setNotice(''); setConfirm(null);
    try {
      const result = await api.createMcpToken({ name, days });
      setTokens(rows => [result.credential, ...rows.filter(row => Date.parse(row.expiresAt) > Date.parse(result.credential.createdAt))]);
      setIssued(result);
      setName('');
    } catch (reason) {
      reportWriteError(reason, '未能确认签发结果。请先刷新列表；若已出现这枚 Token，请撤销后重新生成。');
    } finally { setBusy(false); }
  }
  async function revoke(row: McpToken) {
    setBusy(true); setError(''); setNotice('');
    try {
      await api.revokeMcpToken(row.id);
      setTokens(rows => rows.filter(item => item.id !== row.id));
      if (issued?.credential.id === row.id) setIssued(null);
      setNotice(`已撤销「${row.name}」。`);
    } catch (reason) {
      reportWriteError(reason, '未能确认撤销结果，请先刷新列表。');
    } finally { setBusy(false); setConfirm(null); }
  }

  return <dialog ref={dialog} className="task-dialog mcp-dialog" aria-labelledby="mcp-access-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <div className="mcp-dialog-content">
      <div className="dialog-header"><h2 id="mcp-access-title">MCP 接入</h2>
        <button className="icon-button" type="button" aria-label="关闭 MCP 接入" disabled={busy} onClick={close}><X size={20} /></button>
      </div>
      <div className="dialog-body">
        <p>为 Codex 或 Claude Code 生成个人 Token，连接当前工作台。建议每个客户端或设备单独生成一枚。</p>
        <p>Token 可通过 MCP 工具读写此共享工作台的任务，不授予管理员权限。客户端不用保持网页登录，丢失时请立即撤销。</p>
        <form className="mcp-actions" onSubmit={event => void issue(event)}>
          <label>Token 名称<input value={name} maxLength={60} required placeholder="例如：工作电脑的 Codex" onChange={event => setName(event.target.value)} /></label>
          <label>有效期<select value={days} onChange={event => setDays(event.target.value as CreateMcpToken['days'])}>
            {mcpTokenDays.map(value => <option key={value} value={value}>{value} 天</option>)}
          </select></label>
          <button className="button primary" type="submit" disabled={busy || loading || !loaded || !name.trim()}>{busy && !confirm ? '正在生成…' : '生成 Token'}</button>
        </form>
        {issued ? <IssuedConfig key={issued.credential.id} issued={issued} /> : null}
        {error ? <p className="mcp-error" role="alert">{error}</p> : null}
        <p role="status">{notice}</p>
        <div className="mcp-list-heading"><h3>我的 Token</h3>
          <button className="text-button" type="button" disabled={busy || loading} onClick={refresh}>刷新列表</button>
        </div>
        {loading ? <p role="status">正在读取 Token…</p> : loaded && !tokens.length ? <p>还没有个人 Token。</p> : null}
        <ul className="mcp-token-list">{tokens.map(row => <li key={row.id}>
          <div><strong>{row.name}</strong><span>{Date.parse(row.expiresAt) <= Date.now() ? '已过期 · ' : '有效至 '}{dateTime.format(new Date(row.expiresAt))}</span></div>
          {confirm === row.id ? <div className="mcp-revoke" role="group" aria-label={`撤销 ${row.name}`}>
            <span>撤销后，该客户端不能再发起新调用。</span>
            <button className="button" type="button" disabled={busy || !loaded} onClick={() => void revoke(row)}>确认撤销</button>
            <button className="text-button" type="button" disabled={busy} onClick={() => setConfirm(null)}>取消</button>
          </div> : <button className="button" type="button" disabled={busy || !loaded || loading}
            aria-label={`撤销 ${row.name}`} onClick={() => setConfirm(row.id)}>撤销</button>}
        </li>)}</ul>
      </div>
    </div>
  </dialog>;
}
