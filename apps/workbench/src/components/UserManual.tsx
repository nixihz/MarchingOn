import { useEffect, useRef } from 'react';
import { BookOpenText, Info, ShieldCheck, UserRound } from 'lucide-react';
import { manualGuides } from '../manual-content';
import { manualHash, type ManualRole } from '../workspace-navigation';
import './user-manual.css';

const roles = [
  { role: 'user', Icon: UserRound },
  { role: 'admin', Icon: ShieldCheck },
] satisfies { role: ManualRole; Icon: typeof UserRound }[];

export function UserManual({ role }: { role: ManualRole }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const guide = manualGuides[role];

  useEffect(() => {
    const { hash } = window.location;
    const chapter = hash.startsWith(`${manualHash(role)}/`) ? document.getElementById(hash.slice(1)) : null;
    if (chapter) {
      chapter.focus({ preventScroll: true });
      chapter.scrollIntoView({ block: 'start' });
    } else if (document.activeElement !== document.body) {
      headingRef.current?.focus({ preventScroll: true });
    }
  }, [role]);

  return <main className="user-manual" aria-labelledby="manual-title">
    <div className="manual-inner">
      <header className="manual-header">
        <p className="manual-kicker"><BookOpenText size={18} aria-hidden="true" />Builder 工作台</p>
        <h1 id="manual-title" ref={headingRef} tabIndex={-1}>使用手册</h1>
        <p>选择你负责的工作，查看操作步骤和适用范围。也可查看 <a href="/install/">Codex 安装指南</a>。</p>
      </header>
      <nav className="manual-roles" aria-label="手册角色">
        {roles.map(({ role: option, Icon }) => <a key={option} href={manualHash(option)} aria-current={role === option ? 'page' : undefined}>
          <Icon size={18} aria-hidden="true" />{manualGuides[option].label}
        </a>)}
      </nav>
      <div className="manual-boundary">
        <Info size={18} aria-hidden="true" />
        <p><strong>角色仅用于区分手册。</strong> 当前工作台为本机单用户模式。切换手册不会改变操作权限。</p>
      </div>
      <div className="manual-layout">
        <nav className="manual-toc" aria-labelledby="manual-toc-title">
          <h2 id="manual-toc-title">本页目录</h2>
          <ul>{guide.chapters.map(chapter => <li key={chapter.id}>
            <a href={manualHash(role, chapter.id)}>{chapter.title}</a>
          </li>)}</ul>
        </nav>
        <article className="manual-guide" aria-labelledby="manual-guide-title">
          <h2 id="manual-guide-title">{guide.label}手册</h2>
          <p className="manual-summary">{guide.summary}</p>
          {guide.chapters.map(chapter => {
            const id = manualHash(role, chapter.id).slice(1);
            return <section key={id} className="manual-section" aria-labelledby={id}>
              <h3 id={id} tabIndex={-1}>{chapter.title}</h3>
              <p className="manual-path"><strong>操作入口</strong>{chapter.path}</p>
              <ol>
                {chapter.steps.map(step => <li key={step.label}><strong>{step.label}</strong>{step.text}</li>)}
              </ol>
              {chapter.note ? <p className="manual-note">{chapter.note}</p> : null}
            </section>;
          })}
        </article>
      </div>
    </div>
  </main>;
}
