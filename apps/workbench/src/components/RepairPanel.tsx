import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { RefreshCw, Square } from 'lucide-react';
import { api, ApiError } from '../api';
import { projectKey } from '../project-scope';
import { matchRepairReceipt, repairCommandSchema, type RepairCommand } from '../../contracts/workbench.ts';
import type { AcceptanceData, AcceptanceEvidence, AcceptanceRepair, RepairOptions, RepairStage, Task } from '../types';
import { formatTime } from './shared';
import { ProjectCheckProposal } from './ProjectChecks';
import './repair-panel.css';

type PendingRepair = RepairCommand;
type RepairDraft = { evidence: string; authorizedBy: string; maxRounds: 1 | 2 | 3; instruction: string; consent: string | null };
type RepairSnapshot = { options: RepairOptions; repairs: AcceptanceRepair[] };
const stageLabels: Record<RepairStage, string> = {
  propose: '生成修复建议', apply: '自动应用修改', snapshot: '记录新成果', verify: '执行固定回归',
  build: '构建成果', preview: '准备预览', browser: '复验登记场景',
  'project-checks': '复验项目检查',
};
const outcomeLabels: Record<Extract<AcceptanceRepair['state'], { kind: 'finished' }>['outcome'], string> = {
  ready_for_acceptance: '技术检查已通过，等待 Builder 验收', exhausted: '已用完授权轮次', stopped: '已停止',
  blocked: '返修受阻', interrupted: '服务中断，返修已结束',
};
const roundLabels: Record<AcceptanceRepair['rounds'][number]['result'], string> = {
  running: '进行中', check_failed: '技术检查失败', technically_passed: '技术检查通过', stopped: '已停止',
  blocked: '受阻', unknown: '结果未核实',
};
const cacheKey = (taskId: string) => projectKey(`marchingon:acceptance-repair:v1:${taskId}`);
const evidenceKey = (evidence: { kind: string; id: string }) => `${evidence.kind}:${evidence.id}`;
const message = (cause: unknown) => cause instanceof Error ? cause.message : '读取失败，请稍后核对。';
function parsePending(value: unknown): PendingRepair | null {
  try { return repairCommandSchema.parse(value); } catch { return null; }
}
function restore(taskId: string): { pending: PendingRepair | null; error: string } {
  try {
    const raw = localStorage.getItem(cacheKey(taskId));
    if (!raw) return { pending: null, error: '' };
    const pending = parsePending(JSON.parse(raw));
    return pending ? { pending, error: '' } : { pending: null, error: '浏览器中的返修请求记录无法核对，已暂停新的返修。请保留本页并核对服务记录。' };
  } catch { return { pending: null, error: '浏览器无法读取返修请求记录，已暂停新的返修。请恢复本地存储后重新打开。' }; }
}
function mergeRepairs(previous: AcceptanceRepair[], incoming: AcceptanceRepair[]) {
  const merged = new Map(previous.map(repair => [repair.id, repair]));
  const incomingOrder = new Map(incoming.map((repair, index) => [repair.id, index]));
  for (const repair of incoming) {
    const prior = merged.get(repair.id);
    if (prior?.state.kind === 'finished' && repair.state.kind !== 'finished') continue;
    if (!prior || repair.runVersion > prior.runVersion
      || (repair.runVersion === prior.runVersion && prior.state.kind !== 'finished')) merged.set(repair.id, repair);
  }
  return [...merged.values()].sort((left, right) => right.createdAt.localeCompare(left.createdAt)
    || (incomingOrder.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (incomingOrder.get(right.id) ?? Number.MAX_SAFE_INTEGER));
}
export function RepairPanel({ task, acceptance, current, selectedItem, blocked, onLockedChange, onTaskUpdated, onClose, onOpenEvidence }: {
  task: Task; acceptance: AcceptanceData; current: boolean; selectedItem: { id: string; text: string } | null;
  blocked: boolean; onLockedChange: (locked: boolean) => void; onTaskUpdated: (task: Task) => void; onClose: () => void;
  onOpenEvidence?: (kind: AcceptanceEvidence['kind']) => void;
}) {
  const [restored] = useState(() => restore(task.id));
  const [pending, setPending] = useState(restored.pending);
  const pendingRef = useRef(pending);
  const [snapshot, setSnapshot] = useState<RepairSnapshot | null>(null);
  const snapshotRef = useRef(snapshot);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [storageError, setStorageError] = useState(restored.error);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const alive = useRef(true);
  const readSequence = useRef(0);
  const terminalSeen = useRef(new Set<string>());
  const callbacks = useRef({ onTaskUpdated });
  const heading = useRef<HTMLHeadingElement>(null);
  const stopStatus = useRef<HTMLParagraphElement>(null);
  const [draft, setDraft] = useState<RepairDraft>({ evidence: '', authorizedBy: '', maxRounds: 2, instruction: '', consent: null });
  callbacks.current = { onTaskUpdated };
  const options = snapshot?.options;
  const evidence = (options?.evidence || []).filter(row => row.kind !== 'manual' && row.origin === 'recorded' && row.result === 'fail'
    && row.available && row.revisionId === options?.revisionId);
  const authorizationKey = JSON.stringify([selectedItem?.id, options?.taskVersion, options?.checklistId, options?.revisionId,
    options?.bundleId, options?.target, draft.authorizedBy, draft.maxRounds, draft.instruction]);
  const consented = draft.consent === authorizationKey;
  const active = snapshot?.repairs.find(repair => repair.state.kind !== 'finished');
  const globalActive = snapshot?.options.activeRepair;
  const selectedItemCurrent = Boolean(selectedItem && acceptance.items.some(item => item.id === selectedItem.id));
  const authorizationCurrent = options?.checklistId === acceptance.checklist?.id && options?.revisionId === acceptance.currentRevision?.id;
  const mutationLocked = busy || Boolean(pending) || Boolean(active) || Boolean(globalActive) || Boolean(storageError);
  const formLocked = mutationLocked || blocked || loading || Boolean(readError) || !current || task.status === 'archived'
    || acceptance.readOnly || !selectedItemCurrent || !authorizationCurrent
    || snapshot?.options.taskVersion !== task.version || Boolean(snapshot?.options.reasons.length);

  useEffect(() => { onLockedChange(mutationLocked || loading || Boolean(readError) || !snapshot); }, [mutationLocked, loading, readError, snapshot, onLockedChange]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; readSequence.current += 1; };
  }, []);
  useEffect(() => {
    if (selectedItem) { setDraft(value => ({ ...value, evidence: '', consent: null })); heading.current?.focus(); }
  }, [selectedItem?.id]);

  const refreshTask = useCallback(async () => {
    try {
      const next = await api.getTask(task.id);
      if (alive.current) callbacks.current.onTaskUpdated(next);
    } catch (cause) { if (alive.current) setError(`返修记录已更新，任务成果暂未刷新。${message(cause)}`); }
  }, [task.id]);
  const acceptRepair = useCallback((repair: AcceptanceRepair) => {
    if (!alive.current) return;
    setSnapshot(previous => {
      if (!previous) return previous;
      const next = { ...previous, repairs: mergeRepairs(previous.repairs, [repair]) };
      snapshotRef.current = next; return next;
    });
  }, []);
  const load = useCallback(async (signal?: AbortSignal) => {
    const sequence = ++readSequence.current;
    try {
      const [options, result] = await Promise.all([api.getRepairOptions(task.id, signal), api.listAcceptanceRepairs(task.id, signal)]);
      if (!alive.current || signal?.aborted || sequence !== readSequence.current) return;
      const repairs = mergeRepairs(snapshotRef.current?.repairs || [], result.repairs);
      const next = { options, repairs };
      snapshotRef.current = next; setSnapshot(next); setReadError('');
      let finishedChanged = false;
      for (const repair of repairs) {
        if (repair.state.kind !== 'finished') continue;
        const key = `${repair.id}:${repair.runVersion}`;
        if (!terminalSeen.current.has(key)) { terminalSeen.current.add(key); finishedChanged = true; }
      }
      if (finishedChanged) { setNotice(''); void refreshTask(); }
    } catch (cause) {
      if (!signal?.aborted && alive.current && sequence === readSequence.current) setReadError(message(cause));
    } finally { if (alive.current && sequence === readSequence.current && !signal?.aborted) setLoading(false); }
  }, [task.id, refreshTask]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await load(controller.signal);
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), snapshotRef.current?.options.activeRepair || pendingRef.current ? 1800 : 6000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [load, task.version]);

  function remember(command: PendingRepair | null) {
    if (command) localStorage.setItem(cacheKey(task.id), JSON.stringify(command));
    else localStorage.removeItem(cacheKey(task.id));
    pendingRef.current = command; setPending(command); setStorageError('');
  }
  async function checkReceipt() {
    const command = pendingRef.current;
    if (!command || lock.current) return;
    lock.current = true; setBusy(true); setError(''); setNotice('');
    try {
      const result = await api.getRepairReceipt(task.id, command.input.requestId);
      if (!alive.current) return;
      const repair = matchRepairReceipt(task.id, command, result);
      if (repair) {
        acceptRepair(repair); remember(null); setNotice('已核对同一次请求，正在读取服务端最新返修记录。');
        void load(); void refreshTask();
      } else setNotice('服务端尚无可确认的同一次请求回执。原请求和输入继续保留，请稍后再次核对。');
    } catch (cause) { if (alive.current) setError(`暂时无法核对回执。${message(cause)} 原请求和输入继续保留。`); }
    finally { lock.current = false; if (alive.current) setBusy(false); }
  }
  async function send(command: PendingRepair) {
    if (lock.current || pendingRef.current) return;
    try { command = repairCommandSchema.parse(command); }
    catch (cause) { setError(message(cause)); return; }
    lock.current = true; setBusy(true); setError(''); setNotice('');
    let dispatched = false;
    try {
      remember(command); dispatched = true;
      const result = command.kind === 'start' ? await api.startAcceptanceRepair(task.id, command.input)
        : await api.stopAcceptanceRepair(task.id, command.repairId, command.input);
      const confirmed = matchRepairReceipt(task.id, command, await api.getRepairReceipt(task.id, command.input.requestId));
      if (!confirmed || confirmed.id !== result.repair.id) throw new ApiError(200, 'INVALID_RESPONSE', '返修回执尚未对应原请求。');
      if (!alive.current) return;
      acceptRepair(confirmed); remember(null); void load();
      setNotice(command.kind === 'start' ? '授权已保存，服务端正在按固定范围返修。关闭页面后仍会继续。' : '停止请求已保存，正在等待当前动作结束。');
      if (command.kind === 'start') onClose();
      requestAnimationFrame(() => (stopStatus.current || heading.current)?.focus());
    } catch (cause) {
      if (!alive.current) return;
      const unknown = dispatched && (!(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500 || cause.code === 'INVALID_RESPONSE');
      if (!unknown && dispatched) {
        try {
          const result = await api.getRepairReceipt(task.id, command.input.requestId);
          if (!alive.current) return;
          const repair = matchRepairReceipt(task.id, command, result);
          if (repair) {
            acceptRepair(repair); remember(null); void load();
            setNotice('已回读同一次请求的保存回执，请以服务端返修记录为准。'); return;
          }
          if (result.receipt || result.repair) {
            setError('回执与原请求尚未完全对应，原输入继续保留。请核对同一次请求。'); return;
          }
          remember(null);
        } catch {
          setError('本次请求被拒绝，但回执尚未核对。原输入和请求标识继续保留，请先核对同一次请求。'); return;
        }
      }
      setError(!dispatched ? '浏览器无法保存原请求，本次操作尚未发送。请恢复本地存储后重试。'
        : unknown ? '本次操作回执尚未确认。原请求和输入已保存，只能先核对同一次请求。' : message(cause));
      if (!unknown) void load();
    } finally { lock.current = false; if (alive.current) setBusy(false); }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    const selectedEvidence = evidence.find(row => evidenceKey(row) === draft.evidence);
    if (formLocked || !selectedItem || !options?.checklistId || !options.revisionId || !selectedEvidence
      || (selectedEvidence.kind !== 'engineering' && selectedEvidence.kind !== 'browser') || !consented || !draft.authorizedBy.trim()) return;
    void send({ kind: 'start', input: { version: options.taskVersion, requestId: crypto.randomUUID(), checklistId: options.checklistId,
      itemId: selectedItem.id, revisionId: options.revisionId, evidence: { kind: selectedEvidence.kind, id: selectedEvidence.id },
      authorizedBy: draft.authorizedBy.trim(), maxRounds: draft.maxRounds, ...(draft.instruction.trim() ? { instruction: draft.instruction.trim() } : {}) } });
  }
  return <section className="acceptance-section repair-panel" aria-label="限次返修">
    <div className="acceptance-section-heading"><div><h3 ref={heading} tabIndex={-1}>限次返修</h3><p>一次授权，在固定范围内自动应用修改并复验。技术通过后交还 Builder 逐项验收。</p></div>
      <button type="button" className="button" disabled={loading || busy} onClick={() => void load()}><RefreshCw size={15} />刷新返修记录</button></div>
    {loading ? <p role="status">正在读取返修授权范围与运行记录…</p> : null}
    {readError ? <p className="form-error" role="alert">{readError} 当前记录待核实，暂停新的提交。已有运行仍可能在服务端继续。</p> : null}
    {storageError ? <p className="form-error" role="alert">{storageError}</p> : null}
    {error ? <p className="form-error" role="alert">{error}</p> : null}
    {notice ? <p className="acceptance-notice" role="status">{notice}</p> : null}
    {globalActive ? <p className="acceptance-callout" role="status">{globalActive.taskId === task.id ? '本任务正在返修，暂停清单与业务判断提交。' : `任务 ${globalActive.taskId} 正在返修，当前暂停新的提交。`}返修记录 {globalActive.id}。关闭页面不会停止服务端运行。</p> : null}
    {pending ? <div className="acceptance-callout"><p role="status">{pending.kind === 'start' ? '启动' : '停止'}请求待核对，暂停新的提交。原输入与请求标识保存在本机浏览器中。</p>
      <small>请求标识 {pending.input.requestId}</small><details><summary>查看待核对的原请求</summary><pre tabIndex={0} aria-label="待核对的原请求">{JSON.stringify(pending, null, 2)}</pre></details>
      <button type="button" className="button" disabled={busy} onClick={() => void checkReceipt()}>核对同一次{pending.kind === 'start' ? '启动' : '停止'}请求</button></div> : null}
    {selectedItem ? <form className="repair-form" onSubmit={submit}>
      <div className="acceptance-section-heading"><h4>返修本条验收条件</h4><button type="button" className="text-button" onClick={onClose}>收起授权表单</button></div>
      <p className="repair-item-text">{selectedItem.text}</p>
      <dl className="repair-facts"><div><dt>固定目标</dt><dd>{options?.target ? `${options.target.name} · ${options.target.id}` : '尚无可写登记目标'}</dd></div>
        <div><dt>当前成果</dt><dd>{options?.revisionId || '尚无成果'}</dd></div><div><dt>上下文包</dt><dd>{options?.bundleId || '尚无固定上下文包'}</dd></div></dl>
      {options?.target ? <details className="repair-scope" open><summary>本次授权的文件范围</summary><p>仅可自动修改以下文件。读取范围与写入范围分别固定，越界会停止。</p>
        <strong>可写文件</strong><ul>{options.target.files.map(file => <li key={file}>{file}</li>)}</ul>
        <strong>只读文件</strong>{options.target.readFiles.length ? <ul>{options.target.readFiles.map(file => <li key={file}>{file}</li>)}</ul> : <p>无额外只读文件。</p>}</details> : null}
      {options?.reasons.length ? <ul className="acceptance-warning">{options.reasons.map(reason => <li key={reason}>{reason}</li>)}</ul> : null}
      {!evidence.length ? <p className="acceptance-callout">当前没有可自动处理的明确技术失败。人工登记的失败和业务判断不能直接启动自动返修，请先核对工程检查或浏览器场景。</p> : null}
      {options && options.taskVersion !== task.version ? <p className="acceptance-warning">任务修订已变化，请先刷新验收记录，核对当前成果后再授权。</p> : null}
      {!selectedItemCurrent ? <p className="acceptance-warning">该条目已不在当前验收清单中，请从上方重新选择条目。</p> : null}
      {options && !authorizationCurrent ? <p className="acceptance-warning">授权范围与当前读取的成果或清单不一致，请刷新验收记录和返修记录后重新核对。</p> : null}
      <fieldset disabled={formLocked}><legend>授权依据与轮次</legend>
        <p className="form-hint">无需先保存“未通过”的业务判断。只有固定回归、构建或浏览器场景的明确技术失败可进入返修。</p>
        <label className="form-field"><span>明确技术失败</span><select required value={draft.evidence} onChange={event => setDraft({ ...draft, evidence: event.target.value, consent: null })}>
          <option value="">请选择本条需要处理的失败记录</option>{evidence.map(row => <option key={evidenceKey(row)} value={evidenceKey(row)}>{row.title} · {row.id}</option>)}</select></label>
        {evidence.filter(row => evidenceKey(row) === draft.evidence).map(row => <div className="repair-failure" key={evidenceKey(row)}><p>{row.summary}</p><small>失败记录 {row.id} · 成果 {row.revisionId}</small>
          {onOpenEvidence ? <button className="text-button" type="button" onClick={() => onOpenEvidence(row.kind)}>核对失败原记录</button> : null}</div>)}
        <div className="form-columns"><label className="form-field"><span>授权人</span><input required autoComplete="name" value={draft.authorizedBy} onChange={event => setDraft({ ...draft, authorizedBy: event.target.value })} /><small>本机人工声明，用于保留本次授权依据。</small></label>
          <label className="form-field"><span>最多返修轮次</span><select value={draft.maxRounds} onChange={event => { const value = Number(event.target.value); if (value === 1 || value === 2 || value === 3) setDraft({ ...draft, maxRounds: value, consent: null }); }}><option value={1}>1 轮</option><option value={2}>2 轮</option><option value={3}>3 轮</option></select><small>默认 2 轮，每轮应用后重新检查。</small></label></div>
        <label className="form-field"><span>补充要求，可选</span><textarea rows={3} maxLength={2000} value={draft.instruction} onChange={event => setDraft({ ...draft, instruction: event.target.value, consent: null })} placeholder="补充失败场景、预期行为或需要保留的行为" /></label>
        <label className="repair-consent"><input type="checkbox" required checked={consented} onChange={event => setDraft({ ...draft, consent: event.target.checked ? authorizationKey : null })} /><span>我授权服务端在上述固定文件范围内自动应用修改，最多返修 {draft.maxRounds} 轮，并执行固定回归、构建、预览及登记场景复验。停止时保留已经应用的修改。</span></label>
        <button type="submit" className="button primary" disabled={!draft.evidence || !draft.authorizedBy.trim() || !consented}>授权自动应用并开始返修</button>
        <p className="form-hint">关闭页面后服务继续。技术通过只提供验收依据，业务通过仍由 Builder 明确保存。</p>
      </fieldset>
    </form> : !snapshot?.repairs.length && !loading ? <p className="form-hint">在上方具体验收条目中选择“为本条授权限次返修”，核对失败与文件范围后再启动。</p> : null}
    <div className="repair-runs">{snapshot?.repairs.map(repair => {
      const currentIdentity = current && !acceptance.checklistStale && repair.currentRevisionId === acceptance.currentRevision?.id
        && repair.authorization.checklistId === acceptance.checklist?.id;
      const ready = repair.state.kind === 'finished' && repair.state.outcome === 'ready_for_acceptance';
      return <article className="repair-run" key={repair.id}>
      <div className="acceptance-section-heading"><div><h4>{repair.authorization.itemText}</h4><p>{formatTime(repair.createdAt)} · {repair.authorization.authorizedBy} 授权 · 最多 {repair.authorization.maxRounds} 轮</p></div>
        {repair.state.kind === 'active' ? <button type="button" className="button" disabled={busy || Boolean(pending) || Boolean(storageError)} onClick={() => void send({ kind: 'stop', repairId: repair.id, input: { requestId: crypto.randomUUID() } })}><Square size={14} />停止返修</button> : null}</div>
      <p className={`repair-run-status ${ready && currentIdentity ? 'is-ready' : ''}`} ref={repair.state.kind !== 'finished' ? stopStatus : undefined} tabIndex={-1} role={repair.state.kind === 'stopping' ? 'status' : undefined}>
        {repair.state.kind === 'active' ? `正在${stageLabels[repair.state.stage]}` : repair.state.kind === 'stopping' ? '正在停止，等待当前动作结束。已应用修改会保留。' : ready && !currentIdentity ? current ? '当时技术检查通过，当前成果或清单已变化' : '当时技术检查通过，当前适用性待核实' : outcomeLabels[repair.state.outcome]}</p>
      {repair.state.kind === 'finished' ? <><p className="preserve-lines">{repair.state.reason}</p>{repair.state.errorCode ? <small>原因标识 {repair.state.errorCode}</small> : null}
        {ready ? <><p className="acceptance-callout">{currentIdentity ? '这份成果的技术链已通过。请 Builder 试用当前成果，再逐项保存业务判断。' : '原技术通过结论作为历史保留，不能用于当前成果或清单的验收。请核对当前成果与证据。'}</p>
          {repair.authorization.failure.kind === 'browser' ? <ProjectCheckProposal taskId={task.id} repairId={repair.id} disabled={task.status === 'archived' || blocked || busy || Boolean(pending) || Boolean(readError)} />
            : <p className="form-hint">这次返修来源是工程检查。首版项目检查仅支持已登记的浏览器缺陷场景，当前没有对应适配。</p>}</> : null}</> : null}
      <small>返修记录 {repair.id} · 当前成果 {repair.currentRevisionId || '尚未生成新成果'}</small>
      <details className="repair-authorization"><summary>核对固定授权与失败依据</summary><dl className="repair-facts"><div><dt>原成果</dt><dd>{repair.authorization.seedRevisionId}</dd></div><div><dt>上下文包</dt><dd>{repair.authorization.bundleId}</dd></div><div><dt>目标</dt><dd>{repair.authorization.targetId}</dd></div></dl>
        <p>{repair.authorization.failure.evidence.summary}</p><small>失败记录 {repair.authorization.failure.id}</small><p className="preserve-lines">{repair.authorization.instruction || '未补充额外要求。'}</p>
        <details><summary>查看完整授权快照</summary><pre tabIndex={0} aria-label="完整返修授权快照">{JSON.stringify(repair.authorization, null, 2)}</pre></details></details>
      {repair.rounds.map(round => <details className="repair-round" key={round.number} open={round.result === 'running'}><summary>第 {round.number} 轮 · {roundLabels[round.result]} · {formatTime(round.startedAt)}</summary>
        {round.reason ? <p className="preserve-lines">{round.reason}</p> : null}<dl className="repair-facts"><div><dt>实现运行</dt><dd>{round.implementationId || '尚无记录'}</dd></div><div><dt>新成果</dt><dd>{round.revisionId || '尚无记录'}</dd></div></dl>
        {round.operationIds.length ? <p>工程子记录 {round.operationIds.join('、')}</p> : null}{round.browserReportIds.length ? <p>浏览器证据 {round.browserReportIds.join('、')}</p> : null}
        {onOpenEvidence && (round.operationIds.length || round.browserReportIds.length) ? <div className="acceptance-actions">{round.operationIds.length ? <button type="button" className="text-button" onClick={() => onOpenEvidence('engineering')}>到工程检查核对子记录</button> : null}{round.browserReportIds.length ? <button type="button" className="text-button" onClick={() => onOpenEvidence('browser')}>到浏览器验证核对证据</button> : null}</div> : null}
        <ol className="repair-steps">{round.steps.map((step, index) => <li key={`${step.stage}:${index}`}><strong>{stageLabels[step.stage]}</strong><span>{step.status === 'intent' ? '已记录调用意图，结果待回读' : step.status === 'recorded' ? '已关联子记录' : '动作已结束'}</span>{step.subjectId ? <small>子记录 {step.subjectId}</small> : null}</li>)}</ol>
        <details><summary>查看本轮原始记录</summary><pre tabIndex={0} aria-label={`第 ${round.number} 轮返修原始记录`}>{JSON.stringify(round, null, 2)}</pre></details>
      </details>)}
    </article>; })}</div>
  </section>;
}
