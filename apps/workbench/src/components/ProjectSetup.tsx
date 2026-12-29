import { useCallback, useState, type FormEvent } from 'react';
import { ArrowRight, Check, ChevronRight, FolderCheck, RefreshCw } from 'lucide-react';
import { api } from '../api';
import type { AdoptTaskConfigInput, EffectiveProjectConfig, ProjectConfigProvenance, ProjectReadinessCheck, ProjectSetup as Setup, Task, TaskEffectiveConfig } from '../types';
import { EmptyState, formatTime } from './shared';
import { Field, ReadStatus, WriteStatus, fingerprint, requestId, useRead, useWrite } from './reuse/shared';
import { ProjectChecksPanel } from './ProjectChecks';
import { ProjectImports } from './ProjectImports';
import type { ProjectImport } from '../../contracts/project-imports.ts';
import './project-config-adoption.css';

const setupLabels = { unconfigured: '尚未接入', active: '已接入', disabled: '已停用' };
const sourceLabels: Record<string, string> = {
  'platform-default': '平台默认', 'project-binding': '项目绑定', 'runtime-observation': '运行环境',
  'local-declaration': '本机登记', 'host-runtime': '宿主配置', 'host-environment': '宿主环境',
  'project-registry': '项目登记', environment: '环境配置', registry: '项目登记',
};
const issueText = (issue: string | { message: string }) => typeof issue === 'string' ? issue : issue.message;

export function ProjectSetupCenter({ canCreate = true, canMaintain = true, onCreateTask, onOpenTask, onLink }: {
  canCreate?: boolean; canMaintain?: boolean; onCreateTask: (setupId: string) => void; onOpenTask: (taskId: string) => void;
  onLink?: (snapshot: ProjectImport) => void;
}) {
  const read = useRead(useCallback((signal: AbortSignal) => api.listProjectSetups(signal), []));
  const [selectedId, setSelectedId] = useState('');
  const selected = read.data?.find(setup => setup.id === selectedId) || read.data?.[0];
  return <main className="project-setup-center">
    <header className="reuse-heading"><h1>项目接入</h1><p>接入项目资料供任务使用，或核对维护者预先登记的运行配置。</p></header>
    <ProjectImports canMaintain={canMaintain} onLink={onLink} />
    <h2>运行配置</h2>
    <ReadStatus loading={read.loading} error={read.error} reload={read.reload} />
    {read.data?.length ? <div className="setup-layout">
      {read.data.length > 1 ? <nav className="reuse-list" aria-label="已登记项目">{read.data.map(setup =>
        <button key={setup.id} type="button" aria-current={selected?.id === setup.id} onClick={() => setSelectedId(setup.id)}>
          <strong>{setup.name}</strong><span>{setupLabels[setup.status]}</span>
        </button>)}</nav> : null}
      {selected ? <SetupDetail key={selected.id} setup={selected} stale={Boolean(read.error) || read.loading}
        onChanged={setup => read.setData(current => current?.map(item => item.id === setup.id ? setup : item) || [setup])}
        onReload={read.reload} canCreate={canCreate} canMaintain={canMaintain} onCreateTask={() => onCreateTask(selected.id)} onOpenTask={onOpenTask} /> : null}
    </div> : !read.loading && !read.error ? <EmptyState title="尚未登记运行配置">可以先使用只读资料。需要运行工具时，由维护者另行登记和核对运行配置。</EmptyState> : null}
  </main>;
}

function SetupDetail({ setup, stale, onChanged, onReload, onCreateTask, onOpenTask, canCreate, canMaintain }: {
  canCreate: boolean; canMaintain: boolean;
  setup: Setup; stale: boolean; onChanged: (setup: Setup) => void; onReload: () => void; onCreateTask: () => void; onOpenTask: (taskId: string) => void;
}) {
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [maintainer, setMaintainer] = useState(setup.revision?.maintainer.name || '');
  const [note, setNote] = useState('');
  const [disableReason, setDisableReason] = useState('');
  const current = setup.status === 'active' && setup.revision?.configDigest === setup.check.configDigest;
  const write = useWrite(`project-setup:${setup.id}`, async (action, input) => {
    if (typeof input.requestId !== 'string') throw new Error('原请求记录缺少请求标识，请核对保存输入。');
    let result;
    if (action === '启用项目配置') {
      const maintainer = input.maintainer;
      if (typeof input.expectedConfigDigest !== 'string' || typeof maintainer !== 'object' || maintainer === null
        || !('name' in maintainer) || typeof maintainer.name !== 'string'
        || !('note' in maintainer) || typeof maintainer.note !== 'string') throw new Error('原启用请求的维护声明无法核对。');
      result = await api.activateProjectSetup(setup.id, { requestId: input.requestId, expectedConfigDigest: input.expectedConfigDigest,
        ...(typeof input.expectedActiveRevisionId === 'string' || input.expectedActiveRevisionId === null ? { expectedActiveRevisionId: input.expectedActiveRevisionId } : {}),
        maintainer: { name: maintainer.name, note: maintainer.note } });
    } else {
      if (typeof input.expectedRevisionId !== 'string' || typeof input.reason !== 'string') throw new Error('原停用请求的版本或原因无法核对。');
      result = await api.disableProjectSetup(setup.id, { requestId: input.requestId, expectedRevisionId: input.expectedRevisionId, reason: input.reason });
    }
    onChanged(result.setup);
  });
  const locked = !canMaintain || stale || checking || write.busy || Boolean(write.pending);
  async function check() {
    setChecking(true); setCheckError('');
    try { onChanged(await api.checkProjectSetup(setup.id)); }
    catch (cause) { setCheckError(cause instanceof Error ? cause.message : '接入检查暂时无法完成。'); }
    finally { setChecking(false); }
  }
  function activate(event: FormEvent) {
    event.preventDefault();
    if (locked || !setup.check.ready || !setup.check.configDigest || !maintainer.trim()) return;
    void write.execute('启用项目配置', {
      requestId: requestId(), expectedConfigDigest: setup.check.configDigest,
      expectedActiveRevisionId: setup.revision?.id || null,
      maintainer: { name: maintainer.trim(), note: note.trim() },
    });
  }
  return <article className="setup-detail">
    <div className="setup-project-title"><div><FolderCheck size={24} aria-hidden="true" /><h2>{setup.name}</h2></div>
      <span className={`result ${current ? 'result-pass' : 'result-unverified'}`}>{setupLabels[setup.status]}{setup.revision ? ` · 配置 v${setup.revision.number}` : ''}</span>
    </div>
    <ol className="setup-steps" aria-label="项目接入顺序">
      <li><span>1</span><div><strong>汇集项目事实</strong><p>项目、Agent、工具与 Skill 来自同一登记来源。</p></div></li>
      <li><span>2</span><div><strong>核对生效配置</strong><p>只读检查来源、版本与登记范围。</p></div></li>
      <li><span>3</span><div><strong>启用后自动继承</strong><p>Builder 创建任务时只填写目标和验收。</p></div></li>
    </ol>
    {setup.disabledReason ? <div className="reuse-blockers"><strong>项目配置已停用</strong><p>{setup.disabledReason}</p></div> : null}
    {setup.status === 'active' && !current ? <div className="reuse-blockers"><strong>登记配置已变化</strong><p>下方显示当前配置；已有任务仍保留原绑定版本。请核对差异并重新启用，再到已有任务的“生效配置”页显式更新，或创建新任务。</p></div> : null}
    <section className="setup-section" aria-labelledby={`setup-config-${setup.id}`}>
      <div className="setup-section-heading"><div><h3 id={`setup-config-${setup.id}`}>将继承的配置</h3><p>不用为每个任务重复挑选 Agent、工具或方法。</p></div>
        <small>配置指纹 <code>{fingerprint(setup.check.configDigest)}</code></small></div>
      {setup.check.config ? <ConfigContents config={setup.check.config} provenance={setup.check.provenance} />
        : <p className="run-warning">当前项目登记已不可用，历史版本仍保留。请维护者恢复项目登记后重新检查。</p>}
    </section>
    <section className="setup-section" aria-labelledby={`setup-checks-${setup.id}`}>
      <div className="setup-section-heading"><div><h3 id={`setup-checks-${setup.id}`}>接入检查</h3><p>核实本机可发现的事实；登记了发布与监控入口，不代表已验证其远端连接。</p></div>
        <button className="button" type="button" disabled={locked} onClick={() => void check()}><RefreshCw size={16} />{checking ? '正在核对…' : '重新检查'}</button></div>
      <ReadinessChecks checks={setup.check.checks} />
      <p className="form-hint">检查时间：{formatTime(setup.check.checkedAt)} · {setup.check.ready ? '接入所需检查已通过' : '尚有接入条件未满足'}</p>
      {checkError ? <p className="form-error" role="alert">{checkError} 请重新检查后再启用配置。</p> : null}
    </section>
    <section className="setup-section">
      {current && setup.check.ready ? <div className="setup-ready">
        <Check size={22} aria-hidden="true" /><div><h3>项目已接入，可以直接创建任务</h3>
          <p>新任务自动继承配置 v{setup.revision?.number}。{setup.revision?.maintainer.name} 于 {setup.revision ? formatTime(setup.revision.createdAt) : ''} 登记维护。</p>
          <button className="button primary" type="button" disabled={!canCreate || stale || checking || write.busy || Boolean(write.pending) || Boolean(checkError)} onClick={onCreateTask}>用此配置创建任务<ArrowRight size={16} /></button></div>
      </div> : <form className="setup-activate" onSubmit={activate}>
        <h3>{setup.revision ? '核对并启用当前配置' : '启用项目配置'}</h3>
        <p className="reuse-description">启用会固定本次核对的版本，供后续任务继承。维护者姓名是本机登记声明，组织身份与发布授权仍由对应系统核验。</p>
        <div className="form-columns"><Field label="维护者姓名"><input required maxLength={200} value={maintainer} onChange={event => setMaintainer(event.target.value)} disabled={locked} placeholder="实际维护此项目的人" /></Field>
          <Field label="维护说明（可选）"><input maxLength={2000} value={note} onChange={event => setNote(event.target.value)} disabled={locked} placeholder="本次接入的范围与依据" /></Field></div>
        <button className="button primary" type="submit" disabled={locked || !setup.check.ready || Boolean(checkError) || !maintainer.trim()}>{write.busy ? '正在保存…' : '启用当前配置'}</button>
        {!setup.check.ready ? <p className="form-hint">先处理检查中标为“待处理”的项目，再重新检查。</p> : null}
      </form>}
      <WriteStatus write={write} />
      {write.error ? <button className="text-button" type="button" onClick={onReload} disabled={write.busy}>回读当前配置</button> : null}
    </section>
    <ProjectChecksPanel setup={setup} stale={locked} onReload={onReload} onOpenTask={onOpenTask} />
    {setup.revision ? <details className="setup-history"><summary>查看已保存版本与维护记录</summary>
      <p>配置 v{setup.revision.number} · {setup.revision.maintainer.name} · {formatTime(setup.revision.createdAt)}</p>
      <p className="form-hint">{setup.revision.maintainer.note || '未填写维护说明'}</p>
      <p className="form-hint">固定指纹 <code>{setup.revision.configDigest}</code></p>
      {!current ? <ConfigContents config={setup.revision.config} provenance={setup.revision.provenance} /> : null}
    </details> : null}
    {setup.status === 'active' && setup.revision ? <details className="setup-history"><summary>停用此项目配置</summary>
      <p className="form-hint">停用后不能由此配置创建新任务；已有任务的配置绑定和运行记录保留。关联操作将按服务端规则阻断。</p>
      <form onSubmit={event => {
        event.preventDefault();
        if (locked || !disableReason.trim() || !setup.revision) return;
        void write.execute('停用项目配置', { requestId: requestId(), expectedRevisionId: setup.revision.id, reason: disableReason.trim() });
      }}><Field label="停用原因"><input required maxLength={2000} value={disableReason} onChange={event => setDisableReason(event.target.value)} disabled={locked} /></Field>
        <button className="button" type="submit" disabled={locked || !disableReason.trim()}>停用配置</button></form>
    </details> : null}
  </article>;
}

export function ConfigContents({ config, provenance }: { config: EffectiveProjectConfig; provenance: ProjectConfigProvenance[] }) {
  const groups = [
    { key: 'project', label: '项目与代码', summary: config.project.name, value: config.project },
    { key: 'context', label: '上下文', summary: `${config.context.includePaths.length} 项登记读取范围 · 自动匹配需求`, value: config.context },
    { key: 'agents', label: 'Agent', summary: `${config.agents.map(agent => agent.name).join('、')} · ${config.runtime?.model || '模型待核实'}`, value: { agents: config.agents, runtime: config.runtime } },
    { key: 'skills', label: 'Skill', summary: `${config.skills.length} 项固定版本 · 按职责继承`, value: config.skills },
    { key: 'engineering', label: '工具与验证', summary: config.engineering.actions.map(action => action.label || action.id).join('、'), value: config.engineering },
    { key: 'release', label: '发布与反馈', summary: '本机交付、Shipyard 与登记观测入口', value: { release: config.release, feedback: config.feedback } },
  ];
  return <div className="setup-config-list">{groups.map(group => {
    const sources = provenance.filter(item => item.field === group.key || item.field.startsWith(`${group.key}.`)
      || group.key === 'agents' && item.field.startsWith('runtime') || group.key === 'release' && item.field.startsWith('feedback'));
    return <details className="setup-config-row" key={group.key}>
      <summary><ChevronRight size={16} aria-hidden="true" /><strong>{group.label}</strong><span>{group.summary || '已登记，待核对'}</span></summary>
      {group.key === 'project' ? <dl className="setup-config-facts"><div><dt>本机位置</dt><dd><code>{config.project.rootPath}</code></dd></div><div><dt>仓库来源</dt><dd>{config.project.repository}</dd></div></dl> : null}
      {sources.length ? <ul className="setup-sources" aria-label={`${group.label}配置来源`}>{sources.map((source, index) => <li key={`${source.field}-${index}`}>
        <span className="setup-source-label">{sourceLabels[source.source] || source.source}</span><div><strong>{source.description || source.field}</strong><code>{source.reference}</code></div>
      </li>)}</ul> : <p className="form-hint">字段来源请查看项目登记记录。</p>}
      <details className="setup-raw"><summary>查看固定值与版本</summary><pre role="region" tabIndex={0} aria-label={`${group.label}固定配置`}>{JSON.stringify(group.value, null, 2)}</pre></details>
    </details>;
  })}</div>;
}

export function ReadinessChecks({ checks }: { checks: ProjectReadinessCheck[] }) {
  return <ul className="setup-checks">{checks.map(check => <li key={check.id}>
    <span className={`result ${check.status === 'ready' ? 'result-pass' : 'result-unverified'}`}>{check.status === 'ready' ? '已核对' : check.status === 'registered' ? '已登记' : '待处理'}</span>
    <div><strong>{check.label}</strong><p>{check.message}</p></div>
  </li>)}</ul>;
}

export function TaskConfigPanel({ task, config, loading, error, onRefresh, onOpenProject, onAdopted }: {
  task: Task;
  config: TaskEffectiveConfig | null; loading: boolean; error: string; onRefresh: () => void; onOpenProject: () => void;
  onAdopted: (task: Task, config: TaskEffectiveConfig) => void;
}) {
  return <section aria-labelledby="effective-config-heading">
    <div className="panel-heading"><div><h2 id="effective-config-heading">本任务的生效配置</h2><p>任务继承创建时的固定版本，每次执行前后重新核对适用条件。</p></div>
      <button className="button" type="button" disabled={loading} onClick={onRefresh}><RefreshCw size={16} />{loading ? '正在读取…' : '重新核对'}</button></div>
    {error ? <p className="form-error" role="alert">{error} 当前显示的记录尚不能作为新操作依据。</p> : null}
    {!config ? <p className="form-hint">{loading ? '正在读取配置与来源…' : '暂时无法读取生效配置。'}</p> : config.mode === 'legacy' ? <div className="setup-legacy">
      <h3>此任务尚未绑定项目配置</h3><p>原任务可在「准备 → 上下文」选择已接入的只读项目。只有通过核验的运行配置才会给新任务提供可继承的 Agent、工具和 Skill。</p>
      <button className="button" type="button" onClick={onOpenProject}>查看项目接入<ArrowRight size={16} /></button>
    </div> : <>
      <div className={`setup-task-state${config.status === 'active' ? ' is-current' : ''}`}>
        <strong>{config.config?.project.name} · 配置 v{config.projectBinding?.revision}</strong>
        <span>{loading ? '正在核对当前条件…' : error ? '当前条件尚未核实' : config.status === 'active' ? '已继承 · 当前可用' : config.status === 'disabled' ? '项目配置已停用' : '配置或运行条件已变化'}</span>
        <p>维护者：{config.maintainer?.name || '未登记'}（本机声明）</p>
        <p className="form-hint">固定指纹 <code>{config.projectBinding?.configDigest}</code></p>
      </div>
      {config.issues.length ? <div className="reuse-blockers"><h4>需要处理</h4><ul>{config.issues.map((issue, index) => <li key={index}>{issueText(issue)}</li>)}</ul></div> : null}
      {config.updateAvailable ? <p className="run-warning">项目已有更新配置，本任务仍保留原版本。请核对下方版本与适用条件，说明原因后显式更新。</p> : null}
      <TaskConfigAdoption key={task.id} task={task} config={config} loading={loading} readError={error} onAdopted={onAdopted} onRefresh={onRefresh} />
      {config.config ? <ConfigContents config={config.config} provenance={config.provenance} /> : null}
      {config.checks.length ? <div className="setup-section"><h3>当前运行条件</h3><ReadinessChecks checks={config.checks} /></div> : null}
      <button className="text-button setup-project-link" type="button" onClick={onOpenProject}>查看项目接入与当前配置<ArrowRight size={16} /></button>
    </>}
  </section>;
}

function TaskConfigAdoption({ task, config, loading, readError, onAdopted, onRefresh }: {
  task: Task; config: TaskEffectiveConfig; loading: boolean; readError: string;
  onAdopted: (task: Task, config: TaskEffectiveConfig) => void; onRefresh: () => void;
}) {
  const [reason, setReason] = useState('');
  const write = useWrite(`task-config-adoption:${task.id}`, async (_action, input) => {
    const result = await api.adoptTaskEffectiveConfig(task.id, input as unknown as AdoptTaskConfigInput);
    onAdopted(result.task, result.config);
    setReason('');
  });
  const adoption = config.adoption;
  const hasNewVersion = Boolean(adoption?.revisionId && adoption.revisionId !== config.projectBinding?.revisionId);
  const locked = loading || Boolean(readError) || write.busy || Boolean(write.pending) || task.status === 'archived';
  const allowed = Boolean(adoption?.available && hasNewVersion && !adoption.blockedReasons.length);
  if (!config.updateAvailable && !hasNewVersion && !write.notice && !write.error && !write.pending) return null;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (locked || !allowed || !adoption?.revisionId || !reason.trim()) return;
    void write.execute('更新本任务配置', {
      version: task.version, revisionId: adoption.revisionId, reason: reason.trim(), requestId: requestId(),
    });
  }

  return <section className="setup-section setup-config-adoption" aria-labelledby="task-config-adoption-heading">
    {hasNewVersion ? <form className="setup-activate" onSubmit={submit}>
      <h3 id="task-config-adoption-heading">更新本任务配置</h3>
      <p className="reuse-description">将后续执行切换到项目已经启用的新版本。此前运行、成果和旧配置依据保留，不据此重新判定历史结果。</p>
      <p className="form-hint">如果项目检查集合变化，更新会增加任务范围版本，原清单与成果需要重新核对。</p>
      <dl className="setup-version-comparison">
        <div><dt>本任务当前配置</dt><dd><strong>v{config.projectBinding?.revision}</strong><code>{config.projectBinding?.configDigest || '未核实'}</code></dd></div>
        <div><dt>项目已启用的新配置</dt><dd><strong>v{adoption?.revision}</strong><code>{adoption?.configDigest || '未核实'}</code></dd></div>
      </dl>
      {adoption?.blockedReasons.length ? <div className="reuse-blockers"><strong>暂时不能更新</strong><ul>{adoption.blockedReasons.map((item, index) => <li key={index}>{item}</li>)}</ul></div> : null}
      {task.status === 'archived' ? <p className="run-warning">任务已归档，配置与记录只读。</p> : null}
      <Field label="更新原因" hint="说明本次为什么采用新配置，原因会与前后版本一起保存在任务活动中。">
        <textarea required maxLength={2000} value={reason} onChange={event => setReason(event.target.value)} disabled={locked}
          placeholder="例如：项目维护者已补齐实现所需的代码读取范围，后续返修采用这次已核对的配置。" />
      </Field>
      <button type="submit" className="button primary" disabled={locked || !allowed || !reason.trim()}><Check size={16} />{write.busy ? '正在更新…' : `更新本任务至配置 v${adoption?.revision}`}</button>
      <p className="form-hint">只允许当前检查通过且没有活跃执行时更新；不会自动启动 Agent 或工程操作。</p>
    </form> : config.updateAvailable ? <p className="run-warning">新配置的采用条件尚未读取完整，请重新核对。</p> : null}
    <WriteStatus write={write} />
    {write.error ? <button type="button" className="text-button" disabled={write.busy} onClick={onRefresh}>重新核对任务配置</button> : null}
  </section>;
}
