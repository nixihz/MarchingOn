import { projectKey } from './project-scope.ts';

const key = (taskId: string) => projectKey(`marchingon.implementation-repair.v1.${taskId}`);
export const repairDraftLimit = 2000;

export function readRepairDraft(taskId: string) {
  try { return (sessionStorage.getItem(key(taskId)) || '').slice(0, repairDraftLimit); } catch { return ''; }
}

export function saveRepairDraft(taskId: string, draft: string) {
  sessionStorage.setItem(key(taskId), draft.slice(0, repairDraftLimit));
}
