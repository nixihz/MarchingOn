import type { ImplementationRun } from './implementation-api';
import type { Task } from './types';
import { projectKey } from './project-scope.ts';
import { readRepairDraft, repairDraftLimit, saveRepairDraft } from './repair-draft.ts';

export type ImplementationHandoff = {
  taskId: string;
  scopeVersion: number;
  runId: string;
  bundleId: string;
  targetId: string;
  summary: string;
  appliedAt: string | null;
};

export function prepareImplementationHandoff(
  task: Pick<Task, 'id' | 'scopeVersion'>,
  run: ImplementationRun,
): ImplementationHandoff | undefined {
  if (run.taskId !== task.id || run.scopeVersion !== task.scopeVersion || run.stale
    || run.status !== 'succeeded' || run.applyStatus !== 'applied') return undefined;
  return {
    taskId: run.taskId, scopeVersion: run.scopeVersion, runId: run.id,
    bundleId: run.bundleId, targetId: run.targetId,
    summary: run.summary || '已应用 Agent 提出的代码变更。', appliedAt: run.appliedAt,
  };
}

export type ImplementationInstructionDraft = { text: string; repairSource: string; revision?: string };
const instructionKey = (taskId: string, scopeVersion: number) =>
  projectKey(`marchingon.implementation-instruction.v1.${taskId}.${scopeVersion}`);

export function readImplementationInstruction(taskId: string, scopeVersion: number): ImplementationInstructionDraft {
  const repairSource = readRepairDraft(taskId);
  try {
    const saved = JSON.parse(sessionStorage.getItem(instructionKey(taskId, scopeVersion)) || 'null');
    if (saved && typeof saved.text === 'string' && typeof saved.repairSource === 'string'
      && (saved.revision === undefined || typeof saved.revision === 'string')
      && saved.text.length <= repairDraftLimit && saved.repairSource.length <= repairDraftLimit) {
      // 新返修交接优先于旧草稿；已消费的来源保留，避免切页后重复提交旧说明。
      return repairSource && repairSource !== saved.repairSource ? { text: repairSource, repairSource } : saved;
    }
  } catch {
    // 损坏或不可用的缓存不能阻止查看真实运行记录。
  }
  return { text: repairSource, repairSource };
}

export function saveImplementationInstruction(taskId: string, scopeVersion: number, draft: ImplementationInstructionDraft) {
  sessionStorage.setItem(instructionKey(taskId, scopeVersion), JSON.stringify({
    text: draft.text.slice(0, repairDraftLimit), repairSource: draft.repairSource.slice(0, repairDraftLimit),
    revision: draft.revision,
  }));
}

export function consumeImplementationInstruction(
  taskId: string, scopeVersion: number, submitted: string, repairSource: string, revision?: string,
): ImplementationInstructionDraft | null {
  const current = readImplementationInstruction(taskId, scopeVersion);
  if ((revision !== undefined && current.revision !== revision)
    || current.text.trim() !== submitted.trim() || current.repairSource !== repairSource) return null;
  const consumed = { text: '', repairSource };
  saveImplementationInstruction(taskId, scopeVersion, consumed);
  if (repairSource && readRepairDraft(taskId) === repairSource) saveRepairDraft(taskId, '');
  return consumed;
}
