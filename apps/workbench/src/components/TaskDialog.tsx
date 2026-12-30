import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { api, ApiError } from '../api';
import type { EvidenceResult, PatchTaskInput, ProjectSetup, Task, TaskStatus } from '../types';
import type { DetailAction } from '../task-navigation';
import { statusLabels } from './shared';
import { summarizeWork, taskStatuses } from '../../contracts/work-records';

export type DialogState = { type: 'create'; projectId: string; projectName: string; setupId?: string } | (DetailAction & { task: Task });

const titles: Record<DialogState['type'], string> = {
  create: '新建 Issue', edit: '编辑 Issue', context: '补充上下文', 'delete-task': '删除 Issue',
  evidence: '登记证据', decision: '提出决定', resolve: '处理决定', 'delete-context': '移除上下文',
};

export function TaskDialog({ state, onClose, onSaved, onRefresh, onDeleted }: {
  onDeleted: (id: string) => void;
  state: DialogState; onClose: () => void; onSaved: (task: Task) => void; onRefresh: (task: Task) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [baseTask, setBaseTask] = useState<Task | null>('task' in state ? state.task : null);
  const [completing, setCompleting] = useState(baseTask?.status === 'completed');
  const unresolved = baseTask && completing ? summarizeWork({ ...baseTask, status: 'completed' }).unresolved : [];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [conflict, setConflict] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  const deleting = state.type === 'delete-task';
  const destructive = deleting || state.type === 'delete-context';
  const [setups, setSetups] = useState<ProjectSetup[]>([]);
  const [setupId, setSetupId] = useState(state.type === 'create' ? state.setupId || '' : '');
  const [setupLoading, setSetupLoading] = useState(state.type === 'create');
  const [setupError, setSetupError] = useState('');
  const [setupReload, setSetupReload] = useState(0);
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = dialog.current;
    el?.showModal();
    return () => {
      el?.close();
      const target = previous?.isConnected ? previous : document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      target?.focus();
    };
  }, []);
  useEffect(() => {
    if (state.type !== 'create') return;
    const controller = new AbortController();
    setSetupLoading(true);
    void api.listProjectSetups(controller.signal).then(items => {
      if (controller.signal.aborted) return;
      const active = items.filter(item => item.status === 'active');
      setSetups(active);
      setSetupId(current => active.some(item => item.id === current) ? current : state.setupId || (active.length === 1 ? active[0].id : ''));
      setSetupError('');
    }).catch(cause => {
      if (!controller.signal.aborted) setSetupError(cause instanceof Error ? cause.message : '无法读取项目配置。');
    }).finally(() => { if (!controller.signal.aborted) setSetupLoading(false); });
    return () => controller.abort();
  }, [state.type, setupReload]);
  const selectedSetup = setups.find(setup => setup.id === setupId);
  const setupUnavailable = state.type === 'create' && (setupLoading || Boolean(setupError)
    || Boolean(state.setupId) && !selectedSetup
    || setups.length > 0 && (!selectedSetup || !selectedSetup.check.ready || selectedSetup.revision?.configDigest !== selectedSetup.check.configDigest));

  const currentDecision = state.type === 'resolve' ? baseTask?.decisions.find(item => item.id === state.decision.id) : null;
  const obsolete = state.type === 'resolve'
    ? !currentDecision || Boolean(currentDecision.answer) || currentDecision.stale
    : state.type === 'delete-context' && !baseTask?.contexts.some(item => item.id === state.context.id);

  async function refreshBase() {
    if (!baseTask) return;
    setBusy(true);
    try {
      const latest = await api.getTask(baseTask.id);
      setBaseTask(latest);
      onRefresh(latest);
      setConflict(false);
      setRefreshed(true);
      setError('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '刷新 Issue 失败，请重试。');
    } finally { setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || conflict || obsolete || setupUnavailable) return;
    const data = new FormData(event.currentTarget);
    const text = (name: string) => String(data.get(name) ?? '').trim();
    setBusy(true);
    setError('');
    try {
      let saved: Task;
      if (state.type === 'create') {
        saved = await api.createTask({ projectId: state.projectId, ...(selectedSetup ? { setupId: selectedSetup.id } : {}), title: text('title'), goal: text('goal'), acceptance: text('acceptance'), owner: text('owner'), source: text('source') });
      } else {
        if (!baseTask) throw new Error('Issue 记录缺失，请重新打开。');
        const id = baseTask.id;
        const version = baseTask.version;
        switch (state.type) {
          case 'delete-task':
            await api.deleteTask(id, version);
            onDeleted(id);
            return;
          case 'edit': {
            const changes: PatchTaskInput = { version };
            for (const field of ['title', 'goal', 'acceptance', 'owner', 'source'] as const) {
              if (text(field) !== state.task[field].trim()) changes[field] = text(field);
            }
            if (text('status') !== state.task.status) changes.status = text('status') as TaskStatus;
            if (Object.keys(changes).length === 1) { onClose(); return; }
            saved = await api.patchTask(id, changes);
            break;
          }
          case 'context':
            saved = await api.addContext(id, { version, title: text('title'), source: text('source'), notes: text('notes') });
            break;
          case 'delete-context':
            saved = await api.deleteContext(id, state.context.id, version);
            break;
          case 'evidence':
            saved = await api.addEvidence(id, { version, title: text('title'), source: text('source'), artifactVersion: text('artifactVersion'), result: text('result') as EvidenceResult, notes: text('notes') });
            break;
          case 'decision':
            saved = await api.addDecision(id, { version, question: text('question'), context: text('context') });
            break;
          case 'resolve':
            saved = await api.resolveDecision(id, state.decision.id, { version, answer: text('answer'), resolvedBy: text('resolvedBy') });
            break;
        }
      }
      onSaved(saved);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : deleting ? '删除失败，请刷新 Issue 核对结果。' : '保存失败，请重试。');
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally { setBusy(false); }
  }

  return <dialog ref={dialog} className="task-dialog" aria-labelledby={headingId} onKeyDown={event => {
    if (event.key !== 'Tab') return;
    const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]')]
      .filter(element => element.getClientRects().length > 0);
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={submit}>
      <header className="dialog-header"><h2 id={headingId}>{titles[state.type]}</h2><button className="icon-button" type="button" onClick={onClose} disabled={busy} aria-label="关闭对话框"><X size={20} /></button></header>
      <div className="dialog-body">
        {state.type === 'create' ? <div className="task-create-inheritance">
          <strong>Issue 所属项目：{state.projectName}</strong>
          {setupLoading ? <p role="status">正在读取运行配置…</p> : setupError ? <div role="alert"><p>{setupError}</p><button className="text-button" type="button" onClick={() => setSetupReload(value => value + 1)}>重新读取运行配置</button></div>
            : setups.length ? <>
              {setups.length > 1 ? <label className="form-field"><span>运行配置</span><select value={setupId} onChange={event => setSetupId(event.target.value)} disabled={busy}><option value="">请选择运行配置</option>{setups.map(setup => <option key={setup.id} value={setup.id}>{setup.name}</option>)}</select></label> : null}
              {selectedSetup ? <><strong>{selectedSetup.name} · 自动继承配置 v{selectedSetup.revision?.number}</strong><p>Agent、工具和 Skill 已由项目配置。填写目标与验收即可开始。</p>
                {setupUnavailable ? <p className="run-warning">运行配置或运行条件已变化，请先在「项目接入」中重新核对。</p> : null}</> : state.setupId ? <p className="run-warning">所选运行配置不可用，请返回「项目接入」核对。</p> : <p>Issue 将继承所选的运行配置。</p>}
            </> : state.setupId ? <><strong>所选运行配置不可用</strong><p>请返回「项目接入」核对状态。此 Issue 不会自动改为无配置草稿。</p><button className="text-button" type="button" onClick={() => setSetupReload(value => value + 1)}>重新读取运行配置</button></>
              : <p>暂无已启用的运行配置。本次先保存 Issue 草稿，可在 Issue 中选择只读资料。</p>}
        </div> : null}
        {state.type === 'create' || state.type === 'edit' ? <TaskFields task={state.type === 'edit' ? state.task : undefined} onStatus={setCompleting} /> : null}
        {state.type === 'edit' && unresolved.length > 0 && <div role="alert" className="run-warning">
          <strong>仍有未结事项。保存为已完成不会关闭待办或确认验收。</strong>
          <ul>{unresolved.map((item, i) => <li key={item.id ?? i}>{item.reason} · {item.text}</li>)}</ul>
        </div>}
        {state.type === 'context' ? <>
          <p className="form-description">记录资料引用和已知信息。补充或移除上下文后，旧范围的证据与决定会标为过期。</p>
          <Field label="资料标题" name="title" required placeholder="例如：列表筛选规则" maxLength={200} />
          <Field label="来源引用" name="source" required placeholder="文档链接、仓库路径或事项编号" maxLength={2000} />
          <Field label="内容与缺口" name="notes" multiline placeholder="哪些已经核实，哪些仍需要确认？" />
        </> : null}
        {state.type === 'evidence' ? <>
          <p className="form-description">这是人工登记，不会触发自动测试。请填写可核对的来源和实际成果版本。</p>
          <Field label="证据标题" name="title" required maxLength={200} placeholder="例如：浏览器验收记录" />
          <Field label="来源引用" name="source" required maxLength={2000} placeholder="报告链接、截图或记录路径" />
          <Field label="成果版本" name="artifactVersion" required maxLength={200} placeholder="提交、制品或文档的明确版本" />
          <label className="form-field"><span>登记结果</span><select name="result" defaultValue="unverified"><option value="unverified">待核实</option><option value="pass">记录为通过</option><option value="fail">记录为失败</option></select></label>
          <Field label="检查范围与说明" name="notes" multiline placeholder="实际检查了什么，哪些场景没有覆盖？" />
        </> : null}
        {state.type === 'decision' ? <>
          <Field label="需要决定的问题" name="question" required multiline rows={2} maxLength={2000} placeholder="把需要判断的具体问题写清楚" />
          <Field label="背景与依据" name="context" multiline placeholder="已有证据、备选方案，以及各自影响" />
        </> : null}
        {state.type === 'resolve' ? <>
          <div className="decision-question"><strong>{state.decision.question}</strong><p className="preserve-lines">{state.decision.context}</p></div>
          <Field label="决定与依据" name="answer" required multiline placeholder="记录决定、理由和适用范围" />
          <Field label="决定人" name="resolvedBy" required maxLength={200} placeholder="实际作出决定的人" />
          <p className="form-hint">决定保存后保留原始记录，不能覆盖。Issue 范围变化后需重新确认。</p>
        </> : null}
        {deleting && baseTask && <p className="delete-description">确定删除「{baseTask.title}」？
          {baseTask.visibility === 'private' ? '删除后，该 Issue 将从「我的 Issue」中移除。' : '这是原工作台的历史 Issue。删除后，所有原本可见的成员都将无法访问此 Issue。'}
          原链接和 Agent 将无法再访问。历史数据保留，暂不支持自行恢复。</p>}
        {state.type === 'delete-context' ? <p className="delete-description">确定移除「{state.context.title}」？本次变更将记录到活动中，旧范围的证据与决定会标为过期。</p> : null}
        {refreshed && baseTask ? <div className="refresh-info" role="status"><strong>已加载修订 {baseTask.version}{deleting ? '。' : '，你的输入保持不变。'}</strong>
          <p>当前名称：{baseTask.title}</p><p>当前负责人：{baseTask.owner || '待指定'}</p><p>当前状态：{statusLabels[baseTask.status]}</p>
          <p>当前来源：{baseTask.source || '尚未填写'}</p><p>当前目标：{baseTask.goal || '尚未填写'}</p><p>当前验收：{baseTask.acceptance || '尚未填写'}</p>
          <span>{deleting ? '请核对最新内容，再确认是否删除。' : '请对照最新内容检查输入，再提交。'}{state.type === 'edit' ? '仅保存本次修改的字段，其他字段保留最新内容。' : ''}</span></div> : null}
        {obsolete ? <p className="form-error" role="alert">{state.type === 'resolve' ? '此决定已经解决、失效或不再存在，请关闭后根据当前范围重新提出。' : '这条上下文已被移除，请关闭并查看当前 Issue。'}</p> : null}
        {error ? <div className="form-error" role="alert"><p>{error}</p>{conflict ? <>{!deleting && <p>你的输入已保留。先读取最新 Issue，核对后再保存。</p>}<button type="button" className="text-button" onClick={refreshBase} disabled={busy}>读取最新 Issue</button></> : null}</div> : null}
      </div>
      <footer className="dialog-footer"><span>{baseTask ? `基于修订 ${baseTask.version}` : '可以先保存想法，再补充细节'}</span><div><button className="button" type="button" onClick={onClose} disabled={busy}>取消</button><button className={`button ${destructive ? 'destructive' : 'primary'}`} type="submit" disabled={busy || conflict || obsolete || setupUnavailable}>{deleting ? busy ? '正在删除…' : '确认删除' : busy ? '正在保存…' : state.type === 'create' ? '创建 Issue' : state.type === 'delete-context' ? '确认移除' : '保存'}</button></div></footer>
    </form>
  </dialog>;
}

function TaskFields({ task, onStatus }: { task?: Task; onStatus: (completed: boolean) => void }) {
  return <>
    <Field label="Issue 名称" name="title" required defaultValue={task?.title} maxLength={200} placeholder="你想完成什么？" />
    <Field label="目标" name="goal" defaultValue={task?.goal} multiline rows={3} placeholder="为谁解决什么问题，为什么值得做？" />
    <Field label="验收条件" name="acceptance" defaultValue={task?.acceptance} multiline rows={3} placeholder="写下可以观察或验证的完成依据" />
    <div className="form-columns"><Field label="负责人" name="owner" defaultValue={task?.owner} maxLength={200} placeholder="对结果负责的人" />
      {task ? <label className="form-field"><span>Issue 状态</span><select name="status" defaultValue={task.status} onChange={event => onStatus(event.target.value === 'completed')}>
        {taskStatuses.map(status => <option key={status} value={status}>{statusLabels[status]}</option>)}
      </select></label> : null}
    </div>
    <Field label="需求来源" name="source" defaultValue={task?.source} maxLength={2000} placeholder="业务事项、文档链接或来源说明" />
    {task ? <p className="form-hint">标为已完成后仍可编辑或重新推进，验收结果保持不变。归档后工作记录只读。修改目标或验收条件会使旧范围的证据与决定过期。</p> : null}
  </>;
}

function Field({ label, name, multiline, required, defaultValue, placeholder, maxLength = 10000, rows = 4 }: {
  label: string; name: string; multiline?: boolean; required?: boolean; defaultValue?: string;
  placeholder?: string; maxLength?: number; rows?: number;
}) {
  return <label className="form-field"><span>{label}{required ? <span className="required-mark" aria-hidden="true"> *</span> : <span className="optional">（选填）</span>}</span>
    {multiline ? <textarea name={name} required={required} defaultValue={defaultValue || ''} placeholder={placeholder} maxLength={maxLength} rows={rows} />
      : <input name={name} required={required} defaultValue={defaultValue || ''} placeholder={placeholder} maxLength={maxLength} />}
  </label>;
}
