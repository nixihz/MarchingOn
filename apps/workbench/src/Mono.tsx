import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, BookOpen, BookOpenText, Bot, Check, ChevronLeft,
  ChevronRight, CodeXml, Copy, FileText, FolderTree, GitBranch, Layers, Palette, Plug, Target,
  History, Network, Pencil, Plus, Search, X } from 'lucide-react';
import { request } from './api';
import type { LibraryView } from './workspace-navigation';
import { McpAccessDialog } from './components/McpAccessDialog';
import { parseTaskMarkdown, TaskMarkdown } from './components/TaskMarkdown';
import { MonoEditor } from './MonoEditor';
import { WorkflowGraph } from './WorkflowGraph';
import { BranchPanel, BranchPicker } from './KnowledgeBranches';
import { branchPath, changeBranch, type BranchDetail, errorMessage, getDocument, getLibrary, messages, query, type DocumentResult, type Entry,
  type Flow, type Project, type Publication, type Selection } from './mono-model';
import './components/task-brief.css';
import './mono.css';

const hosted = import.meta.env.MODE === 'hosted';
const sections = {
  mono: { id: 'entry', title: '项目手册', Icon: BookOpen },
  workflows: { id: 'workflow', title: '工作流程', Icon: Network },
  agents: { id: 'agent', title: 'Agent 接入', Icon: Bot },
} as const;

const documentIcons = new Map([
  ['product', Target], ['glossary', BookOpenText], ['architecture', Layers],
  ['repository', FolderTree], ['rules', CodeXml], ['decisions', GitBranch],
  ['design', Palette], ['protocol', Plug],
]);

function Document({ project, entry, version, branch }: { project: Project; entry: Entry; version: number; branch?: string }) {
  const [result, setResult] = useState<DocumentResult>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    getDocument(project, entry.id, version, branch).then(data => {
      if (active) setResult(data);
    }).catch(reason => { if (active) setError(errorMessage(reason)); });
    return () => { active = false; };
  }, [entry.id, version, project, branch]);
  if (error) return <p role="alert">{error}</p>;
  if (!result) return <p role="status">读取中…</p>;
  if (result.status !== 'available') return <p role="alert">{messages[result.status]}</p>;
  const heading = result.content.match(/^# +(.+)\r?\n/);
  return <>
    <h1>{heading?.[1] ?? entry.summary}</h1>
    <div className="mo-meta"><span>{branch ? '分支' : '已发布'}</span>v{version}<i /><code><FileText />{entry.path}</code></div>
    <TaskMarkdown tokens={parseTaskMarkdown(result.content.slice(heading?.[0].length ?? 0))} />
    <details className="mo-foot"><summary>版本依据</summary>{entry.scope}<br />{entry.id} · SHA-256 {entry.sha256}</details>
  </>;
}

function Workflow({ flow, library, open }: { flow: Flow; library: Publication; open: (id: string) => void }) {
  const [selected, select] = useState<string>();
  return <>
    <h1>{flow.title}</h1>
    <div className="mo-meta"><span>{library.history.length ? '已发布' : '分支'}</span>v{flow.version}<i />{flow.id}</div>
    <p>{flow.appliesTo}</p>
    <p>匹配关键词　{flow.keywords.join('、')}</p>
    {flow.inputs.length > 0 && <p>输入　{flow.inputs.join('、')}</p>}
    {flow.instructions && <><h2>工作指令</h2><p>{flow.instructions}</p></>}
    {flow.steps.length > 1 && <WorkflowGraph steps={flow.steps} selected={selected} select={select} />}
    <ol className="mo-steps" aria-live="polite">{flow.steps.map((step, i) => selected && selected !== step.id ? null : <li key={step.id} value={i + 1}>
      <strong>{step.instruction}</strong>
      <small>{step.id}{step.dependsOn.length > 0 && '　依赖 ' + step.dependsOn.join('、')}</small>
      {step.entries.map(id => <button className="mo-ref" key={id} onClick={() => open(id)}>
        <BookOpen />{library.entries.find(item => item.id === id)?.summary}</button>)}
      {step.capabilities.length > 0 && <p>所需能力　{step.capabilities.join('、')}</p>}
      {step.decisions.map((text, i) => <p key={i}>人工决定　{text}</p>)}
      {step.branches.map((branch, i) => <p key={i}>{branch.when} → {branch.next}</p>)}
      <p>产出　{step.outputs.join('、')}</p>
    </li>)}</ol>
    {!selected && <>
      {flow.outputFormat && <><h2>产出格式</h2><p>{flow.outputFormat}</p></>}
      {flow.notes && <><h2>经验与注意事项</h2><p>{flow.notes}</p></>}
      <h2>完成条件</h2><p>{flow.completion}</p>
    </>}
  </>;
}

function Agent({ project }: { project: Project }) {
  const [access, setAccess] = useState(false);
  const [goal, setGoal] = useState(`为 ${project.name} 开发新功能`);
  const [report, setReport] = useState('');
  const [busy, setBusy] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [copy, setCopy] = useState('复制');
  const root = project.rootPath ? project.rootPath.replace(/["`$\\]/g, '\\$&') : '$PWD';
  const endpoint = hosted ? location.origin + '/api/mcp' :
    'codex mcp add marchingon-local -- node "' + root + '/apps/workbench/scripts/harness-mcp.mjs"' +
      (readOnly ? ' --mono' : '') + ' --port ' + (location.port || '4140');
  async function verify() {
    setBusy(true);
    setReport('');
    try {
      const found = await query<{ manualVersion: number; candidates: Flow[] }>(project, 'discover', { goal });
      if (!found.candidates.length) throw new Error('未匹配流程，请核对目标或补充流程关键词。');
      if (found.candidates.length > 1) throw new Error('请明确目标，可选流程有' + found.candidates.map(c => c.title).join('、'));
      const candidate = found.candidates[0];
      const flow = await query<Flow>(project, 'workflow', { id: candidate.id, version: String(candidate.version) });
      const ids = [...new Set(flow.steps.flatMap(step => step.entries))];
      const documents = await Promise.all(ids.map(id => getDocument(project, id, found.manualVersion)));
      const results = documents.map((doc, index) => ids[index] + ' · ' + (doc.status === 'available' ? '可读' : messages[doc.status]));
      setReport([flow.title + ' v' + flow.version + ' · 手册 v' + found.manualVersion, ...results, flow.completion].join('\n'));
    } catch (reason) { setReport(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  return <article className="mo-agent">
    <h1>Agent 接入</h1>
    <h2>{hosted ? '托管 MCP 地址' : '本地 MCP'}</h2>
    <p>{hosted ? '使用个人令牌连接此工作台。' : '安装 Node.js 24 后，在 MarchingOn 仓库根目录运行下列命令，随后新开会话。使用时保持工作台服务运行。'}</p>
    {!hosted && <label>接入模式<select value={readOnly ? 'mono' : 'full'} onChange={event => {
      setReadOnly(event.target.value === 'mono');
      setCopy('复制');
    }}>
      <option value="full">完整接入 · 读写任务与查询手册</option>
      <option value="mono">只读接入 · 查询手册与流程</option>
    </select></label>}
    <div className="mo-command"><code>{endpoint}</code><button className="button" onClick={async () => {
      try { await navigator.clipboard.writeText(endpoint); setCopy('已复制'); }
      catch { setCopy('请手动复制'); }
    }}><Copy />{copy}</button></div>
    {hosted && <button className="button" onClick={() => setAccess(true)}>管理个人令牌</button>}
    {access && <McpAccessDialog onClose={() => setAccess(false)} />}
    <h2>仓库项目声明</h2>
    <p>多个项目共用同一个 MCP 连接。将下面的声明写入「{project.name}」对应仓库的 <code>AGENTS.md</code>。每次调用工具都传入声明中的项目 ID 作为 <code>project</code>，无需切换连接。</p>
    <pre tabIndex={0} aria-label="项目声明">MarchingOn 项目：{project.id}</pre>
    <h2>验证工作台读取</h2>
    <p>按目标匹配流程，检查每个步骤引用的原文。实际 Agent 连接请在新会话中核对。</p>
    <label>工作目标<textarea value={goal} onChange={e => { setGoal(e.target.value); setReport(''); }} disabled={busy} /></label>
    <button className="button primary" disabled={busy || !goal.trim()} onClick={verify}>{busy ? '检查中…' : '验证读取'}</button>
    {report && <pre role="status">{report}</pre>}
    <h2>在 Agent 中试用</h2>
    <p>请用 MarchingOn 查阅「{project.name}」的项目资料和适用流程，回答「{goal}」。请列出依据和待确认项。</p>
  </article>;
}

function blank(kind: 'entry' | 'workflow'): Selection {
  if (kind === 'entry') return { kind, value: { id: '', summary: '', scope: '', content: '', path: '', sha256: '' } };
  return { kind, value: { id: '', title: '', appliesTo: '', keywords: [], inputs: [], version: 0, completion: '',
    steps: [{ id: 'step-1', entries: [], dependsOn: [], capabilities: [], decisions: [], branches: [], outputs: [], instruction: '' }] } };
}

type Reference = { id: string; revision: number };

export default function Mono({ project, view, reference, onReference, dirty, branchId, switchBranch }: {
  branchId?: string;
  switchBranch: (id: string) => void;
  project: Project;
  view: LibraryView;
  reference?: Reference;
  onReference: (item: Reference) => void;
  dirty: React.RefObject<boolean>;
}) {
  const section = sections[view];
  const [branchDetail, setBranchDetail] = useState<BranchDetail>();
  const branch = branchDetail?.branch;
  const canEdit = (!branchId || branch?.status === 'open') && (!project.access || project.access.permissions.includes(view === 'workflows' ? 'workflow.manage' : 'mono.edit'));
  const [library, setLibrary] = useState<Publication>();
  const [selected, setSelected] = useState(reference?.id ?? '');
  const [filter, setFilter] = useState('');
  const [editor, setEditor] = useState<'add' | 'edit' | 'branch'>();
  const [history, setHistory] = useState(false);
  const [detail, setDetail] = useState(!!reference);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pane = useRef<HTMLDivElement>(null);
  const catalog = useRef<HTMLElement>(null);
  const sequence = useRef(0);

  async function load(revision?: number, review = false) {
    const ticket = ++sequence.current;
    setError('');
    try {
      const snapshot = branchId ? await request<BranchDetail>(branchPath(project.id) + '?id=' + encodeURIComponent(branchId)) : undefined;
      const result = snapshot?.view ?? await getLibrary(project, revision);
      if (ticket !== sequence.current) return;
      setBranchDetail(snapshot);
      setLibrary(result);
      setHistory(false);
      setFilter('');
      setEditor(review ? 'branch' : undefined);
      if (review) setDetail(true);
      setNotice('');
    } catch (reason) { if (ticket === sequence.current) setError(errorMessage(reason)); }
  }
  useEffect(() => { void load(reference?.revision); }, []);
  useEffect(() => {
    pane.current?.scrollTo(0, 0);
  }, [selected, editor, section, library, history]);
  useEffect(() => {
    if (!editor) return;
    function warn(event: BeforeUnloadEvent) {
      if (dirty.current) event.preventDefault();
    }
    window.addEventListener('beforeunload', warn);
    return () => {
      dirty.current = false;
      window.removeEventListener('beforeunload', warn);
    };
  }, [editor, dirty]);

  function navigate(id = '') {
    if (dirty.current && !confirm('放弃未保存的修改？')) return;
    ++sequence.current;
    setNotice('');
    setSelected(id);
    setDetail(!!id);
    setEditor(undefined);
    setHistory(false);
  }

  if (!library?.revision) return <div className="mo-loading">{error || (library ? '项目尚未发布手册' : '读取项目中…')}
    {library && canEdit && <><button className="button primary" onClick={async () => {
      try {
        await request('/api/mono/' + project.id, { method: 'POST', body: JSON.stringify({ initialize: true }) });
        await load();
      } catch (reason) { setError(errorMessage(reason)); }
    }}>初始化项目手册</button><a href={'/tasks' + location.search + '#reuse=knowledge'}>复核知识来源</a></>}
    {branchId && <button className="button" onClick={() => switchBranch('')}>返回主干</button>}
    <button className="button" onClick={() => void load()}>刷新</button></div>;

  const historical = !branch && library.revision !== library.history[0].revision;
  const isEntry = section.id === 'entry';
  const items = isEntry ? library.entries.map(entry => ({ id: entry.id, title: entry.summary, subtitle: entry.path, Icon: documentIcons.get(entry.id) ?? FileText })) :
    library.workflows.map(flow => ({ id: flow.id, title: flow.title, subtitle: flow.appliesTo, Icon: Network }));
  const visible = items.filter(item => (item.title + ' ' + item.subtitle + ' ' + item.id).toLowerCase().includes(filter.trim().toLowerCase()));
  const active = visible.find(item => item.id === selected) ?? visible[0];
  const selection: Selection = isEntry
    ? { kind: 'entry', value: library.entries.find(item => item.id === active?.id) ?? library.entries[0] }
    : { kind: 'workflow', value: library.workflows.find(item => item.id === active?.id) ?? library.workflows[0] };
  const SectionIcon = section.Icon;
  const noun = isEntry ? '文档' : '流程';
  const back = detail && section.id !== 'agent' && (
    <button className="mo-back mo-quiet" onClick={() => navigate()}><ChevronLeft />返回目录</button>
  );
  return <main className={'mo-shell' + (detail ? ' mo-detail' : '') + (section.id === 'agent' ? ' mo-connect' : '')}>
    {section.id !== 'agent' && <aside className="mo-list" ref={catalog}>
      <header>
        <div><h2>{isEntry ? '手册目录' : '流程目录'}</h2>
          {canEdit && !historical && <button className="button" disabled={!!editor} aria-label={'新建' + noun} title={'新建' + noun}
            onClick={() => { ++sequence.current; setEditor('add'); setDetail(true); setHistory(false); }}><Plus /></button>}</div>
        <BranchPicker project={project} branch={branch} disabled={!!editor} select={switchBranch}
          create={!branch && !historical && (!project.access || project.access.permissions.includes('mono.edit')) ? () => { setEditor('branch'); setDetail(true); } : undefined} />
        {branch && <button className="mo-quiet" disabled={!!editor} onClick={() => void load(undefined, true)}>查看变更（{branchDetail?.changes.length}）</button>}
        <label className="mo-search"><Search /><input type="search" aria-label={'搜索' + noun} placeholder={'搜索' + noun + '…'} disabled={!!editor}
          value={filter} onChange={event => {
            catalog.current?.scrollTo(0, 0);
            setFilter(event.target.value);
          }} /></label>
      </header>
      {visible.map(item => <button key={item.id} aria-current={active === item && editor !== 'add' ? 'page' : undefined}
        onClick={() => navigate(item.id)}><item.Icon /><span>{item.title}<small title={item.subtitle}>{item.subtitle}</small></span></button>)}
      {!visible.length && <p>没有匹配的{noun}</p>}
    </aside>}
    <div className="mo-pane" ref={pane}>
      {editor && editor !== 'branch' && back}
      {error && <p role="alert">{error}</p>}
      {historical && <div className="mo-notice">历史版本 v{library.revision}<button className="mo-quiet" onClick={() => void load()}><ArrowLeft />回到当前版本</button></div>}
      {notice && <div className="mo-notice" role="status"><Check />{notice}<button aria-label="关闭提示" className="mo-quiet" onClick={() => setNotice('')}><X /></button></div>}
      {section.id === 'agent' ? <Agent project={project} /> : editor === 'branch' ?
        <BranchPanel project={project} detail={branchDetail} mainRevision={branchDetail?.mainRevision ?? library.revision}
          dirty={dirty} close={() => navigate()} done={result => {
            dirty.current = false;
            if (!branch) return switchBranch(result.branch.id);
            setBranchDetail(result); setLibrary(result.view);
            setEditor(undefined);
            setNotice(result.branch.status === 'merged' ? '已合入主干 v' + result.branch.mergedRevision : '分支已放弃');
            pane.current?.scrollTo(0, 0);
          }} /> : canEdit && editor ?
        <MonoEditor branch={branch} selection={editor === 'add' ? blank(section.id) : selection} existing={editor === 'edit'} library={library}
          projectId={project.id} onChange={() => { dirty.current = true; }}
          onClose={() => navigate(active?.id)} published={(id, result, snapshot) => {
            setBranchDetail(snapshot);
            setLibrary(result);
            setSelected(id); setFilter(''); setEditor(undefined); setNotice((snapshot ? '已保存到分支 v' : '已发布 v') + result.revision);
          }} /> :
        <>
          <div className="mo-bar mo-reader-bar">
            {back}
            <span><SectionIcon />{section.title}<ChevronRight /><strong>{active?.title}</strong></span>
            {branch ? <button className="mo-quiet" onClick={() => void load(undefined, true)}><GitBranch />分支变更</button> :
              <button className="mo-quiet" onClick={() => setHistory(!history)}><History />{history ? '关闭记录' : '版本记录'}</button>}
            {canEdit && active && !historical && !history && <button className="button primary" onClick={() => { ++sequence.current; setEditor('edit'); }}><Pencil />编辑</button>}
          </div>
          {branch && <div className="mo-notice">知识分支 · {branch.name} {branch.status === 'open' ? '' : '（只读）'}
            {canEdit && active && <button className="mo-quiet" onClick={async () => {
              if (!confirm(`从分支「${branch.name}」删除「${active.title}」？`)) return;
              const ticket = ++sequence.current;
              setError('');
              try {
                const result = await changeBranch(project.id, {action: 'delete', id: branch.id, version: branch.version, kind: section.id, itemId: active.id});
                if (ticket !== sequence.current) return;
                setBranchDetail(result); setLibrary(result.view); setNotice('已从分支删除' + noun);
              } catch (reason) { if (ticket === sequence.current) setError(errorMessage(reason)); }
            }}>删除{noun}</button>}
          </div>}
          {history ? <article><h1>版本记录</h1>{library.history.map(item => <button className="mo-version" key={item.revision}
            onClick={() => void load(item.revision)}>v{item.revision}　{item.label ?? '已发布'} <small>{item.publishedAt && new Date(item.publishedAt).toLocaleString('zh-CN')}</small></button>)}</article>
            : active && <article key={library.revision + active.id}>{selection.kind === 'entry'
              ? <Document project={project} entry={selection.value} version={library.manualVersion} branch={branchId} />
              : <Workflow key={selection.value.id + ':' + library.revision} flow={selection.value} library={library} open={id => onReference({ id, revision: library.revision })} />}</article>}
        </>}
    </div>
  </main>;
}
