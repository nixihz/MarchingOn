import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, lstat, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { AppError } from './errors.mjs';
import { engineeringEnvironment } from './engineering-targets.mjs';

const exec = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const within = (root, path) => {
  const part = relative(root, path);
  return part === '' || (!part.startsWith('..') && !isAbsolute(part));
};
const appRoot = fileURLToPath(new URL('../', import.meta.url));

export function defaultExecutionTargets({ cacheRoot = resolve(appRoot, '.local/execution/cache') } = {}) {
  const root = resolve(appRoot, '../..');
  const conduitRoot = '/path/to/acme/public/infra/refactor/conduit';
  const rustEnv = { CARGO_TARGET_DIR: resolve(cacheRoot, 'conduit-target'), CARGO_NET_OFFLINE: 'true', RUSTC: '/opt/homebrew/bin/rustc' };
  return [{
    id: 'marchingon', projectKey: 'marchingon', name: 'MarchingOn 提供方契约',
    rootPath: root, baselineMode: 'content-snapshot', expectedBranch: 'main', baseHead: null,
    includePaths: [
      'apps/workbench/server/release-provider.mjs', 'apps/workbench/server/preview.mjs',
      'apps/workbench/server/preview-fixture.mjs', 'apps/workbench/server/errors.mjs',
      'apps/workbench/tests/release-provider.test.mjs', 'apps/workbench/package.json', 'apps/workbench/pnpm-lock.yaml',
    ],
    commands: [{
      id: 'provider-contract', executable: '/Users/<user>/.volta/tools/image/node/24.11.0/bin/node',
      args: ['--test', 'tests/release-provider.test.mjs'], cwd: appRoot,
      env: { PATH: `/Users/<user>/.volta/tools/image/node/24.11.0/bin:${process.env.PATH || ''}` },
    }], timeoutMs: 120000,
  }, {
    id: 'conduit', projectKey: 'conduit', name: 'Conduit 领域与签名契约',
    rootPath: conduitRoot, baselineMode: 'git-ancestor', expectedBranch: 'main',
    baseHead: 'ad34c00788274a2526ca08a2e4b8ba66edce53e0',
    includePaths: ['Cargo.toml', 'Cargo.lock', 'crates'],
    commands: [{
      id: 'domain-states', executable: '/opt/homebrew/bin/cargo',
      args: ['test', '--offline', '--locked', '-p', 'conduit-domain', '--lib', '--', '--test-threads=1'],
      cwd: conduitRoot, env: rustEnv,
    }, {
      id: 'signature-contract', executable: '/opt/homebrew/bin/cargo',
      args: ['test', '--offline', '--locked', '-p', 'conduit-server', '--lib', 'signature::tests', '--', '--test-threads=1'],
      cwd: conduitRoot, env: rustEnv,
    }], timeoutMs: 600000,
  }];
}

async function git(target, args) {
  return (await exec('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c',
    'core.untrackedCache=false', '-C', target.rootPath, ...args],
  { encoding: 'utf8', env: engineeringEnvironment(), timeout: 10000, maxBuffer: 4 * 1024 * 1024 })).stdout;
}

async function inspect(target) {
  if (!['content-snapshot', 'git-ancestor'].includes(target.baselineMode)
    || !Array.isArray(target.includePaths) || !target.includePaths.length
    || target.includePaths.some(path => typeof path !== 'string' || !path || isAbsolute(path)
      || path.startsWith(':') || path.includes('\\') || path.split('/').includes('..')))
    throw new AppError(409, 'execution_target_invalid', '执行目标登记的基线或范围无效。');
  try {
    const root = await realpath(target.rootPath);
    if (root !== await realpath((await git(target, ['rev-parse', '--show-toplevel'])).trim())) throw new Error();
    const branch = (await git(target, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
    if (branch !== target.expectedBranch) throw new Error();
    let head = null;
    try { head = (await git(target, ['rev-parse', '--verify', 'HEAD'])).trim(); }
    catch {
      // 只有明确登记内容基线的未提交仓库，才允许保留真实的空 HEAD。
      if (target.baselineMode !== 'content-snapshot') throw new Error();
      if ((await git(target, ['for-each-ref', '--format=%(refname)', 'refs/heads'])).trim()) throw new Error();
    }
    if (target.baselineMode === 'git-ancestor') {
      if (!/^[a-f0-9]{40,64}$/.test(target.baseHead || '') || !head) throw new Error();
      await git(target, ['merge-base', '--is-ancestor', target.baseHead, head]);
    } else if (target.baseHead !== null) throw new Error();
    return { root, head, branch };
  } catch {
    throw new AppError(409, 'execution_target_unavailable', '执行仓库、分支或版本基线无法核实，没有启动检查。');
  }
}

export async function snapshotExecutionTarget(target) {
  const before = await inspect(target);
  const paths = async () => [...new Set((await git(target,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...target.includePaths]))
    .split('\0').filter(Boolean))].sort();
  const changed = () => new AppError(409, 'execution_source_changed', '快照期间源码或登记清单发生变化，请重新核实。');
  async function capture() {
    const list = await paths();
    if (!list.length || list.length > 20000) throw new AppError(409, 'execution_source_limit', '代码清单为空或超过上限。');
    const files = [];
    let bytes = 0;
    for (const path of list) {
      const file = resolve(before.root, path);
      if (!within(before.root, file)) throw new AppError(409, 'execution_source_boundary', '代码路径超出登记范围。');
      let info;
      try { info = await lstat(file); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        files.push({ path, sha256: null, bytes: 0, deleted: true }); continue;
      }
      if (!info.isFile() || info.isSymbolicLink() || !within(before.root, await realpath(file)))
        throw new AppError(409, 'execution_source_boundary', '执行快照不读取链接、目录或越界文件。');
      bytes += info.size;
      if (info.size > 32 * 1024 * 1024 || bytes > 256 * 1024 * 1024)
        throw new AppError(409, 'execution_source_limit', '执行快照超过大小上限。');
      const content = await readFile(file);
      const after = await lstat(file);
      if (info.ino !== after.ino || info.size !== after.size || info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs)
        throw changed();
      files.push({ path, sha256: hash(content), bytes: content.length });
    }
    if (JSON.stringify(list) !== JSON.stringify(await paths())) throw changed();
    return files;
  }
  const files = await capture();
  const after = await inspect(target);
  if (before.head !== after.head || before.branch !== after.branch) throw changed();
  // 再次读取内容，拒绝已读文件在遍历后半段被改写造成的混合版本。
  if (JSON.stringify(files) !== JSON.stringify(await capture())) throw changed();
  const raw = (await git(target, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...target.includePaths])).split('\0');
  const dirty = [];
  for (let index = 0; index < raw.length; index += 1) {
    if (!raw[index]) continue;
    dirty.push({ path: raw[index].slice(3), status: raw[index].slice(0, 2) });
    if (/[RC]/.test(raw[index].slice(0, 2))) index += 1;
  }
  const final = await inspect(target);
  if (before.head !== final.head || before.branch !== final.branch) throw changed();
  return {
    targetId: target.id, projectKey: target.projectKey, baselineMode: target.baselineMode,
    head: after.head, branch: after.branch, files, dirty,
    digest: hash(JSON.stringify({ targetId: target.id, baselineMode: target.baselineMode,
      baseHead: target.baseHead, head: after.head, branch: after.branch, files })),
  };
}

export function publicExecutionProject(target) {
  return {
    id: target.projectKey, name: target.name, repositoryKey: target.id, targetIds: [target.id],
    baselineMode: target.baselineMode, executorId: 'local-node',
    accessScope: 'registered-checks', capabilities: target.commands.map(command => command.id),
    limitations: ['仅本机登记检查；不是远端执行、安全沙箱或业务发布。'],
  };
}
