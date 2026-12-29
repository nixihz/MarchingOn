import { createHash } from 'node:crypto';
import { AppError } from './errors.mjs';

const commits = new WeakMap();
const digest = claim => createHash('sha256').update(JSON.stringify(claim)).digest('hex');

export function authorizeProjectSetupCommit(claim) {
  const token = Object.freeze({});
  commits.set(token, digest(claim));
  return token;
}

export function assertProjectSetupCommit(token, claim) {
  const expected = token && typeof token === 'object' ? commits.get(token) : null;
  if (token && typeof token === 'object') commits.delete(token);
  if (!expected || expected !== digest(claim))
    throw new AppError(409, 'setup_commit_unverified', '项目配置提交缺少本次完成核验的一次性凭据。');
}
