import { createHash } from 'node:crypto';
import { quiverReadbackCommandSchema, quiverRegisteredTargetSchema, quiverRunSchema } from '../../../contracts/quiver-readback.ts';
import { parseContractInput } from '../../contract-validation.mjs';
import { AppError } from '../../errors.mjs';

const readUnavailable = () => new AppError(502, 'quiver_read_unavailable',
  '无法核对指定靶场运行的身份或终态，本次未保存回读记录。');

export function createQuiverReadbackManager({ store, quiver }) {
  const records = store.quiverReadback;
  const inFlight = new Map();

  function targetFor(taskId) {
    const target = quiver?.targetFor(taskId) ?? null;
    return target === null ? null : quiverRegisteredTargetSchema.parse(target);
  }

  async function submitNew(taskId, input, fingerprint) {
    const task = store.getTask(taskId);
    if (task.status === 'archived') throw new AppError(409, 'task_archived', '归档任务的靶场回读记录只读。');
    if (task.version !== input.version) throw new AppError(409, 'version_conflict', '任务已更新，请刷新后再绑定运行。');
    const target = targetFor(taskId);
    if (!target) throw new AppError(409, 'quiver_target_unregistered', '本任务没有登记靶场非生产目标，未查询运行。');
    if (target.fingerprint !== input.targetFingerprint)
      throw new AppError(409, 'quiver_target_changed', '登记的靶场目标与请求不一致，请刷新后再绑定运行。');
    let run;
    try {
      run = quiverRunSchema.parse(await quiver.inspectRun(taskId, input.runId));
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw readUnavailable();
    }
    if (run.id !== input.runId) throw readUnavailable();
    return records.write(taskId, input, fingerprint, { target, run, observedAt: new Date().toISOString() });
  }

  return {
    view(taskId) {
      const task = store.getTask(taskId);
      const record = records.get(taskId);
      const target = targetFor(taskId);
      return { taskId, taskVersion: task.version, target, record,
        readOnly: task.status === 'archived' || target === null || record !== null };
    },
    receipt: records.receipt,
    async submit(taskId, payload) {
      const input = parseContractInput(quiverReadbackCommandSchema, payload);
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([input.version, input.runId, input.targetFingerprint])).digest('hex');
      const saved = records.existing(taskId, input.requestId, fingerprint);
      if (saved) return saved;
      const pending = inFlight.get(taskId);
      if (pending) {
        if (pending.requestId !== input.requestId)
          throw new AppError(409, 'quiver_readback_pending', '本任务已有一条靶场运行正在核对，请等待原请求。');
        if (pending.fingerprint !== fingerprint)
          throw new AppError(409, 'request_id_conflict', '该请求标识正在用于另一条靶场回读请求。');
        return { ...await pending.result, reused: true };
      }
      const result = submitNew(taskId, input, fingerprint);
      inFlight.set(taskId, { result, fingerprint, requestId: input.requestId });
      try { return await result; }
      finally { inFlight.delete(taskId); }
    },
  };
}
