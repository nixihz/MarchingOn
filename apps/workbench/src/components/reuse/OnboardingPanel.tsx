import { useCallback, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { api } from '../../api';
import type { BuilderOnboarding } from '../../types';
import { EmptyState, formatTime } from '../shared';
import { Facts, RawDetails, ReadStatus, useRead } from './shared';
import type { TaskTab } from '../../task-navigation';

const stepStates = { done: '已有证据', pending: '待推进', blocked: '有缺口', unknown: '待核实' };
const taskTabs: Record<string, TaskTab> = {
  goal: 'overview', analysis: 'agent', review: 'agent', engineering: 'engineering',
  independent: 'engineering', release: 'release', feedback: 'feedback', adoption: 'manual-release',
};

export function OnboardingPanel({ managed, onOpenTask, onOpenKnowledge }: { managed: boolean; onOpenTask: (id: string, tab?: TaskTab) => void; onOpenKnowledge: () => void }) {
  const load = useCallback((signal: AbortSignal) => api.getOnboarding(signal), []);
  const read = useRead(load);
  const [selectedId, setSelectedId] = useState('');
  const selected = read.data?.instances.find(item => item.instance.id === selectedId) || read.data?.instances[0];
  return <>
    <div className="panel-heading"><div><h2>Builder 上手</h2><p>从真实模板实例继续交付。每一步依据 Issue 记录更新，不靠勾选完成。</p></div><ReadStatus {...read} /></div>
    {read.data?.instances.length ? <div className="reuse-split">
      <nav className="reuse-list" aria-label="上手记录">{read.data.instances.map(item => <button type="button" key={item.instance.id}
        aria-current={selected?.instance.id === item.instance.id ? 'true' : undefined} onClick={() => setSelectedId(item.instance.id)}>
        <strong>{item.task.title}</strong><span>{item.instance.builderName} · {item.instance.builderRole}</span><small>本机登记 · {formatTime(item.instance.createdAt)}</small>
      </button>)}</nav>
      {selected ? <OnboardingDetail record={selected} onOpenTask={onOpenTask} onOpenKnowledge={onOpenKnowledge} /> : null}
    </div> : read.data ? <EmptyState title="暂无上手记录">{managed ? '本项目暂无可用模板，可在「Issues」中直接创建 Issue。' : '在「项目模板」核对固定来源与能力、填写实际目标后，这里会显示对应上手记录。'}</EmptyState> : null}
  </>;
}

function OnboardingDetail({ record, onOpenTask, onOpenKnowledge }: { record: BuilderOnboarding; onOpenTask: (id: string, tab?: TaskTab) => void; onOpenKnowledge: () => void }) {
  return <div className="reuse-detail">
    <h3>{record.task.title}</h3>
    <Facts items={[['Builder 声明', record.instance.builderName], ['岗位声明', record.instance.builderRole],
      ['模板版本', record.instance.templateRevision], ['来源模板指纹', record.instance.templateDigest]]} />
    <button type="button" className="button primary" onClick={() => onOpenTask(record.task.id)}>继续此 Issue<ArrowUpRight size={16} /></button>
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
