import { request } from './api';

export type Project = import('./types').Project;
export type Entry = { id: string; summary: string; scope: string; path: string; sha256: string } &
  ({ content: string } | { sourceId: string });
export type Step = {
  id: string;
  instruction: string;
  entries: string[];
  dependsOn: string[];
  capabilities: string[];
  decisions: string[];
  outputs: string[];
  branches: { when: string; next: string }[];
};
export type Flow = {
  id: string; title: string; appliesTo: string; keywords: string[]; inputs: string[];
  instructions?: string; outputFormat?: string; notes?: string; templateId?: string;
  steps: Step[]; completion: string; version: number;
};
export type WorkflowMethods = {
  capabilities: Array<{ stepId: string; requirement: string; status: 'ambiguous' | 'unregistered' | 'unavailable' | 'available' | 'unverified' }>;
  template?: { id: string; name?: string; revision?: number; usable: boolean; blockers: Array<{ message: string }>;
    taskDefaults?: { goal: string; acceptance: string } };
};
export type Publication = {
  setup?: { pending: string[]; missingAnalysis: boolean; analysisDraft?: Omit<Flow, 'version'> };
  revision: number; manualVersion: number; entries: Entry[]; workflows: Flow[];
  history: { revision: number; label: string | null; publishedAt: string | null }[];
};
export type DocumentResult = { status: 'available'; content: string } |
  { status: 'unmaintained' | 'missing' | 'denied' | 'conflict' | 'unavailable' };
export type Selection = { kind: 'entry'; value: Entry } | { kind: 'workflow'; value: Flow };

export function query<T>(project: Project, operation: string, params: Record<string, string>) {
  return request<T>('/api/mono/' + operation + '?' + new URLSearchParams({ project: project.id, ...params }));
}

export function getDocument(project: Project, id: string, version: number, branch?: string) {
  return query<DocumentResult>(project, 'entry', { id, version: String(version), ...(branch && { branch }) });
}

export type Branch = {
  id: string; name: string; taskId?: string; links: {repository: string; branch: string}[];
  base: number; version: number; status: 'open' | 'merged' | 'discarded'; reviewedRevision?: number; mergedRevision?: number; evidence?: string;
  resolutions?: {kind: Selection['kind']; id: string; choice: 'main' | 'branch'}[];
};
export type BranchDetail = {
  branch: Branch; view: Publication; mainRevision: number;
  changes: {kind: Selection['kind']; id: string; conflict: boolean; base: Entry | Flow | null; main: Entry | Flow | null; branch: Entry | Flow | null}[];
};
export const branchPath = (projectId: string) => `/api/mono/${projectId}/branches`;
export function changeBranch(projectId: string, body: object) {
  return request<BranchDetail>(branchPath(projectId), {method: 'POST', body: JSON.stringify(body)});
}

export function getLibrary(project: Project, revision?: number) {
  return request<Publication>('/api/mono/' + project.id + (revision ? '?revision=' + revision : ''));
}

export const messages = {
  unmaintained: '当前只有初始化提示，需补充仓库职责和业务规则。',
  missing: '原文已丢失，请核对登记路径。',
  denied: '来源已撤回或无权访问，请联系维护者。',
  conflict: '来源已变化或需复核，请核对原文再更新引用。',
  unavailable: '暂时无法读取原文，请检查来源。',
};

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '读取失败，请重试。';
}
