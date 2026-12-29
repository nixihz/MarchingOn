import { requestIdSchema, s, text } from './codec.ts';
import { groupId } from './project-access.ts';
import { projectImportId } from './project-imports.ts';

const importId = s.refine(s.string, value => projectImportId.test(value), '请选择只读资料版本');
const importDigest = s.refine(s.string, value => /^[a-f0-9]{64}$/.test(value), '请核对完整资料指纹');
const name = s.refine(text(100), value => !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value), '项目名称含无效字符');
export const createWorkspaceSchema = s.refine(s.object({
  name, requestId: requestIdSchema, ownerGroupId: s.optional(groupId),
  importId: s.optional(importId), importDigest: s.optional(importDigest),
}, true), input => Boolean(input.importId) === Boolean(input.importDigest), '资料 ID 和指纹须同时指定');

export const linkWorkspaceSchema = s.object({
  targetProjectId: s.refine(s.string, id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id), '请选择正式项目 ID'),
  requestId: requestIdSchema, importId, importDigest,
}, true);
