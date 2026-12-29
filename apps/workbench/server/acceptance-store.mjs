import { createHash } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';

const fingerprint = (kind, input) => createHash('sha256').update(JSON.stringify({ kind, input })).digest('hex');
const records = task => task.acceptanceRecords ?? { checklists: [], judgments: [], requests: [] };

export function createAcceptanceStore({ rawTask, mutate }) {
  function request(taskId, requestId) {
    return records(rawTask(taskId)).requests.find(item => item.requestId === requestId) ?? null;
  }
  return {
    records(taskId) {
      const { checklists, judgments } = records(rawTask(taskId));
      return { checklists, judgments };
    },
    receipt(taskId, requestId) {
      const saved = request(taskId, requestId);
      if (!saved) return null;
      const { requestFingerprint, ...receipt } = saved;
      return receipt;
    },
    existing(taskId, kind, input) {
      const saved = request(taskId, input.requestId);
      if (!saved) return null;
      if (saved.requestFingerprint !== fingerprint(kind, input))
        throw new AppError(409, 'request_id_conflict', '这个请求标识已用于其他验收输入，请核对原回执。');
      return this.receipt(taskId, input.requestId);
    },
    write(taskId, kind, input, change) {
      if (typeof input.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId))
        throw badRequest('requestId 必须是 8–128 位的唯一请求标识。');
      const reused = this.existing(taskId, kind, input);
      if (reused) return { receipt: reused, reused: true };
      let receipt;
      mutate(taskId, input, task => {
        if (task.status === 'archived') throw new AppError(409, 'task_archived', '归档任务的验收记录只读。');
        task.acceptanceRecords ??= { checklists: [], judgments: [], requests: [] };
        const recordId = change(task, task.acceptanceRecords);
        receipt = { requestId: input.requestId, kind, recordId, taskVersion: task.version + 1 };
        task.acceptanceRecords.requests.push({ ...receipt, requestFingerprint: fingerprint(kind, input) });
      });
      return { receipt, reused: false };
    },
  };
}
