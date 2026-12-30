import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../../api';
import type { CapabilityCatalog, CapabilityEvaluation, CapabilityGrade, CapabilityVersion } from '../../types';
import { integer, s, text } from '../../../contracts/codec';
import { EmptyState, formatTime } from '../shared';
import { Facts, Field, RawDetails, ReadStatus, WriteStatus, fingerprint, requestId, useRead, useWrite } from './shared';
import { MaintenanceDialog } from './MaintenanceDialog';

const statusLabels: Record<string, string> = {
  queued: '排队中', running: '运行中', succeeded: '输出已返回', failed: '失败', cancelled: '已停止', interrupted: '已中断',
  pending: '待执行', candidate: '候选版本', enabled: '已启用', disabled: '已停用', passed: '已通过', unknown: '待判定',
};
const isActive = (value: CapabilityEvaluation) => value.status === 'queued' || value.status === 'running';
const capabilityRevision = s.object({ version: integer(1) }, true);
const capabilityEdit = s.object({ version: integer(1), maintainer: text(200), notes: s.string }, true);

export function CapabilityPanel({ canManage, managed }: { canManage: boolean; managed: boolean }) {
  const load = useCallback((signal: AbortSignal) => api.getCapabilityCatalog(signal), []);
  const read = useRead(load);
  const [capabilityId, setCapabilityId] = useState('');
  const [versionId, setVersionId] = useState('');
  const [maintainer, setMaintainer] = useState('');
  const [notes, setNotes] = useState('');
  const capability = read.data?.capabilities.find(item => item.id === capabilityId) || read.data?.capabilities[0];
  const versions = read.data?.versions.filter(item => item.capabilityId === capability?.id) || [];
  const version = versions.find(item => item.id === versionId) || versions[0];
  const write = useWrite('capability-capture', async (_action, input) => {
    const result = await api.captureCapability({ capabilityId: String(input.capabilityId), maintainer: String(input.maintainer), notes: String(input.notes) });
    setCapabilityId(result.capabilityVersion.capabilityId); setVersionId(result.capabilityVersion.id); read.reload();
  });
  useEffect(() => {
    if (!write.pending || write.busy || read.loading || read.error || !read.data) return;
    const input = write.pending.input;
    const found = read.data.versions.find(item => item.capabilityId === input.capabilityId && item.profile.profileDigest === input.expectedProfileDigest);
    if (found) {
      setCapabilityId(found.capabilityId); setVersionId(found.id); write.confirmReadback();
    }
  }, [read.data, read.loading, read.error, write]);
  return <>
    <div className="panel-heading"><div><h2>能力评测</h2><p>{managed ? read.data?.host.message : '固定实际角色、Skill 和宿主版本，执行案例，再逐项核对输出质量。'}</p></div><ReadStatus {...read} /></div>
    {read.data && !managed ? <div className="reuse-host"><strong>默认宿主 · Codex</strong><span>{read.data.host.message || '宿主是否可运行以服务端当前检查为准。'}</span><small>版本 {read.data.host.version || '未核实'} · 安装 {read.data.host.installed ? '已发现' : '未确认'}</small></div> : null}
    {read.data?.capabilities.length ? <div className="reuse-split">
      <nav className="reuse-list" aria-label="登记能力">{read.data.capabilities.map(item => <button type="button" key={item.id}
        aria-current={capability?.id === item.id ? 'true' : undefined} onClick={() => { setCapabilityId(item.id); setVersionId(''); }}>
        <strong>{item.name}</strong><span>{item.kind === 'agent' ? 'Agent' : '工作流 Skill'}</span><small>{item.executionMode === 'analysis-only' ? '受限分析能力' : '人工执行流程，未接自动评测'}</small>
      </button>)}</nav>
      {capability ? <div className="reuse-detail">
        <h3>{capability.name}</h3><p className="reuse-description">{capability.description}</p>
        {canManage && <form className="reuse-section" onSubmit={event => { event.preventDefault(); void write.execute('登记能力版本', {
          capabilityId: capability.id, maintainer, notes, expectedProfileDigest: capability.currentProfile?.profileDigest,
        }, false); }}>
          <h4>1. 登记当前版本</h4>
          <Facts items={[['Skill 版本', capability.currentProfile?.skillVersion || '未登记'], ['宿主版本', capability.currentProfile?.hostVersion || '未核实'], ['固定模型', capability.currentProfile?.model || '未核实'],
            ['配置指纹', capability.currentProfile?.profileDigest || '未核实']]} />
          <div className="form-columns"><Field label="维护者声明"><input required value={maintainer} onChange={event => setMaintainer(event.target.value)} /></Field>
            <Field label="版本说明"><input value={notes} onChange={event => setNotes(event.target.value)} /></Field></div>
          <button type="submit" className="button" disabled={read.loading || Boolean(read.error) || !capability.currentProfile || write.busy || Boolean(write.pending)}>登记当前固定版本</button>
          <WriteStatus write={write} />
        </form>}
        {versions.length ? <Field label="已登记版本"><select value={version?.id || ''} onChange={event => setVersionId(event.target.value)}>
          {versions.map(item => <option key={item.id} value={item.id}>{statusLabels[item.status]} · {fingerprint(item.profile.profileDigest)} · {formatTime(item.createdAt)}</option>)}
        </select></Field> : <p className="form-hint">该能力尚未登记固定版本。</p>}
        {version ? <CapabilityDetail key={version.id} id={version.id} canManage={canManage} catalog={read.data} onCatalogRefresh={read.reload} /> : null}
      </div> : null}
    </div> : read.data ? <EmptyState title="尚无登记能力">{managed ? read.data.host.message : '自动评测只覆盖服务端实际登记的运行职责。'}</EmptyState> : null}
  </>;
}

function CapabilityDetail({ id, catalog, canManage, onCatalogRefresh }: { id: string; catalog: CapabilityCatalog; canManage: boolean; onCatalogRefresh: () => void }) {
  const load = useCallback((signal: AbortSignal) => api.getCapabilityVersion(id, signal), [id]);
  const read = useRead(load);
  const [evaluationId, setEvaluationId] = useState('');
  const [actor, setActor] = useState('');
  const [reason, setReason] = useState('');
  const [impact, setImpact] = useState<Awaited<ReturnType<typeof api.getCapabilityImpact>> | null>(null);
  const [impactError, setImpactError] = useState('');
  const [maintenance, setMaintenance] = useState<{ kind: 'edit' | 'delete'; version: CapabilityVersion } | null>(null);
  const version = read.data?.capabilityVersion;
  const evaluation = read.data?.evaluations.find(item => item.id === evaluationId) || read.data?.evaluations[0];
  const write = useWrite(`capability:${id}`, async (action, input) => {
    if (action === '运行固定评测') {
      const result = await api.startEvaluation(id, input as { requestId: string });
      setEvaluationId(result.evaluation.id);
    } else if (action === '逐项评分') {
      await api.gradeEvaluation(String(input.evaluationId), { version: Number(input.version), grades: input.grades as CapabilityGrade[] });
    } else if (action === '停止评测') {
      await api.cancelEvaluation(String(input.evaluationId));
    } else {
      await api.transitionCapability(id, action === '启用版本' ? 'enable' : 'disable',
        input as Parameters<typeof api.transitionCapability>[2]);
    }
    read.reload(); onCatalogRefresh();
  });
  const active = read.data?.evaluations.some(isActive);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(read.reload, 2500);
    return () => window.clearInterval(timer);
  }, [active, read.reload]);
  useEffect(() => {
    if (!write.pending || write.busy || write.pending.idempotent || read.loading || read.error || !read.data) return;
    const { action, input } = write.pending;
    if (action === '逐项评分') {
      const current = read.data.evaluations.find(item => item.id === input.evaluationId);
      const expected = input.grades as CapabilityGrade[];
      if (current && current.version > Number(input.version) && expected.every(grade =>
        current.cases.find(item => item.id === grade.caseId)?.grades.some(saved =>
          saved.criterionId === grade.criterionId && saved.verdict === grade.verdict &&
          saved.evidenceQuote === grade.evidenceQuote && saved.reason === grade.reason &&
          saved.reviewer === grade.reviewer && saved.reviewMethod === grade.reviewMethod))) write.confirmReadback();
    } else if (action === '停止评测') {
      const current = read.data.evaluations.find(item => item.id === input.evaluationId);
      if (current && !isActive(current)) write.confirmReadback();
    } else {
      const current = read.data.capabilityVersion;
      if (current.version > Number(input.version) && current.status === (action === '启用版本' ? 'enabled' : 'disabled') &&
        current.events.some(item => item.message === input.reason && item.actor === input.actor &&
          item.type === (action === '启用版本' ? 'capability.enabled' : 'capability.disabled'))) write.confirmReadback();
    }
  }, [read.data, read.loading, read.error, write]);
  if (!version) return <ReadStatus {...read} />;
  const capability = catalog.capabilities.find(item => item.id === version.capabilityId);
  const profileCurrent = version.stale === false && Boolean(capability?.currentProfile?.profileDigest) &&
    capability?.currentProfile?.profileDigest === version.profile.profileDigest;
  const blocked = !canManage || write.busy || Boolean(write.pending) || read.loading || Boolean(read.error);
  const latest = read.data?.evaluations[0];
  const qualityPassed = latest?.verdict === 'passed' && latest.status === 'succeeded' &&
    latest.profile.profileDigest === version.profile.profileDigest && latest.suiteDigest === version.suiteDigest;
  return <>
    <ReadStatus {...read} />
    {canManage && <WriteStatus write={write} />}
    <Facts items={[['版本状态', statusLabels[version.status]], ['绑定配置', version.profile.profileDigest],
      ['维护者声明', version.maintainer], ['版本说明', version.notes || '未填写'],
      ['固定套件', version.suite?.title || '未接入自动评测'], ['套件指纹', version.suiteDigest || '无'],
      ['当前内容匹配', profileCurrent ? '与登记版本一致' : '当前内容已变化或未核实']]} />
    {canManage && <div className="reuse-actions">
      <button className="button" type="button" disabled={blocked} onClick={() => setMaintenance({ kind: 'edit', version })}>编辑维护信息</button>
      {version.status === 'candidate' && !read.data?.evaluations.length && !impact?.templates.length &&
        <button className="button danger" type="button" disabled={blocked} onClick={() => setMaintenance({ kind: 'delete', version })}>删除候选版本</button>}
    </div>}
    {canManage && maintenance && <CapabilityMaintenance action={maintenance} onClose={() => setMaintenance(null)} onSaved={removed => {
      setMaintenance(null);
      if (!removed) read.reload();
      onCatalogRefresh();
    }} />}
    <section className="reuse-section">
      <h4>2. 执行固定案例</h4><p className="form-hint">结构有效只表示输出可解析。质量结论需要对每项标准记录证据；运行失败和未评分都不能启用。</p>
      <button className="button primary" type="button" disabled={blocked || active || !capability?.available || capability?.executionMode !== 'analysis-only' || !profileCurrent}
        onClick={() => void write.execute('运行固定评测', { requestId: requestId() })}>{active ? '评测正在进行' : '运行固定评测'}</button>
      {version.availabilityMessage ? <p className="reuse-caption">{version.availabilityMessage}</p> : null}
      <RawDetails title="查看固定输入与评分标准" value={version.suite} />
    </section>
    {read.data?.evaluations.length ? <section className="reuse-section">
      <h4>3. 输出与逐项评分</h4>
      <Field label="评测记录"><select value={evaluation?.id || ''} onChange={event => setEvaluationId(event.target.value)}>
        {read.data.evaluations.map(item => <option value={item.id} key={item.id}>{statusLabels[item.status]} · 质量{statusLabels[item.verdict]} · {formatTime(item.createdAt)}</option>)}
      </select></Field>
      {evaluation ? <EvaluationDetail key={evaluation.id} evaluation={evaluation} disabled={blocked}
        onGrade={grade => void write.execute('逐项评分', { evaluationId: evaluation.id, version: evaluation.version, grades: [grade] }, false)}
        onCancel={() => void write.execute('停止评测', { evaluationId: evaluation.id }, false)} /> : null}
    </section> : null}
    {capability?.pilotOnly ? <p className="form-hint">此版本仅供试点评测，不参与模板启用。</p> : canManage && capability?.executionMode === 'analysis-only' && <form className="reuse-section" onSubmit={event => {
      event.preventDefault(); void write.execute(version.status === 'enabled' ? '停用版本' : '启用版本', {
        version: version.version, reason, actor,
      }, false);
    }}>
      <h4>4. 启用或停用</h4><p className="form-hint">启用只允许此固定版本被新模板使用。服务端会再次核对当前指纹、固定套件和完整评分；不代表组织授权。</p>
      <Field label="操作人声明"><input required value={actor} onChange={event => setActor(event.target.value)} /></Field>
      <Field label="操作原因"><textarea required rows={2} value={reason} onChange={event => setReason(event.target.value)} /></Field>
      <button className="button" type="submit" disabled={blocked || (version.status !== 'enabled' && (!qualityPassed || !profileCurrent))}>
        {version.status === 'enabled' ? '停用此版本' : '启用此固定版本'}
      </button>
      {version.status !== 'enabled' && !qualityPassed ? <p className="form-hint">需要完整固定套件的质量评审通过，才能启用。</p> : null}
    </form>}
    <section className="reuse-section"><h4>影响范围</h4>
      <button type="button" className="button" onClick={() => { setImpactError(''); void api.getCapabilityImpact(id).then(setImpact).catch(cause => setImpactError(cause instanceof Error ? cause.message : '读取影响范围失败。')); }}>读取关联模板与任务</button>
      {impactError ? <p className="form-error" role="alert">{impactError}</p> : null}
      {impact ? <RawDetails title="查看实际关联记录" value={impact} /> : null}
    </section>
    <RawDetails title="版本维护历史" value={version.events} />
  </>;
}

function CapabilityMaintenance({ action, onClose, onSaved }: {
  action: { kind: 'edit' | 'delete'; version: CapabilityVersion }; onClose: () => void; onSaved: (removed: boolean) => void;
}) {
  const { id, version, maintainer, notes } = action.version;
  const deleting = action.kind === 'delete';
  const title = deleting ? '删除候选版本' : '编辑维护信息';
  // 同一修订只能提交一次。回执丢失时只核对目标状态，不换修订覆盖其他人的修改。
  const write = useWrite(`capability-maintenance:${action.kind}:${id}`, async (_operation, input) => {
    if (deleting) {
      try { await api.deleteCapabilityVersion(id, capabilityRevision.parse(input)); }
      catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'capability_version_not_found') throw error;
      }
    } else {
      const changes = capabilityEdit.parse(input);
      try { await api.editCapabilityVersion(id, changes); }
      catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'version_conflict') throw error;
        const { capabilityVersion: current } = await api.getCapabilityVersion(id);
        if (current.version !== changes.version + 1 || current.maintainer !== changes.maintainer
          || (current.notes || '') !== changes.notes.trim()) throw error;
      }
    }
    onSaved(deleting);
  });
  return <MaintenanceDialog title={title} submit={deleting ? '确认删除候选' : '保存维护信息'} version={version} destructive={deleting}
    description={deleting ? <>将删除「{action.version.name}」的候选版本。已有评测或模板引用时，服务端会拒绝删除。</>
      : '维护者和说明可以更正。执行配置、版本指纹和历史评测保持不变。'}
    write={write} onClose={onClose} onSubmit={form => void write.execute(title, deleting ? { version }
      : { version, maintainer: form.get('maintainer'), notes: form.get('notes') })}>
    {!deleting && <>
      <Field label="维护者声明"><input name="maintainer" defaultValue={maintainer} required maxLength={200} /></Field>
      <Field label="版本说明"><textarea name="notes" defaultValue={notes} maxLength={3000} rows={3} /></Field>
    </>}
  </MaintenanceDialog>;
}

function EvaluationDetail({ evaluation, disabled, onGrade, onCancel }: {
  evaluation: CapabilityEvaluation; disabled: boolean; onGrade: (grade: CapabilityGrade) => void; onCancel: () => void;
}) {
  return <div className="reuse-evaluation">
    <Facts items={[['执行状态', statusLabels[evaluation.status]], ['质量结论', statusLabels[evaluation.verdict]],
      ['评测修订', evaluation.version], ['运行消耗', evaluation.usage ? JSON.stringify(evaluation.usage) : '未回报，不能按零计']]} />
    {evaluation.error ? <p className="form-error" role="alert">{evaluation.error}</p> : null}
    {isActive(evaluation) ? <button type="button" className="button" disabled={disabled} onClick={onCancel}>请求停止本次评测</button> : null}
    {evaluation.cases.map(item => <section className="reuse-case" key={item.id}>
      <div className="record-heading"><h5>{item.title}</h5><span className="result">{statusLabels[item.status] || item.status}</span></div>
      {item.error ? <p className="form-error">{item.error}</p> : null}
      <RawDetails title="查看固定案例输入" value={item.input || { bundle: item.bundle, parentResult: item.parentResult }} />
      <RawDetails title="查看结构与确定性检查" value={item.automaticChecks} />
      {item.result ? <div className="reuse-output"><h6>实际输出</h6><pre tabIndex={0} aria-label={`${item.title}的实际输出`}>{JSON.stringify(item.result, null, 2)}</pre></div> : <p className="form-hint">尚无可用于评分的实际输出。</p>}
      {item.criteria.map(criterion => <CriterionForm key={criterion.id} caseId={item.id} criterion={criterion}
        saved={item.grades.find(grade => grade.criterionId === criterion.id)}
        disabled={disabled || evaluation.status !== 'succeeded' || !item.result} onGrade={onGrade} />)}
      {item.gradeHistory?.length ? <RawDetails title="评分修订历史" value={item.gradeHistory} /> : null}
    </section>)}
    <RawDetails title="本次评测事件" value={evaluation.events} />
  </div>;
}

function CriterionForm({ caseId, criterion, saved, disabled, onGrade }: {
  caseId: string; criterion: { id: string; description: string; critical: boolean };
  saved?: CapabilityGrade; disabled: boolean; onGrade: (grade: CapabilityGrade) => void;
}) {
  const [verdict, setVerdict] = useState<CapabilityGrade['verdict']>('unknown');
  const [quote, setQuote] = useState('');
  const [reason, setReason] = useState('');
  const [reviewer, setReviewer] = useState('');
  const [method, setMethod] = useState<CapabilityGrade['reviewMethod']>('local-operator');
  return <details className="reuse-criterion">
    <summary><span>{criterion.description}{criterion.critical ? '（关键标准）' : ''}</span><span className={`result ${saved?.verdict === 'passed' ? 'result-pass' : saved?.verdict === 'failed' ? 'result-fail' : 'result-unverified'}`}>{saved ? statusLabels[saved.verdict] : '未评分'}</span></summary>
    {saved ? <div className="reuse-saved-grade"><p>已记录：{saved.reviewer} · {saved.reviewMethod === 'model-assisted' ? '模型辅助评审' : '本机操作人评审'}</p><blockquote>{saved.evidenceQuote}</blockquote><p>{saved.reason}</p></div> : null}
    <form className="reuse-inner-form" onSubmit={event => { event.preventDefault(); if (disabled) return; onGrade({
      caseId, criterionId: criterion.id, verdict, evidenceQuote: quote, reason, reviewer, reviewMethod: method,
    }); }}>
      <div className="form-columns"><Field label="逐项结论"><select value={verdict} onChange={event => setVerdict(event.target.value as typeof verdict)}>
        <option value="unknown">无法判定</option><option value="passed">通过</option><option value="failed">不通过</option>
      </select></Field><Field label="评审方式"><select value={method} onChange={event => setMethod(event.target.value as typeof method)}>
        <option value="local-operator">本机操作人评审</option><option value="model-assisted">模型辅助评审</option>
      </select></Field></div>
      <Field label="实际输出中的原文证据" hint="至少 8 个字符，必须原样出现在本次输出中，不能使用预期答案冒充证据。"><textarea required minLength={8} rows={2} value={quote} onChange={event => setQuote(event.target.value)} /></Field>
      <Field label="评分理由"><textarea required rows={2} value={reason} onChange={event => setReason(event.target.value)} /></Field>
      <Field label="评审人声明"><input required value={reviewer} onChange={event => setReviewer(event.target.value)} /></Field>
      <button type="submit" className="button" disabled={disabled}>保存本项评分</button>
    </form>
  </details>;
}
