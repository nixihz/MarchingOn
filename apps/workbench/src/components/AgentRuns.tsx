import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Play, RefreshCw, Square } from 'lucide-react';
import { api, ApiError } from '../api';
import { projectKey } from '../project-scope';
import type { ReviewedPlanSelection } from '../implementation-session';
import type { Capabilities, Run, AgentRole, Bundle, StartRunInput, Task } from '../types';
import { EmptyState, formatTime } from './shared';

const active = (run: Run) => run.status === 'queued' || run.status === 'running';
const labels: Record<Run['status'], string> = {
  queued: '准备中', running: '分析中', succeeded: '分析已返回', failed: '运行失败', cancelled: '已停止', interrupted: '已中断',
};
const roleLabels = { analyst: '任务分析', reviewer: '独立方案检查' };
const pendingKey = (taskId: string) => projectKey(`marchingon.pending-run.v1.${taskId}`);

function readPending(taskId: string): StartRunInput | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(pendingKey(taskId)) || 'null');
    return value && Number.isSafeInteger(value.version) && value.version > 0
      && typeof value.bundleId === 'string' && typeof value.requestId === 'string'
      && ['analyst', 'reviewer'].includes(value.role)
      && (value.hostId === undefined || (value.role === 'reviewer' && value.hostId === 'claude-code'))
      && (value.parentRunId === undefined || typeof value.parentRunId === 'string') ? value : null;
  } catch { return null; }
}

function clearPending(taskId: string, requestId: string) {
  try {
    if (readPending(taskId)?.requestId === requestId) sessionStorage.removeItem(pendingKey(taskId));
  } catch {
    // 已收到服务回执时，清理浏览器缓存失败不能否认实际运行。
  }
}

function mergeRuns(current: Run[], incoming: Run[]) {
  const records = new Map(current.map(run => [run.id, run]));
  for (const run of incoming) {
    const previous = records.get(run.id);
    // 迟到的轮询不能将已经确认的终态恢复为运行中。
    const older = previous && ((!active(previous) && active(run)) || previous.events.length > run.events.length);
    records.set(run.id, older ? { ...previous, stale: previous.stale || run.stale } : run);
  }
  return [...records.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function AgentRuns({ task, onTaskUpdated, onUseReviewedPlan }: {
  task: Task;
  onTaskUpdated: (task: Task) => void;
  onUseReviewedPlan?: (selection: ReviewedPlanSelection) => void;
}) {
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const [bundles, setBundles] = useState<Bundle[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [bundleId, setBundleId] = useState('');
  const [role, setRole] = useState<AgentRole>('analyst');
  const [useClaudeReview, setUseClaudeReview] = useState(false);
  const [parentId, setParentId] = useState('');
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [uncertain, setUncertain] = useState<StartRunInput | null>(() => readPending(task.id));
  const loadSequence = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    let current = true;
    const sequence = ++loadSequence.current;
    setLoading(true);
    Promise.all([api.getCapabilities(task.id), api.listBundles(task.id), api.listRuns(task.id), api.getTask(task.id)])
      .then(([host, nextBundles, nextRuns, latestTask]) => {
        if (!current || sequence !== loadSequence.current) return;
        setCapabilities(host);
        setBundles(nextBundles);
        setRuns(currentRuns => mergeRuns(currentRuns, nextRuns));
        onTaskUpdated(latestTask);
        setBundleId(id => nextBundles.some(bundle => bundle.id === id && !bundle.stale) ? id : nextBundles.find(bundle => !bundle.stale)?.id || '');
        setError('');
        setUncertain(input => {
          if (input && nextRuns.some(run => run.requestId === input.requestId)) {
            clearPending(task.id, input.requestId);
            return null;
          }
          return input;
        });
      })
      .catch(cause => { if (current) setError(cause instanceof Error ? cause.message : '读取 Agent 记录失败。'); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [task.id, task.scopeVersion, revision, onTaskUpdated]);

  const hasActive = runs.some(active);
  useEffect(() => {
    if (!hasActive) return;
    let disposed = false;
    let timer: number;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const nextRuns = await api.listRuns(task.id, controller.signal);
        if (!disposed) setRuns(currentRuns => mergeRuns(currentRuns, nextRuns));
      } catch (cause) {
        if (!disposed && !(cause instanceof DOMException && cause.name === 'AbortError')) setError('运行记录暂时无法刷新；服务中的任务可能仍在执行。请恢复连接后核对，勿重复启动。');
      } finally {
        if (!disposed) timer = window.setTimeout(poll, 2000);
      }
    };
    timer = window.setTimeout(poll, 1200);
    return () => { disposed = true; controller.abort(); window.clearTimeout(timer); };
  }, [task.id, hasActive]);

  const selectedBundle = bundles.find(bundle => bundle.id === bundleId);
  const parents = runs.filter(run => run.bundleId === bundleId && run.role === 'analyst' && run.status === 'succeeded' && !run.stale);
  const selectedParentId = parents.some(run => run.id === parentId) ? parentId : parents[0]?.id || '';
  const pilotSelected = role === 'reviewer' && useClaudeReview;
  const activeHost = pilotSelected ? capabilities?.reviewHost : capabilities?.host;
  const hostName = pilotSelected ? 'Claude Code · 独立方案检查' : 'Codex · 分析模式';
  const ready = Boolean(task.status !== 'archived' && activeHost?.executionEnabled === true && selectedBundle && !selectedBundle.stale && selectedBundle.scopeVersion === task.scopeVersion && task.goal.trim() && task.acceptance.trim() && (role === 'analyst' || selectedParentId));

  async function refresh() {
    setLoading(true);
    try {
      const latest = await api.getTask(task.id);
      onTaskUpdated(latest);
      setRevision(value => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '刷新任务失败。');
      setLoading(false);
    }
  }

  async function start(retry?: StartRunInput) {
    if (starting) return;
    const input: StartRunInput = retry || { version: task.version, bundleId, role, requestId: crypto.randomUUID(),
      ...(role === 'reviewer' ? { parentRunId: selectedParentId } : {}), ...(pilotSelected ? { hostId: 'claude-code' } : {}) };
    setStarting(true);
    setError('');
    setNotice('');
    let dispatched = false;
    try {
      // 在请求前保留标识，切换页签后也能核对同一次启动。
      sessionStorage.setItem(pendingKey(task.id), JSON.stringify(input));
      dispatched = true;
      const { task: updated, run } = await api.startRun(task.id, input);
      clearPending(task.id, input.requestId);
      onTaskUpdated(updated);
      if (!mounted.current) return;
      setRuns(current => mergeRuns(current, [run]));
      setUncertain(null);
      setNotice('运行已登记。关闭页面不会删除这次运行记录。');
    } catch (cause) {
      if (!mounted.current) return;
      setError(!dispatched ? '浏览器暂时无法保存请求标识，因此尚未启动。请允许此页面的会话存储后重试。' : cause instanceof Error ? cause.message : '启动失败。');
      if (dispatched && (!(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500 || cause.code === 'INVALID_RESPONSE')) setUncertain(input);
      else { clearPending(task.id, input.requestId); setUncertain(null); }
    } finally { if (mounted.current) setStarting(false); }
  }

  async function cancel(run: Run) {
    if (stopping) return;
    setStopping(run.id);
    setError('');
    try {
      const updated = await api.cancelRun(task.id, run.id);
      if (!mounted.current) return;
      setRuns(current => mergeRuns(current, [updated]));
      setNotice(active(updated) ? '停止请求已发送，等待执行端确认。' : '运行状态已更新，历史记录保留。');
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : '停止失败，请核对运行状态。');
    } finally { if (mounted.current) setStopping(null); }
  }

  return <section aria-labelledby="agent-heading">
    <div className="panel-heading"><div><h2 id="agent-heading">Agent 分析</h2><p>基于固定上下文包分析目标，再由独立运行检查方案。结果是建议，不代表测试或业务验收通过。</p></div>
      <button className="button" type="button" onClick={() => void refresh()} disabled={loading || starting}><RefreshCw size={15} />刷新记录</button></div>
    <div className="agent-host"><strong>{hostName}</strong><span>{capabilities ? activeHost?.installed ? `已发现 ${activeHost.version || '本机宿主'}` : '尚不可用' : '正在检查宿主…'}</span>
      <p>{activeHost?.message || (capabilities ? '此任务当前不能启动 Claude Code 试点。' : '正在读取宿主入口。')}</p><p>只分析提供的快照，不修改代码、不运行测试或发布。宿主已安装不表示认证与当前运行已验证。</p></div>
    <div className="run-composer">
      <div className="form-columns">
        <label className="form-field"><span>上下文包</span><select value={bundleId} onChange={event => setBundleId(event.target.value)} disabled={loading || starting || Boolean(uncertain)}>
          <option value="">请先在上下文页创建快照</option>{bundles.map(bundle => <option key={bundle.id} value={bundle.id} disabled={bundle.stale || bundle.scopeVersion !== task.scopeVersion}>{formatTime(bundle.createdAt)} · {bundle.digest.slice(0, 8)}{bundle.stale ? ' · 已过期' : ''}</option>)}</select></label>
        <label className="form-field"><span>Agent 职责</span><select value={role} onChange={event => setRole(event.target.value as AgentRole)} disabled={loading || starting || Boolean(uncertain)}><option value="analyst">任务分析</option><option value="reviewer">独立方案检查</option></select></label>
      </div>
      {role === 'reviewer' ? <label className="form-field"><span>被检查的分析</span><select value={selectedParentId} onChange={event => setParentId(event.target.value)} disabled={loading || starting || Boolean(uncertain)}>
        <option value="">需要同一快照的成功分析</option>{parents.map(run => <option key={run.id} value={run.id}>{formatTime(run.createdAt)} · {run.id.slice(0, 8)}</option>)}</select></label> : null}
      {role === 'reviewer' && (capabilities?.reviewHost || pilotSelected) ? <div>
        <label><input type="checkbox" checked={useClaudeReview} onChange={event => setUseClaudeReview(event.target.checked)} disabled={loading || starting || Boolean(uncertain)} /> 使用 Claude Code 试点</label>
        {pilotSelected ? <p className="form-hint">本次将把同一上下文包和选中的分析结果发送给已配置的 Claude Code API 路由，不会改用 Codex。</p> : null}
      </div> : null}
      <p className="form-hint">{capabilities?.roles.find(item => item.id === role)?.description || (role === 'analyst' ? '梳理事实、缺口与推进步骤。' : '独立检查前次分析的依据、假设与遗漏。')}</p>
      {!task.goal.trim() || !task.acceptance.trim() ? <p className="run-warning">请先补齐任务目标和验收条件。</p> : null}
      {selectedBundle ? <p className="form-hint">将发送 {selectedBundle.sources.length} 项已选择资料及任务快照，范围修订 {selectedBundle.scopeVersion}。运行前会核对来源指纹。</p> : null}
      {selectedBundle?.staleReasons?.length ? <ul className="warning-list">{selectedBundle.staleReasons.map((reason, index) => <li key={index}>{reason.message}</li>)}</ul> : null}
      <div className="run-actions"><button className="button primary" type="button" disabled={!ready || loading || starting || hasActive || Boolean(uncertain)} onClick={() => void start()}><Play size={15} />{starting ? '正在登记…' : role === 'analyst' ? '启动任务分析' : '启动独立检查'}</button>
        <span>{hasActive ? '本任务有运行尚未结束。' : '每次启动保留一份独立记录。'}</span></div>
    </div>
    {notice ? <p className="inline-notice" role="status">{notice}</p> : null}
    {error ? <div className="form-error" role="alert"><p>{error}</p><button className="text-button" type="button" onClick={() => void refresh()} disabled={loading || starting}>刷新任务与运行</button></div> : null}
    {uncertain ? <div className="uncertain-request" role="status"><p>启动结果尚未确认。可以先刷新核对，或使用同一请求标识再次查询启动结果，避免重复运行。</p><button className="button" type="button" disabled={starting || loading} onClick={() => void start(uncertain)}>核对同一次启动请求</button></div> : null}
    <div className="run-history"><h3>运行记录</h3><p className="form-hint">失败或中断后，核对原因再用上方表单发起新运行；不会自动重跑。</p>
      {runs.length ? runs.map(run => <RunRecord key={run.id} run={run} currentScope={task.scopeVersion} stopping={stopping === run.id}
        onCancel={() => void cancel(run)} onUseReviewedPlan={task.status === 'archived' ? undefined : onUseReviewedPlan} />)
        : <EmptyState title="还没有 Agent 运行">创建上下文包后启动任务分析。这里将保留实际运行状态和返回结果。</EmptyState>}
    </div>
  </section>;
}

function RunRecord({ run, currentScope, stopping, onCancel, onUseReviewedPlan }: {
  run: Run;
  currentScope: number;
  stopping: boolean;
  onCancel: () => void;
  onUseReviewedPlan?: (selection: ReviewedPlanSelection) => void;
}) {
  const stale = run.stale || run.freshnessStale || run.scopeVersion !== currentScope;
  const selection = !stale && run.role === 'reviewer' && run.status === 'succeeded' && run.result && run.parentRunId
    ? { scopeVersion: run.scopeVersion, bundleId: run.bundleId, reviewRunId: run.id, analysisRunId: run.parentRunId } : null;
  return <article className="run-record">
    <div className="record-heading"><h4>{roleLabels[run.role]}<span className="run-id">{run.id.slice(0, 8)}</span></h4><span className={`result ${run.status === 'failed' ? 'result-fail' : run.status === 'succeeded' ? '' : 'result-unverified'}`}>{labels[run.status]}</span></div>
    <div className="record-labels"><span>{formatTime(run.createdAt)}</span><span>快照 {run.bundleDigest.slice(0, 12)}</span><span>范围修订 {run.scopeVersion}</span>{stale ? <span className="stale-label">依据已过期</span> : null}</div>
    {run.staleReasons?.length ? <ul className="warning-list">{run.staleReasons.map((reason, index) => <li key={index}>{reason.message}</li>)}</ul> : stale ? <p className="run-warning">当前任务范围已变化，历史分析仍保留。</p> : null}
    {active(run) ? <div className="run-progress"><p>{run.status === 'queued' ? '运行已登记，等待执行端开始。' : '执行端正在分析。页面定期读取真实运行状态。'}</p><button className="button" type="button" disabled={stopping} onClick={onCancel}><Square size={14} />{stopping ? '正在停止…' : '停止本次运行'}</button></div> : null}
    {run.error ? <p className="run-error">{run.error}</p> : null}
    {run.result ? <div className="run-result"><p className="result-disclaimer">Agent 建议 · 尚未转换为验收证据或人工决定</p><p className="preserve-lines">{run.result.summary}</p>
      {selection && onUseReviewedPlan ? <div className="run-actions">
        <button className="button" type="button" onClick={() => onUseReviewedPlan(selection)}>带此方案继续实现<ArrowRight size={15} /></button>
        <span>只带入方案依据，不启动模型。</span>
      </div> : null}
      {run.result.findings.length ? <><h5>发现与依据</h5><ul className="finding-list">{run.result.findings.map((finding, index) => <li key={index}><span className={`finding-severity severity-${finding.severity}`}>{finding.severity === 'critical' ? '关键问题' : finding.severity === 'warning' ? '需核实' : '信息'}</span><p className="preserve-lines">{finding.detail}</p>{finding.sourceIds.length ? <small>资料引用：{finding.sourceIds.join('、')}</small> : null}</li>)}</ul></> : null}
      {run.result.nextSteps.length ? <><h5>建议下一步</h5><ol>{run.result.nextSteps.map((step, index) => <li className="preserve-lines" key={index}>{step}</li>)}</ol></> : null}
      {run.result.limitations.length ? <><h5>适用限制</h5><ul>{run.result.limitations.map((limit, index) => <li className="preserve-lines" key={index}>{limit}</li>)}</ul></> : null}
    </div> : null}
    <details className="run-facts"><summary>运行依据与事件</summary><dl><div><dt>宿主版本</dt><dd>{run.hostId === 'claude-code' ? 'Claude Code · ' : run.hostId === 'codex' ? 'Codex · ' : ''}{run.hostVersion || '未记录'}</dd></div><div><dt>Skill 版本</dt><dd><code>{run.skillVersion || '未记录'}</code></dd></div>{run.parentRunId ? <div><dt>检查对象</dt><dd><code>{run.parentRunId}</code></dd></div> : null}<div><dt>完成时间</dt><dd>{run.finishedAt ? formatTime(run.finishedAt) : '尚未结束'}</dd></div></dl>
      {run.events.length ? <ol className="run-events">{run.events.map((event, index) => <li key={index}><time>{formatTime(event.createdAt)}</time><span>{event.message || event.type}</span></li>)}</ol> : <p className="form-hint">尚无运行事件。</p>}
    </details>
  </article>;
}
