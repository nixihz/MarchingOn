import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Plus, RefreshCw, Search, X } from 'lucide-react';
import { roleNames, roles } from '../../contracts/project-access';
import { prefixError, slugError, teamCatalogSchema, teamCommandSchema, type Team, type TeamCatalog, type TeamCommand, type TeamGrant } from '../../contracts/teams';
import { ApiError, request } from '../api';
import { Field, useRead, useWrite, WriteStatus } from './reuse/shared';
import './team-manager.css';

export type { TeamCatalog } from '../../contracts/teams';

type ProjectRef = { id: string; name: string };
type TeamProject = Team['projects'][number];
type Props = {
  teamId?: string; projectId?: string; settingsOpen?: boolean; attachableProject?: ProjectRef;
  onChanged: (catalog: TeamCatalog) => void; onOpenProject: (id: string) => void;
};
type Editor =
  | { action: 'create' | 'createProject' | 'addMember' | 'settings' }
  | { action: 'removeMember'; member: Team['members'][number] }
  | { action: 'saveGroup'; group?: Team['groups'][number] }
  | { action: 'removeGroup'; group: Team['groups'][number] }
  | { action: 'grant'; project: TeamProject; kind: TeamGrant['kind']; target?: string }
  | { action: 'attachProject'; project: ProjectRef };

const labels = { settings: '工作区设置', create: '创建工作区', addMember: '添加成员', removeMember: '移除成员', saveGroup: '创建用户组',
  removeGroup: '删除用户组', grant: '项目授权', createProject: '创建项目', attachProject: '纳入当前项目' };
const tabs = ['成员管理', '用户组管理', '项目管理'] as const;
const display = (member: Team['members'][number]) => member.name === member.subject ? member.name : `${member.name}（${member.subject}）`;
const grantName = (team: Team, kind: TeamGrant['kind'], target: string) => {
  if (kind === 'group') return team.groups.find(g => g.id === target)?.name ?? target;
  const member = team.members.find(m => m.subject === target);
  return member ? display(member) : target;
};

export async function loadTeams(signal?: AbortSignal): Promise<TeamCatalog> {
  return teamCatalogSchema.parse(await request('/api/teams', { signal }));
}

function Grants({ team, project, edit }: { team: Team; project: TeamProject; edit: (editor: Editor) => void }) {
  return <div className="team-grants">
    <div className="team-line"><h2>项目授权 · {project.name}</h2>
      {project.owner && <div className="team-actions">
        <button className="button primary" onClick={() => edit({ action: 'grant', project, kind: 'member' })}>授权成员</button>
        <button className="button" disabled={!team.groups.length} onClick={() => edit({ action: 'grant', project, kind: 'group' })}>授权用户组</button>
      </div>}
    </div>
    {!project.owner ? <p>仅项目负责人可以查看和调整授权名单。</p> : <>
      <p>个人和用户组的权限在本项目内合并。{!team.groups.length && '如需按组授权，请先在工作区创建用户组。'}</p>
      <ul className="team-list">{project.grants.map(({ kind, target, role }) => {
        const name = grantName(team, kind, target);
        return <li key={`${kind}:${target}`}>
          <div><strong>{name}</strong><small>{kind === 'member' ? '成员' : '用户组'}</small></div>
          <span>{roleNames[role]}</span>
          <button className="text-button" aria-label={`调整授权：${name}`} onClick={() => edit({ action: 'grant', project, kind, target })}>调整授权</button>
        </li>;
      })}</ul>
    </>}
  </div>;
}

function GrantFields({ team, editor }: { team: Team; editor: Extract<Editor, { action: 'grant' }> }) {
  const { kind } = editor;
  const project = team.projects.find(item => item.id === editor.project.id);
  const [target, setTarget] = useState(editor.target ?? '');
  if (!project?.owner) return <p role="alert">无法继续管理该项目，请关闭并刷新工作区。</p>;
  const previous = project.grants.find(g => g.kind === kind && g.target === target);
  const isGroup = kind === 'group';
  const group = isGroup && team.groups.find(g => g.id === target);
  const label = isGroup ? '用户组' : '成员';
  const affected = group ? group.subjects : target && !isGroup ? [target] : [];
  const remaining = affected.map(subject => ({ subject, grants: project.grants.filter(grant => {
    if (grant.kind === kind && grant.target === target) return false;
    return grant.kind === 'member' ? grant.target === subject : team.groups.some(item => item.id === grant.target && item.subjects.includes(subject));
  }) }));
  return <>
    <Field label={label}><select required name="target" value={target} onChange={e => setTarget(e.target.value)}>
      <option value="">请选择{label}</option>
      {isGroup ? team.groups.map(g => <option key={g.id} value={g.id}>{g.name}</option>) :
        team.members.map(m => <option key={m.subject} value={m.subject}>{display(m)}</option>)}
    </select></Field>
    <Field label="项目角色"><select key={target} name="role" defaultValue={previous?.role ?? 'Viewer'}>
      {roles.map(role => <option key={role} value={role}>{roleNames[role]}</option>)}
      {previous && <option value="">移除授权</option>}
    </select></Field>
    <p>仅影响项目「{project.name}」。{group && `该组现有 ${group.subjects.length} 人，后续加入的成员也将获得相同权限。`}</p>
    {previous?.role === 'Owner' && <p>交接前，请确认其他负责人已经能登录并管理此项目。</p>}
    {previous && <details open={kind === 'member'}><summary>移除此授权后仍有效的来源</summary>
      {remaining.length ? <ul>{remaining.map(({ subject, grants }) => <li key={subject}>{grantName(team, 'member', subject)} · {grants.length
        ? grants.map(grant => `${grant.kind === 'member' ? '个人授权' : grantName(team, 'group', grant.target)}（${roleNames[grant.role]}）`).join('、')
        : '无其他项目授权'}</li>)}</ul> : <p>当前没有受影响成员。</p>}
      <p>本次操作不会修改平台准入或撤销个人 MCP Token。</p>
    </details>}
  </>;
}

function EditDialog({ team, editor, write, close, refresh, loading, error }: {
  team?: Team; editor: Editor; write: ReturnType<typeof useWrite>; close: () => void;
  refresh: () => void; loading: boolean; error: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [invalid, setInvalid] = useState('');
  const [slugInput, setSlugInput] = useState(team?.slug ?? '');
  const [prefixInput, setPrefixInput] = useState(team?.prefix ?? '');
  const [checked, setChecked] = useState(false);
  const slug = slugInput.trim().replace(/[A-Z]/g, c => c.toLowerCase());
  const prefix = prefixInput.trim().replace(/[a-z]/g, c => c.toUpperCase());
  const slugProblem = slugError(slug);
  const prefixProblem = prefixError(prefix);
  const [filter, setFilter] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const { action } = editor;
  const group = editor.action === 'saveGroup' ? editor.group : undefined;
  const currentGroup = group && team?.groups.find(g => g.id === group.id);
  const changed = currentGroup && (currentGroup.name !== group.name || currentGroup.subjects.join('\n') !== group.subjects.join('\n'));
  const title = group ? '编辑用户组' : labels[action];
  const submitText = action === 'settings' ? '保存设置' : action === 'grant' ? '确认授权' : action === 'attachProject' ? '确认纳入' : group ? '保存修改' : title;
  const destructive = action === 'removeMember' || action === 'removeGroup' || action === 'attachProject';
  const disabled = loading || write.busy || !!write.pending || !!error || (action !== 'create' && !team)
    || (editor.action === 'grant' && !team?.projects.find(p => p.id === editor.project.id)?.owner) || (!!group && !currentGroup);
  useEffect(() => {
    const element = dialog.current!;
    const trigger = document.activeElement;
    element.showModal();
    element.querySelector<HTMLElement>('input, select, .dialog-footer button')?.focus();
    return () => { element.close(); if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus(); };
  }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const form = new FormData(event.currentTarget);
    const name = String(form.get('name') ?? '').trim();
    const requestId = crypto.randomUUID();
    const base = { teamId: team?.id, version: team?.version, requestId };
    let input: unknown;
    switch (editor.action) {
      case 'settings': {
        setChecked(true);
        setSlugInput(slug);
        setPrefixInput(prefix);
        if (slugProblem || prefixProblem) {
          setSubmitted(false);
          event.currentTarget.querySelector<HTMLInputElement>(slugProblem ? '[name=slug]' : '[name=prefix]')?.focus();
          return;
        }
        input = { action, ...base, slug, prefix };
        break;
      }
      case 'create': input = { action, name, requestId }; break;
      case 'createProject': input = { action, ...base, name }; break;
      case 'attachProject': input = { action, ...base, projectId: editor.project.id }; break;
      case 'addMember': input = { action, ...base, name, subject: String(form.get('subject')).trim() }; break;
      case 'removeMember': input = { action, ...base, subject: editor.member.subject }; break;
      case 'saveGroup': input = { action, ...base, name, ...(group && { groupId: group.id }), subjects: form.getAll('subjects') }; break;
      case 'removeGroup': input = { action, ...base, groupId: editor.group.id }; break;
      case 'grant': input = { action, ...base, projectId: editor.project.id, kind: editor.kind, target: form.get('target'), role: form.get('role') || null }; break;
    }
    try {
      const command = teamCommandSchema.parse(input);
      setInvalid('');
      setSubmitted(true);
      void write.execute(title, command);
    } catch { setInvalid(action === 'settings' ? '无法读取工作区设置，请刷新后重试。' : '请检查名称、用户 ID 和所选成员，不能只填写空格。'); }
  }

  return createPortal(<dialog ref={dialog} className="task-dialog team-dialog" aria-labelledby="team-dialog-title"
    onCancel={e => { e.preventDefault(); if (!write.busy) close(); }}>
    <form onSubmit={submit}>
      <div className="dialog-header"><h2 id="team-dialog-title">{title}</h2>
        <button className="icon-button" type="button" aria-label="关闭" disabled={write.busy} onClick={close}><X size={18} /></button>
      </div>
      <div className="dialog-body">
        <fieldset disabled={disabled}>
          {team && action !== 'create' && <p>工作区：{team.name}</p>}
          {action === 'settings' && team && <>
            <Field label="路径标识" hint="自动转为小写，如 demo。可用英文字母、数字和连字符。">
              <input aria-label="路径标识" name="slug" required maxLength={40} value={slugInput} readOnly={!team.admin} autoCapitalize="none"
                onChange={e => { setSlugInput(e.target.value); setSubmitted(false); }} onBlur={() => setSlugInput(slug)}
                aria-invalid={checked && !!slugProblem} aria-describedby={checked && slugProblem ? 'slug-error' : undefined} />
            </Field>
            {checked && slugProblem && <p role="alert" id="slug-error">{slugProblem}</p>}
            <Field label="Issue 编号前缀" hint="自动转为大写，如 DEMO。最多 12 个英文字母或数字。">
              <input aria-label="Issue 编号前缀" name="prefix" required maxLength={12} value={prefixInput} readOnly={!team.admin}
                onChange={e => { setPrefixInput(e.target.value); setSubmitted(false); }} onBlur={() => setPrefixInput(prefix)}
                aria-invalid={checked && !!prefixProblem} aria-describedby={checked && prefixProblem ? 'prefix-error' : undefined} />
            </Field>
            {checked && prefixProblem && <p role="alert" id="prefix-error">{prefixProblem}</p>}
            {!slugProblem && !prefixProblem && <p>链接预览 <code style={{ overflowWrap: 'anywhere' }}>/{slug}/{prefix}-100</code>。修改后请重新分享链接。其他工作区可以使用释放的路径。</p>}
            {!team.admin && <p>仅工作区管理员可以修改设置。</p>}
          </>}
          {action === 'addMember' && <Field label="用户 ID" hint="请对方在「工作区管理」查看本人的用户 ID。"><input required name="subject" aria-label="用户 ID" maxLength={512} autoComplete="off" /></Field>}
          {(action === 'create' || action === 'createProject' || action === 'addMember' || action === 'saveGroup') &&
            <Field label={action === 'create' ? '工作区名称' : action === 'createProject' ? '项目名称' : action === 'addMember' ? '显示名称' : '用户组名称'}>
              <input name="name" required maxLength={100} defaultValue={group?.name} />
            </Field>}
          {action === 'create' && <p>你将成为工作区管理员。已有项目不会自动加入。</p>}
          {action === 'createProject' && <p>创建后仅你可以访问。其他成员需要单独授权或通过用户组获得权限。</p>}
          {action === 'addMember' && <p>加入工作区不会自动获得项目权限。</p>}
          {editor.action === 'removeMember' && <p>移除「{display(editor.member)}」后，此人将失去本工作区的全部组成员关系和项目权限。</p>}
          {editor.action === 'removeGroup' && <p>删除「{editor.group.name}」将撤销该组在本工作区所有项目的授权。组员仍是工作区成员。</p>}
          {editor.action === 'attachProject' && <p>确定将「{editor.project.name}」纳入「{team?.name}」？原访问范围将被替换，仅你保留项目负责人权限。其他人需要重新授权。</p>}
          {editor.action === 'grant' && team && <GrantFields team={team} editor={editor} />}
          {action === 'saveGroup' && team && <>
            <p>组成员 · 变更会影响该组在所有项目中的授权。</p>
            {group && !currentGroup && <p role="alert">该用户组已不存在。</p>}
            {changed && <label className="team-conflict" key={team.version}><input type="checkbox" required /> 组员或名称已变更。当前用户组：{currentGroup.name}，成员：{currentGroup.subjects.join('、') || '无'}。确认用本次编辑覆盖。</label>}
            <input type="search" aria-label="搜索组成员" placeholder="搜索姓名或用户 ID" value={filter} onChange={e => setFilter(e.target.value)} />
            <div className="team-options">{team.members.map(m => <label key={m.subject} hidden={!display(m).toLowerCase().includes(filter.trim().toLowerCase())}>
              <input type="checkbox" name="subjects" value={m.subject} defaultChecked={group?.subjects.includes(m.subject)} />{display(m)}
            </label>)}</div>
          </>}
        </fieldset>
        {invalid && <p role="alert">{invalid}</p>}
        {submitted && <WriteStatus write={write} />}
        {error && <p role="alert">{error}</p>}
        {((submitted && write.error) || error) && <button type="button" className="text-button" disabled={loading || write.busy} onClick={refresh}>刷新工作区</button>}
      </div>
      <div className="dialog-footer"><button type="button" className="button" disabled={write.busy} onClick={close}>{action === 'settings' && !team?.admin ? '关闭' : '取消'}</button>
        {(action !== 'settings' || team?.admin) && <button type="submit" className={`button ${destructive ? 'destructive' : 'primary'}`} disabled={disabled}>{write.busy ? '正在保存…' : submitText}</button>}
      </div>
    </form>
  </dialog>, document.body);
}

function Directory({ team, subject, edit, attachableProject, onOpenProject }: Pick<Props, 'attachableProject' | 'onOpenProject'> & {
  team: Team; subject: string; edit: (editor: Editor) => void;
}) {
  const [tab, setTab] = useState<typeof tabs[number]>('成员管理');
  const [search, setSearch] = useState('');
  const [projectId, setProjectId] = useState('');
  const members = team.members.filter(m => display(m).toLowerCase().includes(search.trim().toLowerCase()));
  const selected = team.projects.find(p => p.id === projectId);
  const names = new Map(team.members.map(m => [m.subject, m.name]));
  const memberships = new Map<string, string[]>();
  for (const group of team.groups) for (const id of group.subjects) {
    const list = memberships.get(id) ?? [];
    list.push(group.name);
    memberships.set(id, list);
  }
  return <>
    <nav className="team-tabs" aria-label="工作区管理栏目">{tabs.map(name => <button key={name} type="button" aria-pressed={tab === name}
      onClick={() => setTab(name)}>{name}</button>)}</nav>
    {tab === '成员管理' && <section>
      <div className="team-line">
        <label className="search-field"><Search size={17} aria-hidden="true" /><input type="search" aria-label="搜索成员" placeholder="搜索姓名或用户 ID" value={search} onChange={e => setSearch(e.target.value)} /></label>
        {team.admin && <button className="button primary" onClick={() => edit({ action: 'addMember' })}><Plus size={18} />添加成员</button>}
      </div>
      <p>共 {team.members.length} 名成员。工作区内的项目共用这份名单，项目权限分别授予。</p>
      <ul className="team-list">{members.map(member => <li key={member.subject}>
        <div><strong>{member.name}</strong>{member.subject === subject && '（我）'}<small>{member.subject}</small></div>
        <div>{memberships.get(member.subject)?.join('、') || '未分组'}</div>
        {team.admin && (member.subject === subject ? <span>管理员</span> :
          <button className="text-button danger" aria-label={`移除成员：${display(member)}`} onClick={() => edit({ action: 'removeMember', member })}>移除成员</button>)}
      </li>)}</ul>
      {!members.length && <p>没有匹配的成员。</p>}
    </section>}
    {tab === '用户组管理' && <section>
      <div className="team-line"><h2>用户组 · {team.groups.length}</h2>
        {team.admin && <button className="button primary" onClick={() => edit({ action: 'saveGroup' })}><Plus size={18} />创建用户组</button>}
      </div>
      <p>同一成员可以加入多个组。调整组员会影响所有已向该组授权的项目。</p>
      <ul className="team-list">{team.groups.map(group => <li key={group.id}>
        <div><strong>{group.name}</strong> · {group.subjects.length} 人<small>{group.subjects.map(id => names.get(id) ?? id).join('、') || '暂无组员'}</small></div>
        {team.admin && <span className="team-actions">
          <button className="text-button" aria-label={`编辑用户组：${group.name}`} onClick={() => edit({ action: 'saveGroup', group })}>编辑用户组</button>
          <button className="text-button danger" aria-label={`删除用户组：${group.name}`} onClick={() => edit({ action: 'removeGroup', group })}>删除</button>
        </span>}
      </li>)}</ul>
      {!team.groups.length && <p>还没有用户组。</p>}
    </section>}
    {tab === '项目管理' && <section>
      <div className="team-line"><h2>可访问的项目 · {team.projects.length}</h2>
        {team.admin && <div className="team-actions">
          {attachableProject && <button className="button" onClick={() => edit({ action: 'attachProject', project: attachableProject })}>纳入当前项目</button>}
          <button className="button primary" onClick={() => edit({ action: 'createProject' })}><Plus size={18} />创建项目</button>
        </div>}
      </div>
      {!team.projects.length && <p>你在此工作区还没有可访问的项目。</p>}
      {team.projects.map(project => <div className="team-project" key={project.id}>
        <div className="team-line"><strong>{project.name}</strong><span className="team-actions">
          <button className="text-button" aria-label={`打开项目：${project.name}`} onClick={() => onOpenProject(project.id)}>打开项目</button>
          {project.owner && <button className="button" aria-label={`管理授权：${project.name}`} aria-expanded={project === selected}
            onClick={() => setProjectId(project === selected ? '' : project.id)}>{project === selected ? '收起授权' : '管理授权'}</button>}
        </span></div>
        {project === selected && <Grants team={team} project={project} edit={edit} />}
      </div>)}
    </section>}
  </>;
}

function TeamView({ teamId, projectId, settingsOpen, onChanged, onOpenProject, attachableProject, catalog }: Props & { catalog: TeamCatalog }) {
  const [selectedId, setSelectedId] = useState(teamId ?? catalog.teams[0]?.id);
  const [editor, setEditor] = useState<Editor | undefined>(settingsOpen && teamId ? { action: 'settings' } : undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const team = projectId ? catalog.teams.find(t => t.projects.some(p => p.id === projectId)) :
    selectedId ? catalog.teams.find(t => t.id === selectedId) : catalog.teams[0];
  const project = team?.projects.find(p => p.id === projectId);
  const write = useWrite(`team-management:${catalog.subject}`, async (_, input) => {
    let command: TeamCommand;
    try { command = teamCommandSchema.parse(input); }
    catch { throw new ApiError(400, 'INVALID_INPUT', '请求格式已变化，请重新核对。'); }
    const result = teamCatalogSchema.parse(await request('/api/teams', { method: 'POST', body: JSON.stringify(command) }));
    if (result.subject !== catalog.subject) throw new Error('登录身份已变更。');
    if (command.action === 'create') {
      const created = result.teams.find(t => t.admin && t.name === command.name && !catalog.teams.some(old => old.id === t.id));
      if (created) setSelectedId(created.id);
    }
    setEditor(undefined);
    setError('');
    onChanged(result);
  });
  async function refresh() {
    setLoading(true);
    try {
      const result = await loadTeams();
      if (result.subject !== catalog.subject) throw new Error('登录身份已变更，请重新打开页面。');
      setError('');
      onChanged(result);
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法读取工作区，请重试。'); }
    finally { setLoading(false); }
  }
  const refreshButton = <button type="button" className="button" disabled={write.busy || loading} onClick={refresh}><RefreshCw size={16} />{loading ? '正在刷新…' : '刷新工作区'}</button>;
  const status = <>
    {error && <p role="alert"><AlertCircle size={18} />{error}</p>}
    {!editor && <WriteStatus write={write} />}
  </>;
  const dialog = editor && <EditDialog team={team} editor={editor} write={write} close={() => setEditor(undefined)} refresh={refresh} loading={loading} error={error} />;
  const locked = loading || write.busy || !!write.pending || !!error;
  if (projectId) return <section className="team-manager">
    <div className="team-line"><p>工作区：{team?.name ?? '不可用'}</p>{refreshButton}</div>
    {status}
    {team && project ? <fieldset disabled={locked}><Grants team={team} project={project} edit={setEditor} /></fieldset> : <p>该项目不在你可访问的工作区中。</p>}
    {dialog}
  </section>;
  return <>
    <div className="team-line"><h1>工作区管理</h1>{refreshButton}</div>
    <p>我的用户 ID：<code>{catalog.subject}</code></p>
    {status}
    <fieldset disabled={locked}>
      <div className="team-line team-selector">
        {catalog.teams.length > 0 ? <label>工作区<select value={team?.id ?? ''} onChange={e => setSelectedId(e.target.value)}>
          {!team && <option value="" disabled>请选择工作区</option>}
          {catalog.teams.map(t => <option key={t.id} value={t.id}>{t.name}{catalog.teams.some(other => other.name === t.name && other.id !== t.id) && ` · ${t.id.slice(0, 8)}`}</option>)}
        </select></label> : <p>你还没有加入工作区。创建工作区后，可统一管理成员和用户组。</p>}
        {team && <button className="button" onClick={() => setEditor({ action: 'settings' })}>工作区设置</button>}
        <button className={team ? 'button' : 'button primary'} onClick={() => setEditor({ action: 'create' })}><Plus size={18} />创建工作区</button>
      </div>
      {team && <Directory key={team.id} team={team} subject={catalog.subject} edit={setEditor} attachableProject={attachableProject} onOpenProject={onOpenProject} />}
    </fieldset>
    {dialog}
  </>;
}

export default function TeamManager(props: Props) {
  const { data, setData, error, reload } = useRead(loadTeams);
  const view = data ? <TeamView key={`${props.teamId}:${props.projectId}:${props.settingsOpen}`} {...props} catalog={data} onChanged={catalog => {
    setData(catalog);
    props.onChanged(catalog);
  }} /> : error ? <p role="alert">{error} <button className="text-button" onClick={reload}>重新读取</button></p> : <p role="status">正在读取工作区…</p>;
  return props.projectId ? view : <main className="team-page"><div className="team-manager">{view}</div></main>;
}
