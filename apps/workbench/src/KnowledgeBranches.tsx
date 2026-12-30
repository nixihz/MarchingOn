import { useEffect, useState, type FormEvent } from 'react';
import { GitBranch, Plus } from 'lucide-react';
import { request } from './api';
import { branchPath, changeBranch, errorMessage, getDocument, messages, type Branch, type BranchDetail, type Project } from './mono-model';

export function BranchPicker({ project, branch, disabled, select, create }: {
  project: Project; branch?: Branch; disabled: boolean; select: (id: string) => void; create?: () => void;
}) {
  const [branches, setBranches] = useState<Branch[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    request<{branches: Branch[]}>(branchPath(project.id)).then(result => setBranches(result.branches))
      .catch(reason => setError(errorMessage(reason)));
  }, [project.id]);
  const options = branch ? [branch, ...branches.filter(b => b.id !== branch.id)] : branches;
  return <>
    <div className="mo-branches"><GitBranch />
      <select aria-label="知识分支" disabled={disabled} value={branch?.id ?? ''} onChange={e => select(e.target.value)}>
        <option value="">主干</option>
        {options.map(b => <option key={b.id} value={b.id}>{b.name} · {b.id.slice(0, 8)}{b.status === 'merged' ? ' · 已合并' : b.status === 'discarded' ? ' · 已放弃' : ''}</option>)}
      </select>
      {create && <button className="button" disabled={disabled} aria-label="新建知识分支" title="新建知识分支" onClick={create}><Plus /></button>}
    </div>
    {error && <small role="alert">分支列表：{error}</small>}
  </>;
}

function Comparison({ project, change, branch, editable }: {project: Project; change: BranchDetail['changes'][number]; branch: Branch; editable: boolean}) {
  const [preview, setPreview] = useState('');
  async function readPreview() {
    setPreview('正在核对将发布的正文…');
    try {
      const result = await getDocument(project, change.id, branch.version, branch.id);
      setPreview(result.status === 'available' ? result.content : messages[result.status]);
    } catch (reason) { setPreview(errorMessage(reason)); }
  }
  const title = change.branch ?? change.base;
  const resolution = branch.resolutions?.find(r => r.kind === change.kind && r.id === change.id);
  return <fieldset>
    <legend>{!change.base ? '新增' : !change.branch ? '删除' : '修改'}{change.kind === 'entry' ? '文档' : '流程'} · {title && ('summary' in title ? title.summary : title.title)}</legend>
    <details open={change.conflict}>
      <summary>{change.conflict ? '三方对比 · 有冲突' : '查看变更'} · {change.id}</summary>
      {(['base', 'main', 'branch'] as const).map(side => <div key={side}>
        <strong>{{base: '基线', main: '主干', branch: '分支'}[side]}</strong>
        <pre>{formatItem(change[side])}</pre>
      </div>)}
    </details>
    {change.branch && 'sourceId' in change.branch && branch.status === 'open' && <details onToggle={event => {
      if (event.currentTarget.open) void readPreview();
    }}><summary>核对分支引用的原文</summary><pre>{preview}</pre></details>}
    {resolution && <p>合并时{resolution.choice === 'main' ? '保留主干' : '采用分支'}</p>}
    {editable && change.conflict && <label>解决冲突 · {change.id}<select required name={change.kind + ':' + change.id} defaultValue="">
      <option value="" disabled>请选择保留的版本</option><option value="main">保留主干</option><option value="branch">采用分支</option>
    </select></label>}
  </fieldset>;
}

function formatItem(item: BranchDetail['changes'][number]['main']) {
  if (!item) return '无此条目';
  if ('summary' in item) return [item.summary, item.scope, 'content' in item ? item.content : `${item.path} · ${item.sha256}`].join('\n\n');
  return [item.title, item.appliesTo, `匹配关键词：${item.keywords.join('、')}`, `输入：${item.inputs.join('、')}`, item.templateId && `项目模板版本：${item.templateId}`, item.instructions,
    ...item.steps.map(step => [step.id + ' · ' + step.instruction, `引用：${step.entries.join('、')}`, `依赖：${step.dependsOn.join('、')}`,
      `能力：${step.capabilities.join('、')}`, `人工决定：${step.decisions.join('、')}`, ...step.branches.map(b => b.when + ' → ' + b.next),
      `产出：${step.outputs.join('、')}`].join('\n')),
    item.outputFormat && `产出格式：${item.outputFormat}`, item.notes && `注意事项：${item.notes}`, `完成条件：${item.completion}`].filter(Boolean).join('\n\n');
}

export function BranchPanel({ project, mainRevision, detail, close, done, dirty }: {
  project: Project; mainRevision: number; detail?: BranchDetail; close: () => void; done: (result: BranchDetail) => void; dirty: React.RefObject<boolean>;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const branch = detail?.branch;
  const canMerge = branch?.status === 'open' && !!detail?.changes.length && detail.changes.every(change =>
    !project.access || project.access.permissions.includes(change.kind === 'entry' ? 'mono.edit' : 'workflow.manage'));
  const canDiscard = branch?.status === 'open' && (!project.access || project.access.permissions.includes('mono.edit')) && (!detail?.changes.length || canMerge);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? '').trim();
    const discard = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'discard';
    if (branch && !confirm(discard ? `放弃分支「${branch.name}」？主干不会改变。` : `确认代码已合并，且已核对可向项目成员公开的内容，将「${branch.name}」合入主干 v${mainRevision}？`)) return;
    setBusy(true);
    setError('');
    try {
      const lock = {id: branch?.id, version: branch?.version};
      if (!detail) {
        const links = field('links').split('\n').filter(line => line.trim()).map(line => {
          const [repository, branch, extra] = line.trim().split(/\s+/);
          if (!branch || extra) throw new Error('每行填写仓库和 Git 分支名，用空格分隔。');
          return {repository, branch};
        });
        done(await changeBranch(project.id, {action: 'create', name: field('name'), taskId: field('taskId') || undefined, links, mainRevision}));
      } else {
        const resolutions = detail.changes.filter(c => c.conflict).map(({kind, id}) => ({kind, id, choice: field(kind + ':' + id)}));
        done(await changeBranch(project.id, discard ? {action: 'discard', ...lock} : {
          action: 'merge', ...lock, mainRevision, evidence: field('evidence'), confirmed: true, resolutions,
        }));
      }
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }
  return <form className="mo-editor mo-branch-panel" onSubmit={submit} onChange={() => { dirty.current = true; }}>
    <div className="mo-bar"><strong>{branch ? '分支变更' : '新建知识分支'}</strong>
      <button type="button" className="mo-quiet" disabled={busy} onClick={close}>返回目录</button></div>
    {!detail || !branch ? <>
      <p>从主干 v{mainRevision} 建立分支，保存的内容只在分支内可见。</p>
      <label>知识分支名称<input name="name" required /></label>
      <label>关联任务 ID（可选）<input name="taskId" aria-describedby="branch-task-visibility" /></label>
      <small id="branch-task-visibility">关联个人任务后，只有任务创建者能查看分支。合入主干后，项目成员可见已发布的内容。</small>
      <label>关联仓库和 Git 分支（可选，每行一组，用空格分隔）<textarea name="links" placeholder={'web feature/upload\napi feature/import'} /></label>
      <button className="button primary" disabled={busy}>创建分支</button>
    </> : <>
      <h1>{branch.name}</h1>
      <p>基线 v{branch.base} · 分支 v{branch.version} · {branch.reviewedRevision ? '审阅时主干' : '主干'} v{branch.reviewedRevision ?? mainRevision}</p>
      {branch.taskId && <p>关联任务 · {branch.taskId}</p>}
      {branch.links.map((link, i) => <p key={i}>{link.repository} · {link.branch}</p>)}
      {branch.status !== 'open' && <p>{branch.status === 'merged' ? `已合入主干 v${branch.mergedRevision} · ${branch.evidence}` : '已放弃'}</p>}
      {detail.changes.length === 0 && <p>分支暂无变更</p>}
      {detail.changes.map(change => <Comparison key={change.kind + ':' + change.id} project={project} change={change} branch={branch} editable={canMerge} />)}
      {canMerge && <>
        <label>代码合并依据<input name="evidence" maxLength={2000} required placeholder="合并请求链接或提交记录" /></label>
        <button className="button primary" disabled={busy}>合入主干</button>
      </>}
      {canDiscard && <button className="button" disabled={busy} value="discard" formNoValidate>放弃分支</button>}
    </>}
    {error && <p role="alert">{error}</p>}
  </form>;
}
