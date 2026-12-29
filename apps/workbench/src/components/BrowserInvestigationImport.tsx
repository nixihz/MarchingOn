import { useEffect, useState } from 'react';
import { browserVerificationApi, type BrowserVerificationReport } from '../implementation-api';
import type { Incident, IncidentData, ImportBrowserInvestigationInput, Task } from '../types';
import { formatTime } from './shared';

const recipe = (report: BrowserVerificationReport) =>
  report.scenarioId === 'demo-list-recovery' ? 'demo-list-recovery' : 'demo-mobile-390';
const scenarioLabel = (report: BrowserVerificationReport) =>
  report.scenarioId === 'demo-list-recovery' ? '列表失败恢复' : '390px 页面布局';

export function BrowserInvestigationImport({ task, incident, data, disabled, onSave }: {
  task: Task; incident: Incident; data: IncidentData; disabled: boolean;
  onSave: (input: ImportBrowserInvestigationInput) => void;
}) {
  const [kind, setKind] = useState<ImportBrowserInvestigationInput['kind']>('reproduction');
  const [reports, setReports] = useState<BrowserVerificationReport[]>([]);
  const [reportId, setReportId] = useState('');
  const [baselineId, setBaselineId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError('');
    const taskIds = [...new Set([task.id, incident.originTaskId])];
    Promise.allSettled(taskIds.map(id => browserVerificationApi.list(id, controller.signal))).then(results => {
      if (controller.signal.aborted) return;
      const values: BrowserVerificationReport[] = [];
      const failures: string[] = [];
      for (const result of results) {
        if (result.status === 'fulfilled') values.push(...result.value);
        else failures.push(result.reason instanceof Error ? result.reason.message : '读取实测报告失败。');
      }
      setReports(values); setError(failures.join(' ')); setLoading(false);
    });
    return () => controller.abort();
  }, [task.id, incident.originTaskId, task.scopeVersion, reload]);
  const candidates = reports.filter(report => {
    if (!['succeeded', 'failed'].includes(report.status) || report.outcome === 'unknown') return false;
    return kind === 'reproduction'
      ? report.taskId === incident.originTaskId && report.revisionId === incident.originRevisionId && report.outcome === 'failed'
      : report.taskId === task.id && report.revisionId !== incident.originRevisionId && !report.stale;
  });
  const selected = candidates.find(report => report.id === reportId) || candidates[0];
  const baselines = data.investigations.filter(item => item.incidentId === incident.id && item.kind === 'reproduction'
    && item.scopeVersion === incident.scopeVersion && item.outcome === 'reproduced' && selected && item.recipeId === recipe(selected));
  const baseline = baselines.find(item => item.id === baselineId) || baselines[0];
  const blocked = disabled || loading || Boolean(error) || incident.status !== 'open';
  return <form className="engineering-form" onSubmit={event => {
    event.preventDefault();
    if (blocked || !selected || (kind === 'repair-validation' && !baseline)) return;
    onSave({ version: task.version, requestId: crypto.randomUUID(), kind, reportId: selected.id,
      ...(kind === 'repair-validation' && baseline ? { baselineEvidenceId: baseline.id } : {}) });
  }}>
    <div className="panel-heading"><div><h4>引用本机浏览器实测</h4><p>选择已执行的报告，系统核对原清单、源码、构建与截图，不需要手填结果或指纹。</p></div>
      <button type="button" className="button" disabled={loading || disabled} onClick={() => setReload(value => value + 1)}>刷新实测报告</button>
    </div>
    {error ? <p className="form-error" role="alert">{error}</p> : null}
    <label className="form-field"><span>报告用途</span><select value={kind} disabled={blocked} onChange={event => {
      setKind(event.target.value as typeof kind); setReportId(''); setBaselineId('');
    }}><option value="reproduction">引用旧版失败报告，登记复现</option><option value="repair-validation">引用新版报告，核对原场景</option></select></label>
    <label className="form-field"><span>已完成的浏览器报告</span><select value={selected?.id || ''} disabled={blocked} onChange={event => setReportId(event.target.value)}>
      {!candidates.length ? <option value="">{loading ? '正在读取…' : kind === 'reproduction' ? '尚无原成果的完整失败报告' : '尚无新成果的完整实测报告'}</option> : null}
      {candidates.map(report => <option key={report.id} value={report.id}>{scenarioLabel(report)} · {report.outcome === 'passed' ? '通过' : '失败'} · {report.sourceDigest.slice(0, 8)} · {formatTime(report.finishedAt || report.createdAt)}</option>)}
    </select></label>
    {selected ? <>
      <dl className="engineering-facts"><div><dt>报告</dt><dd><code>{selected.id}</code></dd></div><div><dt>被测成果</dt><dd><code>{selected.revisionId}</code></dd></div>
        <div><dt>实际检查</dt><dd>{selected.checks.filter(check => check.passed).length} / {selected.checks.length} 项通过</dd></div><div><dt>被测产物</dt><dd><code>{selected.artifactDigest.slice(0, 16)}</code></dd></div></dl>
      <ul className="release-checks">{selected.checks.filter(check => !check.passed).map(check => <li key={check.id}><strong>{check.label}</strong><span className="result result-fail">失败</span></li>)}</ul>
      <div className="engineering-actions">{selected.screenshots.map(image => <a className="button" key={image.fileName} href={browserVerificationApi.artifact(selected.taskId, selected.id, image.fileName)} target="_blank" rel="noopener noreferrer">{image.label}</a>)}</div>
    </> : null}
    {kind === 'repair-validation' ? <label className="form-field"><span>对应的旧版复现依据</span><select value={baseline?.id || ''} disabled={blocked} onChange={event => setBaselineId(event.target.value)}>
      {!baselines.length ? <option value="">先为当前范围登记同场景的旧版复现</option> : null}
      {baselines.map(item => <option key={item.id} value={item.id}>{item.recipeId} · {formatTime(item.createdAt)} · {item.id.slice(0, 8)}</option>)}
    </select></label> : null}
    <p className="form-description">旧版须匹配原清单指定的固定构建。新版须来自当前任务的不同源码成果，并与旧报告使用同一场景。业务验收仍单独记录。</p>
    <button className="button primary" type="submit" disabled={blocked || !selected || (kind === 'repair-validation' && !baseline)}>
      {kind === 'reproduction' ? '引用报告并登记复现' : '引用报告并记录原场景复验'}
    </button>
  </form>;
}
