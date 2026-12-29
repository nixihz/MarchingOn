import { execFile } from 'node:child_process';
import { readlink, realpath } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const appRoot = await realpath(fileURLToPath(new URL('../apps/workbench', import.meta.url)));
const entries = [
  ['scripts/dev.mjs', '开发入口'],
  ['server/index.mjs', 'API 服务'],
  ['node_modules/vite/bin/vite.js', 'Vite'],
];

async function query(program, args) {
  return (await exec(program, args, {
    encoding: 'utf8', timeout: 2000, maxBuffer: 4 * 1024 * 1024,
    // 固定英文日期并保留 UTF-8，避免 ps 和 lsof 转义中文路径。
    env: { ...process.env, LC_ALL: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8' },
  })).stdout;
}

function missingProcess(error) {
  return error.code === 1 && !error.stderr?.trim();
}

async function inspect(pid) {
  let output;
  try {
    output = await query('ps', ['-ww', '-p', String(pid), '-o', 'ppid=,uid=,stat=,lstart=,comm=']);
  } catch (error) {
    if (missingProcess(error)) return null;
    throw error;
  }
  const match = output.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+)$/);
  if (!match || Number(match[2]) !== process.getuid() || match[3].startsWith('Z') || basename(match[5]) !== 'node') return null;
  try {
    const command = (await query('ps', ['-ww', '-p', String(pid), '-o', 'args='])).trim();
    return { pid, ppid: Number(match[1]), started: match[4], executable: match[5], command };
  } catch (error) {
    if (missingProcess(error)) return null;
    throw error;
  }
}

async function processPaths(pid) {
  try {
    if (process.platform === 'linux') {
      return {
        cwd: await realpath(await readlink(`/proc/${pid}/cwd`)),
        programPath: await realpath(await readlink(`/proc/${pid}/exe`)),
      };
    }
    const output = await query('lsof', ['-a', '-p', String(pid), '-d', 'cwd,txt', '-Ffn0']);
    const paths = {};
    let descriptor;
    for (const field of output.split('\0')) {
      const value = field.replace(/^\n/, '');
      if (value.startsWith('f')) descriptor = value.slice(1);
      if (value.startsWith('n') && !paths[descriptor]) paths[descriptor] = value.slice(1);
    }
    if (!paths.cwd || !paths.txt) {
      if (!await inspect(pid)) return null;
      throw new Error('系统未返回工作目录或可执行文件');
    }
    return { cwd: await realpath(paths.cwd), programPath: await realpath(paths.txt) };
  } catch (error) {
    if (missingProcess(error) || ['ENOENT', 'ESRCH'].includes(error.code)) {
      // 查询期间进程可能已经退出；仍存活时不能把查询失败当作未运行。
      if (!await inspect(pid)) return null;
    }
    throw new Error(`无法核实 PID ${pid} 的工作目录和可执行文件：${error.message}`);
  }
}

function entrypoint(record) {
  // 完整匹配启动命令，避免把 node -e 或含入口名称的无关参数识别成工作台。
  for (const [script, label] of entries) {
    for (const path of [script, `./${script}`, resolve(appRoot, script)]) {
      for (const executable of new Set(['node', record.executable, record.programPath, process.execPath])) {
        if (record.command === `${executable} ${path}`) return label;
        if (script === 'server/index.mjs' && record.command === `${executable} --watch ${path}`) return 'API watch';
      }
    }
  }
  return null;
}

function sameProcess(before, after) {
  return after && before.started === after.started && before.command === after.command
    && before.executable === after.executable && before.ppid === after.ppid;
}

async function stop() {
  if (process.argv.length !== 2) throw new Error('用法：node tools/stop-workbench.mjs');
  if (!['darwin', 'linux'].includes(process.platform)) throw new Error('task stop 目前支持 macOS 和 Linux。');
  const output = await query('ps', ['-axww', '-o', 'pid=,uid=,comm=']);
  const candidates = output.split('\n').flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    return match && Number(match[2]) === process.getuid() && basename(match[3]) === 'node'
      ? [Number(match[1])] : [];
  });
  const targets = [];
  for (const pid of candidates) {
    const record = await inspect(pid);
    // 无关 Node 的目录可能已被删除，不应让它阻止本仓库工作台停止。
    if (!record || !entries.some(([script]) =>
      record.command.endsWith(` ${script}`) || record.command.endsWith(`/${script}`))) continue;
    const paths = await processPaths(pid);
    // Volta 的 node 包装进程不转发退出信号，必须定位它启动的真实 Node。
    if (!paths || paths.cwd !== appRoot || basename(paths.programPath) !== 'node') continue;
    const label = entrypoint({ ...record, ...paths });
    if (label) targets.push({ ...record, ...paths, label });
  }
  if (!targets.length) {
    console.log('当前仓库工作台未运行，无需停止。');
    return;
  }

  // 开发入口负责关闭 watch 和 Vite；只通知已核实的顶层进程，避免 worker 被重启。
  const pids = new Set(targets.map(target => target.pid));
  for (const target of targets.filter(target => !pids.has(target.ppid))) {
    const current = await inspect(target.pid);
    if (!current) continue;
    const paths = await processPaths(target.pid);
    if (!paths) continue;
    if (!sameProcess(target, current) || paths.cwd !== appRoot || paths.programPath !== target.programPath) {
      throw new Error(`PID ${target.pid} 身份已变化，未向该进程发送停止信号；请重新核实。`);
    }
    console.log(`正在停止${target.label}（PID ${target.pid}）……`);
    try {
      process.kill(target.pid, 'SIGTERM');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }

  const deadline = Date.now() + 12000;
  let pending = targets;
  while (pending.length) {
    const live = [];
    for (const target of pending) {
      const current = await inspect(target.pid);
      if (current && current.started === target.started && current.command === target.command) live.push(target);
    }
    pending = live;
    if (!pending.length) break;
    if (Date.now() >= deadline) {
      throw new Error(`等待工作台退出超时（PID ${pending.map(target => target.pid).join('、')}）；未强制终止，请检查原启动终端。`);
    }
    await delay(150);
  }
  console.log('当前仓库工作台已停止，本地数据保留。');
}

try {
  await stop();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
