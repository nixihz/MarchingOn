import { useCallback, useState } from 'react';
import { Plus } from 'lucide-react';
import { api } from '../../api';
import type { CapabilityVersion, KnowledgeSource, ProjectTemplate, Task, TemplateDraftInput } from '../../types';
import { EmptyState, formatTime } from '../shared';
import { Facts, Field, RawDetails, ReadStatus, WriteStatus, fingerprint, requestId, useRead, useWrite } from './shared';

const templateStates = { draft: '草稿', ready: '已冻结', retired: '已停用' };

export function TemplatePanel({ canCreate, canManage, managed, onCreatedTask }: {
  canCreate: boolean; canManage: boolean; managed: boolean; onCreatedTask: (task: Task) => void;
}) {
  const load = useCallback(async (signal: AbortSignal) => {
    const [templates, knowledge, capabilities] = await Promise.all([
      api.getTemplates(signal), api.getKnowledge(signal), api.getCapabilityCatalog(signal),
    ]);
    return { ...templates, sources: knowledge.sources, capabilities: capabilities.versions };
  }, []);
  const read = useRead(load);
  const [selectedId, setSelectedId] = useState('');
  const [composing, setComposing] = useState(false);
  const [draftSeed, setDraftSeed] = useState<TemplateDraftInput | null>(null);
  const selected = read.data?.templates.find(item => item.id === selectedId) || read.data?.templates[0];
  const unavailable = read.loading || Boolean(read.error);
  return <>
    <div className="panel-heading"><div><h2>项目模板</h2><p>模板固定知识和能力版本。每次使用都会创建真实任务、上下文包与可追溯实例。</p></div><ReadStatus {...read} /></div>
    {read.data && !canManage && !read.data.templates.length ? <EmptyState title="暂无项目模板">
      {managed ? '本项目尚未登记评测宿主，暂不能创建或使用模板。' : '当前项目尚无可查看的模板。'}
    </EmptyState> : read.data ? <div className="reuse-split">
      <nav className="reuse-list" aria-label="项目模板">
        {canManage && <button type="button" className="reuse-create" aria-current={composing ? 'true' : undefined} onClick={() => { setDraftSeed(read.data?.seed || null); setComposing(true); }}><strong><Plus size={16} />新建模板草稿</strong><small>从可编辑建议开始，不自动创建。</small></button>}
        {read.data.templates.map(item => <button type="button" key={item.id} aria-current={!composing && selected?.id === item.id ? 'true' : undefined}
          onClick={() => { setSelectedId(item.id); setComposing(false); }}><strong>{item.name}</strong><span>{templateStates[item.state]} · 模板版本 {item.revision}</span><small>{item.intendedRole || '未限定岗位'}</small></button>)}
      </nav>
      <div className="reuse-detail">
        {composing && canManage ? <TemplateComposer key={draftSeed?.key || 'new'} seed={draftSeed || read.data.seed} sources={read.data.sources} capabilities={read.data.capabilities} unavailable={unavailable}
          onCreated={template => { setSelectedId(template.id); setComposing(false); read.reload(); }} />
          : selected ? <TemplateDetail canCreate={canCreate} canManage={canManage} key={selected.id} template={selected} unavailable={unavailable} onReload={read.reload} onCreatedTask={onCreatedTask}
            onRevise={() => { setDraftSeed(selected); setComposing(true); }} />
            : <EmptyState title="用一项真实流程开始复用" action={<button type="button" className="button primary" onClick={() => setComposing(true)}>新建模板草稿</button>}>先维护知识并评测所需能力，再冻结模板；缺失条件会明确显示。</EmptyState>}
      </div>
    </div> : null}
  </>;
}

function TemplateComposer({ seed, sources, capabilities, unavailable, onCreated }: {
  seed: TemplateDraftInput; sources: KnowledgeSource[]; capabilities: CapabilityVersion[];
  unavailable: boolean; onCreated: (template: ProjectTemplate) => void;
}) {
  const [draft, setDraft] = useState<TemplateDraftInput>(() => ({
    key: seed.key || '', name: seed.name || '', description: seed.description || '', intendedRole: seed.intendedRole || '',
    sourceIds: seed.sourceIds || [], capabilityVersionIds: seed.capabilityVersionIds || [],
    taskDefaults: seed.taskDefaults || { title: '', goal: '', acceptance: '' },
  }));
  const write = useWrite('template-draft', async (_action, input) => {
    const result = await api.createTemplate(input as unknown as TemplateDraftInput & { requestId: string });
    onCreated(result.template);
  });
  const set = (name: keyof TemplateDraftInput, value: string | string[]) => setDraft(current => ({ ...current, [name]: value }));
  const toggle = (name: 'sourceIds' | 'capabilityVersionIds', id: string, checked: boolean) =>
    setDraft(current => ({ ...current, [name]: checked ? [...current[name], id] : current[name].filter(value => value !== id) }));
  return <form onSubmit={event => { event.preventDefault(); void write.execute('创建模板草稿', { ...draft, requestId: requestId() }); }}>
    <h3>新建模板草稿</h3><p className="reuse-description">下面是可编辑建议。保存草稿不会启用能力，也不会创建任务。</p>
    <div className="form-columns"><Field label="模板名称"><input required value={draft.name} onChange={event => set('name', event.target.value)} /></Field>
      <Field label="模板标识" hint="以小写字母开头，仅使用小写字母、数字和连字符。"><input required pattern="[a-z][a-z0-9-]{0,79}" value={draft.key} onChange={event => set('key', event.target.value)} /></Field></div>
    <Field label="适用岗位"><input required value={draft.intendedRole} onChange={event => set('intendedRole', event.target.value)} /></Field>
    <Field label="用途与边界"><textarea required rows={3} value={draft.description} onChange={event => set('description', event.target.value)} /></Field>
    <fieldset className="reuse-picker"><legend>固定知识来源</legend><p className="form-hint">草稿可引用待评审来源；冻结前必须通过当前内容评审。</p>
      {sources.map(item => <label key={item.id}><input type="checkbox" checked={draft.sourceIds.includes(item.id)} onChange={event => toggle('sourceIds', item.id, event.target.checked)} />
        <span><strong>{item.title}</strong><small>{item.status === 'current' ? '当前版本已评审' : '冻结前需核对'} · {fingerprint(item.sha256)}</small></span></label>)}
    </fieldset>
    <fieldset className="reuse-picker"><legend>固定能力版本</legend><p className="form-hint">此模板流程需要任务分析、独立方案检查各一个版本。冻结和实例化时都会重新核对启用状态与当前指纹。</p>
      {capabilities.map(item => <label key={item.id}><input type="checkbox" checked={draft.capabilityVersionIds.includes(item.id)} onChange={event => toggle('capabilityVersionIds', item.id, event.target.checked)} />
        <span><strong>{item.name}</strong><small>{item.status === 'enabled' ? '已启用' : '尚未启用'} · {fingerprint(item.profile.profileDigest)}</small></span></label>)}
      {!capabilities.length ? <p className="form-hint">尚无已登记能力版本，请先到“能力评测”登记。</p> : null}
    </fieldset>
    <TaskFields value={draft.taskDefaults} onChange={taskDefaults => setDraft(current => ({ ...current, taskDefaults }))} />
    <WriteStatus write={write} />
    <button type="submit" className="button primary" disabled={unavailable || write.busy || Boolean(write.pending)}>保存模板草稿</button>
  </form>;
}

function TemplateDetail({ template, canCreate, canManage, unavailable, onReload, onCreatedTask, onRevise }: {
  canCreate: boolean; canManage: boolean;
  template: ProjectTemplate; unavailable: boolean; onReload: () => void; onCreatedTask: (task: Task) => void; onRevise: () => void;
}) {
  const [reason, setReason] = useState('');
  const [builderName, setBuilderName] = useState('');
  const [builderRole, setBuilderRole] = useState(template.intendedRole);
  const [taskDefaults, setTaskDefaults] = useState(template.taskDefaults);
  const write = useWrite(`template:${template.id}`, async (action, input) => {
    if (action === '创建真实任务') {
      const result = await api.instantiateTemplate(template.id, input as Parameters<typeof api.instantiateTemplate>[1]);
      onCreatedTask(result.task);
    } else {
      await api.transitionTemplate(template.id, input as Parameters<typeof api.transitionTemplate>[1]);
      onReload();
    }
  });
  const disabled = unavailable || write.busy || Boolean(write.pending);
  return <>
    <div className="record-heading"><h3>{template.name}</h3><span className="result">{templateStates[template.state]}</span></div>
    <p className="reuse-description">{template.description}</p>
    {canManage && <><button type="button" className="button" disabled={disabled} onClick={onRevise}>基于此模板创建新版本</button>
    <p className="reuse-caption">修改内容或绑定时保存为新版本，已有模板实例保留原依据。</p></>}
    <Facts items={[['适用岗位', template.intendedRole], ['模板版本 / 记录修订', `${template.revision} / ${template.version}`],
      ['固定指纹', template.digest || '草稿尚未冻结'], ['创建时间', formatTime(template.createdAt)]]} />
    {template.blockers.length ? <div className="reuse-blockers"><h4>当前缺口</h4><ul>{template.blockers.map((item, i) => <li key={`${item.code}:${i}`}>{item.message}</li>)}</ul></div> : null}
    {(write.pending?.action === '创建真实任务' ? canCreate : canManage) && <WriteStatus write={write} />}
    {canManage && template.state !== 'retired' ? <form className="reuse-section" onSubmit={event => {
      event.preventDefault(); void write.execute(template.state === 'draft' ? '冻结模板' : '停用模板', {
        requestId: requestId(), version: template.version, action: template.state === 'draft' ? 'ready' : 'retire', reason,
      });
    }}><h4>{template.state === 'draft' ? '冻结当前模板' : '模板维护'}</h4>
      <p className="form-hint">{template.state === 'draft' ? '服务端将核对每个知识来源及能力版本，全部满足后才保存固定绑定。' : '停用后不能创建新实例，已有任务和历史证据继续保留。'}</p>
      <Field label="维护原因"><textarea required rows={2} value={reason} onChange={event => setReason(event.target.value)} /></Field>
      <button type="submit" className="button" disabled={disabled}>{template.state === 'draft' ? '核对并冻结模板' : '停用模板'}</button>
    </form> : null}
    {canCreate && template.state === 'ready' ? <form className="reuse-section" onSubmit={event => {
      event.preventDefault(); void write.execute('创建真实任务', { requestId: requestId(), version: template.version, builderName, builderRole, ...taskDefaults });
    }}>
      <h4>由模板创建真实任务</h4><p className="form-hint">将同时创建任务、上下文包和上手记录。Builder 姓名与岗位属于本机声明，不代表已认证成员。</p>
      <div className="form-columns"><Field label="Builder 声明"><input required value={builderName} onChange={event => setBuilderName(event.target.value)} /></Field>
        <Field label="岗位声明"><input required value={builderRole} onChange={event => setBuilderRole(event.target.value)} /></Field></div>
      <TaskFields value={taskDefaults} onChange={setTaskDefaults} />
      <button type="submit" className="button primary" disabled={!canCreate || disabled || !template.usable}>创建任务并开始上手</button>
      {!template.usable ? <p className="form-hint">当前绑定不可用，请先处理上面的具体缺口。</p> : null}
    </form> : null}
    <RawDetails title="固定知识、能力与任务默认内容" value={{ knowledgeBindings: template.knowledgeBindings, capabilityBindings: template.capabilityBindings, taskDefaults: template.taskDefaults }} />
    <RawDetails title="模板维护历史" value={template.events} />
  </>;
}

function TaskFields({ value, onChange }: { value: TemplateDraftInput['taskDefaults']; onChange: (value: TemplateDraftInput['taskDefaults']) => void }) {
  return <div className="reuse-task-fields">
    <Field label="任务标题"><input required value={value.title} onChange={event => onChange({ ...value, title: event.target.value })} /></Field>
    <Field label="目标"><textarea required rows={3} value={value.goal} onChange={event => onChange({ ...value, goal: event.target.value })} /></Field>
    <Field label="验收标准"><textarea required rows={3} value={value.acceptance} onChange={event => onChange({ ...value, acceptance: event.target.value })} /></Field>
  </div>;
}
