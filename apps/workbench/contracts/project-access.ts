import { integer, requestIdSchema, s, text, type Infer } from './codec.ts';

export const roles = ['Owner', 'Maintainer', 'Member', 'Viewer'] as const;
export type Role = typeof roles[number];
export const roleNames = { Owner: '负责人', Maintainer: '维护者', Member: '成员', Viewer: '观察者' } as const;
export const operations = ['project.read', 'task.create', 'mono.edit', 'workflow.manage', 'member.manage', 'role.manage'] as const;
export type Permission = typeof operations[number];
export const permissionNames = {
  'project.read': '查看项目资料', 'task.create': '创建项目任务', 'mono.edit': '编辑项目手册',
  'workflow.manage': '管理工作流程', 'member.manage': '管理项目成员', 'role.manage': '管理项目角色',
} as const;
export const rolePermissions: Record<Role, readonly Permission[]> = {
  Owner: ['project.read', 'task.create', 'mono.edit', 'workflow.manage', 'member.manage', 'role.manage'],
  Maintainer: ['project.read', 'task.create', 'mono.edit', 'workflow.manage'],
  Member: ['project.read', 'task.create'],
  Viewer: ['project.read'],
};

export const groupId = s.refine(s.string, id => /^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,127}$/.test(id), '用户组标识无效');
const group = { groupId, name: text(100) };
const role = s.enum(roles);
const change = { projectId: text(128), groupId, role: s.nullable(role), requestId: requestIdSchema };
export const accessChangeSchema = s.object({ ...change, version: integer(1) }, true);
export const accessEventSchema = s.object({ ...change, version: integer(1), previousRole: s.nullable(role),
  actor: text(64), at: text(40) }, true);
export const accessSummarySchema = s.object({
  version: integer(1), permissions: s.array(s.enum(operations)),
  memberships: s.array(s.object({ ...group, role, kind: s.optional(s.enum(['member', 'group'])) }, true)),
}, true);
export const accessViewSchema = s.object({
  projectId: text(128), summary: accessSummarySchema,
  groups: s.array(s.object({ ...group, role: s.nullable(role) }, true)), events: s.array(accessEventSchema),
  hasMore: s.boolean,
}, true);

export type AccessChange = Infer<typeof accessChangeSchema>;
export type AccessSummary = Infer<typeof accessSummarySchema>;
export function canDeleteLegacyTask(access?: AccessSummary) {
  return access?.memberships.some(group => group.role === 'Owner') ?? false;
}
export type AccessView = Infer<typeof accessViewSchema>;
export type AccessEvent = Infer<typeof accessEventSchema>;
