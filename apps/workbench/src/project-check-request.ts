import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { projectKey } from './project-scope';
import { projectCheckCommandSchema, matchProjectCheckReceipt, matchProjectCheckWrite, type ProjectCheckCommand } from '../contracts/workbench.ts';
export type { ProjectCheckCommand } from '../contracts/workbench.ts';

export const projectCheckCommandLabels: Record<ProjectCheckCommand['kind'], string> = {
  propose: '提出检查候选', prove: '启动双向验证', 'stop-proof': '停止双向验证', reject: '拒绝检查候选',
  activate: '启用项目检查', run: '运行项目检查', 'stop-run': '停止项目检查',
};
const uncertain = (cause: unknown) => !(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500 || cause.code === 'INVALID_RESPONSE';
function isCommand(value: unknown): value is ProjectCheckCommand {
  try { projectCheckCommandSchema.parse(value); return true; } catch { return false; }
}
function restore(key: string) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { pending: null, error: '' };
    const value: unknown = JSON.parse(raw);
    return isCommand(value) ? { pending: value, error: '' }
      : { pending: null, error: '本机请求记录无法核对，已暂停新操作。请保留页面并核对服务端记录。' };
  } catch { return { pending: null, error: '浏览器无法读取原请求，已暂停新操作。请恢复本地存储后重新打开。' }; }
}
async function perform(command: ProjectCheckCommand) {
  let result: unknown;
  switch (command.kind) {
    case 'propose': result = await api.proposeProjectCheck(command.taskId, command.input); break;
    case 'prove': result = await api.proveProjectCheck(command.candidateId, command.input); break;
    case 'stop-proof': result = await api.stopProjectCheckProof(command.candidateId, command.proofId, command.input); break;
    case 'reject': result = await api.rejectProjectCheck(command.candidateId, command.input); break;
    case 'activate': result = await api.activateProjectSetup(command.setupId, command.input); break;
    case 'run': result = await api.runTaskProjectChecks(command.taskId, command.input); break;
    case 'stop-run': result = await api.stopTaskProjectChecks(command.taskId, command.runId, command.input); break;
  }
  matchProjectCheckWrite(command, result);
  if (command.kind !== 'activate' && !matchProjectCheckReceipt(command, await api.getProjectCheckReceipt(command.input.requestId)))
    throw new ApiError(200, 'INVALID_RESPONSE', '服务端尚无同一次请求的持久回执，请继续核对原请求。');
}

export function useProjectCheckCommand(key: string, onChanged: () => void) {
  const storageKey = projectKey(`marchingon:project-check-request:v1:${key}`);
  const [restored] = useState(() => restore(storageKey));
  const [pending, setPending] = useState<ProjectCheckCommand | null>(restored.pending);
  const [storageError, setStorageError] = useState(restored.error);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [receiptMissing, setReceiptMissing] = useState(false);
  const pendingRef = useRef(pending);
  const callback = useRef(onChanged);
  callback.current = onChanged;
  const lock = useRef(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  function remember(command: ProjectCheckCommand | null) {
    if (command) localStorage.setItem(storageKey, JSON.stringify(command));
    else localStorage.removeItem(storageKey);
    pendingRef.current = command;
    if (alive.current) { setPending(command); setStorageError(''); }
  }
  function confirmed() {
    remember(null);
    if (alive.current) { setError(''); setReceiptMissing(false); setNotice('已核对同一次请求，正在读取最新记录。'); callback.current(); }
  }
  async function send(command: ProjectCheckCommand) {
    if (lock.current || pendingRef.current || storageError) return;
    try { command = projectCheckCommandSchema.parse(command); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '请先修正输入。'); return; }
    lock.current = true; setBusy(true); setError(''); setNotice('');
    let dispatched = false;
    try {
      remember(command); dispatched = true;
      await perform(command);
      confirmed();
    } catch (cause) {
      const unknown = dispatched && uncertain(cause);
      if (dispatched && !unknown) remember(null);
      if (alive.current) setError(!dispatched ? '原请求无法保存，本次操作尚未发送。请恢复本地存储后重试。'
        : unknown ? '本次回执尚未确认。原请求和输入已保存，请核对同一次请求。'
        : cause instanceof Error ? `${cause.message} 输入已保留，请刷新后核对。` : '操作失败，输入已保留。');
    } finally { lock.current = false; if (alive.current) setBusy(false); }
  }
  async function checkReceipt() {
    const command = pendingRef.current;
    if (!command || lock.current) return;
    lock.current = true; setBusy(true); setError(''); setNotice('');
    try {
      if (command.kind === 'activate') {
        await perform(command);
        confirmed();
      } else {
        const receipt = matchProjectCheckReceipt(command, await api.getProjectCheckReceipt(command.input.requestId));
        if (receipt) confirmed();
        else if (receipt === null) {
          if (alive.current) { setReceiptMissing(true); setNotice('服务端尚无同一次请求的回执。原请求和输入继续保留，可按原请求重试。'); }
        } else throw new ApiError(200, 'INVALID_RESPONSE', '回读结果与原请求不一致，暂时无法确认回执。');
      }
    } catch (cause) {
      const rejected = command.kind === 'activate' && !uncertain(cause);
      if (rejected) remember(null);
      if (alive.current) setError(rejected ? `${cause instanceof Error ? cause.message : '启用请求已被明确拒绝。'} 输入已保留，请刷新并核对后再提交。`
        : `暂时无法核对同一次请求。${cause instanceof Error ? cause.message : '请稍后重试。'} 原请求和输入继续保留。`);
    } finally { lock.current = false; if (alive.current) setBusy(false); }
  }
  async function retrySameRequest() {
    const command = pendingRef.current;
    if (!command || lock.current || !receiptMissing) return;
    lock.current = true; setBusy(true); setError(''); setNotice('');
    try { await perform(command); confirmed(); }
    catch (cause) {
      const unknown = uncertain(cause);
      if (!unknown) remember(null);
      if (alive.current) setError(unknown ? `同一次请求尚未确认。${cause instanceof Error ? cause.message : '请稍后核对。'} 原请求和输入继续保留。`
        : `${cause instanceof Error ? cause.message : '同一次请求已被明确拒绝。'} 输入已保留，请刷新并核对后再提交。`);
    }
    finally { lock.current = false; if (alive.current) setBusy(false); }
  }
  return { pending, busy, error, notice, storageError, receiptMissing, send, checkReceipt, retrySameRequest,
    locked: busy || Boolean(pending) || Boolean(storageError) };
}
