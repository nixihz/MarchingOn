import { useCallback, useState } from 'react';
import { ArrowUpRight, Plus } from 'lucide-react';
import { api } from '../../api';
import type { BuilderOnboarding, TemplateInstance } from '../../types';
import { integer, requestIdSchema, s, text } from '../../../contracts/codec';
import { EmptyState, formatTime } from '../shared';
import { Facts, Field, RawDetails, ReadStatus, requestId, useRead, useWrite } from './shared';
import { MaintenanceDialog, MaintenanceReason, reasonInput } from './MaintenanceDialog';
import type { TaskTab } from '../../task-navigation';

const stepStates = { done: '已有证据', pending: '待推进', blocked: '有缺口', unknown: '待核实' };
const taskTabs: Record<string, TaskTab> = {
  goal: 'overview', analysis: 'agent', review: 'agent', engineering: 'engineering',
  independent: 'engineering', release: 'release', feedback: 'feedback', adoption: 'manual-release',
};

const editInput = s.object({ version: integer(1), requestId: requestIdSchema, reason: text(4000),
  builderName: text(200), builderRole: text(200) }, true);
type Action = 'edit' | 'archive' | 'restore';

export function OnboardingPanel({ managed, canCreate, onOpenTask, onOpenKnowledge, onOpenTemplates }: {
  managed: boolean; canCreate: boolean; onOpenTask: (id: string, tab?: TaskTab) => void;
  onOpenKnowledge: () => void; onOpenTemplates: () => void;
}) {
  const [includeArchived, setIncludeArchived] = useState(false);
  const load = useCallback((signal: AbortSignal) => api.getOnboarding(signal, includeArchived), [includeArchived]);
  const read = useRead(load);
  const [selectedId, setSelectedId] = useState('');
  const items = read.data?.instances.filter(item => includeArchived || !item.instance.archived) ?? [];
  const selected = items.find(item => item.instance.id === selectedId) || items[0];
  const [action, setAction] = useState<{ kind: Action; instance: TemplateInstance } | null>(null);
  return <>
    <div className="panel-heading"><div><h2>Builder 上手</h2><p>从真实模板实例继续交付。每一步依据 Issue 记录更新，不靠勾选完成。</p></div><ReadStatus {...read} /></div>
    <div className="reuse-actions reuse-list-controls">
      {canCreate && <button className="button primary" type="button" onClick={onOpenTemplates}><Plus size={16} />从模板开始上手</button>}
      <label className="reuse-check"><input type="checkbox" checked={includeArchived} onChange={event => setIncludeArchived(event.target.checked)} />包含已归档记录</label>
    </div>
    {items.length ? <div className="reuse-split">
      <nav className="reuse-list" aria-label="上手记录">{items.map(item => <button type="button" key={item.instance.id}
        aria-current={selected?.instance.id === item.instance.id ? 'true' : undefined} onClick={() => setSelectedId(item.instance.id)}>
        <strong>{item.task.title}</strong><span>{item.instance.builderName} · {item.instance.builderRole}</span><small>{item.instance.archived ? '已归档' : '上手中'} · {formatTime(item.instance.createdAt)}</small>
      </button>)}</nav>
      {selected ? <OnboardingDetail record={selected} canEdit={canCreate} unavailable={read.loading || Boolean(read.error)}
        onAction={kind => setAction({ kind, instance: selected.instance })} onOpenTask={onOpenTask} onOpenKnowledge={onOpenKnowledge} /> : null}
    </div> : read.data ? <EmptyState title="暂无上手记录">{managed ? '在「项目模板」用纯资料模板创建 Issue 后，这里会显示对应的上手记录。' : '在「项目模板」核对固定来源与能力、填写实际目标后，这里会显示对应上手记录。'}</EmptyState> : null}
    {canCreate && action && <OnboardingMaintenance action={action} onClose={() => setAction(null)} onSaved={() => {
      setAction(null); read.reload();
    }} />}
  </>;
}

function OnboardingDetail({ record, canEdit, unavailable, onAction, onOpenTask, onOpenKnowledge }: {
  record: BuilderOnboarding; canEdit: boolean; unavailable: boolean; onAction: (action: Action) => void;
  onOpenTask: (id: string, tab?: TaskTab) => void; onOpenKnowledge: () => void;
}) {
  return <div className="reuse-detail">
    <div className="record-heading"><h3>{record.task.title}</h3>{record.instance.archived && <span className="result">已归档</span>}</div>
    <Facts items={[['Builder 声明', record.instance.builderName], ['岗位声明', record.instance.builderRole],
      ['模板版本', record.instance.templateRevision], ['来源模板指纹', record.instance.templateDigest]]} />
    <div className="reuse-actions">
      <button type="button" className="button primary" onClick={() => onOpenTask(record.task.id)}>继续此 Issue<ArrowUpRight size={16} /></button>
      {canEdit && !record.instance.archived && <button type="button" className="button" disabled={unavailable} onClick={() => onAction('edit')}>编辑 Builder 信息</button>}
      {canEdit && <button type="button" className="button" disabled={unavailable} onClick={() => onAction(record.instance.archived ? 'restore' : 'archive')}>
        {record.instance.archived ? '恢复上手记录' : '归档上手记录'}
      </button>}
    </div>
    {record.blockers.length ? <div className="reuse-blockers"><h4>下一步缺口</h4><ul>{record.blockers.map((item, i) => <li key={`${item.code}:${i}`}>{item.message}</li>)}</ul></div> : null}
    <ol className="reuse-steps">{record.progress.map((step, index) => <li key={step.key}>
      <span className="reuse-step-number" aria-hidden="true">{index + 1}</span>
      <div><div className="record-heading"><h4>{step.title}</h4><span className={`result ${step.status === 'done' ? 'result-pass' : 'result-unverified'}`}>{stepStates[step.status]}</span></div>
        <p>{step.description}</p>
        {step.evidenceIds.length ? <details className="reuse-evidence"><summary>查看 {step.evidenceIds.length} 项真实记录引用</summary><ul>{step.evidenceIds.map(id => <li key={id}>{id}</li>)}</ul></details> : <p className="form-hint">尚无该步骤的完成证据。</p>}
        {step.action ? <button className="text-button" type="button"
          onClick={() => step.key === 'context' ? onOpenKnowledge() : onOpenTask(record.task.id, taskTabs[step.key] || 'overview')}>
          {step.action}<ArrowUpRight size={14} /></button> : null}
      </div>
    </li>)}</ol>
    <div className="reuse-boundary"><strong>工程完成与实际采用分开核对</strong><span>{record.limitations.join(' ') || '本机上手记录不能证明组织身份、持续主责交付或业务实际采用。'}</span></div>
    <RawDetails title="模板实例与固定绑定" value={record.instance} />
  </div>;
}

function OnboardingMaintenance({ action, onClose, onSaved }: {
  action: { kind: Action; instance: TemplateInstance }; onClose: () => void; onSaved: () => void;
}) {
  const { kind, instance } = action;
  const title = kind === 'edit' ? '编辑 Builder 信息' : kind === 'archive' ? '归档上手记录' : '恢复上手记录';
  const write = useWrite(`onboarding:${instance.id}:${kind}`, async (_action, input) => {
    await api.updateOnboarding(instance.id, kind === 'edit' ? { ...editInput.parse(input), action: kind }
      : { ...reasonInput.parse(input), action: kind });
    onSaved();
  });
  return <MaintenanceDialog title={title} version={instance.version} write={write} onClose={onClose}
    submit={kind === 'edit' ? '保存 Builder 信息' : kind === 'archive' ? '确认归档' : '确认恢复'}
    description={kind === 'edit' ? '修改姓名和岗位声明，保留 Issue 负责人与原始证据。'
      : kind === 'archive' ? '从日常上手列表隐藏记录。原 Issue、资料快照、模板约束和证据仍然保留。' : '恢复至日常上手列表，原 Issue 和证据保持不变。'}
    destructive={kind === 'archive'}
    onSubmit={form => void write.execute(title, {
      version: instance.version, requestId: requestId(), reason: form.get('reason'),
      ...(kind === 'edit' ? { builderName: form.get('builderName'), builderRole: form.get('builderRole') } : {}),
    })}>
    {kind === 'edit' && <>
      <Field label="Builder 声明"><input name="builderName" required maxLength={200} defaultValue={instance.builderName} /></Field>
      <Field label="岗位声明"><input name="builderRole" required maxLength={200} defaultValue={instance.builderRole} /></Field>
    </>}
    <MaintenanceReason />
  </MaintenanceDialog>;
}
