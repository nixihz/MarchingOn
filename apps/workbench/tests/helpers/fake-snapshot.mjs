import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

const sha256 = value => createHash('sha256').update(value).digest('hex');

async function collectFiles(root, entryPath, out) {
  const full = resolve(root, entryPath);
  let info;
  try { info = await lstat(full); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (info.isDirectory()) {
    for (const item of await readdir(full)) {
      if (item === '.git' || item === 'dist') continue;
      await collectFiles(root, relative(root, join(full, item)), out);
    }
    return;
  }
  if (!info.isFile()) return;
  const content = await readFile(full);
  out.push({ path: relative(root, full), sha256: sha256(content), bytes: content.length });
}

// 供非 Git 语义测试替代真实 git 子进程快照，保留文件内容、增删与分支基线变化检测。
export async function fakeSnapshotTarget(target) {
  const files = [];
  for (const entryPath of target.includePaths ?? []) {
    await collectFiles(target.rootPath, entryPath, files);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const branch = target.expectedBranch;
  const head = target.baseHead;
  return {
    targetId: target.id,
    baseHead: target.baseHead,
    head,
    branch,
    files,
    changedFiles: [],
    digest: sha256(JSON.stringify({ baseHead: target.baseHead, head, branch, files })),
  };
}
