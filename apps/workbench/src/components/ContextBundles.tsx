import { useEffect, useRef, useState } from 'react';
import { ArrowRight, ChevronRight, FileSearch, Package, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../api';
import { projectKey } from '../project-scope';
import type { ContextTargetOptions } from '../../contracts/context-targets.ts';
import type { ApplyContextAssemblyInput, Bundle, BundleSource, ContextAssembly, ContextSource, ContextSourceKind, ContextSourceReason, CreateContextAssemblyInput, Task } from '../types';
import { EmptyState, formatTime } from './shared';

type PendingAssembly =
  | { action: 'prepare'; input: CreateContextAssemblyInput }
  | { action: 'apply'; assemblyId: string; input: ApplyContextAssemblyInput };
const pendingKey = (taskId: string) => projectKey(`marchingon.pending-context.v1.${taskId}`);
const groups: Array<{ kind: Exclude<ContextSourceKind, 'documentation'>; title: string; caption: string }> = [
  { kind: 'code', title: '相关代码', caption: '需求匹配与静态引用' },
  { kind: 'rules', title: '适用规范', caption: '仓库与目录约定' },
  { kind: 'tests', title: '验证入口', caption: '发现入口，尚未执行' },
  { kind: 'release', title: '发布入口', caption: '发现入口，尚未授权' },
];
const reasonNames: Record<string, string> = {
  lexical: '需求文本命中', keyword: '需求文本命中', 'query-match': '需求文本命中',
  import: '静态导入', 'static-import': '静态导入', 'local-import': '静态导入',
  scope: '目录适用规范', 'ancestor-rule': '目录适用规范', 'applicable-rule': '目录适用规范',
  test: '验证关联', 'test-reference': '验证引用', release: '发布定义',
  'http-route': 'HTTP 路径匹配', 'api-route': 'API 路径匹配', 'symbol-reference': '符号引用',
  'project-entry': '项目入口', 'registered-entry': '登记入口',
  'applicable-project-rule': '适用于相关代码的项目规范', 'registered-project-entry': '登记项目入口',
  reexport: '静态转出', 'named-reexport': '命名转出引用',
  'api-client-contract': '客户端与接口契约的候选关联', 'controller-contract': '控制器与接口契约的候选关联',
  'http-route-reference': 'HTTP 路径引用', 'intent-heuristic': '通用意图词扩展', 'user-imported': '接入时显式选取',
};

function readPending(taskId: string): PendingAssembly | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(pendingKey(taskId)) || 'null');
    if (!value || !Number.isSafeInteger(value.input?.version) || value.input.version < 1 || typeof value.input.requestId !== 'string') return null;
    if (value.action === 'prepare' && typeof value.input.targetId === 'string') return value;
    if (value.action === 'apply' && typeof value.assemblyId === 'string') return value;
    return null;
  } catch { return null; }
}

function clearPending(taskId: string, requestId: string) {
  try {
    if (readPending(taskId)?.input.requestId === requestId) sessionStorage.removeItem(pendingKey(taskId));
  } catch {
    // 已确认的回执不因浏览器存储清理失败而失效。
  }
}

const bytesLabel = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : '读取资料失败。';
const rangesLabel = (source: BundleSource) => source.locator?.ranges.map(range =>
  range.startLine === range.endLine ? `${range.startLine}` : `${range.startLine}–${range.endLine}`).join('、');

export function ContextBundles({ task, materialsOnly = false, onReviewProject, onTaskUpdated, onOpenAgent, onReturnToEngineering }: {
  materialsOnly?: boolean;
  task: Task; onReviewProject: () => void; onTaskUpdated: (task: Task) => void; onOpenAgent?: () => void; onReturnToEngineering?: (bundleId: string) => void;
}) {
  const [sources, setSources] = useState<ContextSource[]>([]);
  const [bundles, setBundles] = useState<Bundle[]>([]);
  const [options, setOptions] = useState<ContextTargetOptions | null>(null);
  const [selectedTargetId, setTargetId] = useState('');
  const currentOptions = options?.taskId === task.id && options.taskVersion === task.version ? options : null;
  const targets = currentOptions?.targets ?? [];
  const readiness = currentOptions?.readiness;
  const targetId = readiness?.kind === 'inherited' ? readiness.targetId : selectedTargetId;
  const [assemblies, setAssemblies] = useState<ContextAssembly[]>([]);
  const [selectedAssemblyId, setSelectedAssemblyId] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<'prepare' | 'apply' | null>(null);
  const [pending, setPending] = useState<PendingAssembly | null>(() => readPending(task.id));
  const [error, setError] = useState('');
  const [loadErrors, setLoadErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [conflict, setConflict] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    setLoading(true);
    Promise.allSettled([
      api.listContextSources(controller.signal), api.listBundles(task.id, controller.signal),
      api.getContextTargets(task.id, controller.signal), api.listContextAssemblies(task.id, controller.signal),
    ]).then(([sourceResult, bundleResult, targetResult, assemblyResult]) => {
      if (!current) return;
      const failures: string[] = [];
      if (sourceResult.status === 'fulfilled') {
        setSources(sourceResult.value);
        setSelected(ids => ids.filter(id => sourceResult.value.some(source => source.id === id && source.available)));
      } else failures.push(`登记资料：${messageOf(sourceResult.reason)}`);
      if (bundleResult.status === 'fulfilled') setBundles(bundleResult.value);
      else failures.push(`历史快照：${messageOf(bundleResult.reason)}`);
      if (targetResult.status === 'fulfilled' && targetResult.value.taskVersion === task.version) {
        setOptions(targetResult.value);
        setTargetId(id => targetResult.value.targets.some(target => target.id === id && target.available) ? id : '');
      } else {
        setOptions(null);
        setTargetId('');
        failures.push(`装配项目：${targetResult.status === 'rejected' ? messageOf(targetResult.reason) : '任务修订已变化，请刷新并核对。'}`);
      }
      if (assemblyResult.status === 'fulfilled') {
        setAssemblies(assemblyResult.value);
        setSelectedAssemblyId(id => assemblyResult.value.some(assembly => assembly.id === id) ? id : assemblyResult.value[0]?.id || '');
      } else failures.push(`装配记录：${messageOf(assemblyResult.reason)}`);
      setLoadErrors(failures);
      setLoading(false);
    });
    return () => { current = false; controller.abort(); };
  }, [task.id, task.version, revision]);

  const blocked = loading || saving || busy !== null;
  const selectedTarget = targets.find(target => target.id === targetId);
  const unavailableTargets = targets.filter(target => !target.available);
  const canAssemble = readiness?.kind === 'inherited' || readiness?.kind === 'select';
  const selectedAssembly = assemblies.find(assembly => assembly.id === selectedAssemblyId);
  const putAssembly = (assembly: ContextAssembly) => {
    setAssemblies(records => [assembly, ...records.filter(item => item.id !== assembly.id)]);
    setSelectedAssemblyId(assembly.id);
  };

  async function refresh() {
    setLoading(true);
    try {
      const latest = await api.getTask(task.id);
      if (!mounted.current) return;
      onTaskUpdated(latest);
      setConflict(false);
      setRevision(value => value + 1);
    } catch (cause) {
      if (!mounted.current) return;
      setError(messageOf(cause));
      setLoading(false);
    }
  }

  async function perform(operation: PendingAssembly) {
    if (busy) return;
    setBusy(operation.action);
    setError('');
    setNotice('');
    let dispatched = false;
    try {
      // 请求标识先落在会话中，才能在切换页面或回执丢失后核对同一次操作。
      sessionStorage.setItem(pendingKey(task.id), JSON.stringify(operation));
      dispatched = true;
      if (operation.action === 'prepare') {
        const result = await api.createContextAssembly(task.id, operation.input);
        clearPending(task.id, operation.input.requestId);
        if (!mounted.current) return;
        putAssembly(result.assembly);
        setNotice('已为当前需求准备资料。请核对命中依据和缺口，再保存为上下文包。');
      } else {
        const result = await api.applyContextAssembly(task.id, operation.assemblyId, operation.input);
        clearPending(task.id, operation.input.requestId);
        onTaskUpdated(result.task);
        if (!mounted.current) return;
        putAssembly(result.assembly);
        setBundles(records => [result.bundle, ...records.filter(item => item.id !== result.bundle.id)]);
        if (onReturnToEngineering) onReturnToEngineering(result.bundle.id);
        else setNotice(onOpenAgent ? '上下文包已保存。可前往 Agent 页签，用这份固定资料启动分析。' : '上下文包已保存，可在外部 Agent 中按任务 ID 接续。');
      }
      setPending(null);
      setConflict(false);
    } catch (cause) {
      if (!mounted.current) return;
      setError(!dispatched ? '浏览器无法保存请求标识，本次操作尚未发出。请允许此页面的会话存储后重试。' : messageOf(cause));
      const uncertain = dispatched && (!(cause instanceof ApiError) || cause.status === 0 || cause.status >= 500 || cause.code === 'INVALID_RESPONSE');
      if (uncertain) setPending(operation);
      else { clearPending(task.id, operation.input.requestId); setPending(null); }
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally { if (mounted.current) setBusy(null); }
  }

  async function createManual() {
    if (saving || !selected.length) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const { task: updated, bundle } = await api.createBundle(task.id, { version: task.version, sourceIds: selected });
      onTaskUpdated(updated);
      if (!mounted.current) return;
      setBundles(records => [bundle, ...records.filter(item => item.id !== bundle.id)]);
      setNotice('上下文包已保存。后续分析将引用这份固定快照。');
    } catch (cause) {
      if (!mounted.current) return;
      setError(messageOf(cause));
      setConflict(cause instanceof ApiError && cause.status === 409);
    } finally { if (mounted.current) setSaving(false); }
  }

  const targetLabel = materialsOnly ? '资料版本' : '项目';
  return <section className="bundle-section" aria-labelledby="bundle-heading">
    <div className="panel-heading"><div><h2 id="bundle-heading">为需求准备上下文</h2><p>{materialsOnly ? '从当前项目的只读资料中查找与任务相关的内容。' : '从任务目标出发，自动查找相关代码、规范、验证与发布入口。'}</p></div>
      <button className="button" type="button" disabled={blocked} onClick={() => void refresh()}><RefreshCw size={15} />刷新资料</button>
    </div>
    <div className="context-prepare">
      <p className="context-query-label">本次需求</p><p className="context-query">{task.title}</p>
      <div className="context-prepare-controls">
        {task.projectBinding ? <div className="setup-inherited-field"><span>已继承项目资料范围</span><strong>{targets[0]?.name ?? task.projectBinding.setupId}</strong><small>来自项目配置 v{task.projectBinding.revision}</small></div>
          : <label className="form-field"><span>{materialsOnly ? '只读资料版本' : '资料所在项目'}</span><select value={targetId} onChange={event => setTargetId(event.target.value)}
            disabled={blocked || Boolean(pending) || readiness?.kind !== 'select'}>
            <option value="">{loading ? `正在核对${targetLabel}…` : readiness?.kind === 'select' ? `请选择与任务匹配的${targetLabel}`
              : readiness?.kind === 'blocked' ? `暂无可用${targetLabel}` : `${targetLabel}待核实`}</option>
            {targets.map(target => <option key={target.id} value={target.id} disabled={!target.available}>{target.name}{!target.available ? ' · 不可用' : ''}</option>)}
          </select></label>}
        <button className="button primary" type="button" disabled={blocked || Boolean(pending) || conflict || task.status === 'archived' || !canAssemble || !selectedTarget?.available}
          onClick={() => void perform({ action: 'prepare', input: { version: task.version, targetId, requestId: crypto.randomUUID() } })}>
          <FileSearch size={16} />{busy === 'prepare' ? '正在查找相关资料…' : '为此需求准备上下文'}
        </button>
      </div>
      {!loading && readiness && readiness.kind !== 'inherited' ? <div role="status">
        <p className="form-hint">{readiness.message}</p>
        {readiness.kind === 'blocked' || !task.projectBinding ? <button className="text-button" type="button" onClick={onReviewProject}>{task.projectBinding ? '查看生效配置' : '查看项目接入'}</button> : null}
      </div> : null}
      {!task.projectBinding && unavailableTargets.length ? <details className="context-scope"><summary>查看不可用的登记目标</summary>
        <ul>{unavailableTargets.map(target => <li key={target.id}>{target.error ?? `${target.name} · 当前不可用`}</li>)}</ul>
      </details> : null}
      {canAssemble ? <p className="form-hint">使用任务标题、目标、验收和补充上下文；无需逐项选文件。此步骤只读取登记范围，尚未启动 Agent。</p> : null}
      {selectedTarget ? <details className="context-scope"><summary>查看项目检索范围</summary>
        <p className="source-path">{selectedTarget.scope.join('、')}</p>
        <p>只发现资料及静态关系；不执行仓库命令，不代表测试通过或发布就绪。</p>
      </details> : null}
    </div>
    {loading ? <p className="context-loading" role="status">正在读取资料和历史记录…</p> : null}
    {notice ? <p className="inline-notice" role="status">{notice}</p> : null}
    {loadErrors.length ? <div className="form-error" role="alert">{loadErrors.map(item => <p key={item}>{item}</p>)}<button className="text-button" type="button" disabled={blocked} onClick={() => void refresh()}>重新读取</button></div> : null}
    {error ? <div className="form-error" role="alert"><p>{error}</p>{conflict ? <p>已有记录已保留。请刷新并核对变化，必要时重新准备资料。</p> : null}<button className="text-button" type="button" disabled={blocked} onClick={() => void refresh()}>刷新并核对</button></div> : null}
    {pending ? <div className="uncertain-request" role="status"><p>{pending.action === 'prepare' ? '准备资料' : '保存快照'}的结果尚未确认。使用同一请求核对，避免创建重复记录。</p><button className="button" type="button" disabled={blocked} onClick={() => void perform(pending)}>核对同一次{pending.action === 'prepare' ? '装配' : '保存'}请求</button></div> : null}
    {assemblies.length ? <div className="context-results">
      <div className="context-results-heading"><h3>装配结果</h3>{assemblies.length > 1 ? <label className="context-history-select"><span className="sr-only">选择装配记录</span><select value={selectedAssemblyId} onChange={event => setSelectedAssemblyId(event.target.value)} disabled={blocked}>
        {assemblies.map(assembly => <option key={assembly.id} value={assembly.id}>{formatTime(assembly.createdAt)}{assembly.stale ? ' · 已变化' : assembly.bundleId ? ' · 已保存' : ' · 待核对'}</option>)}
      </select></label> : null}</div>
      {selectedAssembly ? <AssemblyResult assembly={selectedAssembly} disabled={blocked || Boolean(pending) || conflict} saving={busy === 'apply'}
        onApply={() => void perform({ action: 'apply', assemblyId: selectedAssembly.id, input: { version: task.version, requestId: crypto.randomUUID() } })}
        onOpenAgent={onOpenAgent} onReturnToEngineering={onReturnToEngineering} /> : null}
    </div> : !loading && !loadErrors.length ? <p className="context-empty">准备完成后，这里会显示资料依据和未找到的内容。</p> : null}
    <details className="context-manual">
      <summary>手工选择登记资料<span className="source-detail">高级入口 · 保留原有打包方式</span></summary>
      <fieldset className="source-picker" disabled={blocked || Boolean(pending)}>
        <legend>选择登记资料</legend>
        {sources.map(source => <label className={`source-option${!source.available ? ' unavailable' : ''}`} key={source.id}>
          <input type="checkbox" checked={selected.includes(source.id)} disabled={!source.available}
            onChange={event => setSelected(ids => event.target.checked ? [...ids, source.id] : ids.filter(id => id !== source.id))} />
          <span><strong>{source.title}</strong><span className="source-path">{source.path}</span>
            <span className="source-detail">{source.origin === 'workspace' ? 'workspace 来源 · ' : '项目资料 · '}{source.available ? `${bytesLabel(source.bytes ?? 0)} · 指纹 ${source.sha256?.slice(0, 12)}` : `不可用：${source.error || '无法读取'}`}</span>
          </span>
        </label>)}
      </fieldset>
      <p className="form-hint bundle-consent">所选资料的正文、目标、验收和补充上下文会进入固定快照。{onOpenAgent ? '启动 Agent 后发送给已配置模型。' : '保存不会启动 Agent。'}资料存在不代表已核实。</p>
      <div className="bundle-actions"><button className="button" type="button" disabled={blocked || Boolean(pending) || !selected.length || conflict} onClick={() => void createManual()}><Package size={16} />{saving ? '正在保存快照…' : '创建手工上下文包'}</button><span>已选 {selected.length} 项</span></div>
    </details>
    <div className="bundle-history"><h3>已保存的快照</h3>
      {bundles.length ? bundles.map(bundle => <BundleRecord key={bundle.id} bundle={bundle} currentScope={task.scopeVersion} />)
        : <EmptyState title="还没有上下文包">先为需求准备资料，核对后保存。{onOpenAgent ? '再前往 Agent 页签启动分析。' : '可在外部 Agent 中引用已保存的资料。'}</EmptyState>}
    </div>
  </section>;
}

function AssemblyResult({ assembly, disabled, saving, onApply, onOpenAgent, onReturnToEngineering }: {
  assembly: ContextAssembly; disabled: boolean; saving: boolean; onApply: () => void; onOpenAgent?: () => void; onReturnToEngineering?: (bundleId: string) => void;
}) {
  const size = assembly.sources.reduce((total, source) => total + source.bytes, 0);
  const supportingDocs = assembly.sources.filter(source => source.kind === 'documentation');
  return <div className="context-assembly">
    <div className="context-result-meta"><span>{formatTime(assembly.createdAt)} · {assembly.sources.length} 项 · {bytesLabel(size)}</span><span className={`result ${assembly.stale ? 'result-unverified' : ''}`}>{assembly.stale ? '依据已变化' : assembly.bundleId ? '已保存为包' : '待核对并保存'}</span></div>
    {assembly.staleReasons.length ? <ul className="warning-list">{assembly.staleReasons.map((reason, index) => <li key={index}>{reason.message}</li>)}</ul> : null}
    <div className="context-category-grid">{groups.map(group => {
      const count = assembly.sources.filter(source => source.kind === group.kind).length;
      return <div key={group.kind} className={`context-category-summary${!count ? ' context-category-missing' : ''}`}><strong>{group.title}</strong><span>{count ? `${count} 项候选` : '未找到'}</span><small>{group.caption}</small></div>;
    })}</div>
    {assembly.gaps.length ? <div className="context-gaps"><h4>还需要核实</h4><ul>{assembly.gaps.map((gap, index) => <li key={index}>{groups.find(group => group.kind === gap.kind)?.title ? `${groups.find(group => group.kind === gap.kind)?.title}：` : ''}{gap.reason}</li>)}</ul></div> : null}
    <div className="context-evidence">{groups.map(group => {
      const sources = assembly.sources.filter(source => source.kind === group.kind);
      const coverage = assembly.coverage[group.kind];
      return <details className="context-category" key={group.kind}>
        <summary><ChevronRight size={16} /><span>{group.title}</span><span className="source-detail">{sources.length ? `${sources.length} 项候选 · 查看依据` : '未找到可用资料'}</span></summary>
        {coverage?.note ? <p className="form-hint">{coverage.note}</p> : null}
        {sources.length ? sources.map(source => <ContextSourceEvidence key={source.id} source={source} />)
          : <p className="form-hint">当前登记范围没有可靠命中。可补充任务描述，或在下方记录已知入口后重新准备。</p>}
      </details>;
    })}{supportingDocs.length ? <details className="context-category"><summary><ChevronRight size={16} /><span>补充资料</span><span className="source-detail">{supportingDocs.length} 项</span></summary>{supportingDocs.map(source => <ContextSourceEvidence key={source.id} source={source} />)}</details> : null}</div>
    <details className="context-scope"><summary>检索范围与限制</summary>
      <p>{assembly.coverageFreshness === 'frozen-at-application' ? '检索覆盖固定于保存时；当前回读核对登记配置和已选来源。未选资料的变化不会自动加入旧快照。' : '已重新核对需求和完整检索范围；保存时还会再次检查。'}</p>
      {assembly.warnings.length ? <ul>{assembly.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul> : null}
      <dl className="context-diagnostics">
        <div><dt>读取文件</dt><dd>{assembly.diagnostics.scannedFiles}</dd></div>
        <div><dt>扫描覆盖</dt><dd>{assembly.diagnostics.truncated ? '已达到扫描上限，覆盖不完整' : '已完成登记范围扫描'}</dd></div>
        <div><dt>入包范围</dt><dd>{assembly.diagnostics.selectionTruncated ? '候选超出预算，已截取部分资料' : '已保留选中资料'}</dd></div>
        <div><dt>资料指纹</dt><dd><code>{assembly.digest}</code></dd></div>
      </dl>
      {assembly.diagnostics.skipped.length ? <p>有 {assembly.diagnostics.skipped.length} 项因范围或读取规则未纳入。</p> : null}
      {assembly.diagnostics.unresolved.length ? <p>有 {assembly.diagnostics.unresolved.length} 处引用尚未解析，不能据此认定调用链完整。</p> : null}
    </details>
    <p className="form-hint bundle-consent">保存后固定以上摘录和当前任务信息。启动 Agent 时发送给已配置模型；资料中的命令不会在此执行。</p>
    <div className="bundle-actions">{assembly.bundleId ? <><span>已关联上下文包 {assembly.bundleId.slice(0, 8)}</span>{onReturnToEngineering && !assembly.stale ? <button type="button" className="button" disabled={disabled} onClick={() => onReturnToEngineering(assembly.bundleId!)}>使用此包并返回检查<ArrowRight size={15} /></button> : null}{onOpenAgent ? <button type="button" className="button" onClick={onOpenAgent}>前往 Agent 分析<ArrowRight size={15} /></button> : null}</>
      : <button type="button" className="button primary" disabled={disabled || !assembly.canApply || assembly.stale} onClick={onApply}><Package size={16} />{saving ? '正在保存固定快照…' : onReturnToEngineering ? '保存并返回检查' : '保存为上下文包'}</button>}</div>
    {!assembly.canApply && !assembly.bundleId && !assembly.stale ? <p className="run-warning">当前结果不满足保存条件，请核对资料缺口后重新准备。</p> : null}
  </div>;
}

function ContextSourceEvidence({ source }: { source: BundleSource }) {
  return <article className="context-source">
    <h4>{source.path}</h4><p className="source-detail">{rangesLabel(source) ? `原文件第 ${rangesLabel(source)} 行 · ` : ''}{bytesLabel(source.bytes)} · 原文件指纹 {(source.fileSha256 || source.sha256).slice(0, 12)}</p>
    {source.reasons?.length ? <ul className="context-reasons">{source.reasons.map((reason, index) => <li key={index}><SourceReason reason={reason} /></li>)}</ul> : null}
    <details className="source-snapshot"><summary>查看本次摘录</summary><pre role="region" tabIndex={0} aria-label={`${source.path} 的资料摘录`}>{source.content}</pre></details>
  </article>;
}

function SourceReason({ reason }: { reason: ContextSourceReason }) {
  return <>{reason.detail || reasonNames[reason.kind] || `检索依据：${reason.kind}`}{reason.terms?.length ? ` · ${reason.terms.join('、')}` : ''}{reason.viaPath ? <span className="source-detail">关联来源：{reason.viaPath}{reason.strength === 'candidate' ? ' · 候选关系，待核实' : ''}</span> : null}</>;
}

export function BundleRecord({ bundle, currentScope }: { bundle: Bundle; currentScope: number }) {
  const stale = bundle.stale || bundle.scopeVersion !== currentScope;
  return <details className="bundle-record">
    <summary><ChevronRight size={16} aria-hidden="true" /><span><strong>{bundle.assembly ? '自动装配包' : '上下文包'} · {formatTime(bundle.createdAt)}</strong><span className="source-detail">{bundle.sources.length} 项资料 · 范围修订 {bundle.scopeVersion} · {bundle.digest.slice(0, 12)}</span></span><span className={`result ${stale ? 'result-unverified' : ''}`}>{stale ? '依据已过期' : '已保存'}</span></summary>
    <div className="bundle-content"><p className="form-hint">快照保存后不会自动更新。运行开始和结果回读时会重新核对来源。</p><p className="hash-line">SHA-256 <code>{bundle.digest}</code></p>
      {bundle.staleReasons?.length ? <ul className="warning-list">{bundle.staleReasons.map((reason, index) => <li key={index}>{reason.message}</li>)}</ul> : stale ? <p className="run-warning">任务范围已变化，请根据当前需求重新准备资料。</p> : null}
      <h4>当时的任务、目标与验收</h4><p className="preserve-lines">{bundle.taskSnapshot.title}</p><p className="preserve-lines">{bundle.taskSnapshot.goal || '尚未填写目标'}</p><p className="preserve-lines">{bundle.taskSnapshot.acceptance || '尚未填写验收'}</p>
      {bundle.taskSnapshot.contexts.length ? <div className="snapshot-contexts"><h4>当时补充的上下文</h4>{bundle.taskSnapshot.contexts.map(context => <section key={context.id}><h5>{context.title}</h5><p className="source-path">{context.source}</p><p className="preserve-lines">{context.notes || '未补充说明'}</p></section>)}</div> : null}
      {bundle.warnings.length ? <ul className="warning-list">{bundle.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul> : null}
      {bundle.sources.map(source => <details className="source-snapshot" key={source.id}><summary>{source.title}<span className="source-detail">{source.sha256.slice(0, 12)}</span></summary>
        <p className="source-path">{source.path}{rangesLabel(source) ? ` · 第 ${rangesLabel(source)} 行` : ''}</p><pre role="region" tabIndex={0} aria-label={`${source.path} 的固定资料`}>{source.content}</pre></details>)}
    </div>
  </details>;
}
