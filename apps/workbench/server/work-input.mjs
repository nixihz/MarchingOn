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
  basis: basis.optional().describe('沿用 get_context 或 resume_work 返回的正式依据。更换依据先复核并确认。'),
  basisReview: z.strictObject({ choice: z.enum(['retain', 'adopt']), token: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.literal(true) }).optional()
    .describe('人已确认后，按 resume_work 的 changes.review 提交 retain 或 adopt。kind 为 progress，填写 reason，不传 basis。'),
  kind: z.enum(['goal', 'progress', 'decision', 'artifact', 'blocker', 'next_step', 'correction'])
    .describe('goal 目标，progress 已做事项，decision 已确认决定，artifact 可核对成果，blocker 当前障碍，next_step 待办，correction 纠正原记录。'),
  text: text.describe('本次确认的事实或具体待办。'),
  topic: text.optional().describe('决定必填。同一问题使用同一名称。'),
  reason: text.optional().describe('决定和纠正必填，记录确认依据。'),
  reference: text.optional().describe('成果必填，包含位置和可核对的版本。'),
  replaces: id.optional().describe('纠正时引用有效记录 ID，保留原记录。'),
  resolved: z.boolean().optional().describe('纠正时关闭已处理的阻塞或下一步。'),
  recheckOf: id.optional().describe('复验时在待验收 next_step 中引用同一范围内未通过或未确认的关闭记录 ID。'),
  acceptanceResult: z.enum(['passed', 'failed']).optional().describe('仅在 correction 关闭待验收事项时，按负责人实际结论填写。'),
  attention: z.enum(['decision', 'acceptance']).optional().describe('仅 kind=next_step 可传。decision 等人决定，acceptance 等人验收。'),
};

// 两个入口共用条件校验，避免客户端按提示修正后仍被工作台拒绝。
export function recordIssue(item) {
  if (item.taskId) {
    if (!item.scopeVersion) return { field: 'scopeVersion', message: '接续时传 resume_work 返回的 task.scopeVersion。' };
    const field = ['title', 'goal', 'setupId', 'source'].find(key => item[key]);
    if (field) return { field, message: `追加记录时移除 ${field}，不能改写任务信息。` };
  } else {
    for (const field of ['title', 'goal']) {
      if (!item[field]) return { field, message: `首次记录需提供 ${field}，已有任务请先接续。` };
    }
    if (item.scopeVersion || item.replaces) return { field: 'taskId', message: '接续原任务需提供 taskId 和 scopeVersion。' };
  }
  if (item.basisReview && (!item.taskId || item.basis || item.kind !== 'progress' || !item.reason))
    return { field: 'basisReview', message: '复核依据需指定已有任务、填写原因并确认。请使用 progress，不传 basis。' };
  if (item.recheckOf && (item.kind !== 'next_step' || item.attention !== 'acceptance'))
    return { field: 'recheckOf', message: '复验只能通过待验收的 next_step 引用原结论。' };
  if (item.acceptanceResult && (item.kind !== 'correction' || !item.resolved))
    return { field: 'acceptanceResult', message: '验收结论仅用于关闭待验收事项的 correction。' };
  if (item.attention && item.kind !== 'next_step') return { field: 'attention',
    message: '仅 next_step 可传 attention。记录阻塞请移除 attention，待决定或待验收请单独记录下一步。' };
  if (item.kind === 'decision' && (!item.topic || !item.reason)) return { field: item.topic ? 'reason' : 'topic',
    message: '已确认决定需提供 topic 和 reason，未确认的建议用 next_step。' };
  if (item.kind === 'artifact' && !item.reference) return { field: 'reference', message: '成果需提供 reference，注明位置和版本。' };
  if (item.kind === 'correction') {
    if (!item.replaces || !item.reason || item.topic) return { field: !item.replaces ? 'replaces' : !item.reason ? 'reason' : 'topic',
      message: '纠正需提供原记录 ID（replaces）和理由（reason），沿用原问题，移除 topic。' };
  } else if (item.replaces || item.resolved) return { field: 'kind', message: '用 correction 引用原记录，关闭阻塞或待办时传 resolved=true。' };
}
