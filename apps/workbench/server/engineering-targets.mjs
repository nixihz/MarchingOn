import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { AppError } from './errors.mjs';
import { registeredEngineeringTargets } from './project-registry.mjs';

const exec = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
export function defaultEngineeringTargets() { return registeredEngineeringTargets(); }

export function engineeringEnvironment(extra = {}) {
  const keys = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE'];
  return {
    ...Object.fromEntries(keys.filter(key => typeof process.env[key] === 'string').map(key => [key, process.env[key]])),
    CI: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...extra,
  };
}

async function git(target, args) {
  const result = await exec('git', [
    '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    '-C', target.rootPath, ...args,
  ], { encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024, env: engineeringEnvironment() });
  return result.stdout;
}

function inside(root, path) {
  const part = relative(root, path);
  return part === '' || (!part.startsWith('..') && !isAbsolute(part));
}

export async function inspectEngineeringTarget(target) {
  try {
    const root = await realpath(target.rootPath);
    if (root !== await realpath((await git(target, ['rev-parse', '--show-toplevel'])).trim())) throw new Error();
    const branch = (await git(target, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
    if (branch !== target.expectedBranch) throw new AppError(409, 'branch_changed', '代码分支与登记现场不一致，请重新核实。');
    const head = (await git(target, ['rev-parse', '--verify', 'HEAD'])).trim();
    await git(target, ['merge-base', '--is-ancestor', target.baseHead, head]);
    return { root, branch, head };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(409, 'target_unavailable', '无法核实登记目录、分支或基线归属；没有执行工程动作。');
  }
}

export async function snapshotEngineeringTarget(target) {
  const before = await inspectEngineeringTarget(target);
  const listPaths = async () => [...new Set((await git(target, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...target.includePaths])).split('\0').filter(Boolean))].sort();
  const paths = await listPaths();
  if (!paths.length || paths.length > 20000) throw new AppError(409, 'source_limit', '登记代码清单为空或超过数量上限。');
  const files = []; const observed = new Map();
  const sameMetadata = (first, second) => first.ino === second.ino && first.size === second.size && first.mtimeMs === second.mtimeMs && first.ctimeMs === second.ctimeMs;
  const changed = () => new AppError(409, 'source_changed', '捕获期间代码或文件清单发生变化，请重新捕获成果。');
  let total = 0;
  for (const path of paths) {
    const absolute = resolve(before.root, path);
    if (!inside(before.root, absolute)) throw new AppError(409, 'source_boundary', '代码清单包含越界路径。');
    let info;
    try { info = await lstat(absolute); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      files.push({ path, sha256: null, bytes: 0, deleted: true }); observed.set(path, null); continue;
    }
    if (!info.isFile() || info.isSymbolicLink() || !inside(before.root, await realpath(absolute))) throw new AppError(409, 'source_boundary', '代码清单包含符号链接或非普通文件，尚未生成成果版本。');
    total += info.size;
    if (info.size > 32 * 1024 * 1024 || total > 256 * 1024 * 1024) throw new AppError(409, 'source_limit', '代码清单超过内容大小上限。');
    let content; let after;
    try { content = await readFile(absolute); after = await lstat(absolute); }
    catch (error) { if (error.code === 'ENOENT') throw changed(); throw error; }
    if (!sameMetadata(info, after)) throw changed();
    observed.set(path, after);
    files.push({ path, sha256: hash(content), bytes: content.length });
  }
  const after = await inspectEngineeringTarget(target);
  const changedRaw = (await git(target, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...target.includePaths])).split('\0');
  const changedFiles = [];
  for (let i = 0; i < changedRaw.length; i += 1) {
    const item = changedRaw[i]; if (!item) continue;
    changedFiles.push({ status: item.slice(0, 2), path: item.slice(3) });
    if (/[RC]/.test(item.slice(0, 2))) i += 1;
  }
  if (before.head !== after.head || before.branch !== after.branch) throw new AppError(409, 'source_changed', '捕获期间代码版本发生变化。');
  if (JSON.stringify(paths) !== JSON.stringify(await listPaths())) throw changed();
  for (const [path, metadata] of observed) {
    let current;
    try { current = await lstat(resolve(before.root, path)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; current = null; }
    if (metadata === null ? current !== null : current === null || !sameMetadata(metadata, current)) throw changed();
  }
  return {
    targetId: target.id, baseHead: target.baseHead, head: after.head, branch: after.branch,
    files, changedFiles, digest: hash(JSON.stringify({ baseHead: target.baseHead, head: after.head, branch: after.branch, files })),
  };
}

export async function publicEngineeringTarget(target, inspectTarget = inspectEngineeringTarget) {
  let available = true; let error = null;
  try { await inspectTarget(target); } catch (cause) { available = false; error = cause.message; }
  return {
    id: target.id, name: target.name, rootPath: target.rootPath, expectedBranch: target.expectedBranch,
    baseHead: target.baseHead, origin: target.origin, actions: target.actions, available, error,
  };
}
