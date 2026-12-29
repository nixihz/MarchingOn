import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { bindPageProject, pageProjectId } from './project-scope';
import { taskSelection } from './workspace-navigation';
import type { Project, ProjectDirectory, Task } from './types';

async function resolveProject({ projects, legacyProjectId, multiple }: ProjectDirectory, signal: AbortSignal) {
  const pinned = pageProjectId();
  if (pinned) return projects.find(project => project.id === pinned);
  if (history.state?.linkedTask) return projects.find(project => project.id === history.state.linkedTask.projectId);
  const params = new URLSearchParams(location.search).getAll('project');
  if (params.length) {
    if (params.length !== 1 || !params[0]) return;
    const matches = projects.filter(project => project.id === params[0] || project.name === params[0]);
    return matches.length === 1 ? matches[0] : undefined;
  }
  // 带项目的地址绝不通过任务 ID 改换范围。只有旧任务链接需要服务端按可见性查归属。
  const selection = taskSelection(location.hash);
  if (selection && (multiple || projects.length > 1)) {
    const task = await api.getTask(selection.id, signal).catch(error => {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    });
    if (!task) return;
    return projects.find(project => project.id === task.projectId);
  }
  return projects.length === 1 ? projects[0] : projects.find(project => project.id === legacyProjectId);
}

function mergeTasks(current: Task[], incoming: Task[]) {
  const records = new Map(current.map(task => [task.id, task]));
  for (const task of incoming) {
    if ((records.get(task.id)?.version ?? 0) <= task.version) records.set(task.id, task);
  }
  return [...records.values()];
}

export function useWorkspaceTasks() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [inspecting, setInspecting] = useState<Set<string>>(() => new Set());
  const [exporting, setExporting] = useState<Set<string>>(() => new Set());
  const pendingLoad = useRef<AbortController | null>(null);
  const sortedTasks = useMemo(() => [...tasks].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)), [tasks]);

  const writes = useRef(new Map<string, Task>());
  // 删除前发出的列表或详情请求可能更晚返回，不让旧回执重新插入已删除的任务。
  const deleted = useRef(new Set<string>());
  function removeTask(id: string) {
    deleted.current.add(id);
    writes.current.delete(id);
    setTasks(current => current.filter(task => task.id !== id));
  }
  const load = useCallback(async (background = false) => {
    if (background && pendingLoad.current) return;
    writes.current.clear();
    pendingLoad.current?.abort();
    const controller = new AbortController();
    pendingLoad.current = controller;
    if (!background) setLoading(true);
    const { signal } = controller;
    // 首次打开先定位项目。刷新时并行读取，撤权后立即清空当前页，但保留本轮目录里其他可访问项目。
    let failure = '';
    let directoryProjects: Project[] = [];
    let rejected = false;
    function clearCurrentProject(message: string) {
      rejected = true;
      failure = message;
      setTasks([]);
      setProjects(directoryProjects.filter(item => item.id !== pageProjectId()));
    }
    function failed(cause: unknown) {
      const message = cause instanceof Error ? cause.message : '读取 Issue 失败。';
      if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) throw cause;
      failure ||= message;
    }
    async function readDirectory() {
      const directory = await api.listProjects(signal);
      if (signal.aborted) return;
      const { projects } = directory;
      directoryProjects = projects;
      const project = await resolveProject(directory, signal);
      if (signal.aborted) return;
      if (!project || rejected) {
        clearCurrentProject(rejected ? failure : '没有找到可访问的项目或 Issue。请切换到可用项目。');
        return;
      }
      bindPageProject(project);
      const url = new URL(location.href);
      if (!history.state?.linkedTask && (directory.multiple || projects.length > 1 || url.searchParams.has('project')) && url.searchParams.get('project') !== project.id) {
        url.searchParams.set('project', project.id);
        history.replaceState(history.state, '', url);
      }
      setProjects(projects);
      return project;
    }
    async function readTasks() {
      try {
        const items = await api.listTasks(signal);
        if (signal.aborted || rejected) return;
        if (items.some(task => task.projectId !== pageProjectId())) return clearCurrentProject('Issue 与当前项目不一致。');
        setTasks(mergeTasks(items.filter(task => !deleted.current.has(task.id)), [...writes.current.values()]));
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ApiError && error.status === 403) clearCurrentProject(error.message);
        else failed(error);
      }
    }
    try {
      if (pageProjectId()) await Promise.all([readDirectory().catch(failed), readTasks()]);
      else if (await readDirectory().catch(failed)) await readTasks();
      if (!signal.aborted) setError(failure);
    } catch (cause) {
      if (controller.signal.aborted) return;
      controller.abort();
      setProjects([]);
      setTasks([]);
      setError(cause instanceof Error ? cause.message : '读取 Issue 失败。');
    } finally {
      if (pendingLoad.current === controller) {
        writes.current.clear();
        pendingLoad.current = null;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void load();
    const refresh = () => void load(true);
    // 写权限不足不等于失去读取权限。重新查目录，确认撤权才卸载正文和编辑器。
    const checkAccess = () => void load();
    const restore = (event: PageTransitionEvent) => { if (event.persisted) location.reload(); };
    window.addEventListener('marchingon:check-project-access', checkAccess);
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', restore);
    return () => {
      window.removeEventListener('marchingon:check-project-access', checkAccess);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', restore);
      pendingLoad.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const upsert = useCallback((task: Task) => {
    if (task.projectId !== pageProjectId() || deleted.current.has(task.id)) return;
    if (pendingLoad.current && (writes.current.get(task.id)?.version ?? 0) <= task.version) writes.current.set(task.id, task);
    setTasks(current => mergeTasks(current, [task]));
  }, []);

  async function readLinkedTask(id: string) {
    try {
      const task = await api.getTask(id);
      if (deleted.current.has(id)) return null;
      upsert(task);
      return task;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '关联 Issue 暂时无法读取。');
      return null;
    }
  }

  async function inspect(task: Task) {
    if (inspecting.has(task.id)) return;
    setInspecting(current => new Set(current).add(task.id));
    setError('');
    try {
      const updated = await api.inspectTask(task.id, task.version);
      upsert(updated);
      setNotice(updated.inspection?.status === 'ok' ? '已记录实际代码状态。' : '检查暂不可用，原因已记录到 Issue。');
    } catch (cause) {
      setError(cause instanceof ApiError && cause.code === 'version_conflict'
        ? 'Issue 已被其他操作更新。请刷新 Issue 后重新检查，不会覆盖已有记录。'
        : cause instanceof Error ? cause.message : '检查失败，请重试。');
    } finally {
      setInspecting(current => { const next = new Set(current); next.delete(task.id); return next; });
    }
  }

  async function exportTask(task: Task) {
    if (exporting.has(task.id)) return;
    setExporting(current => new Set(current).add(task.id));
    try {
      await api.exportTask(task.id);
      setNotice('Issue 包已导出。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导出失败，请重试。');
    } finally {
      setExporting(current => { const next = new Set(current); next.delete(task.id); return next; });
    }
  }

  const project = projects.find(item => item.id === pageProjectId());
  return { tasks, sortedTasks, projects, project, loading, load, upsert, readLinkedTask, removeTask,
    error, setError, notice, setNotice, inspect, inspecting, exportTask, exporting };
}
