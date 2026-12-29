import type { Context, Decision } from './types';

export type DetailAction =
  | { type: 'edit' | 'context' | 'evidence' | 'decision' | 'delete-task' }
  | { type: 'delete-context'; context: Context }
  | { type: 'resolve'; decision: Decision };

type StageDefinition = {
  id: string;
  label: string;
  description: string;
  tabs: readonly [{ id: string; label: string }, ...{ id: string; label: string }[]];
};

export const taskStageGroups = [
  {
    id: 'progress', label: '推进', description: '查看当前进展，继续下一步',
    tabs: [{ id: 'overview', label: 'Issue 推进' }],
  },
  {
    id: 'prepare', label: '准备', description: '收集上下文，分析方案与取舍',
    tabs: [{ id: 'contexts', label: '上下文' }, { id: 'agent', label: 'Agent' }],
  },
  {
    id: 'implement', label: '实现', description: '审阅变更，检查成果、验证场景并逐项验收',
    tabs: [
      { id: 'implementation', label: '代码实现' },
      { id: 'engineering', label: '检查与预览' },
      { id: 'verification', label: '浏览器验证' },
      { id: 'acceptance', label: '任务验收' },
    ],
  },
  {
    id: 'deliver', label: '交付', description: '固定业务交接，回读外部历史或接续反馈',
    tabs: [
      { id: 'manual-release', label: '业务发布交接' },
      { id: 'release', label: 'Conduit 本机演练' },
      { id: 'feedback', label: '反馈 · 调查' },
    ],
  },
  {
    id: 'records', label: '记录', description: '完整保留证据、决定、配置与执行历史',
    tabs: [
      { id: 'evidence', label: '证据' },
      { id: 'decisions', label: '待决定' },
      { id: 'config', label: '生效配置' },
      { id: 'execution', label: '跨项目执行' },
      { id: 'activity', label: '活动' },
    ],
  },
] as const satisfies readonly StageDefinition[];

type Group = (typeof taskStageGroups)[number];
export type TaskTab = Group['tabs'][number]['id'];
export type TaskStageGroup = { id: Group['id']; label: string; description: string; tabs: readonly Group['tabs'][number][] };

export const materialStageGroups = taskStageGroups.flatMap<TaskStageGroup>(group => {
  if (group.id === 'progress') return [group];
  if (group.id === 'prepare') return [{ ...group, label: '上下文', description: '核对并保存只读资料',
    tabs: group.tabs.filter(tab => tab.id === 'contexts') }];
  if (group.id === 'records') return [{ ...group, description: '记录证据、决定与 Issue 活动',
    tabs: group.tabs.filter(tab => tab.id !== 'execution' && tab.id !== 'config') }];
  return [];
});

export function taskStageFor(tab: TaskTab, groups: readonly TaskStageGroup[] = taskStageGroups): TaskStageGroup {
  return groups.find(group => group.tabs.some(section => section.id === tab)) ?? groups[0];
}
