export const recordLabels = {
  goal: '目标', progress: '进展', decision: '已确认决定', artifact: '成果',
  blocker: '阻塞', next_step: '下一步', correction: '纠正',
};

export type WorkBasis = { manualVersion: number; workflowId: string; workflowVersion: number };
export type BasisChoice = 'retain' | 'adopt';
export type BasisChange = { choice: BasisChoice; token: string; from: WorkBasis; to: WorkBasis; comparedWith: WorkBasis | null };
export type WorkflowReference = { workflowId: string; workflowTitle: string; workflowVersion: number; stepId: string; entryId: string };
export type ReferenceState = {
  id: string; version: number; summary: string; scope: string; sha256: string;
  status: 'available' | 'unmaintained' | 'missing' | 'denied' | 'conflict' | 'unavailable';
  sourceId?: string; currentSha256?: string; maintainer?: string | null; change?: string;
};
export type BasisDifference = {
  id: string; change: string; original: ReferenceState | null; current: ReferenceState | null;
  originalSteps: WorkflowReference[]; currentSteps: WorkflowReference[]; resolution?: { instruction: string };
};
export type WorkBasisChanges = { status: 'untracked' } | {
  status: 'review' | 'current'; originalBasis: WorkBasis; currentBasis: WorkBasis | null;
  differences: BasisDifference[]; review?: { token: string; choices: BasisChoice[]; recordId?: string };
  lastReview?: BasisChange & { recordId: string; reason: string };
};

export type WorkRecord = {
  id: string;
  scopeVersion: number;
  createdAt: string;
  kind: keyof typeof recordLabels;
  text: string;
  topic?: string;
  reason?: string;
  reference?: string;
  replaces?: string;
  resolved?: boolean;
  attention?: 'decision' | 'acceptance';
  recheckOf?: string;
  acceptanceResult?: 'passed' | 'failed';
  basis?: WorkBasis;
  basisChange?: BasisChange;
};

type WorkTask = {
  status: string;
  scopeVersion: number;
  records?: WorkRecord[];
  workOnly?: boolean;
  acceptance?: string;
  checklistPending?: string[];
  decisions: { answer: string | null; stale: boolean; freshnessStale?: boolean; question: string }[];
};

export const taskStatuses = ['draft', 'active', 'blocked', 'completed', 'archived'] as const;
export type TaskStatus = typeof taskStatuses[number];
export const workGroups = ['待决定', '待验收', '阻塞', '进行中', '已完成', '已归档'];

export function summarizeWork(task: WorkTask) {
  const effective = new Map<string, WorkRecord>();
  const closed: WorkRecord[] = [];
  let basis: WorkRecord['basis'];
  for (const record of task.records ?? []) {
    if (record.scopeVersion !== task.scopeVersion) continue;
    if (record.basis) basis = record.basis;
    const previous = record.replaces && effective.get(record.replaces);
    if (previous) effective.delete(previous.id);
    const current = record.kind === 'correction' && previous ? { ...previous, ...record, kind: previous.kind } : record;
    if (record.resolved) closed.push(current);
    else effective.set(record.id, current);
  }
  const records = [...effective.values()];
  const answers = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const record of records) {
    if (record.kind !== 'decision' || !record.topic) continue;
    const answer = answers.get(record.topic);
    if (answer && answer !== record.text) conflicts.add(record.topic);
    answers.set(record.topic, record.text);
  }
  const pending = task.decisions.filter(item => !item.stale && !item.freshnessStale && !item.answer).map(item => item.question);
  const next = records.filter(item => item.kind === 'next_step');
  const blockers = records.filter(item => item.kind === 'blocker');
  const unresolved: { kind: 'decision' | 'acceptance' | 'blocker'; id?: string; text: string; reason: string }[] = [];
  for (const text of pending) unresolved.push({ kind: 'decision', text, reason: '待决定' });
  for (const text of conflicts) unresolved.push({ kind: 'decision', text, reason: '决定冲突' });
  for (const { attention, id, text } of next) {
    if (attention) unresolved.push({ kind: attention, id, text, reason: attention === 'acceptance' ? '待人工验收' : '待决定' });
  }
  for (const { id, text } of blockers) unresolved.push({ kind: 'blocker', id, text, reason: '阻塞' });
  const rechecked = new Set(closed.map(item => item.recheckOf));
  const reviews = closed.filter(item => item.attention === 'acceptance');
  for (const { id, text, acceptanceResult } of reviews) {
    if (acceptanceResult === 'passed' || rechecked.has(id)) continue;
    unresolved.push({ kind: 'acceptance', id, text, reason: acceptanceResult === 'failed' ? '验收未通过' : '验收结论未确认' });
  }
  for (const text of task.checklistPending ?? []) unresolved.push({ kind: 'acceptance', text, reason: '验收清单待核对' });
  if (task.acceptance && !reviews.length && !next.some(item => item.attention === 'acceptance')
      && (task.workOnly || (task.status === 'completed' && !task.checklistPending))) {
    unresolved.push({ kind: 'acceptance', text: task.acceptance, reason: '当前范围缺少验收结论' });
  }
  let rank = 3;
  if (task.status === 'archived') rank = 5;
  else if (unresolved.some(item => item.kind === 'decision')) rank = 0;
  else if (unresolved.some(item => item.kind === 'acceptance')) rank = 1;
  else if (task.status === 'blocked' || blockers.length) rank = 2;
  else if (task.status === 'completed') rank = 4;
  const latest = records.filter(item => item.kind !== 'decision' || !item.topic || !conflicts.has(item.topic)).at(-1);
  return { unresolved, rank, group: workGroups[rank], pending, conflicts: [...conflicts], blockers, next, records, closed, latest, basis };
}
