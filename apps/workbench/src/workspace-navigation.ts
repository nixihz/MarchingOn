import { useEffect, useRef, useState } from 'react';
import { pageProjectId } from './project-scope';
import type { Task } from './types';
import type { TaskTab } from './task-navigation';

export const reuseViews = [
  { id: 'knowledge', label: '知识维护' },
  { id: 'capabilities', label: '能力评测' },
  { id: 'templates', label: '项目模板' },
  { id: 'onboarding', label: 'Builder 上手' },
] as const;

export type ReuseView = (typeof reuseViews)[number]['id'];
const libraryPaths = { mono: '/mono', workflows: '/workflows', agents: '/agents' } as const;
export type LibraryView = keyof typeof libraryPaths;
export type WorkspaceView = LibraryView | 'tasks' | 'projects' | 'members' | 'teams' | 'reuse' | 'manual';
export type ManualRole = 'user' | 'admin';

type TaskSelection = { id: string; tab: TaskTab };
type TaskLocation =
  | { mode: 'list'; selection: TaskSelection | null }
  | { mode: 'detail'; selection: TaskSelection };

type Navigation = {
  view: WorkspaceView;
  knowledgeBranch?: string;
  reference?: { id: string; revision: number };
  taskLocation: TaskLocation;
  reuseView: ReuseView;
  manualRole: ManualRole;
};

export function manualHash(role: ManualRole, chapter?: string) {
  return chapter ? `#manual=${role}/${chapter}` : `#manual=${role}`;
}

export function taskSelection(hash: string): TaskSelection | null {
  if (!hash.startsWith('#task=')) return null;
  try {
    const id = decodeURIComponent(hash.slice(6));
    return id ? { id, tab: 'overview' } : null;
  } catch {
    return null;
  }
}

function readNavigation(current?: Navigation): Navigation {
  const { hash, pathname } = window.location;
  const library = (Object.keys(libraryPaths) as LibraryView[]).find(key => libraryPaths[key] === pathname);
  const reuseView = reuseViews.find(view => hash === `#reuse=${view.id}`)?.id;
  const manualRoute = hash.split('/')[0];
  const manualRole = manualRoute === manualHash('admin') ? 'admin'
    : manualRoute === manualHash('user') || manualRoute === '#manual' ? 'user' : null;
  const linked = history.state?.linkedTask;
  const selection: TaskSelection | null = linked ? { id: linked.taskId, tab: 'overview' } : taskSelection(hash);
  const view = hash === '#teams' || hash === '#teams/settings' ? 'teams' : hash === '#members' ? 'members' : hash === '#projects' ? 'projects' : reuseView ? 'reuse' : manualRole ? 'manual' : selection ? 'tasks' : library ?? 'tasks';
  const listLocation: TaskLocation = { mode: 'list', selection: current?.taskLocation.selection ?? null };
  return {
    view,
    knowledgeBranch: view === 'mono' || view === 'workflows' ? window.history.state?.knowledgeBranch : undefined,
    reference: view === 'mono' ? window.history.state?.reference : undefined,
    taskLocation: selection ? { mode: 'detail', selection }
      : view === 'tasks' ? listLocation : current?.taskLocation ?? listLocation,
    reuseView: reuseView ?? current?.reuseView ?? reuseViews[0].id,
    manualRole: manualRole ?? current?.manualRole ?? 'user',
  };
}

function isNarrowScreen() {
  return window.matchMedia('(max-width: 760px)').matches;
}

export function useWorkspaceNavigation(tasks: Task[]) {
  const [navigation, setNavigation] = useState(() => readNavigation());
  const { view, taskLocation, reuseView, manualRole } = navigation;
  const nextFocus = useRef<'detail' | 'list' | 'start-permissions' | null>(null);
  const listScroll = useRef(0);

  const dirty = useRef(false);
  const previous = useRef({ url: location.href, state: history.state });

  function switchProject(id: string, destination?: 'tasks' | 'projects') {
    // 通过创建或关联对话框进入时，在提交写操作前已确认放弃修改。
    if (!destination && dirty.current && !confirm('放弃未保存的修改？')) return;
    dirty.current = false;
    const url = new URL(location.href);
    url.searchParams.set('project', id);
    if (destination) {
      url.pathname = '/';
      url.hash = destination === 'projects' ? '#projects' : '';
    } else if (view === 'tasks') {
      url.pathname = location.pathname === '/tasks' ? '/tasks' : '/';
      url.hash = '';
    }
    location.assign(url);
  }

  function navigate(path: string, hash = '', reference?: Navigation['reference'], knowledgeBranch?: string, keepHistory = false) {
    if (dirty.current && !confirm('放弃未保存的修改？')) return false;
    const project = pageProjectId();
    const search = history.state?.linkedTask && project ? '?project=' + encodeURIComponent(project) : location.search;
    const url = path + search + hash;
    if (!keepHistory && path === location.pathname && !reference && knowledgeBranch === navigation.knowledgeBranch) history.replaceState(null, '', url);
    else history.pushState({ reference, knowledgeBranch }, '', url);
    previous.current = { url: location.href, state: history.state };
    return true;
  }

  function openLibrary(next: LibraryView, reference?: Navigation['reference'], branch = navigation.knowledgeBranch) {
    if (next === view && !reference && branch === navigation.knowledgeBranch) return;
    if (navigate(libraryPaths[next], '', reference, branch || undefined)) setNavigation(readNavigation);
  }

  useEffect(() => {
    function restore() {
      if (location.href === previous.current.url && history.state === previous.current.state) return;
      if (dirty.current && !confirm('放弃未保存的修改？')) {
        history.pushState(previous.current.state, '', previous.current.url);
        return;
      }
      // 工作区可能已更改路径、前缀或归属，不能复用历史条目中的任务 ID。
      if (history.state?.linkedTask) return location.reload();
      if (history.state?.returnFromStartPermissions) nextFocus.current = 'start-permissions';
      previous.current = { url: location.href, state: history.state };
      setNavigation(readNavigation);
    }
    window.addEventListener('popstate', restore);
    window.addEventListener('hashchange', restore);
    return () => {
      window.removeEventListener('popstate', restore);
      window.removeEventListener('hashchange', restore);
    };
  }, []);

  const taskPath = location.pathname === '/tasks' ? '/tasks' : '/';

  useEffect(() => {
    const focus = nextFocus.current;
    if (!focus) return;
    nextFocus.current = null;
    if (focus === 'start-permissions') {
      document.getElementById('start-permissions')?.focus();
      return;
    }
    const control = focus === 'detail' ? document.getElementById('task-title')
      : document.querySelector<HTMLElement>('.task-row[aria-current="true"]')
        ?? document.querySelector<HTMLElement>('.search-field input');
    control?.focus({ preventScroll: true });
    window.scrollTo(0, focus === 'detail' ? 0 : listScroll.current);
  }, [navigation]);

  function selectTask(id: string, tab: TaskTab = 'overview', path = tasks.find(item => item.id === id)?.taskPath) {
    if (path) {
      if (dirty.current && !confirm('放弃未保存的修改？')) return;
      const state = { linkedTask: { taskId: id, projectId: pageProjectId() } };
      if (view === 'tasks' && taskLocation.mode === 'detail') history.replaceState(state, '', path);
      else history.pushState(state, '', path);
      previous.current = { url: location.href, state };
    } else if (!navigate(taskPath, `#task=${encodeURIComponent(id)}`)) return;
    if (isNarrowScreen() && (view !== 'tasks' || taskLocation.mode === 'list' || id !== taskLocation.selection.id)) {
      if (view === 'tasks' && taskLocation.mode === 'list') listScroll.current = window.scrollY;
      nextFocus.current = 'detail';
    }
    setNavigation(current => ({ ...current, view: 'tasks', taskLocation: { mode: 'detail', selection: { id, tab } } }));
  }

  function backToList() {
    if (!navigate(taskPath, '')) return;
    if (isNarrowScreen() && (view !== 'tasks' || taskLocation.mode === 'detail')) nextFocus.current = 'list';
    setNavigation(current => ({ ...current, view: 'tasks', taskLocation: { mode: 'list', selection: current.taskLocation.selection } }));
  }

  function forgetTask(id: string) {
    if (history.state?.linkedTask?.taskId === id || taskSelection(location.hash)?.id === id) navigate(taskPath);
    if (view === 'tasks' && taskLocation.selection?.id === id) nextFocus.current = 'list';
    setNavigation(current => current.taskLocation.selection?.id === id
      ? { ...current, taskLocation: { mode: 'list', selection: null } } : current);
  }

  function openReuse(nextView: ReuseView = reuseView) {
    if (!navigate(taskPath, `#reuse=${nextView}`)) return;
    setNavigation(current => ({ ...current, view: 'reuse', reuseView: nextView }));
  }

  function openProjects() {
    if (!navigate(taskPath, '#projects')) return;
    setNavigation(current => ({ ...current, view: 'projects' }));
  }

  function openMembers(fromStart = false) {
    if (fromStart) history.replaceState({ returnFromStartPermissions: true }, '', location.href);
    if (navigate(taskPath, '#members', undefined, undefined, fromStart)) setNavigation(readNavigation);
  }

  function openTeams(settings = false) {
    if (navigate(taskPath, settings ? '#teams/settings' : '#teams')) setNavigation(readNavigation);
  }

  function openManual() {
    if (view === 'manual' || !navigate(taskPath, manualHash(manualRole))) return;
    setNavigation(current => ({ ...current, view: 'manual' }));
  }

  return { view, reference: navigation.reference, knowledgeBranch: navigation.knowledgeBranch, dirty, openLibrary, taskLocation, reuseView, manualRole, selectTask, backToList, forgetTask, openReuse, openProjects, openMembers, openTeams, openManual, switchProject };
}
