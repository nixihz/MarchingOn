import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Play, RefreshCw, Square } from 'lucide-react';
import { api } from '../api';
import { browserVerificationApi } from '../implementation-api';
import { projectCheckCommandLabels, useProjectCheckCommand } from '../project-check-request';
import type { ProjectCheckAdoption, ProjectCheckBuildRef, ProjectCheckCandidate, ProjectCheckProof, ProjectSetup, Task } from '../types';
import { formatTime } from './shared';
import { Field, RawDetails, fingerprint, useRead } from './reuse/shared';
import './project-checks.css';

const scenarioName = (id: string) => id === 'demo-list-recovery' ? '列表失败恢复' : id === 'demo-mobile-layout' ? '移动端页面布局' : id;
const proofLabel = (proof: ProjectCheckProof) => proof.status === 'stopping' ? '停止中'
  : proof.status === 'running' ? `正在验证${proof.stage === 'broken' ? '原失败版本' : '修复版本'}`
    : proof.outcome === 'proved' ? '双向验证成立' : proof.outcome === 'not-proved' ? '双向验证未成立' : '双向验证结果未知';
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : '读取失败，请稍后核对。';
type CheckWrite = ReturnType<typeof useProjectCheckCommand>;

function CommandStatus({ write }: { write: CheckWrite }) {
  return <>
    {write.error ? <p className="form-error" role="alert">{write.error}</p> : null}
    {write.storageError ? <p className="form-error" role="alert">{write.storageError}</p> : null}
    {write.notice ? <p className="project-check-notice" role="status">{write.notice}</p> : null}
    {write.pending ? <div className="project-check-callout" role="status">
      <p>{projectCheckCommandLabels[write.pending.kind]}的回执待核对。暂停新的操作，原请求和输入继续保留。</p>
      <small>请求标识 {write.pending.input.requestId}</small>
      <RawDetails title="查看待核对的原请求" value={write.pending} />
      <button type="button" className="button" disabled={write.busy} onClick={() => void write.checkReceipt()}>核对同一次请求</button>
      {write.receiptMissing ? <button type="button" className="button" disabled={write.busy} onClick={() => void write.retrySameRequest()}>按原请求重试</button> : null}
    </div> : null}
  </>;
}

export function ProjectCheckProposal({ taskId, repairId, disabled }: { taskId: string; repairId: string; disabled: boolean }) {
  const [proposed, setProposed] = useState(false);
  const write = useProjectCheckCommand(`proposal:${taskId}:${repairId}`, () => setProposed(true));
  return <div className="project-check-proposal">
    <p>将这次缺陷和修复提出为项目检查候选，再到“项目接入”审阅双向证据与适用范围。</p>
    <button type="button" className="button" disabled={disabled || write.locked || proposed} onClick={() => void write.send({
      kind: 'propose', taskId, input: { repairId, requestId: crypto.randomUUID() },
    })}>{write.busy ? '正在提出…' : proposed ? '检查候选已提出' : '提出项目检查候选'}</button>
    <CommandStatus write={write} />
  </div>;
}

function BuildIdentity({ build }: { build: ProjectCheckBuildRef }) {
  return <dl className="project-check-facts">
    <div><dt>成果</dt><dd>{build.revisionId}</dd></div>
    <div><dt>固定构建</dt><dd>{build.buildOperationId}</dd></div>
    <div><dt>源码指纹</dt><dd><code>{build.sourceDigest}</code></dd></div>
    <div><dt>产物指纹</dt><dd><code>{build.artifactDigest}</code></dd></div>
  </dl>;
}

function CheckReport({ taskId, reportId }: { taskId: string; reportId: string }) {
  const read = useRead(useCallback((signal: AbortSignal) => browserVerificationApi.get(taskId, reportId, signal), [taskId, reportId]));
  const report = read.data;
  const running = report?.status === 'queued' || report?.status === 'running';
  useEffect(() => {
    if (!running || read.loading) return;
    const timer = setTimeout(read.reload, 1500);
    return () => clearTimeout(timer);
  }, [running, read.loading, read.reload]);
  return <div className="project-check-report">
    <p className="form-hint">报告 {reportId}</p>
    {read.loading ? <p role="status">正在读取报告…</p> : null}
    {read.error ? <p className="form-error" role="alert">{read.error}<button type="button" className="text-button" onClick={read.reload}>重新读取报告</button></p> : null}
    {report ? <>
      <span className={`result ${report.outcome === 'passed' && !read.error ? 'result-pass' : report.outcome === 'failed' && !read.error ? 'result-fail' : 'result-unverified'}`}>
        {read.error ? '报告待核实' : report.status === 'running' || report.status === 'queued' ? '执行中' : report.outcome === 'passed' ? '场景通过' : report.outcome === 'failed' ? '场景失败' : '结果未知'}</span>
      {report.error ? <p className="form-error">{report.error}</p> : null}
      <ul className="project-check-assertions">{report.checks.map(check => <li key={check.id}>
        <strong>{check.passed ? '通过' : '失败'} · {check.label}</strong>
        <span>预期 {JSON.stringify(check.expected) ?? '未取得'}</span><span>实际 {JSON.stringify(check.actual) ?? '未取得'}</span>
      </li>)}</ul>
      {report.screenshots.length ? <div className="project-check-actions">{report.screenshots.map(screenshot =>
        <a key={screenshot.fileName} className="text-button" href={browserVerificationApi.artifact(taskId, reportId, screenshot.fileName)} target="_blank" rel="noreferrer">查看截图 · {screenshot.label}</a>)}</div> : null}
      <RawDetails title="查看浏览器报告原始记录" value={report} />
    </> : null}
  </div>;
}

export function ProjectChecksPanel({ setup, stale, onReload, onOpenTask }: {
  setup: ProjectSetup; stale: boolean; onReload: () => void; onOpenTask: (taskId: string) => void;
}) {
  const read = useRead(useCallback((signal: AbortSignal) => api.getProjectChecks(setup.id, signal), [setup.id, setup.revision?.id]));
  const [selectedId, setSelectedId] = useState('');
  const write = useProjectCheckCommand(`setup:${setup.id}`, () => { read.reload(); onReload(); });
  const candidates = read.data?.candidates || [];
  const pendingCandidateId = write.pending?.kind === 'activate' ? write.pending.input.checkAdoption?.candidateId
    : write.pending && 'candidateId' in write.pending ? write.pending.candidateId : '';
  const selected = candidates.find(item => item.id === selectedId) || candidates.find(item => item.id === pendingCandidateId) || candidates[0];
  const active = candidates.some(candidate => candidate.proofs.some(proof => proof.status !== 'finished'));
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(read.reload, 1800);
    return () => clearTimeout(timer);
  }, [active, read.data, read.reload]);
  const locked = stale || read.loading || Boolean(read.error) || write.locked;
  return <section className="setup-section project-checks" aria-labelledby={`project-checks-${setup.id}`}>
    <div className="project-check-heading"><div><h3 id={`project-checks-${setup.id}`}>缺陷形成的项目检查</h3>
      <p>先证明同一检查能识别原缺陷、放行修复，再由维护者启用。新任务继承新配置。</p></div>
      <button type="button" className="button" disabled={read.loading || write.busy} onClick={read.reload}><RefreshCw size={15} />刷新检查候选</button></div>
    {read.loading ? <p role="status">正在核对候选与双向验证记录…</p> : null}
    {read.error ? <p className="form-error" role="alert">{read.error} 当前候选状态待核实。</p> : null}
    <CommandStatus write={write} />
    {!candidates.length && !read.loading && !read.error ? <p className="form-hint">成功返修后，可在任务验收的返修记录中提出检查候选。</p> : null}
    {candidates.length ? <div className="project-check-workspace">
      <nav className="project-check-list" aria-label="项目检查候选">{candidates.map(candidate => {
        const latest = candidate.proofs[candidate.proofs.length - 1];
        const adopted = setup.revision?.config.engineering.projectChecks?.some(check => check.candidateId === candidate.id);
        return <button key={candidate.id} type="button" aria-current={selected?.id === candidate.id} onClick={() => setSelectedId(candidate.id)}>
          <strong>{candidate.source.itemText}</strong><span>{scenarioName(candidate.definition.scenarioId)}</span>
          <small>{candidate.rejections.length ? '已拒绝' : adopted ? '已随当前配置启用' : latest ? proofLabel(latest) : '尚未双向验证'}</small>
        </button>;
      })}</nav>
      {selected ? <CandidateDetail key={selected.id} candidate={selected} setup={setup} locked={locked} write={write} onOpenTask={onOpenTask} /> : null}
    </div> : null}
  </section>;
}

function CandidateDetail({ candidate, setup, locked, write, onOpenTask }: {
  candidate: ProjectCheckCandidate; setup: ProjectSetup; locked: boolean; write: CheckWrite; onOpenTask: (taskId: string) => void;
}) {
  const [adoption, setAdoption] = useState<ProjectCheckAdoption | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [prepareError, setPrepareError] = useState('');
  const [maintainer, setMaintainer] = useState(() => write.pending?.kind === 'activate' && write.pending.input.checkAdoption?.candidateId === candidate.id
    ? write.pending.input.maintainer.name : setup.revision?.maintainer.name || '');
  const [note, setNote] = useState(() => write.pending?.kind === 'activate' && write.pending.input.checkAdoption?.candidateId === candidate.id ? write.pending.input.maintainer.note || '' : '');
  const [reason, setReason] = useState(() => write.pending?.kind === 'reject' && write.pending.candidateId === candidate.id ? write.pending.input.reason : '');
  const latest = candidate.proofs[candidate.proofs.length - 1];
  const active = candidate.proofs.find(proof => proof.status !== 'finished');
  const rejected = candidate.rejections.length > 0;
  const adopted = setup.revision?.config.engineering.projectChecks?.find(check => check.candidateId === candidate.id);
  const canAdopt = !rejected && !active && latest?.outcome === 'proved' && latest.status === 'finished' && !adopted;
  const adoptionCurrent = adoption?.baseRevisionId === (setup.revision?.id ?? null) && adoption?.proofId === latest?.id;
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  async function prepare() {
    if (locked || preparing || !canAdopt) return;
    setPreparing(true); setPrepareError('');
    try { const next = await api.getProjectCheckAdoption(setup.id, candidate.id); if (alive.current) setAdoption(next); }
    catch (cause) { if (alive.current) setPrepareError(errorText(cause)); }
    finally { if (alive.current) setPreparing(false); }
  }
  function activate(event: FormEvent) {
    event.preventDefault();
    if (locked || !canAdopt || !adoption?.ready || !adoptionCurrent || !maintainer.trim()) return;
    void write.send({ kind: 'activate', setupId: setup.id, input: {
      requestId: crypto.randomUUID(), expectedConfigDigest: adoption.configDigest, expectedActiveRevisionId: adoption.baseRevisionId,
      checkAdoption: { candidateId: candidate.id, proofId: adoption.proofId }, maintainer: { name: maintainer.trim(), note: note.trim() },
    } });
  }
  return <article className="project-check-detail">
    <div className="project-check-heading"><div><h4>{candidate.source.itemText}</h4><p>{scenarioName(candidate.definition.scenarioId)} · {formatTime(candidate.createdAt)}</p></div>
      <span className={`result ${adopted ? 'result-pass' : 'result-unverified'}`}>{rejected ? '已拒绝' : adopted ? '当前配置已启用' : '检查候选'}</span></div>
    <p className="form-hint">来源任务 {candidate.source.taskId} · 返修 {candidate.source.repairId}。本次证明只审查检查有效性，不用于普通业务验收。</p>
    <details open className="project-check-proof"><summary>对照原失败与修复证据</summary>
      <p>固定断言 {candidate.definition.assertionIds.join('、')}。原失败断言 {candidate.source.failedAssertionIds.join('、')}。</p>
      <div className="project-check-comparison">
        <section><h5>原失败版本</h5><BuildIdentity build={candidate.source.broken} />
          <p className="form-hint">{latest?.brokenReportId ? '双向验证本次重跑报告' : '提出候选时固定的原失败报告，尚未形成重跑证明'}</p>
          <CheckReport key={latest?.brokenReportId || candidate.source.failedReportId} taskId={candidate.source.taskId} reportId={latest?.brokenReportId || candidate.source.failedReportId} /></section>
        <section><h5>修复版本</h5><BuildIdentity build={candidate.source.fixed} />
          <p className="form-hint">{latest?.fixedReportId ? '双向验证本次重跑报告' : '提出候选时固定的修复报告，尚未形成重跑证明'}</p>
          <CheckReport key={latest?.fixedReportId || candidate.source.fixedReportId} taskId={candidate.source.taskId} reportId={latest?.fixedReportId || candidate.source.fixedReportId} /></section>
      </div>
    </details>
    {latest ? <div className="project-check-callout" role={latest.status !== 'finished' ? 'status' : undefined}>
      <strong>{proofLabel(latest)}</strong>{latest.reason ? <p>{latest.reason}</p> : null}<small>证明 {latest.id} · {formatTime(latest.createdAt)}</small>
      {latest.status === 'stopping' ? <p>停止意图已保存，等待当前浏览器动作结束。已有报告保留。</p> : null}
    </div> : <p className="form-hint">尚未证明。旧版必须重现原失败断言，修复版必须完整通过；执行异常与超时不算反例。</p>}
    <div className="project-check-actions">
      {!rejected && !active && !adopted ? <button type="button" className="button" disabled={locked} onClick={() => void write.send({ kind: 'prove', candidateId: candidate.id, input: { requestId: crypto.randomUUID() } })}><Play size={15} />{latest ? '重新运行双向验证' : '运行双向验证'}</button> : null}
      {active?.status === 'running' ? <button type="button" className="button" disabled={write.locked} onClick={() => void write.send({ kind: 'stop-proof', candidateId: candidate.id, proofId: active.id, input: { requestId: crypto.randomUUID() } })}><Square size={15} />停止双向验证</button> : null}
      {canAdopt ? <button type="button" className="button" disabled={locked || preparing} onClick={() => void prepare()}>{preparing ? '正在核对新配置…' : '核对启用此检查的配置'}</button> : null}
    </div>
    {prepareError ? <p className="form-error" role="alert">{prepareError}</p> : null}
    {canAdopt && adoption ? <form className="project-check-adoption" onSubmit={activate}>
      <h4>维护者核对并启用</h4><p>在当前配置上加入本次检查。实现升级时，按下方摘要替换旧检查。新任务继承新版本；已有任务可在“生效配置”显式更新。</p>
      <p className="form-hint">基准配置 {adoption.baseRevisionId} · 新配置指纹 {fingerprint(adoption.configDigest)} · 共 {adoption.config.engineering.projectChecks?.length || 0} 项检查。</p>
      <section className="project-check-adoption-summary" aria-label="本次启用的检查摘要"><h5>本次一起启用的检查 · {adoption.adoptions.length} 项</h5>
        <ul className="project-check-adoption-list">{adoption.adoptions.map(item => <li key={item.candidateId}>
          <strong>{item.itemText}</strong><span>{scenarioName(item.scenarioId)} · {item.replaces.length ? '替换已启用的旧检查' : '新增检查'}</span>
          <small>来源任务 {item.taskId} · 返修 {item.repairId}</small><small>候选 {item.candidateId} · 证明 {item.proofId}</small>
          <small>证明摘要 {item.proofDigest}</small>
          {item.replaces.length ? <small>将替换检查版本 {item.replaces.join('、')}</small> : null}
        </li>)}</ul>
      </section>
      {!adoptionCurrent ? <p className="run-warning">项目版本或证明已变化，请重新核对新配置。维护者输入已保留。</p> : null}
      {adoption.missingReplacements.length ? <section className="project-check-callout" aria-label="尚缺新实现证明的检查"><h5>尚缺新实现的双向证明 · {adoption.missingReplacements.length} 项</h5>
        <p>补齐以下来源的候选与证明后，再重新核对整组配置。当前不能启用部分替换。</p>
        <ul className="project-check-adoption-list">{adoption.missingReplacements.map(item => <li key={item.candidateId}>
          <strong>{item.itemText}</strong><span>{scenarioName(item.scenarioId)}</span><p>{item.reason}</p>
          <small>来源任务 {item.taskId} · 返修 {item.repairId}</small><small>旧候选 {item.candidateId}</small>
          <button type="button" className="text-button" disabled={write.busy} onClick={() => onOpenTask(item.taskId)}>打开来源任务的验收记录</button>
        </li>)}</ul>
      </section> : null}
      {adoption.checks.some(check => check.status === 'blocked') ? <div className="project-check-callout"><strong>新配置仍有接入条件待处理</strong><ul>{adoption.checks.filter(check => check.status === 'blocked').map(check => <li key={check.id}>{check.label} · {check.message}</li>)}</ul></div> : null}
      <div className="form-columns"><Field label="维护者姓名" hint="本机声明，不作为组织身份或发布授权。"><input required maxLength={200} value={maintainer} onChange={event => setMaintainer(event.target.value)} disabled={locked} autoComplete="name" /></Field>
        <Field label="维护说明"><textarea maxLength={2000} value={note} onChange={event => setNote(event.target.value)} disabled={locked} /></Field></div>
      <RawDetails title="查看将启用的固定配置" value={adoption.config} />
      <button className="button primary" type="submit" disabled={locked || !adoption.ready || !adoptionCurrent || !maintainer.trim()}><Check size={15} />{adoption.adoptions.length > 1 ? '启用本组检查并固定新配置' : '启用此检查并固定新配置'}</button>
    </form> : null}
    {!rejected && !adopted ? <details className="project-check-rejection"><summary>拒绝此检查候选</summary>
      <form onSubmit={event => { event.preventDefault(); if (!locked && reason.trim()) void write.send({ kind: 'reject', candidateId: candidate.id, input: { requestId: crypto.randomUUID(), reason: reason.trim() } }); }}>
        <Field label="拒绝原因"><textarea required rows={2} maxLength={2000} value={reason} onChange={event => setReason(event.target.value)} disabled={locked} /></Field>
        <button className="button" type="submit" disabled={locked || !reason.trim()}>保存拒绝记录</button>
      </form>
    </details> : null}
    {candidate.rejections.map(rejection => <p className="project-check-callout" key={rejection.id}>已拒绝 · {formatTime(rejection.createdAt)}<br />{rejection.reason}</p>)}
    <details className="project-check-history"><summary>检查定义与证明历史 · {candidate.proofs.length} 次</summary>
      <RawDetails title="查看不可变检查定义与来源" value={{ id: candidate.id, definition: candidate.definition, source: candidate.source }} />
      {candidate.proofs.map(proof => <details key={proof.id}><summary>{proofLabel(proof)} · {formatTime(proof.createdAt)}</summary><p>{proof.reason}</p><RawDetails title="查看完整证明记录" value={proof} /></details>)}
      <RawDetails title="查看已采用此检查的配置版本" value={candidate.adoptedRevisions} />
    </details>
  </article>;
}

export function TaskProjectChecksPanel({ task, revisionId, blocked, onChanged, onStatusChange }: {
  task: Task; revisionId: string | null; blocked: boolean; onChanged: () => void;
  onStatusChange: (status: { required: boolean; passed: boolean; locked: boolean }) => void;
}) {
  const read = useRead(useCallback((signal: AbortSignal) => api.getTaskProjectChecks(task.id, signal), [task.id, task.version, revisionId]));
  const write = useProjectCheckCommand(`task:${task.id}`, () => { read.reload(); onChanged(); });
  const data = read.data;
  const active = data?.runs.find(run => run.status !== 'finished');
  const passed = Boolean(data && !read.loading && !read.error && !data.blockedReasons.length
    && (!data.required || data.current?.status === 'finished' && data.current.outcome === 'passed'));
  const locked = read.loading || Boolean(read.error) || write.locked || Boolean(active);
  const mutationLocked = write.locked || Boolean(active);
  useEffect(() => { onStatusChange({ required: data?.required ?? true, passed, locked: mutationLocked }); }, [data?.required, passed, mutationLocked, onStatusChange]);
  const terminal = useRef<string | null>(null);
  useEffect(() => {
    const latest = data?.runs.filter(run => run.status === 'finished').map(run => `${run.id}:${run.version}`).join('|') || '';
    if (terminal.current !== null && latest !== terminal.current) onChanged();
    terminal.current = latest;
    if (!active) return;
    const timer = setTimeout(read.reload, 1800);
    return () => clearTimeout(timer);
  }, [data, active, onChanged, read.reload]);
  return <section className="acceptance-section project-checks" aria-labelledby="task-project-checks-heading">
    <div className="project-check-heading"><div><h3 id="task-project-checks-heading">当前成果的项目检查</h3><p>运行本任务固定配置的全部检查。检查通过后，仍需 Builder 保存业务判断。</p></div>
      <button type="button" className="button" disabled={read.loading || write.busy} onClick={read.reload}><RefreshCw size={15} />刷新项目检查</button></div>
    {read.loading ? <p role="status">正在核对绑定检查与执行批次…</p> : null}
    {read.error ? <p className="form-error" role="alert">{read.error} 项目检查结论待核实，暂不能保存业务通过。</p> : null}
    <CommandStatus write={write} />
    {data ? <>
      <p className="form-hint">{data.binding ? `绑定配置 v${data.binding.revision} · ${data.binding.revisionId}` : '任务未绑定项目检查配置'} · {data.checks.length} 项固定检查。</p>
      {data.required ? <>
        <ul className="project-check-bound-list">{data.checks.map(check => <li key={check.checkVersionId}><strong>{scenarioName(check.definition.scenarioId)}</strong><small>检查 {check.checkVersionId} · 证明 {check.proofId}</small></li>)}</ul>
        {data.blockedReasons.length ? <div className="project-check-callout"><strong>当前尚不能判为完整通过</strong><ul>{data.blockedReasons.map(reason => <li key={reason}>{reason}</li>)}</ul></div> : null}
        {passed ? <p className="project-check-notice" role="status">当前成果的整组项目检查已通过，可以继续逐项核对业务判断。</p> : null}
        <div className="project-check-actions"><button type="button" className="button primary" disabled={blocked || locked || !revisionId || task.status === 'archived'} onClick={() => { if (revisionId) void write.send({ kind: 'run', taskId: task.id, input: { revisionId, requestId: crypto.randomUUID() } }); }}><Play size={15} />运行项目检查</button>
          {active?.status === 'running' ? <button type="button" className="button" disabled={write.locked} onClick={() => void write.send({ kind: 'stop-run', taskId: task.id, runId: active.id, input: { requestId: crypto.randomUUID() } })}><Square size={15} />停止项目检查</button> : null}</div>
        {!revisionId ? <p className="form-hint">先记录当前成果并完成固定构建，再运行项目检查。</p> : null}
      </> : <p className="form-hint">本任务绑定的配置未要求项目检查。后续采用含检查的新配置时，再按新范围重新核对。</p>}
      <div className="project-check-run-list">{data.runs.map(run => <details key={run.id} open={run.status !== 'finished' || run.id === data.current?.id}>
        <summary>{run.status === 'stopping' ? '停止中' : run.status === 'running' ? '项目检查进行中' : run.outcome === 'passed' ? '此批次检查通过' : run.outcome === 'failed' ? '此批次检查失败' : '此批次结果未知'} · {formatTime(run.createdAt)}{run.id === data.current?.id ? ' · 当前成果' : ' · 历史批次'}</summary>
        {run.reason ? <p>{run.reason}</p> : null}{run.status === 'stopping' ? <p role="status">停止意图已保存，等待当前动作结束。已有报告保留。</p> : null}
        <p className="form-hint">批次 {run.id} · 范围 {run.scopeVersion} · {run.checks.length} 项检查</p>
        <BuildIdentity build={run.build} />
        <div className="project-check-comparison">{run.reportIds.map(reportId => <details key={reportId}><summary>浏览器子报告 {reportId}</summary><CheckReport taskId={task.id} reportId={reportId} /></details>)}</div>
        <RawDetails title="查看项目检查完整批次" value={run} />
      </details>)}</div>
    </> : null}
  </section>;
}
