import type { DeliveryOutcomeView, DeliveryProgress } from './delivery-outcome.ts';
import type { WorkflowStageState } from './workflow-next-step.ts';

export type DeliveryEntry =
  | { section: 'handoff' | 'results' }
  | { section: 'readback'; taskVersion: number; readbackId: string | null };

export const deliveryProgressPresentation = {
  unavailable: { state: 'unknown', label: '交付待核实', action: '核对交付记录', section: 'handoff' },
  'handoff-blocked': { state: 'blocked', label: '交接条件不足', action: '核对发布交接条件', section: 'handoff' },
  'prepare-handoff': { state: 'pending', label: '待固定交接', action: '准备业务发布交接', section: 'handoff' },
  'readback-required': { state: 'pending', label: '待核对外部运行', action: '核对外部历史运行', section: 'readback' },
  'results-required': { state: 'pending', label: '待补齐交付结果', action: '登记或补充交付结果', section: 'results' },
  'results-blocked': { state: 'blocked', label: '交付结果需处理', action: '核对交付结果', section: 'results' },
  'production-unverified': { state: 'blocked', label: '生产交付未核实', action: '查看缺少的生产证据', section: 'results' },
} satisfies Record<DeliveryProgress['kind'], {
  state: WorkflowStageState; label: string; action: string; section: DeliveryEntry['section'];
}>;

export function deliveryEntryFor(view: DeliveryOutcomeView | null): DeliveryEntry {
  if (view?.progress.kind === 'readback-required') {
    return { section: 'readback', taskVersion: view.taskVersion, readbackId: view.progress.readbackId };
  }
  return { section: deliveryProgressPresentation[view?.progress.kind ?? 'unavailable'].section };
}
