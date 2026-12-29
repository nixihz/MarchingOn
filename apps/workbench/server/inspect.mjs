import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

const execute = promisify(execFile);

async function git(root, args) {
  // 关闭可能调用外部脚本的状态缓存，检查不运行仓库提供的程序。
  const result = await execute('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-C', root, ...args], {
    timeout: 5000,
    maxBuffer: 1024 * 1024,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return result.stdout;
}

async function optionalRef(root, args) {
  try {
    return await git(root, args);
  } catch (error) {
    // 只有“引用不存在”可以为空；超时或执行失败仍需保持未知。
    if (error.code === 1 && !error.killed && !error.signal) return null;
    throw error;
  }
}

function parseStatus(value) {
  const records = value.split('\0');
  const files = [];
  for (let index = 0; index < records.length; index += 1) {
    const line = records[index];
    if (!line) continue;
    files.push({ status: line.slice(0, 2), path: line.slice(3) });
    if (line[0] === 'R' || line[0] === 'C' || line[1] === 'R' || line[1] === 'C') index += 1;
  }
  return files;
}

export async function inspectRepository(rootPath) {
  const observedAt = new Date().toISOString();
  const unavailable = message => ({
    status: 'unavailable', head: null, branch: null, dirty: null, changedFiles: [], observedAt, message,
  });
  try {
    const root = await realpath(resolve(rootPath));
    const topLevel = (await git(root, ['rev-parse', '--show-toplevel'])).trim();
    if (await realpath(topLevel) !== root) return unavailable('登记目录不是 Git 仓库根目录。');
    const [branchResult, headResult, status] = await Promise.all([
      optionalRef(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
      optionalRef(root, ['rev-parse', '--verify', '--quiet', 'HEAD']),
      git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
    ]);
    const head = headResult?.trim() || null;
    const branch = branchResult?.trim() || (head ? '(detached)' : null);
    if (!branch && !head) return unavailable('无法核实仓库分支与提交。');
    const changedFiles = parseStatus(status);
    return {
      status: 'ok', head, branch, dirty: changedFiles.length > 0, changedFiles, observedAt,
      message: !head ? '仓库尚无提交；以下修改状态来自实际 Git 查询。' : changedFiles.length ? '存在未提交修改；HEAD 不包含这些修改。' : '代码副本无未提交修改；运行环境与 Agent 尚未检查。',
    };
  } catch {
    return unavailable('无法读取登记项目的 Git 状态，请检查目录、Git 可用性或查询是否超时。');
  }
}
