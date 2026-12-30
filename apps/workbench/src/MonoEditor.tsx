import { useEffect, useRef, useState, type FormEvent } from 'react';
import { WorkflowGraph } from './WorkflowGraph';
import { Plus, Trash2, X } from 'lucide-react';
import type { ProjectTemplate } from './types';
import { request } from './api';
import { changeBranch, errorMessage, type Branch, type BranchDetail, type Publication, type Selection, type Step } from './mono-model';

type Source = { id: string; title: string; path: string; available: boolean; origin: string; sha256: string };
type Props = {
  library: Publication;
  selection: Selection;
  projectId: string;
  existing: boolean;
  onChange: () => void;
  onClose: () => void;
  branch?: Branch;
  published: (id: string, publication: Publication, detail?: BranchDetail) => void;
};

function split(text: string) {
  return text.split(/[,，\n]/).map(word => word.trim()).filter(Boolean);
}

function Steps({ initial, library, onChange }: { initial: Step[]; library: Publication; onChange: () => void }) {
  const [steps, setSteps] = useState(initial);
  const [selected, select] = useState<string>();
  const fields = useRef<Array<HTMLTextAreaElement | null>>([]);
  function update(index: number, patch: Partial<Step>) {
    setSteps(current => current.map((step, i) => i === index ? { ...step, ...patch } : step));
  }
  function add() {
    onChange();
    let index = steps.length + 1;
    while (steps.some(step => step.id === 'step-' + index)) index++;
    setSteps([...steps, { id: 'step-' + index, instruction: '', entries: [], decisions: [],
      dependsOn: [], outputs: [], capabilities: [], branches: [] }]);
  }
  return <>
    {steps.length > 1 && <WorkflowGraph steps={steps} selected={selected} select={select} locate={index => fields.current[index]?.focus()} />}
    {steps.map((step, i) => <fieldset key={step.id}>
      <legend>步骤 {i + 1} · {step.id}</legend>
      <input type="hidden" name="steps" value={step.id} />
      <label>操作说明<textarea required name={i + '-instruction'} value={step.instruction}
        ref={field => { fields.current[i] = field; }} onChange={event => update(i, { instruction: event.target.value })} /></label>
      <label>预期产出（每行一项）<textarea required name={i + '-outputs'} defaultValue={step.outputs.join('\n')} /></label>
      {i > 0 && <><div>前置步骤（可多选）</div>
        <div className="mo-checks">{steps.slice(0, i).map((parent, index) => <label key={parent.id} title={parent.instruction}>
          <input type="checkbox" name={i + '-depends'} value={parent.id} checked={step.dependsOn.includes(parent.id)}
            onChange={event => update(i, { dependsOn: event.target.checked ? [...step.dependsOn, parent.id]
              : step.dependsOn.filter(id => id !== parent.id) })} />
          {index + 1} · {parent.id}</label>)}</div></>}
      <div>引用手册</div>
      <div className="mo-checks">{library.entries.map(item => <label key={item.id}>
        <input type="checkbox" name={i + '-entries'} value={item.id} defaultChecked={step.entries.includes(item.id)} />
        {item.summary}</label>)}</div>
      <details open={step.branches.length > 0 || step.decisions.length > 0}>
        <summary>条件分支、所需能力与人工决定</summary>
        <label>分支（每行填写「目标步骤 ID | 条件」）<textarea name={i + '-branches'}
          defaultValue={step.branches.map(branch => branch.next + ' | ' + branch.when).join('\n')} /></label>
        <label>所需能力<input name={i + '-capabilities'} defaultValue={step.capabilities.join('，')} /></label>
        <label>人工决定（每行一项）<textarea name={i + '-decisions'} defaultValue={step.decisions.join('\n')} /></label>
      </details>
      {steps.length > 1 && (steps.some(s => s.dependsOn.includes(step.id))
        ? <small>移除前请先取消后续步骤对本步骤的依赖。</small>
        : <button type="button" className="mo-quiet" onClick={() => {
          onChange();
          if (selected === step.id) select(undefined);
          setSteps(steps.filter(s => s !== step));
        }}>
          <Trash2 />移除步骤</button>)}
    </fieldset>)}
    <button className="button" type="button" onClick={add}><Plus />添加步骤</button>
  </>;
}

export function MonoEditor({ library, selection, existing, projectId, onChange, onClose, published, branch }: Props) {
  const entry = selection.kind === 'entry' ? selection.value : null;
  const flow = selection.kind === 'workflow' ? selection.value : null;
  const [source, setSource] = useState(entry && 'sourceId' in entry ? entry.sourceId : '');
  const [templates, setTemplates] = useState<ProjectTemplate[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (flow) {
      void request<{ templates: ProjectTemplate[] }>('/api/templates').then(result => setTemplates(result.templates)).catch(() => setTemplates([]));
      return;
    }
    if (!entry) return;
    request<{ sources: Source[] }>('/api/context-sources')
      .then(data => setSources(data.sources.filter(s => s.origin === 'project')))
      .catch(reason => setError(errorMessage(reason)));
  }, [entry, flow]);
  const selected = sources.find(s => s.id === source);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const field = (key: string) => String(data.get(key) ?? '').trim();
    const id = field('id');
    setBusy(true);
    setError('');
    try {
      const value = entry ? { id, summary: field('title'), scope: field('scope'),
        ...(source ? { sourceId: source } : { content: field('content') }) } : {
        id, title: field('title'), appliesTo: field('scope'), keywords: split(field('keywords')),
        inputs: split(field('inputs')), templateId: field('templateId') || undefined, completion: field('completion'),
        instructions: field('instructions') || undefined, outputFormat: field('outputFormat') || undefined,
        notes: field('notes') || undefined,
        steps: data.getAll('steps').map((step, index) => {
          const prefix = index + '-';
          const lines = (name: string) => field(prefix + name).split('\n').map(line => line.trim()).filter(Boolean);
          return { id: step, instruction: field(prefix + 'instruction'), entries: data.getAll(prefix + 'entries'),
            dependsOn: data.getAll(prefix + 'depends'), capabilities: split(field(prefix + 'capabilities')),
            decisions: lines('decisions'), outputs: field(prefix + 'outputs').split('\n').map(line => line.trim()).filter(Boolean),
            branches: lines('branches').map(line => {
              const divider = line.indexOf('|');
              if (divider < 1 || !line.slice(divider + 1).trim()) throw new Error('请按「目标步骤 ID | 条件」填写分支。');
              return { next: line.slice(0, divider).trim(), when: line.slice(divider + 1).trim() };
            }) };
        }),
      };
      const item = { kind: selection.kind, value };
      if (branch) {
        const result = await changeBranch(projectId, { action: 'save', id: branch.id, version: branch.version, existing, item });
        return published(id, result.view, result);
      }
      const result = await request<Publication>('/api/mono/' + projectId, {
        method: 'POST', body: JSON.stringify({ base: library.revision, existing, item }),
      });
      published(id, result);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setBusy(false); }
  }

  return <form className="mo-editor" onChange={onChange} onSubmit={submit}>
    <div className="mo-bar">
      <strong>{existing ? '编辑' : '新建'}{entry ? '文档' : '流程'}</strong>
      <button type="button" className="mo-quiet" disabled={busy} onClick={onClose}><X />取消</button>
      <button type="submit" className="button primary" disabled={busy || !!source && !selected?.available}>
        {branch ? busy ? '保存中…' : '保存到分支' : busy ? '发布中…' : '发布版本'}</button>
    </div>
    {branch && <p>知识分支 · {branch.name}，保存不会发布到主干。</p>}
    {error && <p role="alert">{error}</p>}
    <label>名称<input required name="title" defaultValue={entry?.summary ?? flow?.title} /></label>
    <label>标识（字母、数字、短横线或下划线）<input name="id" required readOnly={existing} maxLength={128}
      pattern={'[A-Za-z0-9_\\-]+'} defaultValue={selection.value.id} /></label>
    <label>适用范围<input required name="scope" defaultValue={entry?.scope ?? flow?.appliesTo} /></label>
    {entry && <>
      <label>正文来源<select value={source} onChange={event => setSource(event.target.value)}>
        <option value="">工作台 Markdown 文档</option>
        {source && !selected && <option value={source} disabled>原来源暂不可用 · {entry.path}</option>}
        {sources.map(item => <option key={item.id} value={item.id} disabled={!item.available}>{item.id.startsWith('import-') ? item.title : item.path}</option>)}
      </select></label>
      <label hidden={!!source}>正文（Markdown）<textarea className="mo-body" name="content" required={!source}
        defaultValue={'content' in entry ? entry.content : ''} /></label>
      {source && <p>{!selected?.available ? '请核对来源权限及版本，或切换到工作台 Markdown 文档后填写正文。' : source.startsWith('import-') ? '发布时引用这份只读资料。更新正文需关联新版本。' : '发布时引用仓库文件的当前版本。正文请在仓库中维护。'}<br />{selected?.sha256}</p>}
    </>}
    {flow && <>
      <label>工作指令<textarea name="instructions" maxLength={2000} defaultValue={flow.instructions} /></label>
      <label>匹配关键词（逗号分隔）<input required name="keywords" defaultValue={flow.keywords.join('，')} /></label>
      <label>输入（逗号分隔）<input name="inputs" defaultValue={flow.inputs.join('，')} /></label>
      <label>项目模板版本（可选）<select name="templateId" defaultValue={flow.templateId ?? ''}>
        <option value="">无模板引用</option>
        {flow.templateId && !templates.some(item => item.id === flow.templateId) && <option value={flow.templateId}>保留现有引用</option>}
        {templates.filter(item => item.usable || item.id === flow.templateId).map(item => <option key={item.id} value={item.id}>{item.name} · v{item.revision}</option>)}
      </select></label>
      <Steps onChange={onChange} initial={flow.steps} library={library} />
      <label>产出格式<textarea name="outputFormat" maxLength={2000} defaultValue={flow.outputFormat} /></label>
      <label>经验与注意事项<textarea name="notes" maxLength={2000} defaultValue={flow.notes} /></label>
      <label>完成条件<textarea required name="completion" defaultValue={flow.completion} /></label>
    </>}
  </form>;
}
