import { integer, requestIdSchema, s, text, type Infer } from './codec.ts';
import { roles } from './project-access.ts';

const name = s.refine(text(100), value => !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value), '名称含无效字符');
// 身份标识按受信签发方的原值精确匹配，不对其折叠大小写或做 Unicode 归一化。
const subject = s.refine(s.string, value => value.length > 0 && value.length <= 512 && value === value.trim() &&
  !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value), '账号标识无效');
const id = text(128);
const version = integer(1);
const role = s.enum(roles);
const member = { subject, name };
const group = { name, subjects: s.array(subject, 0, 1000) };
const target = { kind: s.enum(['member', 'group']), target: subject };
const grant = s.object({ ...target, role }, true);
const project = s.object({ id, name: text(200), owner: s.boolean, grants: s.array(grant) }, true);
export function slugError(value: string) {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value) || value.length > 40)
    return '路径标识须以英文字母开头，最多 40 位。连字符只能放在字母或数字之间，不能连续使用。';
  return ['api', 'assets', 'install', 'tasks', 'mono', 'agents', 'workflows'].includes(value)
    ? `路径标识「${value}」是系统保留名称，请换一个。` : '';
}
export const prefixError = (value: string) => /^[A-Z][A-Z0-9]{0,11}$/.test(value)
  ? '' : 'Issue 编号前缀须以英文字母开头，只能包含英文字母和数字，最多 12 位。';
const settings = {
  slug: s.refine(text(40), value => !slugError(value), '工作区路径标识无效'),
  prefix: s.refine(text(12), value => !prefixError(value), '任务编号前缀无效'),
};
const team = s.object({
  ...settings,
  id, name, version, admin: s.boolean, members: s.array(s.object(member, true)),
  groups: s.array(s.object({ id, ...group }, true)), projects: s.array(project),
}, true);
export const teamCatalogSchema = s.object({ subject, teams: s.array(team) }, true);

const base = { teamId: id, version, requestId: requestIdSchema };
export const teamCommandSchema = s.union(
  s.object({ action: s.literal('create'), name, requestId: requestIdSchema }, true),
  s.object({ action: s.literal('settings'), ...base, ...settings }, true),
  s.object({ action: s.literal('addMember'), ...base, ...member }, true),
  s.object({ action: s.literal('removeMember'), ...base, subject }, true),
  s.object({ action: s.literal('saveGroup'), ...base, groupId: s.optional(id), ...group }, true),
  s.object({ action: s.literal('removeGroup'), ...base, groupId: id }, true),
  s.object({ action: s.literal('grant'), ...base, projectId: id, ...target, role: s.nullable(role) }, true),
  s.object({ action: s.literal('createProject'), ...base, name }, true),
  s.object({ action: s.literal('attachProject'), ...base, projectId: id }, true),
);
export type TeamCatalog = Infer<typeof teamCatalogSchema>;
export type TeamCommand = Infer<typeof teamCommandSchema>;
export type Team = Infer<typeof team>;
export type TeamGrant = Infer<typeof grant>;
