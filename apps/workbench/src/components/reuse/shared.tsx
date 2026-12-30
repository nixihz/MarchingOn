import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { ApiError } from '../../api';
import { projectKey } from '../../project-scope';
import { ContractError, s } from '../../../contracts/codec';

export type PendingWrite = { action: string; input: Record<string, unknown>; idempotent: boolean };
const pendingWrite = s.object({ action: s.string, input: s.record(s.unknown), idempotent: s.boolean }, true);

export function useRead<T>(loader: (signal: AbortSignal) => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const sequence = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const current = ++sequence.current;
    setLoading(true);
    void loader(controller.signal).then(value => {
      if (current !== sequence.current || controller.signal.aborted) return;
      setData(value); setError('');
    }).catch(cause => {
      if (!controller.signal.aborted && current === sequence.current) {
        setError(cause instanceof Error ? cause.message : '读取记录失败。');
      }
    }).finally(() => {
      if (!controller.signal.aborted && current === sequence.current) setLoading(false);
    });
    return () => { controller.abort(); sequence.current += 1; };
  }, [loader, revision]);
  const reload = useCallback(() => setRevision(value => value + 1), []);
  return { data, setData, loading, error, reload };
}

export function useWrite(key: string, perform: (action: string, input: Record<string, unknown>) => Promise<void>) {
  const storageKey = projectKey(`marchingon:reuse:${key}`);
  const [pending, setPending] = useState<PendingWrite | null>(() => {
    try { return pendingWrite.parse(JSON.parse(sessionStorage.getItem(storageKey) || 'null')); }
    catch { return null; }
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const lock = useRef(false);
  function remember(value: PendingWrite | null) {
    if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
    setPending(value);
    if (!value) {
      try { sessionStorage.removeItem(storageKey); } catch {
        // 服务回执已经确认时，缓存清理失败不能把成功写入变成未知结果。
      }
    }
  }
  async function run(write: PendingWrite) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(''); setNotice('');
    let dispatched = false;
    try {
      // 请求发出前保存原输入，避免刷新或丢失回执后换键重复创建。
      remember(write);
      dispatched = true;
      await perform(write.action, write.input);
      remember(null); setNotice('记录已保存，已请求回读当前状态。');
    } catch (cause) {
      const unknown = dispatched && !(cause instanceof ContractError)
        && (!(cause instanceof ApiError) || cause.status === 0 || cause.code === 'INVALID_RESPONSE' || cause.status >= 500);
      if (dispatched && !unknown) remember(null);
      setError(!dispatched ? '浏览器无法保存请求标识，本次请求尚未发出。请恢复会话存储后重试。'
        : unknown ? '这次操作的结果尚未确认。请保留原请求并核对结果。'
        : cause instanceof ApiError && cause.status === 409
          ? `${cause.message} 输入已保留，请刷新记录后核对当前修订。`
          : cause instanceof Error ? cause.message : '保存失败。');
    } finally { lock.current = false; setBusy(false); }
  }
  return {
    pending, busy, error, notice,
    execute: (action: string, input: Record<string, unknown>, idempotent = true) => {
      if (pending) return Promise.resolve();
      return run({ action, input, idempotent });
    },
    retry: () => pending?.idempotent ? run(pending) : Promise.resolve(),
    confirmReadback: () => { remember(null); setError(''); setNotice('已核对该次操作的当前记录。'); },
  };
}

export function WriteStatus({ write }: { write: ReturnType<typeof useWrite> }) {
  return <>
    {write.error ? <div className="form-error" role="alert">{write.error}</div> : null}
    {write.pending && !write.busy ? <div className="reuse-pending" role="status">
      <p>待核对操作：{write.pending.action}。原输入和请求标识保存在本次浏览器会话中。</p>
      <RawDetails title="查看这次待核对的原请求" value={write.pending.input} />
      {write.pending.idempotent
        ? <button className="button" type="button" onClick={() => void write.retry()}>核对同一次请求</button>
        : <p>请刷新当前记录。服务端回读确认与该次输入一致后，才能继续写入。</p>}
    </div> : null}
    {write.notice ? <p className="reuse-notice" role="status">{write.notice}</p> : null}
  </>;
}

export function ReadStatus({ loading, error, reload }: { loading: boolean; error: string; reload: () => void }) {
  return <div className="reuse-read-status">
    <button className="button" type="button" onClick={reload} disabled={loading}><RefreshCw size={15} />{loading ? '正在读取…' : '刷新记录'}</button>
    {error ? <p className="form-error" role="alert">{error} 当前显示的旧记录不能作为新操作依据。</p> : null}
  </div>;
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <label className="form-field"><span>{label}</span>{children}{hint ? <small className="form-hint">{hint}</small> : null}</label>;
}

export function Facts({ items }: { items: Array<[string, ReactNode]> }) {
  return <dl className="reuse-facts">{items.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? '未核实'}</dd></div>)}</dl>;
}

export function RawDetails({ title, value }: { title: string; value: unknown }) {
  return <details className="reuse-raw"><summary>{title}</summary><pre tabIndex={0} aria-label={title}>{JSON.stringify(value, null, 2)}</pre></details>;
}

export function requestId() { return crypto.randomUUID(); }
export function fingerprint(value: string | null | undefined) { return value ? `${value.slice(0, 12)}…` : '未读取'; }
