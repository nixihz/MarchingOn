export const recordLabels = {
  goal: '目标', progress: '进展', decision: '已确认决定', artifact: '成果',
  blocker: '阻塞', next_step: '下一步', correction: '纠正',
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
  basis?: { manualVersion: number; workflowId: string; workflowVersion: number };
};

type WorkTask = {
  status: string;
  scopeVersion: number;
  records?: WorkRecord[];
  decisions: { answer: string | null; stale: boolean; freshnessStale?: boolean; question: string }[];
};

export const workGroups = ['待决定', '待验收', '阻塞', '进行中', '已归档'];

export function summarizeWork(task: WorkTask) {
  const effective = new Map<string, WorkRecord>();
  let basis: WorkRecord['basis'];
  for (const record of task.records ?? []) {
    if (record.scopeVersion !== task.scopeVersion) continue;
    if (record.basis) basis = record.basis;
    const previous = record.replaces && effective.get(record.replaces);
    if (previous) effective.delete(previous.id);
    if (record.resolved) continue;
    if (record.kind === 'correction' && previous) {
      effective.set(record.id, { ...previous, ...record, kind: previous.kind });
    } else {
      effective.set(record.id, record);
    }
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
  let rank = 3;
  if (task.status === 'archived') rank = 4;
  else if (pending.length || conflicts.size || next.some(item => item.attention === 'decision')) rank = 0;
  else if (next.some(item => item.attention === 'acceptance')) rank = 1;
  else if (task.status === 'blocked' || blockers.length) rank = 2;
  const latest = records.filter(item => item.kind !== 'decision' || !item.topic || !conflicts.has(item.topic)).at(-1);
  return { rank, group: workGroups[rank], pending, conflicts: [...conflicts], blockers, next, records, latest, basis };
}
