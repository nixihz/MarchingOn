export const knowledgeLink = (project: string, source?: string) => '/tasks?' + new URLSearchParams({ project, ...(source && { source }) }) + '#reuse=knowledge';
export const referenceChangeLabels: Readonly<Record<string, string>> = {
  changed: '来源已修改', withdrawn: '评审已撤回', access_lost: '来源读取权限已失效', missing: '来源已丢失',
  unavailable: '来源暂不可用', conflict: '存在待复核的冲突', expired: '评审到期', 'needs-update': '评审要求更新',
  unmaintained: '规则待补充', added: '新版新增引用', removed: '新版移除此引用', published_change: '发布内容或适用范围已变更',
};
