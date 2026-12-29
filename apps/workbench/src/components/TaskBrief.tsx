import { useId, useMemo, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Source } from './shared';
import { parseTaskMarkdown, TaskMarkdown, taskMarkdownExcerpt } from './TaskMarkdown';
import './task-brief.css';

const sections = [
  { id: 'goal', label: '目标', empty: '尚未填写目标。' },
  { id: 'acceptance', label: '验收条件', empty: '尚未填写验收条件。' },
] as const;

export function TaskBrief({ goal, acceptance, source, onEdit }: {
  goal: string; acceptance: string; source: string; onEdit?: () => void;
}) {
  const id = useId();
  const [active, setActive] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const controls = useRef<(HTMLButtonElement | null)[]>([]);
  const goalTokens = useMemo(() => parseTaskMarkdown(goal), [goal]);
  const excerpt = useMemo(() => taskMarkdownExcerpt(goalTokens), [goalTokens]);
  const tokens = useMemo(() => !expanded ? [] : active === 0 ? goalTokens : parseTaskMarkdown(acceptance), [expanded, active, acceptance, goalTokens]);
  const sourceText = active === 0 ? goal : acceptance;

  return <details className="task-context-details" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>
      <ChevronRight className="task-brief-chevron" size={16} aria-hidden="true" />
      <span className="task-brief-label">目标与验收</span>
      <span className="task-brief-excerpt">{excerpt || (goal.trim() ? '查看目标正文' : '目标待补充')}</span>
    </summary>
    <div className="task-brief-toolbar">
      <div className="task-brief-tabs" role="tablist" aria-label="目标与验收">
        {sections.map((section, index) => <button key={section.id} ref={element => { controls.current[index] = element; }}
          type="button" role="tab" id={`${id}-${section.id}`} aria-controls={`${id}-${section.id}-panel`}
          aria-selected={active === index} tabIndex={active === index ? 0 : -1} onClick={() => setActive(index)} onKeyDown={event => {
            let next: number;
            switch (event.key) {
              case 'ArrowLeft': next = (index - 1 + sections.length) % sections.length; break;
              case 'ArrowRight': next = (index + 1) % sections.length; break;
              case 'Home': next = 0; break;
              case 'End': next = sections.length - 1; break;
              default: return;
            }
            event.preventDefault();
            setActive(next);
            controls.current[next]?.focus();
          }}>{section.label}</button>)}
      </div>
      {onEdit && <button type="button" className="text-button task-brief-edit" onClick={onEdit}>编辑目标与验收</button>}
    </div>
    {source ? <div className="task-brief-source"><span>需求来源</span><Source value={source} /></div> : null}
    {sections.map((section, index) => <div key={section.id} className="task-brief-panel" id={`${id}-${section.id}-panel`}
      role="tabpanel" aria-labelledby={`${id}-${section.id}`} tabIndex={0} hidden={active !== index}>
      {expanded && active === index ? tokens.length ? <TaskMarkdown tokens={tokens} />
        : <p className="muted">{sourceText.trim() ? '没有可显示的正文。' : section.empty}</p> : null}
    </div>)}
  </details>;
}
