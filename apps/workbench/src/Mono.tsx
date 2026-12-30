import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, BookOpen, BookOpenText, Bot, Check, ChevronLeft,
  ChevronRight, CodeXml, Copy, FileText, FolderTree, GitBranch, Layers, Palette, Plug, Target,
  History, Network, Pencil, Plus, Search, X } from 'lucide-react';
import { request } from './api';
import type { ReferenceState } from '../contracts/work-records';
import type { LibraryView } from './workspace-navigation';
import { knowledgeLink, referenceChangeLabels } from './knowledge-links';
import { AgentCheck } from './components/AgentCheck';
import { McpAccessDialog } from './components/McpAccessDialog';
import { parseTaskMarkdown, TaskMarkdown } from './components/TaskMarkdown';
import { MonoEditor } from './MonoEditor';
import { WorkflowGraph } from './WorkflowGraph';
import { BranchPanel, BranchPicker } from './KnowledgeBranches';
import { branchPath, changeBranch, type BranchDetail, errorMessage, getDocument, getLibrary, messages, query, type DocumentResult, type Entry,
  type Flow, type WorkflowMethods, type Project, type Publication, type Selection } from './mono-model';
import './components/task-brief.css';
import './mono.css';

const hosted = import.meta.env.MODE === 'hosted';
const remoteMcp = hosted || import.meta.env.MODE === 'selfhosted';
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
  if (result.status !== 'available') return <div className="mo-notice"><p role="alert">{messages[result.status]}</p>
    {'sourceId' in entry && <a href={knowledgeLink(project.id, entry.sourceId)}>复核知识来源</a>}</div>;
  const heading = result.content.match(/^# +(.+)\r?\n/);
  return <>
    <h1>{heading?.[1] ?? entry.summary}</h1>
    <div className="mo-meta"><span>{branch ? '分支' : '已发布'}</span>v{version}<i /><code><FileText />{entry.path}</code></div>
    <TaskMarkdown tokens={parseTaskMarkdown(result.content.slice(heading?.[0].length ?? 0))} />
    <details className="mo-foot"><summary>版本依据</summary>{entry.scope}<br />{entry.id} · SHA-256 {entry.sha256}</details>
  </>;
}

function Workflow({ project, flow, library, branch, open }: { project: Project; flow: Flow; library: Publication; branch?: string; open: (id: string) => void }) {
  const [selected, select] = useState<string>();
  const [references, setReferences] = useState<ReferenceState[]>([]);
  const [methods, setMethods] = useState<WorkflowMethods>();
  const [methodError, setMethodError] = useState('');
  const [referenceError, setReferenceError] = useState('');
  useEffect(() => {
    let active = true;
    if (flow.templateId || flow.steps.some(step => step.capabilities.length)) {
      void query<{ methods: WorkflowMethods }>(project, 'workflow', { id: flow.id, version: String(flow.version), methods: '1', ...(branch && { branch }) })
        .then(result => { if (active) setMethods(result.methods); })
        .catch(reason => { if (active) setMethodError(errorMessage(reason)); });
    }
    const ids = [...new Set(flow.steps.flatMap(step => step.entries))];
    const params = { version: String(library.manualVersion), metadata: '1', ...(branch && { branch }) };
    void Promise.all(ids.map(id => query<ReferenceState>(project, 'entry', { ...params, id })))
      .then(result => { if (active) setReferences(result); })
      .catch(reason => { if (active) setReferenceError(errorMessage(reason)); });
    return () => { active = false; };
  }, [project, flow, library.manualVersion, branch]);
  return <>
    <h1>{flow.title}</h1>
    <div className="mo-meta"><span>{library.history.length ? '已发布' : '分支'}</span>v{flow.version}<i />{flow.id}</div>
    <p>{flow.appliesTo}</p>
    <p>匹配关键词　{flow.keywords.join('、')}</p>
    {flow.inputs.length > 0 && <p>输入　{flow.inputs.join('、')}</p>}
    {methodError && <p role="alert">无法核对模板或所需能力。{methodError}</p>}
    {methods?.template && <section aria-label="流程引用的项目模板">
      <h2>{methods.template.name ?? '模板不可用'}{methods.template.revision && ` · v${methods.template.revision}`}</h2>
      {methods.template.taskDefaults && <p>验收依据 {methods.template.taskDefaults.acceptance}</p>}
      {branch && methods.template.usable ? <p>这是分支中的引用。请回到主干核对正式流程后选用。</p>
        : methods.template.usable ? <a href={'/tasks?' + new URLSearchParams({ project: project.id, template: methods.template.id }) + '#reuse=templates'}>查看并选用此模板</a>
        : methods.template.blockers.map(item => <p key={item.message}>{item.message}</p>)}
    </section>}
    {flow.instructions && <><h2>工作指令</h2><p>{flow.instructions}</p></>}
    {flow.steps.length > 1 && <WorkflowGraph steps={flow.steps} selected={selected} select={select} />}
    {referenceError && <p role="alert">{referenceError}</p>}
    <ol className="mo-steps" aria-live="polite">{flow.steps.map((step, i) => selected && selected !== step.id ? null : <li key={step.id} value={i + 1}>
      <strong>{step.instruction}</strong>
      <small>{step.id}{step.dependsOn.length > 0 && '　依赖 ' + step.dependsOn.join('、')}</small>
      {step.entries.map(id => <button className="mo-ref" key={id} onClick={() => open(id)}>
        <BookOpen />{library.entries.find(item => item.id === id)?.summary}</button>)}
      {references.filter(ref => step.entries.includes(ref.id)).map(ref => ref.status === 'available' ? null : <div className="mo-notice" key={ref.id}>
        <span>{ref.summary} · {messages[ref.status]}{ref.maintainer && ` 维护者 ${ref.maintainer}。`}</span>
        <details><summary>核对引用 {ref.change && referenceChangeLabels[ref.change]}</summary>
          <p>手册 v{ref.version} 引用 <code>{ref.sha256}</code></p>
          {ref.currentSha256 && <p>当前来源 <code>{ref.currentSha256}</code></p>}
        </details>
        {ref.sourceId && ref.change !== 'access_lost' && <a href={knowledgeLink(project.id, ref.sourceId)}>查看来源与维护建议</a>}
      </div>)}
      {step.capabilities.length > 0 && <ul aria-label="所需能力">{step.capabilities.map(requirement => {
        const result = methods?.capabilities.find(item => item.stepId === step.id && item.requirement === requirement);
        const labels = { unregistered: '当前项目未登记', ambiguous: '无法唯一确定版本', unavailable: '宿主当前不可用', available: '当前项目已启用', unverified: '缺少通过评测并启用的版本' };
        return <li key={requirement}>{requirement} · {result ? labels[result.status] : '尚未核对'}</li>;
      })}</ul>}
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

function Setup({ library, project, edit, create }: { library: Publication; project: Project; edit?: () => void; create?: () => void }) {
  const setup = library.setup;
  if (!setup || (!setup.pending.length && !setup.missingAnalysis)) return null;
  return <section className="mo-setup" aria-label="项目待补充项">
    {!!setup.pending.length && <p>项目规则待补充。请维护者填写仓库职责与业务规则，或选择已核实的资料来源。
      {edit ? <button className="button" onClick={edit}>补充项目规则</button>
        : <a href={'/mono?project=' + project.id}>查看项目手册</a>}</p>}
    {setup.missingAnalysis && <p>缺少需求分析流程。请维护者核对手册引用后发布，再到 Agent 接入页试读。
      {create && setup.analysisDraft ? <button className="button" onClick={create}>使用分析流程草稿</button>
        : <a href={'/workflows?project=' + project.id}>查看工作流程</a>}</p>}
  </section>;
}

function Coverage({ project }: { project: Project }) {
  type File = { id: string; title: string; included: boolean; reason: string };
  const [files, setFiles] = useState<File[]>();
  const [error, setError] = useState('');
  return <details className="mo-foot" onToggle={async event => {
    setFiles(undefined);
    setError('');
    if (!event.currentTarget.open) return;
    try { setFiles((await request<{ files: File[] }>('/api/mono/' + project.id + '?materials=1')).files); }
    catch (reason) { setError(errorMessage(reason)); }
  }}>
    <summary>核对快照文件与手册引用</summary>
    {error || (!files ? '读取中…' : !files.length ? '当前没有可见快照。请核对关联和来源权限。'
      : files.map(file => <p key={file.id}>{file.title} · {file.included ? '已纳入' : '未纳入'} · {file.reason}</p>))}
  </details>;
}

function Agent({ project, library }: { project: Project; library: Publication }) {
  const [host, setHost] = useState<{ installed: boolean; message?: string }>();
  useEffect(() => {
    if (project.managed) return;
    const controller = new AbortController();
    void request<{ host: { installed: boolean; message?: string } }>('/api/capabilities', { signal: controller.signal })
      .then(result => setHost(result.host)).catch(() => undefined);
    return () => controller.abort();
  }, [project.id, project.managed]);
  const canRecord = !project.access || project.access.permissions.includes('task.create');
  const [access, setAccess] = useState(false);
  const [goal, setGoal] = useState(`为 ${project.name} 开发新功能`);
  const [report, setReport] = useState('');
  const [busy, setBusy] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [copy, setCopy] = useState('复制');
  const root = project.rootPath ? project.rootPath.replace(/["`$\\]/g, '\\$&') : '$PWD';
  const endpoint = remoteMcp ? location.origin + '/api/mcp' :
    'codex mcp add marchingon-local -- node "' + root + '/apps/workbench/scripts/harness-mcp.mjs"' +
      (readOnly ? ' --mono' : '') + ' --port ' + (location.port || '4140');
  async function verify() {
    setBusy(true);
    setReport('');
    try {
      const found = await query<{ manualVersion: number; candidates: Flow[]; reason: string; gaps: { message: string }[] }>(project, 'discover', { goal });
      if (!found.candidates.length) throw new Error(found.gaps.map(gap => gap.message).join('\n') || found.reason);
      if (found.candidates.length > 1) throw new Error(found.reason + '可选流程有' + found.candidates.map(c => c.title).join('、'));
      const candidate = found.candidates[0];
      const flow = await query<Flow>(project, 'workflow', { id: candidate.id, version: String(candidate.version) });
      const ids = [...new Set(flow.steps.flatMap(step => step.entries))];
      const documents = await Promise.all(ids.map(id => getDocument(project, id, found.manualVersion)));
      const results = documents.map((doc, index) => ids[index] + ' · ' + (doc.status === 'available' ? '可读' : messages[doc.status]));
      setReport([found.reason, flow.title + ' v' + flow.version + ' · 手册 v' + found.manualVersion, ...results, flow.completion].join('\n'));
    } catch (reason) { setReport(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  return <article className="mo-agent">
    <h1>Agent 接入</h1>
    <Setup library={library} project={project} />
    <p>{canRecord ? '查规则和试读无需创建 Issue。需要持续工作时，再记录进展。' : '当前角色可查手册与流程。记录进展前，请向项目负责人申请成员权限。'}</p>
    <p>{project.managed ? '当前项目使用已发布资料。可以接入外部 Agent，本工作台未为此项目配置执行宿主。'
      : host?.installed ? '检测到本机分析宿主。工程操作还需核对项目绑定和当前权限。'
      : '本机分析宿主尚未就绪或未能核实。仍可用外部 Agent 读取已发布资料。'}</p>
    <h2>{remoteMcp ? (hosted ? '托管 MCP 地址' : '远程 MCP 地址') : '本地 MCP'}</h2>
    <p>{remoteMcp ? '使用个人令牌连接此工作台。' : '安装 Node.js 24 后，在 MarchingOn 仓库根目录运行下列命令，随后新开会话。使用时保持工作台服务运行。'}</p>
    {!remoteMcp && <label>接入模式<select value={readOnly ? 'mono' : 'full'} onChange={event => {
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
    {remoteMcp && <button className="button" onClick={() => setAccess(true)}>管理个人令牌</button>}
    {access && <McpAccessDialog onClose={() => setAccess(false)} />}
    <h2>仓库项目声明</h2>
    <p>多个项目共用同一个 MCP 连接。将下面的声明写入「{project.name}」对应仓库的 <code>AGENTS.md</code>。每次调用工具都传入声明中的项目 ID 作为 <code>project</code>，无需切换连接。</p>
    <pre tabIndex={0} aria-label="项目声明">MarchingOn 项目：{project.id}</pre>
    <AgentCheck projectId={project.id} />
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
  const [selected, setSelected] = useState(reference?.id ?? (view === 'workflows' ? new URLSearchParams(location.search).get('workflow') ?? '' : ''));
  const [filter, setFilter] = useState('');
  const [editor, setEditor] = useState<'add' | 'edit' | 'branch' | 'analysis'>();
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
      {section.id === 'agent' ? <Agent project={project} library={library} /> : editor === 'branch' ?
        <BranchPanel project={project} detail={branchDetail} mainRevision={branchDetail?.mainRevision ?? library.revision}
          dirty={dirty} close={() => navigate()} done={result => {
            dirty.current = false;
            if (!branch) return switchBranch(result.branch.id);
            setBranchDetail(result); setLibrary(result.view);
            setEditor(undefined);
            setNotice(result.branch.status === 'merged' ? '已合入主干 v' + result.branch.mergedRevision : '分支已放弃');
            pane.current?.scrollTo(0, 0);
          }} /> : canEdit && editor ?
        <MonoEditor branch={branch} selection={editor === 'analysis' && library.setup?.analysisDraft
          ? { kind: 'workflow', value: { ...library.setup.analysisDraft, version: 0 } }
          : editor === 'add' ? blank(section.id) : selection} existing={editor === 'edit'} library={library}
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
          {!history && !branch && !historical && <Setup project={project} library={library}
            edit={isEntry && canEdit ? () => {
              setFilter(''); setSelected(library.setup?.pending[0] ?? ''); setDetail(true); setEditor('edit');
            } : undefined}
            create={!isEntry && canEdit ? () => { setEditor('analysis'); setDetail(true); } : undefined} />}
          {history ? <article><h1>版本记录</h1>{library.history.map(item => <button className="mo-version" key={item.revision}
            onClick={() => void load(item.revision)}>v{item.revision}　{item.label ?? '已发布'} <small>{item.publishedAt && new Date(item.publishedAt).toLocaleString('zh-CN')}</small></button>)}</article>
            : active && <article key={library.revision + active.id}>{selection.kind === 'entry'
              ? <><Document project={project} entry={selection.value} version={library.manualVersion} branch={branchId} />
                {project.managed && !historical && !branch && <Coverage project={project} />}</>
              : <Workflow project={project} branch={branchId} key={selection.value.id + ':' + library.revision} flow={selection.value} library={library} open={id => onReference({ id, revision: library.revision })} />}</article>}
        </>}
    </div>
  </main>;
}
