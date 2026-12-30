import { WorkspaceStart } from './components/WorkspaceStart';
import { lazy, useState } from 'react';
import { canDeleteLegacyTask } from '../contracts/project-access.ts';
import { Bot, BookOpen, BookOpenText, Building2, Library, Network, FolderCheck, ListTodo, Plus, Users, X } from 'lucide-react';
import type { ProjectImport } from '../contracts/project-imports.ts';
import { CurrentUserBadge } from './components/CurrentUserBadge';
import { DeferredContent } from './components/DeferredContent';
import { McpAccessDialog } from './components/McpAccessDialog';
import { ProjectDialog, ProjectSwitcher } from './components/ProjectSwitcher';
import { TaskDetail } from './components/TaskDetail';
import { TaskDialog, type DialogState } from './components/TaskDialog';
import { TaskList, type TaskFilter } from './components/TaskList';
import { EmptyState } from './components/shared';
import type { TaskTab } from './task-navigation';
import { useWorkspaceNavigation, type WorkspaceView } from './workspace-navigation';
import { useWorkspaceTasks } from './workspace-tasks';

const ProjectAccess = lazy(() => import('./components/ProjectAccess'));
const TeamManager = lazy(() => import('./components/TeamManager'));
const Mono = lazy(() => import('./Mono'));
const ReuseCenter = lazy(() => import('./components/reuse/ReuseCenter').then(module => ({ default: module.ReuseCenter })));
const ProjectSetupCenter = lazy(() => import('./components/ProjectSetup').then(module => ({ default: module.ProjectSetupCenter })));
const UserManual = lazy(() => import('./components/UserManual').then(module => ({ default: module.UserManual })));

const workspaceLinks = [
  { view: 'tasks', label: 'Issues', Icon: ListTodo },
  { view: 'mono', label: '项目手册', Icon: Library },
  { view: 'workflows', label: '工作流程', Icon: Network },
  { view: 'agents', label: 'Agent 接入', Icon: Bot },
  { view: 'projects', label: '项目接入', Icon: FolderCheck },
  { view: 'reuse', label: '复用中心', Icon: BookOpen },
  { view: 'members', label: '成员与权限', Icon: Users },
  { view: 'teams', label: '工作区管理', Icon: Building2 },
  { view: 'manual', label: '使用手册', Icon: BookOpenText },
] as const;

function WorkspaceLinks({ current, mobile = false, onOpen }: {
  current: WorkspaceView; mobile?: boolean; onOpen: (view: WorkspaceView) => void;
}) {
  return workspaceLinks.map(({ view, label, Icon }) => (
    <button key={view} type="button" className={mobile ? undefined : 'sidebar-link'}
      data-group-start={view === 'mono' || view === 'projects' ? '' : undefined}
      data-sidebar-footer={view === 'manual' ? '' : undefined}
      aria-current={current === view ? 'page' : undefined} onClick={() => onOpen(view)}>
      <Icon size={mobile ? 16 : 21} aria-hidden="true" />{label}
    </button>
  ));
}

export default function App() {
  const { tasks, sortedTasks, project, projects, loading, load, upsert, readLinkedTask, removeTask,
    error, setError, notice, setNotice, inspect, inspecting, exportTask, exporting } = useWorkspaceTasks();
  const { view, reference, knowledgeBranch, dirty, openLibrary, taskLocation, reuseView, manualRole, selectTask, backToList, forgetTask, openProjects, openMembers, openTeams, openReuse, openManual, switchProject } = useWorkspaceNavigation(tasks);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<TaskFilter>('all');
  const [modal, setModal] = useState<DialogState | null>(null);
  const [projectDialog, setProjectDialog] = useState<{ snapshot?: ProjectImport } | null>(null);
  const [mcpOpen, setMcpOpen] = useState(false);
  const hosted = import.meta.env.MODE === 'hosted';
  const remoteMcp = hosted || import.meta.env.MODE === 'selfhosted';

  const selected = taskLocation.selection ? tasks.find(task => task.id === taskLocation.selection?.id) : tasks[0];
  const [settingsVisit, setSettingsVisit] = useState(0);
  const switcher = { project, projects, onSettings: () => { openTeams(true); setSettingsVisit(n => n + 1); }, onWorkspace: (id: string) => {
    if (!dirty.current || confirm('放弃未保存的修改？')) switchProject(id, 'tasks');
  }, onSwitch: switchProject, onCreate: () => setProjectDialog({}) };
  const canCreate = Boolean(project && (!project.access || project.access.permissions.includes('task.create')));
  const canMaintain = Boolean(project && (!project.access || project.access.permissions.includes('workflow.manage')));
  const initialTab = taskLocation.selection?.tab ?? 'overview';
  const libraryView = view === 'mono' || view === 'workflows' || view === 'agents' ? view : null;
  const showingDetail = view === 'tasks' && taskLocation.mode === 'detail' && Boolean(selected);

  async function openLinkedTask(id: string, tab?: TaskTab) {
    const task = await readLinkedTask(id);
    if (task) selectTask(task.id, tab, task.taskPath);
  }
  function returnToTasks() {
    if (libraryView && taskLocation.mode === 'detail') {
      selectTask(taskLocation.selection.id, taskLocation.selection.tab);
    } else backToList();
  }

  function openWorkspace(view: WorkspaceView) {
    if (view === 'tasks') returnToTasks();
    else if (view === 'projects') openProjects();
    else if (view === 'members') openMembers();
    else if (view === 'teams') openTeams();
    else if (view === 'reuse') openReuse();
    else if (view === 'manual') openManual();
    else openLibrary(view);
  }
  const create = (setupId?: string) => { if (project && canCreate) setModal({ type: 'create', projectId: project.id, projectName: project.name, setupId }); };

  if (!project && loading && location.hash.startsWith('#task=')) return <main className="welcome" role="status">正在读取项目…</main>;
  if (project?.teamId && location.hash.startsWith('#task=')) return <main className="welcome">
    <p role="alert">工作区 Issue 仅支持短链接，请从 Issue 列表重新打开。</p>
    <a className="button" href={location.pathname + location.search}>返回 Issue 列表</a>
  </main>;

  const showingStart = view === 'tasks' && !loading && !selected && !taskLocation.selection;
  return <div className={`app-shell${showingDetail ? ' showing-detail' : ''}${showingStart ? ' showing-start' : ''}`}>
    <aside className="sidebar" aria-label="项目导航">
      <a href={project ? '/?project=' + encodeURIComponent(project.id) : '/'} className="brand">
        <img src="/marchingon-wordmark.svg" alt="MarchingOn" width="352" height="72" />
      </a>
      <ProjectSwitcher {...switcher} />
      <WorkspaceLinks current={view} onOpen={openWorkspace} />
    </aside>
    <div className={libraryView ? 'workspace library-workspace' : 'workspace'}>
      <header className={remoteMcp ? 'topbar topbar-hosted' : 'topbar'}><div className="breadcrumb"><span>{project?.name ?? '选择项目'}</span><ProjectSwitcher {...switcher} /><span aria-hidden="true">/</span><strong>{workspaceLinks.find(link => link.view === view)?.label}</strong></div>
        <div className="topbar-actions">
          {view === 'tasks' ? <button className="button primary" type="button" disabled={!canCreate || loading} onClick={() => create()}><Plus size={18} />新建 Issue</button>
            : <button className="button" type="button" onClick={returnToTasks}>返回 Issues</button>}
          {remoteMcp ? <button className="button" type="button" aria-haspopup="dialog" onClick={() => setMcpOpen(true)}>MCP 接入</button> : null}
          {hosted ? <CurrentUserBadge /> : null}
        </div>
      </header>
      <nav className="mobile-workspace-nav" aria-label="工作台导航">
        <WorkspaceLinks current={view} onOpen={openWorkspace} mobile />
      </nav>
      {view !== 'manual' && view !== 'teams' && error ? <div className="error-banner" role="alert"><span>{error}</span><button type="button" className="text-button" onClick={() => void load()} disabled={loading}>刷新 Issue</button><button className="icon-button" type="button" aria-label="关闭错误提示" onClick={() => setError('')}><X size={16} /></button></div> : null}
      {view === 'teams' ? <DeferredContent key="teams" loading="正在读取工作区…">
        <TeamManager key={settingsVisit} settingsOpen={location.hash === '#teams/settings'} teamId={project?.teamId} attachableProject={project?.canAttach ? project : undefined}
          onChanged={() => void load()} onOpenProject={id => switchProject(id, 'tasks')} />
      </DeferredContent> : view === 'manual' ? <DeferredContent key="manual" loading="正在加载使用手册…">
        <UserManual role={manualRole} />
      </DeferredContent> : !project ? <main className="welcome" role="status">{loading ? '正在读取项目…' : <><p>请从项目菜单选择可访问的项目。</p><button className="button" onClick={() => openTeams()}>查看工作区与成员身份</button></>}</main>
      : libraryView ? <DeferredContent loading="正在读取项目资料…">
        <Mono key={[project.id, libraryView, knowledgeBranch].join(':')} project={project} view={libraryView} dirty={dirty}
          branchId={knowledgeBranch} switchBranch={id => openLibrary(libraryView, undefined, id)}
          reference={reference} onReference={item => openLibrary('mono', item)} />
      </DeferredContent> : view === 'members' ? <DeferredContent key="members" loading="正在读取项目权限…">
        <ProjectAccess key={project.id} project={project} onRefresh={() => void load()} onTeams={() => openTeams()} />
      </DeferredContent> : view === 'projects' ? <DeferredContent key="projects" loading="正在加载项目接入…">
        <ProjectSetupCenter canCreate={canCreate} canMaintain={canMaintain} onCreateTask={create} onOpenTask={id => void openLinkedTask(id, 'acceptance')}
          onLink={project.canCreateProject ? snapshot => setProjectDialog({ snapshot }) : undefined} />
      </DeferredContent> : view === 'reuse' ? <DeferredContent key="reuse" loading="正在加载复用中心…">
        <ReuseCenter view={reuseView} canCreate={canCreate} onView={openReuse} onOpenTask={(id, tab) => void openLinkedTask(id, tab)}
          canEditKnowledge={!project.access || project.access.permissions.includes('mono.edit')} canManageWorkflow={canMaintain} managed={project.managed}
          onCreatedTask={task => { upsert(task); selectTask(task.id, 'overview', task.taskPath); setNotice('已创建真实 Issue、上下文包与上手记录。'); }} />
      </DeferredContent> : <main className="work-area">
        <TaskList tasks={sortedTasks} selectedId={selected?.id ?? null} search={search} filter={filter} onSearch={setSearch} onFilter={setFilter} onSelect={selectTask} loading={loading} />
        <div className="detail-wrap">
          {selected ? <TaskDetail key={`${selected.id}:${initialTab}`} initialTab={initialTab} task={selected} readOnly={!canCreate} managed={project.managed}
            destinations={canCreate && project.teamId ? projects.filter(item => item.teamId === project.teamId &&
              item.id !== project.id && item.access?.permissions.includes('task.create')) : []}
            canDeleteLegacy={project.access ? canDeleteLegacyTask(project.access) : project.canDeleteLegacy}
            onAction={action => !canCreate ? setNotice('当前项目角色仅允许查看。') : setModal({ ...action, task: selected })} onTaskUpdated={upsert} onOpenTask={id => void openLinkedTask(id)}
            onOpenProject={openProjects} onOpenReuse={() => openReuse('knowledge')} onBack={backToList}
            onInspect={() => void inspect(selected)} inspecting={inspecting.has(selected.id)}
            onExport={() => void exportTask(selected)} exporting={exporting.has(selected.id)} />
            : !loading && taskLocation.selection ? <div className="welcome" role="status">找不到这个 Issue，请从列表选择可访问的 Issue。</div>
            : <div className="welcome">{loading ? <EmptyState title="正在读取工作台">正在读取 Issue 记录。</EmptyState>
              : <WorkspaceStart key={project.id} project={project} open={openLibrary} permissions={() => openMembers(true)} />}</div>}
        </div>
      </main>}
    </div>
    {notice ? <div className="notice" role="status">{notice}</div> : null}
    {project?.canCreateProject && projectDialog && <ProjectDialog project={project} projects={projects} snapshot={projectDialog.snapshot}
      onClose={() => setProjectDialog(null)} canLeave={() => !dirty.current || confirm('放弃未保存的修改？')} onSaved={switchProject} />}
    {mcpOpen ? <McpAccessDialog onClose={() => setMcpOpen(false)} /> : null}
    {modal && canCreate ? <TaskDialog state={modal} onClose={() => setModal(null)} onRefresh={upsert} onDeleted={id => {
      removeTask(id); forgetTask(id); setModal(null); setError(''); setNotice('Issue 已删除。');
    }} onSaved={task => {
      upsert(task); selectTask(task.id, 'overview', task.taskPath); setModal(null); setError(''); setNotice(modal.type === 'create' ? task.projectBinding ? `Issue 已创建，已继承项目配置 v${task.projectBinding.revision}。` : 'Issue 已创建。' : '记录已保存。');
    }} /> : null}
  </div>;
}
