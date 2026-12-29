import { ContractError, integer, requestIdSchema, s, text, type Infer } from './codec.ts';
import { taskSchema } from './workbench.ts';

const id = text();
const positiveInteger = integer(1);
const fingerprint = s.refine(s.string, value => /^[a-f0-9]{64}$/i.test(value), '目标指纹应为 64 位十六进制字符');
const timestamp = s.refine(s.string, value => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  && Number.isFinite(Date.parse(value)), '应为带时区的时间');
const serverOrigin = s.refine(s.string, value => {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value;
  } catch {
    return false;
  }
}, '应为 HTTP 或 HTTPS 站点的源地址');

const targetFields = {
  server: serverOrigin,
  workspaceId: positiveInteger,
  workflowId: positiveInteger,
  environment: s.literal('non-production'),
};
export const quiverTargetSchema = s.object(targetFields, true);
export const quiverRegisteredTargetSchema = s.object({ ...targetFields, fingerprint }, true);

const jobSchema = s.object({
  key: s.refine(s.string, value => /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(value), '作业标识无效'),
  state: s.enum(['queued', 'running', 'succeeded', 'failed', 'error', 'skipped']),
}, true);
export const quiverRunSchema = s.object({
  id: positiveInteger,
  state: s.enum(['succeeded', 'failed', 'error']),
  configRevision: positiveInteger,
  createdAt: timestamp,
  finishedAt: timestamp,
  jobs: s.array(jobSchema, 0, 32),
}, true);
export const quiverRecordSchema = s.object({
  taskId: id,
  requestId: requestIdSchema,
  requestVersion: positiveInteger,
  scopeVersion: positiveInteger,
  target: quiverRegisteredTargetSchema,
  run: quiverRunSchema,
  observedAt: timestamp,
}, true);
export const quiverReadbackCommandSchema = s.object({
  version: positiveInteger,
  requestId: requestIdSchema,
  targetFingerprint: fingerprint,
  runId: positiveInteger,
}, true);
export const quiverReadbackViewSchema = s.object({
  taskId: id,
  taskVersion: positiveInteger,
  target: s.nullable(quiverRegisteredTargetSchema),
  record: s.nullable(quiverRecordSchema),
  readOnly: s.boolean,
}, true);
export const quiverReadbackWriteResultSchema = s.object({
  task: taskSchema, record: quiverRecordSchema, reused: s.boolean,
}, true);
export const quiverReadbackReceiptSchema = s.object({
  task: taskSchema, record: s.nullable(quiverRecordSchema),
}, true);

export type QuiverRecord = Infer<typeof quiverRecordSchema>;
export type QuiverReadbackCommand = Infer<typeof quiverReadbackCommandSchema>;
export type QuiverReadbackReceipt = Infer<typeof quiverReadbackReceiptSchema>;

export function matchQuiverReadbackRecord(taskId: string, command: QuiverReadbackCommand, record: QuiverRecord) {
  if (record.taskId !== taskId || record.requestId !== command.requestId
    || record.requestVersion !== command.version
    || record.target.fingerprint !== command.targetFingerprint || record.run.id !== command.runId)
    throw new ContractError('$', '靶场运行回执与原请求不一致');
}
