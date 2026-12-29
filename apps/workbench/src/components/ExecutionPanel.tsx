import { useEffect, useRef, useState } from 'react';
import { Play, RefreshCw, Square } from 'lucide-react';
import { api } from '../api';
import { projectKey } from '../project-scope';
import type {
  CreateExecutionPlanInput, CrossProjectPlan, ExecutionClaim, ExecutionPlanDetail, ExecutionProject,
  PlanRecipe, RegisteredExecutor, Task,
} from '../types';
import { EmptyState, formatTime } from './shared';
import { clearSaved, FactStatus, factLabel, loadSaved, stage5Error, unknownResponse } from './stage5-shared';

type PendingPlanAction = { action: 'create'; input: CreateExecutionPlanInput }
  | { action: 'run' | 'recover' | 'cancel'; planId: string; input: { version: number; requestId: string } };
function savedPlanAction(key: string) {
  const value = loadSaved<PendingPlanAction>(key);
  return value && ['create', 'run', 'recover', 'cancel'].includes(value.action)
    && typeof value.input?.requestId === 'string' ? value : null;
}
const stepNames: Record<string, string> = {
  'produce-contract': '生成固定契约工件', 'consume-conduit': '通过 Conduit 核对流程契约', 'read-receipt': '回读并核对适配层回执',
};

export function ExecutionPanel({ task, onTaskUpdated }: { task: Task; onTaskUpdated: (task: Task) => void }) {
  const storageKey = projectKey(`marchingon.pending-plan.v1.${task.id}`);
  const [projects, setProjects] = useState<ExecutionProject[]>([]);
  const [executors, setExecutors] = useState<RegisteredExecutor[]>([]);
  const [recipes, setRecipes] = useState<PlanRecipe[]>([]);
  const [claims, setClaims] = useState<ExecutionClaim[]>([]);
  const [plans, setPlans] = useState<CrossProjectPlan[]>([]);
  const [detail, setDetail] = useState<ExecutionPlanDetail | null>(null);
  const [planId, setPlanId] = useState('');
  const [deliveryId, setDeliveryId] = useState('');
  const [recipeId, setRecipeId] = useState('');
  const [loading, setLoading] = useState(true);
  const [detailReady, setDetailReady] = useState(false);
  const [dataReady, setDataReady] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [registryError, setRegistryError] = useState('');
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState<PendingPlanAction | null>(() => savedPlanAction(storageKey));
  const mounted = useRef(true);
  const detailSequence = useRef(0);
  const updateTask = useRef(onTaskUpdated);
  updateTask.current = onTaskUpdated;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setDataReady(false);
    Promise.all([api.getExecutionPlans(task.id, controller.signal), api.getTask(task.id)])
      .then(([nextPlans, nextTask]) => {
        if (controller.signal.aborted) return;
        setPlans(nextPlans); updateTask.current(nextTask); setError(''); setDataReady(true);
        setPending(previous => {
          if (previous?.action === 'create' && nextPlans.some(item => item.requestId === previous.input.requestId)) {
            clearSaved(storageKey); return null;
          }
          return previous;
        });
      }).catch(cause => { if (!controller.signal.aborted) setError(stage5Error(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [task.id, task.scopeVersion, reload, storageKey]);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([api.getExecutionProjects(controller.signal), api.getExecutors(controller.signal), api.getPlanRecipes(controller.signal), api.getExecutionResources(controller.signal)])
      .then(([nextProjects, nextExecutors, nextRecipes, resources]) => {
        if (controller.signal.aborted) return;
        setProjects(nextProjects); setExecutors(nextExecutors); setRecipes(nextRecipes); setClaims(resources.claims); setRegistryError('');
      }).catch(cause => { if (!controller.signal.aborted) setRegistryError(stage5Error(cause)); });
    return () => controller.abort();
  }, [reload]);

  const selectedPlanId = plans.some(item => item.id === planId) ? planId : plans[0]?.id || '';
  const plan = detail?.plan.id === selectedPlanId ? detail.plan : plans.find(item => item.id === selectedPlanId);
  const recipe = recipes.find(item => item.id === recipeId) || recipes[0];
  const registeredDeliveries = recipe?.registeredDeliveries || [];
  const selectedDelivery = registeredDeliveries.some(item => item.id === deliveryId) ? deliveryId : registeredDeliveries[0]?.id || '';
  const activeClaims = claims.filter(item => item.state !== 'released');
  const locked = loading || !dataReady || Boolean(busy) || Boolean(pending) || task.status === 'archived';
  const shouldPoll = Boolean(plan && ['queued', 'running'].includes(plan.status));

  function acceptDetail(next: ExecutionPlanDetail) {
    setDetail(next); setDetailReady(true);
    setPlans(current => current.map(item => item.id === next.plan.id ? next.plan : item));
    setPending(previous => {
      if (previous && previous.action !== 'create' && previous.action !== 'cancel'
        && next.attempts.some(item => item.requestId === previous.input.requestId)) {
        clearSaved(storageKey); return null;
      }
      if (previous?.action === 'cancel' && !next.plan.canCancel && !['queued', 'running'].includes(next.plan.status)) {
        clearSaved(storageKey); return null;
      }
      return previous;
    });
  }

  useEffect(() => {
    if (!selectedPlanId) { setDetail(null); setDetailReady(false); return; }
    const controller = new AbortController();
    const sequence = ++detailSequence.current;
    setDetail(null); setDetailReady(false);
    api.getExecutionPlan(task.id, selectedPlanId, controller.signal).then(next => {
      if (!controller.signal.aborted && sequence === detailSequence.current) acceptDetail(next);
    }).catch(cause => { if (!controller.signal.aborted) setError(stage5Error(cause)); });
    return () => controller.abort();
  }, [task.id, selectedPlanId, reload]);

  useEffect(() => {
    if (!shouldPoll || !selectedPlanId || busy) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      const sequence = ++detailSequence.current;
      try {
        const [next, resources] = await Promise.all([api.getExecutionPlan(task.id, selectedPlanId, controller.signal), api.getExecutionResources(controller.signal)]);
        if (!controller.signal.aborted && sequence === detailSequence.current) { acceptDetail(next); setClaims(resources.claims); }
      } catch (cause) { if (!controller.signal.aborted) { setDetailReady(false); setError(`执行回读未完成：${stage5Error(cause)} 请核对原运行，不要重发。`); } }
      finally { if (!controller.signal.aborted) timer = window.setTimeout(poll, 2200); }
    };
    timer = window.setTimeout(poll, 1200);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [task.id, selectedPlanId, shouldPoll, busy]);

  async function execute(action: PendingPlanAction) {
    if (busy || task.status === 'archived' && action.action !== 'cancel') return;
    setBusy(action.action); setError(''); setNotice('');
    try {
      // 启动和恢复必须先记住原请求；未知结果只回读，不换键重发。
      sessionStorage.setItem(storageKey, JSON.stringify(action)); setPending(action);
      if (action.action === 'create') {
        const result = await api.createExecutionPlan(task.id, action.input);
        updateTask.current(result.task);
        if (!mounted.current) return;
        setPlanId(result.plan.id); setNotice('已固定两端源码、交付对象与配方。尚未启动执行。');
      } else if (action.action === 'cancel') {
        await api.cancelExecutionPlan(task.id, action.planId, action.input);
        if (!mounted.current) return;
        setNotice('已取得停止请求回执，实际停止与资源归属仍以回读为准。');
      } else {
        const result = await api.runExecutionPlan(task.id, action.planId, action.action, action.input);
        updateTask.current(result.task);
        if (!mounted.current) return;
        setNotice('已取得执行尝试回执。逐目标结果、工件消费与占用以实际回读为准。');
      }
      clearSaved(storageKey); setPending(null); setReload(value => value + 1);
    } catch (cause) {
      if (!mounted.current) return;
      if (!unknownResponse(cause)) { clearSaved(storageKey); setPending(null); }
      setError(stage5Error(cause));
    } finally { if (mounted.current) setBusy(''); }
  }

  async function reconcile() {
    if (!pending || busy) return;
    if (pending.action === 'create') { await execute(pending); return; }
    setBusy('readback'); setError(''); setNotice('');
    const sequence = ++detailSequence.current;
    try {
      const [next, resources, nextTask] = await Promise.all([
        api.getExecutionPlan(task.id, pending.planId), api.getExecutionResources(), api.getTask(task.id),
      ]);
      if (!mounted.current || sequence !== detailSequence.current) return;
      acceptDetail(next); setClaims(resources.claims); updateTask.current(nextTask);
      setNotice('已核对原计划记录。原请求未确认或旧写入者未知时仍保持锁定，没有重发动作。');
    } catch (cause) { if (mounted.current) setError(stage5Error(cause)); }
    finally { if (mounted.current) setBusy(''); }
  }

  return <section className="execution-panel" aria-label="跨项目执行">
    <div className="panel-heading"><div><h2>跨项目执行</h2><p>按固定计划交接真实工件，逐目标核对执行与消费回执。</p></div>
      <button className="button" type="button" disabled={loading || Boolean(busy)} onClick={() => setReload(value => value + 1)}><RefreshCw size={16} />回读计划与占用</button></div>
    <div className="release-boundary"><strong>本机固定执行端 · 保守串行</strong><p>MarchingOn 生成契约工件，Conduit 原生 validate/diff 核对其中的流程与候选流程指纹。整份工件的消费指纹由 MarchingOn 适配层生成并重算，不是 Conduit 原生签署的工件或源码证明。</p><p>不会修改发布计划、提交确认或发起生产发布。远端资源未接通；费用没有计费来源，显示未核实。旧写入者未知时持续阻断冲突动作。</p></div>
    {loading ? <p className="engineering-boundary" role="status">正在读取计划…</p> : null}
    {error ? <p className="form-error release-message" role="alert">{error}</p> : null}
    {notice ? <p className="release-notice" role="status">{notice}</p> : null}
    {registryError ? <p className="form-error release-message" role="alert">{registryError}</p> : null}
    {pending ? <div className="uncertain-request" role="status"><strong>原请求结果待核对</strong><p>{pending.action === 'create' ? '使用同一请求标识核对已固定的计划。' : '只回读原计划；不重新启动、恢复或停止。'}<code>{pending.input.requestId}</code></p>
      <button className="button" type="button" disabled={Boolean(busy)} onClick={reconcile}>核对原请求</button></div> : null}

    <section className="engineering-section"><h3>1. 已登记项目与执行端</h3>
      <div className="execution-projects">{projects.map(project => <article className="record" key={project.id}><div className="record-heading"><h4>{project.name}</h4><span className="record-labels">固定检查</span></div>
        <dl className="engineering-facts"><div><dt>执行目标</dt><dd>{project.targetIds.join('、')}</dd></div><div><dt>执行端</dt><dd>{executors.find(item => item.id === project.executorId)?.name || project.executorId}</dd></div></dl>
        <ul className="release-limitations">{project.limitations.map(item => <li key={item}>{item}</li>)}</ul></article>)}</div>
      {!projects.length ? <p className="engineering-boundary">尚未读取到实际登记项目；不能用目录存在代替执行能力。</p> : null}
      <ClaimRecords claims={activeClaims} />
    </section>

    <section className="engineering-section"><h3>2. 固定工件交接计划</h3>
      <label className="form-field"><span>已登记配方</span><select value={recipe?.id || ''} disabled={locked} onChange={event => setRecipeId(event.target.value)}>{!recipes.length ? <option value="">尚无已登记配方</option> : null}{recipes.map(item => <option key={item.id} value={item.id}>{item.name || item.label || item.id}</option>)}</select></label>
      {recipe?.description ? <p className="form-description">{recipe.description}</p> : null}
      <label className="form-field"><span>配方登记的历史只读 Conduit 交付</span><select value={selectedDelivery} disabled={locked} onChange={event => setDeliveryId(event.target.value)}>{!registeredDeliveries.length ? <option value="">配方尚无已登记交付</option> : null}{registeredDeliveries.map(item => <option key={item.id} value={item.id}>{item.title} · {item.id.slice(0, 12)}</option>)}</select></label>
      <p className="engineering-boundary">只对明确登记的历史观察交付核对契约。该对象不代表本任务已发布。</p>
      <button className="button" type="button" disabled={locked || Boolean(registryError) || !recipe || !selectedDelivery} onClick={() => execute({ action: 'create', input: { version: task.version, requestId: crypto.randomUUID(), recipeId: recipe!.id, deliveryId: selectedDelivery } })}>固定执行计划</button>
      {plans.length ? <label className="form-field release-selector"><span>查看已固定计划</span><select value={selectedPlanId} disabled={Boolean(busy)} onChange={event => setPlanId(event.target.value)}>{plans.map(item => <option key={item.id} value={item.id}>{formatTime(item.createdAt)} · {item.digest.slice(0, 12)} · {factLabel(item.status)}{item.stale ? ' · 已过期' : ''}</option>)}</select></label> : <EmptyState title="还没有跨项目计划">选择已登记配方与明确交付对象后，服务端固定两端版本和执行范围。</EmptyState>}
      {plan ? <><div className="record-heading"><strong>计划 {plan.digest.slice(0, 12)}</strong><FactStatus state={plan.status} /></div>
        <p className="engineering-boundary">{plan.stale ? '任务或固定输入已变化，旧计划不能启动新动作。' : `任务范围修订 ${plan.scopeVersion}`} · 绑定交付 <code>{plan.deliveryId}</code></p>
        <details className="engineering-details"><summary>两端固定源码与计划指纹</summary><p><code>{plan.digest}</code></p>{plan.sources.map(source => <article className="record" key={source.targetId}><h4>{source.projectKey} / {source.targetId}</h4><dl className="engineering-facts"><div><dt>基线方式</dt><dd>{source.baselineMode}</dd></div><div><dt>Git 提交</dt><dd><code>{source.head || '无 HEAD，使用内容基线'}</code></dd></div><div><dt>完整内容指纹</dt><dd><code>{source.digest}</code></dd></div><div><dt>纳入范围的未提交路径</dt><dd>{source.dirty.length} 项，保留原现场</dd></div></dl></article>)}</details>
        <ul className="release-limitations">{plan.blockers.map(item => <li key={item}>{item}</li>)}</ul>
        <div className="engineering-actions"><button className="button primary" type="button" disabled={locked || !detailReady || !plan.canRun} onClick={() => execute({ action: 'run', planId: plan.id, input: { version: task.version, requestId: crypto.randomUUID() } })}><Play size={16} />运行固定计划</button>
          <button className="button" type="button" disabled={locked || !detailReady || !plan.canRecover} onClick={() => execute({ action: 'recover', planId: plan.id, input: { version: task.version, requestId: crypto.randomUUID() } })}><RefreshCw size={16} />核实后恢复未完成步骤</button>
          {plan.canCancel ? <button className="button" type="button" disabled={Boolean(busy) || Boolean(pending)} onClick={() => execute({ action: 'cancel', planId: plan.id, input: { version: task.version, requestId: crypto.randomUUID() } })}><Square size={16} />停止自有执行</button> : null}</div>
      </> : null}
    </section>

    <section className="engineering-section"><h3>3. 逐目标执行与工件回执</h3>
      {detail?.plan.id === selectedPlanId ? <>
        {detail.attempts.length ? detail.attempts.map(attempt => <article className="record execution-attempt" key={attempt.id}>
          <div className="record-heading"><h4>执行尝试 · {formatTime(attempt.createdAt)}</h4><FactStatus state={attempt.status} /></div>
          <p className="record-labels">请求 <code>{attempt.requestId}</code>{attempt.resumeOfAttemptId ? <span>恢复自 <code>{attempt.resumeOfAttemptId}</code></span> : null}</p>
          {attempt.error ? <p className="form-error">{attempt.error}</p> : null}
          <ol className="execution-steps">{attempt.steps.map(step => {
            const definition = detail.plan.steps.find(item => item.key === step.stepKey);
            return <li key={step.stepKey}><div className="record-heading"><h4>{stepNames[step.stepKey] || step.stepKey}</h4><FactStatus state={step.status} /></div>
              <p className="record-labels"><span>{definition?.projectKey || '项目未知'}</span><span>{definition?.targetId || '目标未知'}</span><span>{definition?.actionId || '动作未知'}</span></p>
              <p className="engineering-boundary">依赖：{definition?.needs.length ? definition.needs.join('、') : '无前置'} · {step.status === 'running' ? '本机正在执行' : ['queued', 'blocked'].includes(step.status) && !step.reusedFromAttemptId ? '尚未启动' : `执行已停止：${step.ownerKnownStopped ? '已核实' : '未核实'}`}</p>
              {step.reusedFromAttemptId ? <p className="engineering-boundary">复用已核实成功工件，来自尝试 <code>{step.reusedFromAttemptId}</code></p> : null}
              {step.error ? <p className="form-error">{step.error}</p> : null}
              <dl className="engineering-facts"><div><dt>实际消费指纹</dt><dd>{step.consumed.length ? step.consumed.map(item => <code key={item.artifactId || item.digest}>{item.digest}<br /></code>) : '尚无消费回执'}</dd></div><div><dt>实际产出指纹</dt><dd>{step.produced.length ? step.produced.map(item => <code key={item.artifactId || item.digest}>{item.digest}<br /></code>) : '尚无产出回执'}</dd></div><div><dt>回执标识</dt><dd><code>{step.receiptId || '尚未取得'}</code></dd></div></dl>
              {step.log ? <details className="engineering-details"><summary>查看固定检查日志</summary><pre className="engineering-log">{step.log}</pre></details> : null}
            </li>;
          })}</ol>
          <p className="engineering-boundary">实际耗时：{attempt.usage?.durationMs == null ? '未取得' : `${Math.round(attempt.usage.durationMs / 1000)} 秒`} · 费用：{attempt.usage?.cost == null ? '未接入计费来源' : attempt.usage.cost}</p>
        </article>) : <p className="engineering-boundary">尚未登记执行尝试。固定计划不代表已运行。</p>}
        <ClaimRecords claims={detail.claims} />
      </> : <p className="engineering-boundary">请选择计划，读取各目标的真实尝试与回执。</p>}
    </section>
  </section>;
}

function ClaimRecords({ claims }: { claims: ExecutionClaim[] }) {
  return claims.length ? <div className="execution-claims"><h4>资源占用记录</h4>{claims.map(claim => <article className="record" key={claim.id}><div className="record-heading"><strong>{claim.resourceKey}</strong><FactStatus state={claim.state} /></div>
    <dl className="engineering-facts"><div><dt>所属任务</dt><dd><code>{claim.taskId}</code></dd></div><div><dt>所属计划或操作</dt><dd><code>{claim.planId || claim.operationId || '未返回'}</code></dd></div><div><dt>执行实例</dt><dd><code>{claim.ownerInstanceId}</code></dd></div><div><dt>最近观测</dt><dd>{formatTime(claim.lastObservedAt)}</dd></div></dl>
    {claim.state === 'unknown' ? <p className="form-error">旧写入者状态未知。只回读原运行；时间经过或 PID 不存在都不能代替停止证明。</p> : null}
    {claim.releaseEvidence ? <details className="engineering-details"><summary>释放依据</summary><pre className="engineering-log">{typeof claim.releaseEvidence === 'string' ? claim.releaseEvidence : JSON.stringify(claim.releaseEvidence, null, 2)}</pre></details> : null}
  </article>)}</div> : null;
}
