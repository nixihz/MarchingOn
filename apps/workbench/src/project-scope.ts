import type { Project } from './types';

// 一个文档只绑定一个项目。切换时重新导航，旧文档内迟到的请求、回调和草稿仍属于原项目。
let scope: Pick<Project, 'id' | 'managed'> | undefined;

export function bindPageProject({ id, managed }: Project) {
  if (scope && scope.id !== id) throw new Error('项目已变化，请重新打开工作台。');
  scope ??= { id, managed };
}

export function pageProjectId() { return scope?.id; }

// 原项目沿用旧键，保留升级前未核对的回执；新项目的来源、配置和任务均使用独立命名空间。
export function projectKey(key: string) {
  return scope?.managed ? `marchingon:project:${scope.id}:${key}` : key;
}

// 图片和直接下载链接不能随浏览器导航设置自定义请求头。
export function projectArtifact(path: string) {
  return scope ? `${path}?project=${encodeURIComponent(scope.id)}` : path;
}
