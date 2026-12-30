import { useEffect, useState } from 'react';
import { AlertCircle, Check, History, RefreshCw, Users } from 'lucide-react';
import { operations, permissionNames, roleNames, rolePermissions, roles, type AccessChange, type AccessView, type Role } from '../../contracts/project-access';
import { api, ApiError } from '../api';
import type { Project } from '../types';
import TeamManager from './TeamManager';
import './project-access.css';

function Matrix() {
  return <section>
    <h2>角色与操作</h2>
    <div className="access-table" role="region" aria-label="项目权限矩阵" tabIndex={0}>
      <table><thead><tr><th scope="col">项目操作</th>{roles.map(role => <th key={role} scope="col">{roleNames[role]}</th>)}</tr></thead>
        <tbody>{operations.map(operation => <tr key={operation}><th scope="row">{permissionNames[operation]}</th>
          {roles.map(role => <td key={role}>{rolePermissions[role].includes(operation)
            ? <><Check size={18} aria-hidden="true" /><span className="sr-only">允许</span></>
            : <span aria-label="不授予">—</span>}</td>)}</tr>)}</tbody>
      </table>
    </div>
    <p>仅对当前项目生效。项目负责人不能因此查看他人的个人任务、代为验收或批准发布。</p>
  </section>;
}

const describe = (role: Role | null) => role ? roleNames[role] : '未关联';
const message = (e: unknown) => e instanceof Error ? e.message : '暂时无法读取，请刷新。';

function Members({ project, onRefresh }: { project: Project; onRefresh: () => void }) {
  const [data, setData] = useState<AccessView>();
  const [groupId, setGroupId] = useState('');
  const [role, setRole] = useState<Role | null>('Viewer');
  const [pending, setPending] = useState<AccessChange>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);
  const projectId = project.id;
  const admin = project.access?.permissions.includes('member.manage');
  const membership = JSON.stringify(project.access?.memberships);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    api.projectAccess(projectId, undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(e => {
      if (!controller.signal.aborted) { setError(message(e)); setData(undefined); }
    });
    return () => controller.abort();
  }, [projectId, membership, reload]);

  const selected = data?.groups.find(group => group.groupId === groupId);
  const owners = data?.groups.filter(group => group.role === 'Owner').length;
  const last = selected?.role === 'Owner' && owners === 1;
  const refresh = () => {
    setPending(undefined);
    setReload(n => n + 1);
    onRefresh();
  };

  async function submit(input: AccessChange) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const saved = await api.changeProjectAccess(input);
      setNotice('变更已记录 · 版本 ' + saved.version);
      setGroupId('');
      setRole('Viewer');
      setData(undefined);
      refresh();
    } catch (e) {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
        setError(e.message);
        setPending(undefined);
        if (e.status === 403) { setData(undefined); onRefresh(); }
      } else {
        setError('未收到确认，请刷新核对变更记录。原请求：' + input.requestId);
      }
    } finally { setBusy(false); }
  }

  async function more() {
    if (!data || busy) return;
    setBusy(true);
    setError('');
    try {
      const page = await api.projectAccess(projectId, data.events.at(-1)?.version);
      if (page.summary.version !== data.summary.version) throw new Error('有新变更，请刷新后查看。');
      setData({ ...page, events: [...data.events, ...page.events] });
    } catch (e) { setError(message(e)); }
    finally { setBusy(false); }
  }

  return <>
    <header><h1>成员与权限</h1><button type="button" className="button" disabled={busy} onClick={refresh}><RefreshCw size={16} />刷新</button></header>
    {error && <p role="alert"><AlertCircle size={17} />{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {!data && !error && <p role="status">正在读取成员…</p>}
    {data && <section>
      <h2>我的项目权限</h2>
      <p>{data.summary.memberships.map(item => item.name + ' · ' + roleNames[item.role]).join('，')}</p>
      <p>{data.summary.permissions.map(op => permissionNames[op]).join('、')}</p>
    </section>}
    {admin && data && data.summary.permissions.includes('role.manage') && <>
      <section><h2><Users size={19} />参与项目的用户组</h2>
        <p>同一用户在本项目内合并各组的权限。移除关联不会修改平台上的组成员。</p>
        <ul>{data.groups.filter(g => g.role).map(g => <li key={g.groupId}>
          <div><strong>{g.name}</strong><small>{g.groupId}</small></div>
          <span>{describe(g.role)}</span>
          <button type="button" className="text-button" disabled={busy} aria-label={'调整' + g.name} onClick={() => {
            setGroupId(g.groupId); setRole(g.role); setPending(undefined); setNotice(''); setError('');
          }}>调整</button>
        </li>)}</ul>
        <form onSubmit={e => {
          e.preventDefault();
          if (!selected || busy || last || role === selected.role) return;
          if (pending) { void submit(pending); return; }
          setNotice('');
          setError('');
          setPending({ projectId, groupId, role, version: data.summary.version, requestId: crypto.randomUUID() });
        }}>
          <label>用户组<select required disabled={busy} value={groupId} onChange={e => {
            const next = e.target.value;
            setGroupId(next); setRole(data.groups.find(g => g.groupId === next)?.role ?? 'Viewer'); setPending(undefined);
          }}>
            <option value="">选择要关联或调整的组</option>
            {data.groups.map(g => <option key={g.groupId} value={g.groupId}>{g.name} · {g.groupId}（{describe(g.role)}）</option>)}
          </select></label>
          <label>项目角色<select disabled={busy || !selected || last} value={role ?? ''} onChange={e => {
            setRole(roles.find(r => r === e.target.value) ?? null); setPending(undefined);
          }}>
            {roles.map(r => <option key={r} value={r}>{roleNames[r]}</option>)}
            {selected?.role && <option value="">移除关联</option>}
          </select></label>
          <button type="submit" className={'button ' + (pending && !role ? 'destructive' : 'primary')}
            disabled={busy || !selected || last || selected.role === role}>
            {busy ? '处理中…' : pending ? '确认变更' : '核对变更'}
          </button>
          {last && <p>这是最后一个负责人组。请先将另一个组设为负责人。</p>}
          {pending && selected && <p role="status">{selected.name}：{describe(selected.role)} → {describe(role)}。变更会影响该组所有成员。{' '}
            <button type="button" className="text-button" disabled={busy} onClick={() => setPending(undefined)}>取消</button></p>}
        </form>
      </section>
      <section><h2><History size={19} />权限变更记录</h2>
        <ul>{data.events.map(event => <li key={event.version}>
          <div><strong>{data.groups.find(g => g.groupId === event.groupId)?.name ?? event.groupId}</strong>　{describe(event.previousRole)} → {describe(event.role)}
            <small>v{event.version} · {new Date(event.at).toLocaleString('zh-CN')} · {event.actor === 'system' ? '系统初始化' : '操作者 ' + event.actor.slice(0, 12)}</small>
            <details><summary>核对标识</summary>组：{event.groupId}<br />请求：{event.requestId}<br />操作者：{event.actor}</details>
          </div>
        </li>)}</ul>
        {data.hasMore && <button className="text-button" type="button" disabled={busy} onClick={() => void more()}>更早的变更</button>}
      </section>
    </>}
  </>;
}

export default function ProjectAccess(props: { project: Project; onRefresh: () => void; onTeams: () => void }) {
  const { project, onTeams, onRefresh } = props;
  return <main className="project-access"><div>
    {project.teamId && project.access ? <>
      <header><h1>成员与权限</h1><button type="button" className="button" onClick={onTeams}>管理工作区成员</button></header>
      <p>{project.teamName} / {project.name} · 成员和用户组由工作区统一维护，角色仅对本项目生效。</p>
      <section><h2>我的项目权限</h2>
        <ul aria-label="我的授权来源">{project.access.memberships.map(item => <li key={item.groupId}>
          {item.kind === 'member' ? '个人授权' : '用户组授权'} · {item.name} · {roleNames[item.role]}
        </li>)}</ul>
        <p>权限来自仍有效的授权。移除一项后，可刷新核对剩余来源。项目授权、平台准入和个人 MCP Token 分开管理。</p>
        <button type="button" className="button" onClick={onRefresh}>重新核对我的权限</button>
        <p>{project.access.permissions.map(op => permissionNames[op]).join('、')}</p>
      </section>
      <TeamManager teamId={project.teamId} projectId={project.id} onChanged={onRefresh} onOpenProject={onTeams} />
    </> : project.access ? <Members {...props} /> : <>
      <header><h1>成员与权限</h1><button className="button" type="button" onClick={onTeams}>前往工作区管理</button></header>
      <p>尚未启用用户组授权。{project.managed ? '此项目仅创建者可访问。' : '此项目仍沿用原有访问范围。'}</p>
      <p>{project.canAttach ? '可在工作区管理的「项目管理」中纳入当前项目，再为成员和用户组分配角色。' : '请联系部署管理员确认由谁将此项目纳入工作区。'}</p>
    </>}
    <Matrix />
  </div></main>;
}
