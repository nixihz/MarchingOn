import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { AppError } from './errors.mjs';

// 异步准备和后续事务必须沿用同一位已验证的操作者。
const actor = new AsyncLocalStorage();

export function withActor(subject, run, check) {
  if (!subject) throw new AppError(401, 'identity_required', '需要确认当前身份。');
  return actor.run({ id: createHash('sha256').update(subject).digest('hex'), check }, run);
}

export function currentActor() {
  return actor.getStore()?.id;
}

// 异步准备期间角色可能已变更，写事务沿用原身份重新查权。
export function requirePermission(permission) {
  actor.getStore()?.check?.(permission);
}

export function visible(task) {
  if (task.deletedAt) return false;
  // 旧数据没有可靠的创建身份，继续按原工作台范围读取。
  return task.visibility !== 'private' || !currentActor() || task.createdBy === currentActor();
}

export function requireVisible(task) {
  if (!task || !visible(task)) throw new AppError(404, 'task_not_found', '找不到这个任务。');
  return task;
}
