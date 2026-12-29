import * as z from 'zod';

const id = z.string().regex(/^[\w-]{1,128}$/);
const text = z.string().trim().min(1).max(2000).regex(/^[^\0]*$/);
const version = z.int().positive();
export const basis = z.strictObject({
  manualVersion: version, workflowId: id, workflowVersion: version,
});
export const recordFields = {
  project: text.max(200),
  requestId: z.string().regex(/^[\w-]{8,128}$/).describe('每次追加使用唯一标识，重放时保留原输入。'),
  taskId: id.optional(),
  scopeVersion: version.optional().describe('已有任务必传接续结果的 scopeVersion。'),
  title: text.max(200).optional(),
  goal: text.optional(),
  source: text.optional(),
  setupId: id.optional().describe('仅在首次需要绑定已核对的业务工程配置时指定。省略时新任务只记录个人工作。'),
  basis: basis.optional().describe('沿用 get_context 返回的手册和流程版本。'),
  kind: z.enum(['goal', 'progress', 'decision', 'artifact', 'blocker', 'next_step', 'correction']),
  text: text.describe('本次确认的事实或具体待办。'),
  topic: text.optional().describe('决定必填。同一问题使用同一名称。'),
  reason: text.optional().describe('决定和纠正必填，记录确认依据。'),
  reference: text.optional().describe('成果必填，包含位置和可核对的版本。'),
  replaces: id.optional().describe('纠正时引用有效记录 ID，保留原记录。'),
  resolved: z.boolean().optional().describe('纠正时关闭已处理的阻塞或下一步。'),
  attention: z.enum(['decision', 'acceptance']).optional().describe('需要人决定或验收的下一步。'),
};
