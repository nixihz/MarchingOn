import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Check, ChevronsUpDown, Folder, Plus, X } from 'lucide-react';
import type { ProjectImport } from '../../contracts/project-imports.ts';
import { api, ApiError } from '../api';
import type { Project } from '../types';
import { Field, WriteStatus, useRead, useWrite } from './reuse/shared';
import './project-switcher.css';

interface SwitchProps {
  project?: Project;
  projects: Project[];
  onCreate: () => void;
  onSettings: () => void;
  onWorkspace: (id: string) => void;
  onSwitch: (id: string) => void;
}

export function ProjectSwitcher({ project, projects, onCreate, onSwitch, onSettings, onWorkspace }: SwitchProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const label = project?.name ?? '选择项目';
  const teams = new Map<string, Project>();
  for (const item of projects) if (!teams.has(item.teamId ?? '')) teams.set(item.teamId ?? '', item);
  const choices = project ? projects.filter(item => item.teamId === project.teamId) : projects;
  function close() {
    menu.current?.hidePopover();
    trigger.current?.focus();
  }
  return <>
    <button ref={trigger} type="button" className="project-name" popoverTarget={id} aria-haspopup="dialog"
      aria-label={`切换项目：${label}`} title={label} disabled={!projects.length}>
      <Folder size={19} aria-hidden="true" /><span>{project?.teamName && <small>{project.teamName}</small>}{label}</span><ChevronsUpDown size={16} aria-hidden="true" />
    </button>
    <div id={id} ref={menu} className="project-picker" role="dialog" aria-label="切换项目" popover="auto"
      onToggle={event => {
        if (event.newState === 'open') (event.currentTarget.querySelector<HTMLButtonElement>('[aria-current]') ?? event.currentTarget.querySelector('button'))?.focus();
      }} onKeyDown={event => {
        if (event.target instanceof HTMLSelectElement) return;
        const buttons = [...event.currentTarget.querySelectorAll('button')];
        const current = buttons.findIndex(button => button === document.activeElement);
        const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
        if (!step && event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        buttons[step ? (current + step + buttons.length) % buttons.length : event.key === 'Home' ? 0 : buttons.length - 1]?.focus();
      }}>
      {(teams.size > 1 || project?.teamId) && <label className="workspace-choice">切换工作区
        <select value={project ? project.teamId ?? '' : 'unselected'} onChange={event => {
          const next = teams.get(event.target.value);
          if (next) { close(); onWorkspace(next.id); }
        }}>
          {!project && <option value="unselected" disabled>选择工作区</option>}
          {[...teams].map(([id, item]) => <option key={id} value={id}>{item.teamName ?? '未加入工作区的项目'}
            {id && [...teams.values()].some(other => other.teamId !== id && other.teamName === item.teamName) && ' · ' + id.slice(0, 8)}</option>)}
        </select>
      </label>}
      {project?.teamId && <button type="button" onClick={() => { close(); onSettings(); }}>工作区设置</button>}
      <p>切换项目</p>
      <div className="project-choices">{choices.map(item => <button type="button" key={item.id}
        aria-current={item.id === project?.id || undefined} onClick={() => {
          close();
          if (item.id !== project?.id) onSwitch(item.id);
        }}><span>{!project && item.teamName && <small>{item.teamName}</small>}{item.name}</span>{item.id === project?.id && <Check size={18} aria-hidden="true" />}</button>)}</div>
      {project?.canCreateProject && <button type="button" onClick={() => { close(); onCreate(); }}>
        <Plus size={18} aria-hidden="true" />创建项目
      </button>}
    </div>
  </>;
}

export function ProjectDialog({ project, projects, snapshot, onClose, onSaved, canLeave }: {
  project: Project; projects: Project[]; snapshot?: ProjectImport;
  onClose: () => void; onSaved: (id: string, destination: 'tasks' | 'projects') => void; canLeave: () => boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const owners = project.access?.memberships.filter(group => group.role === 'Owner') ?? [];
  const targets = projects.filter(item => item.managed && item.canCreateProject && item.id !== project.id);
  const write = useWrite(`workspace:${project.id}:${snapshot?.id ?? 'create'}`, async (_, input) => {
    const id = await api.saveProject(input);
    onSaved(id, input.targetProjectId ? 'projects' : 'tasks');
  });
  // 回执待核对时，表单和重放操作必须指向同一个项目和资料版本。
  const saved = write.pending?.input;
  const [name, setName] = useState(typeof saved?.name === 'string' ? saved.name : snapshot?.name ?? '');
  const [owner, setOwner] = useState(typeof saved?.ownerGroupId === 'string' ? saved.ownerGroupId : owners.length === 1 ? owners[0].groupId : '');
  const [targetId, setTargetId] = useState(typeof saved?.targetProjectId === 'string' ? saved.targetProjectId : '');
  const [importId, setImportId] = useState(typeof saved?.importId === 'string' ? saved.importId : snapshot?.id ?? '');
  const imports = useRead(useCallback(async (signal: AbortSignal) => {
    if (snapshot) return [snapshot];
    try { return (await api.listProjectImports(signal)).filter(item => item.canDisable && !item.disabledAt); }
    catch (error) {
      if (error instanceof ApiError && error.code === 'route_not_found') return [];
      throw error;
    }
  }, [snapshot]));
  const selected = imports.data?.find(item => item.id === importId);
  const locked = write.busy || Boolean(write.pending);
  const canSubmit = !locked && (!importId || selected) && (targetId
    ? targets.some(item => item.id === targetId) && selected
    : name.trim() && (!project.access || owners.some(group => group.groupId === owner)));

  useEffect(() => {
    const element = dialog.current!;
    const previous = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>('input, select')?.focus();
    return () => {
      element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit || !canLeave()) return;
    void write.execute(targetId ? '关联项目资料' : '创建项目', {
      requestId: crypto.randomUUID(),
      ...(targetId ? { targetProjectId: targetId } : { name: name.trim(), ...(project.access ? { ownerGroupId: owner } : {}) }),
      ...(selected ? { importId: selected.id, importDigest: selected.digest } : {}),
    });
  }

  return <dialog ref={dialog} className="task-dialog project-dialog" aria-labelledby="project-dialog-title"
    onCancel={event => { event.preventDefault(); if (!write.busy) onClose(); }}>
    <form onSubmit={submit}>
      <div className="dialog-header"><h2 id="project-dialog-title">{snapshot ? '关联到项目' : '创建项目'}</h2>
        <button type="button" className="icon-button" disabled={write.busy} aria-label="关闭" onClick={onClose}><X size={18} /></button></div>
      <div className="dialog-body">
        {snapshot && (targets.length > 0 || targetId) && <Field label="目标项目"><select value={targetId} disabled={locked} onChange={event => setTargetId(event.target.value)}>
          <option value="">创建新项目</option>
          {targetId && !targets.some(item => item.id === targetId) && <option value={targetId} disabled>原目标暂不可用</option>}
          {targets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></Field>}
        {!targetId && <>
          <Field label="项目名称"><input required maxLength={100} value={name} disabled={locked} onChange={event => setName(event.target.value)} /></Field>
          {project.access ? <Field label="负责人组"><select required value={owner} disabled={locked} onChange={event => setOwner(event.target.value)}>
            <option value="">选择你负责的用户组</option>
            {owners.map(group => <option key={group.groupId} value={group.groupId}>{group.name} · {group.groupId}</option>)}
          </select></Field> : null}
          <p className="form-hint">{project.access ? '所选组将成为新项目的负责人组。' : '未启用用户组授权，新项目仅创建者可访问。'}新项目有独立的 Issue、手册和流程。</p>
        </>}
        {!snapshot && <Field label="关联已有资料"><select value={importId} disabled={locked || imports.loading || !imports.data?.length}
          onChange={event => {
            const id = event.target.value;
            setImportId(id);
            if (!name || name === selected?.name) setName(imports.data?.find(item => item.id === id)?.name ?? '');
          }}>
          <option value="">{imports.loading ? '正在读取资料…' : imports.data?.length ? '暂不关联' : '暂无可关联的资料'}</option>
          {importId && !selected && !imports.loading && <option value={importId} disabled>原资料暂不可用</option>}
          {imports.data?.map(item => <option value={item.id} key={item.id}>{item.name} · {item.source} · {item.digest.slice(0, 8)}</option>)}
        </select></Field>}
        {imports.error && <p className="form-error" role="alert">{imports.error} <button type="button" className="text-button" onClick={imports.reload}>重新读取资料</button></p>}
        {selected ? <div className="project-link-preview">
          <strong>{selected.name} · {selected.paths.length} 份只读资料</strong>
          <p>{selected.source} · 来源项目：{project.name}</p>
          <details><summary>核对文件与指纹</summary><code>{selected.digest}</code>{selected.paths.map(path => <p key={path}>{path}</p>)}</details>
          <p>沿用原资料版本，读取仍需来源项目权限。不会复制 Issue、运行配置或授予执行权限。</p>
        </div> : !snapshot && <p className="form-hint">仅列出你在「{project.name}」上传且未停用的只读资料。也可稍后从「项目接入」关联。</p>}
        <WriteStatus write={write} />
      </div>
      <div className="dialog-footer">
        <button className="button" type="button" disabled={write.busy} onClick={onClose}>取消</button>
        <button className="button primary" type="submit" disabled={!canSubmit}>{write.busy ? '保存中…' : targetId ? '关联并进入' : '创建并进入'}</button>
      </div>
    </form>
  </dialog>;
}
