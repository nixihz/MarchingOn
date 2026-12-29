import * as z from 'zod';
import { entry, workflow } from '../mono-schema.mjs';

const text = z.string().trim().min(1);
const project = text.max(200);
export const branchId = z.string().regex(/^[\w-]{1,128}$/);
export const gitLink = z.strictObject({ repository: text, branch: text });
const ref = { project, id: branchId, version: z.int().positive().describe('知识分支当前 version，不是主干版本。') };
const kind = z.enum(['entry', 'workflow']);
const path = projectId => `/api/mono/${projectId}/branches`;

export async function listBranches({ git }, api, { projectId }) {
  const { branches, mainRevision } = await api(path(projectId));
  const result = { project: projectId, mainRevision };
  if (!git) return { ...result, branches };
  const matches = branches.filter(item => item.status === 'open' && item.links.some(link =>
    link.repository === git.repository && link.branch === git.branch));
  return { ...result, branches: matches, status: matches.length === 1 ? 'matched' : matches.length ? 'ambiguous' : 'no_match' };
}

export function registerBranchTools(tool) {
  tool('list_knowledge_branches', '列出知识分支和主干版本。传 git 时只查仓库和 Git 分支均精确匹配的开放分支。',
    { project, git: gitLink.optional() }, listBranches);
  tool('get_knowledge_branch', '读取知识分支及变更项的三方差异。合并前核对冲突、branch.version 和 mainRevision。',
    { project, id: branchId }, async ({ id }, api, { projectId }) => {
      const { branch, mainRevision, changes } = await api(`${path(projectId)}?id=${id}`);
      return { project: projectId, branch, mainRevision, changes };
    });

  const write = action => async ({ project: _, ...fields }, api, { projectId }) => {
    const { branch, mainRevision } = await api(path(projectId), { action, ...fields });
    return { project: projectId, branch, mainRevision };
  };
  tool('create_knowledge_branch', '从当前主干建立知识分支。可关联任务及多个仓库，不创建 Git 分支。',
    { project, name: text, mainRevision: z.int().positive(), taskId: branchId.optional(), links: z.array(gitLink) }, write('create'), false);
  tool('save_branch_item', '只在指定知识分支保存一份完整文档或流程。新增传 existing=false，修改传 true。不要回传生成的路径、版本和指纹。',
    { ...ref, existing: z.boolean(), item: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('entry'), value: entry }),
      z.strictObject({ kind: z.literal('workflow'), value: workflow }),
    ]) }, write('save'), false);
  tool('delete_branch_item', '只从指定知识分支删除一份文档或流程，先核对引用。',
    { ...ref, kind, itemId: branchId }, write('delete'), false);
  tool('discard_knowledge_branch', '仅在用户明确要求时放弃知识分支，不发布到主干。', ref, write('discard'), false);
  tool('merge_knowledge_branch', '发布知识到主干。先核对各仓库代码已合并的依据、三方差异和冲突取舍；仅在用户明确授权后传 confirmed=true。',
    { ...ref, mainRevision: z.int().positive(), confirmed: z.literal(true), evidence: text,
      resolutions: z.array(z.strictObject({ kind, id: branchId, choice: z.enum(['main', 'branch']) })) }, write('merge'), false);
}
