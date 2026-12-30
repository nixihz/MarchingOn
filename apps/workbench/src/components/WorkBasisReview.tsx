import { useCallback, useState } from 'react';
import type { ReferenceState, WorkBasis, WorkBasisChanges } from '../../contracts/work-records';
import { request } from '../api';
import { messages } from '../mono-model';
import { knowledgeLink, referenceChangeLabels } from '../knowledge-links';
import type { Task } from '../types';
import { requestId, useRead, useWrite, WriteStatus } from './reuse/shared';

export const basisLabel = (basis: WorkBasis) => `手册 v${basis.manualVersion} · ${basis.workflowId} v${basis.workflowVersion}`;
const describe = (reference: ReferenceState | null) => reference ?
  `${reference.summary} · 手册 v${reference.version} · ${reference.status === 'available' ? '原文可读' : messages[reference.status]}` : '无此引用';

export function WorkBasisReview({ task, writable, onUpdated }: { task: Task; writable: boolean; onUpdated: (task: Task) => void }) {
  const [open, setOpen] = useState(false);
  const read = useRead(useCallback(async (signal: AbortSignal) => {
    if (!open) return null;
    return (await request<{ changes: WorkBasisChanges }>(`/api/tasks/${task.id}/basis`, { signal })).changes;
  }, [open, task.id, task.version]));
  const write = useWrite(`work-basis:${task.id}`, async (_action, input) => {
    const { task: updated } = await request<{ task: Task }>('/api/work/records', { method: 'POST', body: JSON.stringify(input) });
    onUpdated(updated);
    read.reload();
  });
  const changes = read.data?.status === 'untracked' ? null : read.data;
  const review = changes?.review;
  const canSubmit = writable && review && (!review.recordId || review.choices.includes('adopt')) && !read.loading && !read.error && !write.busy && !write.pending;
  return <details className="work-history-disclosure" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>核对原依据与当前版本</summary>
    {open && <div className="work-attention">
      <button type="button" className="text-button" disabled={read.loading} onClick={read.reload}>重新核对资料</button>
      {read.loading && <p role="status">正在核对依据…</p>}
      {read.error && <p role="alert">{read.error}</p>}
      {changes && !read.loading && !read.error && <>
        <p>原依据 {basisLabel(changes.originalBasis)}</p>
        <p>当前 {changes.currentBasis ? basisLabel(changes.currentBasis) : '当前主干无对应流程'}</p>
        {changes.status === 'current' && <p>当前没有需要重新确认的依据变化。</p>}
        {changes.lastReview && <p>{changes.lastReview.choice === 'retain' ? '上次确认保留原依据' : '上次确认采用新版'} · {changes.lastReview.reason}</p>}
        {changes.differences.map(diff => {
          const source = diff.current ?? diff.original;
          const steps = [...new Set([...diff.originalSteps, ...diff.currentSteps].map(step => `${step.workflowTitle} / ${step.stepId}`))];
          return <div className="work-record" key={diff.id}>
            <h3>{referenceChangeLabels[diff.change] ?? diff.id} · {diff.id}</h3>
            <p>原引用 {describe(diff.original)}</p><p>当前引用 {describe(diff.current)}</p>
            {source && <details><summary>核对指纹</summary>
              {diff.original && <p>原引用 <code>{diff.original.sha256}</code></p>}
              {diff.current && <p>现行引用 <code>{diff.current.sha256}</code></p>}
              {source.currentSha256 && <p>当前来源 <code>{source.currentSha256}</code></p>}
            </details>}
            {!!steps.length && <p>受影响步骤 {steps.join('、')}</p>}
            {source?.maintainer && <p>维护者 {source.maintainer}</p>}
            {diff.resolution && <p>{diff.resolution.instruction}</p>}
            {source?.sourceId && source.change !== 'access_lost' && <a href={knowledgeLink(task.projectId, source.sourceId)}>查看知识来源与维护建议</a>}
          </div>;
        })}
      </>}
      {canSubmit && <form key={review.token} className="reuse-inner-form" onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const choice = fields.get('choice');
        if ((choice !== 'retain' && choice !== 'adopt') || !review.choices.includes(choice) || fields.get('confirmed') !== 'on') return;
        const text = choice === 'retain' ? '确认保留原依据' : '确认采用当前正式依据';
        void write.execute(text, { project: task.projectId, taskId: task.id, scopeVersion: task.scopeVersion,
          kind: 'progress', text, reason: fields.get('reason'), requestId: requestId(), basisReview: { choice, token: review.token, confirmed: true } });
      }}>
        <fieldset><legend>继续工作时采用的依据</legend>
          {!review.recordId && <label><input type="radio" name="choice" required value="retain" />保留原依据</label>}
          {review.choices.includes('adopt') && <label><input type="radio" name="choice" required value="adopt" />采用当前正式依据</label>}
        </fieldset>
        <label>复核说明<textarea name="reason" required maxLength={2000} rows={2} /></label>
        <label><input name="confirmed" type="checkbox" required />我已核对版本，并确认保存本次选择</label>
        <button type="submit" className="button primary">保存复核结果</button>
      </form>}
      {writable && <WriteStatus write={write} />}
    </div>}
  </details>;
}
