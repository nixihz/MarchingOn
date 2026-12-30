import { useRef } from 'react';
import type { Task } from '../../types';
import { KnowledgePanel } from './KnowledgePanel';
import { CapabilityPanel } from './CapabilityPanel';
import { TemplatePanel } from './TemplatePanel';
import { OnboardingPanel } from './OnboardingPanel';
import type { TaskTab } from '../../task-navigation';
import { reuseViews, type ReuseView } from '../../workspace-navigation';

export function ReuseCenter({ view, canCreate, canEditKnowledge, canManageWorkflow, managed = false, onView, onOpenTask, onCreatedTask }: {
  canCreate: boolean; canEditKnowledge: boolean; canManageWorkflow: boolean; managed?: boolean;
  view: ReuseView; onView: (view: ReuseView) => void;
  onOpenTask: (id: string, tab?: TaskTab) => void; onCreatedTask: (task: Task) => void;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  return <main className="reuse-center">
    <header className="reuse-heading"><h1>项目复用中心</h1><p>维护可追溯的知识与能力，用固定版本创建下一项真实任务。</p></header>
    <div className="reuse-boundary"><strong>登记与授权</strong><span>维护者、评审人和 Builder 的登记声明不能替代项目授权。工程证据与实际采用分别核对。</span></div>
    <div className="tabs reuse-tabs" role="tablist" aria-label="复用中心">
      {reuseViews.map((item, index) => <button type="button" key={item.id} role="tab"
        id={`reuse-tab-${item.id}`} aria-selected={view === item.id} aria-controls="reuse-panel"
        tabIndex={view === item.id ? 0 : -1} ref={node => { refs.current[index] = node; }}
        onClick={() => onView(item.id)} onKeyDown={event => {
          let next: number | undefined;
          if (event.key === 'ArrowRight') next = (index + 1) % reuseViews.length;
          if (event.key === 'ArrowLeft') next = (index + reuseViews.length - 1) % reuseViews.length;
          if (event.key === 'Home') next = 0;
          if (event.key === 'End') next = reuseViews.length - 1;
          if (next !== undefined) { event.preventDefault(); onView(reuseViews[next].id); refs.current[next]?.focus(); }
        }}>{item.label}</button>)}
    </div>
    <section id="reuse-panel" className="reuse-panel" role="tabpanel" aria-labelledby={`reuse-tab-${view}`} tabIndex={0}>
      {view === 'knowledge' ? <KnowledgePanel canEdit={canEditKnowledge} canReport={canCreate} onOpenTask={onOpenTask} /> : null}
      {view === 'capabilities' ? <CapabilityPanel canManage={canManageWorkflow} managed={managed} /> : null}
      {view === 'templates' ? <TemplatePanel canManage={canManageWorkflow} managed={managed} canCreate={canCreate} onCreatedTask={onCreatedTask} /> : null}
      {view === 'onboarding' ? <OnboardingPanel managed={managed} canCreate={canCreate} onOpenTask={onOpenTask} onOpenKnowledge={() => onView('knowledge')} onOpenTemplates={() => onView('templates')} /> : null}
    </section>
  </main>;
}
