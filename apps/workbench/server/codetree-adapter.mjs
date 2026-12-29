import { spawn } from 'node:child_process';
import { dirname, isAbsolute, normalize } from 'node:path';

const supportedVersion = '0.7.1';
const inheritedKeys = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE'];

class CodetreeFailure extends Error {}

function commandEnvironment(source) {
  return {
    ...Object.fromEntries(inheritedKeys.filter(key => typeof source[key] === 'string').map(key => [key, source[key]])),
    MY_WORKSPACE: '/path/to/workspace',
    MY_WORKTREES: '/opt/worktrees',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    // 状态查询不应运行仓库配置的监视脚本，也不需要更新索引缓存。
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.untrackedCache',
    GIT_CONFIG_VALUE_1: 'false',
  };
}

function runCommand(executable, args, { cwd, env, timeoutMs, maxOutputBytes }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executable, args, { cwd, env, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      reject(new CodetreeFailure('无法启动已登记的 codetree。'));
      return;
    }
    let output = '';
    let size = 0;
    let failure = null;
    let closed = false;
    const stop = message => {
      if (closed || failure) return;
      failure = new CodetreeFailure(message);
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    };
    const timer = setTimeout(() => stop('codetree 查询超时，状态尚未核实。'), timeoutMs);
    const receive = (chunk, capture) => {
      size += Buffer.byteLength(chunk);
      if (size > maxOutputBytes) return stop('codetree 输出超过上限，未采用不完整结果。');
      if (capture) output += chunk;
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => receive(chunk, true));
    child.stderr.on('data', chunk => receive(chunk, false));
    child.on('error', () => { failure ??= new CodetreeFailure('无法启动已登记的 codetree。'); });
    child.on('close', code => {
      closed = true;
      clearTimeout(timer);
      if (failure) return reject(failure);
      if (code !== 0) return reject(new CodetreeFailure('codetree 查询未成功，已有环境状态保持未知。'));
      resolve(output);
    });
  });
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value, max = 256, empty = false) {
  // eslint-disable-next-line no-control-regex -- 外部标识不允许携带控制字符，避免日志和命令参数歧义。
  return typeof value === 'string' && value.length <= max && !/[\u0000-\u001f]/.test(value) && (empty || value.length > 0);
}

function validFeatureId(value) {
  return text(value, 180) && !value.startsWith('-') && !['.', '..'].includes(value) && !/[\\/]/.test(value);
}

function invalid() {
  throw new CodetreeFailure('codetree 返回的数据结构不符合已验证协议，未采用该结果。');
}

function moduleStatus(value) {
  if (!object(value) || !text(value.name) || !text(value.path, 4096) || !isAbsolute(value.path)
    || !text(value.branch, 256, true)) invalid();
  if (value.isDirty !== undefined && value.isDirty !== null && typeof value.isDirty !== 'boolean') invalid();
  const failed = (Object.hasOwn(value, 'error') && value.error !== null)
    || typeof value.isDirty !== 'boolean' || !value.branch;
  return {
    name: value.name, path: normalize(value.path), branch: value.branch || null,
    isDirty: failed ? null : value.isDirty,
    error: failed ? '该代码副本的状态未被 codetree 完整核实，请重新检查。' : null,
  };
}

function feature(value) {
  if (!object(value) || !text(value.name) || !validFeatureId(value.dirName)
    || !text(value.branch, 256, true) || !text(value.base, 256, true)
    || !Array.isArray(value.modules) || value.modules.length > 256) invalid();
  const mainProject = value.mainProject === null ? null : moduleStatus(value.mainProject);
  const modules = value.modules.map(moduleStatus);
  if (new Set(modules.map(module => module.name)).size !== modules.length) invalid();
  return {
    name: value.name, dirName: value.dirName, branch: value.branch || null,
    base: value.base || null, mainProject, modules,
  };
}

function parse(value) {
  try { return JSON.parse(value); }
  catch { throw new CodetreeFailure('codetree 返回的 JSON 无效，未采用该结果。'); }
}

export function createCodetreeAdapter({
  executable = '/opt/homebrew/bin/codetree',
  configPath = '/path/to/workspace/.codetree.yaml',
  env = process.env,
  timeoutMs = 10000,
  maxOutputBytes = 1024 * 1024,
} = {}) {
  if (!isAbsolute(configPath) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1
    || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) throw new TypeError('codetree 服务端配置无效。');
  const options = { cwd: dirname(configPath), env: commandEnvironment(env), timeoutMs, maxOutputBytes };
  const query = args => runCommand(executable, args, options);
  const unavailable = (error, version, fields) => ({
    version, observedAt: new Date().toISOString(), status: 'unavailable', ...fields,
    error: error instanceof CodetreeFailure ? error.message : 'codetree 查询未完成，已有环境状态保持未知。',
  });

  async function discover() {
    let version = null;
    try {
      const versionText = await query(['version']);
      const match = versionText.match(/^codetree version (\d+\.\d+\.\d+)(?:\r?\n|$)/);
      if (!match) throw new CodetreeFailure('无法识别 codetree 版本，尚未执行环境查询。');
      version = match[1];
      if (version !== supportedVersion) throw new CodetreeFailure('当前 codetree 版本尚未验证，请核实适配后再查询。');
      // 该版本的 JSON 列表会实际刷新状态；不使用会输出两个 JSON 值的 -a。
      const value = parse(await query(['list', '-c', configPath, '-o', 'json']));
      if (!Array.isArray(value) || value.length > 1000) invalid();
      const features = value.map(feature);
      if (new Set(features.map(item => item.dirName)).size !== features.length) invalid();
      return { version, observedAt: new Date().toISOString(), status: 'ok', features, error: null };
    } catch (error) { return unavailable(error, version, { features: [] }); }
  }

  async function inspect(featureDirName) {
    if (!validFeatureId(featureDirName)) return unavailable(new CodetreeFailure('只能检查已发现的环境标识。'), null, { feature: null });
    const inventory = await discover();
    if (inventory.status !== 'ok') {
      const { features, ...result } = inventory;
      return { ...result, feature: null };
    }
    const known = inventory.features.find(item => item.dirName === featureDirName);
    if (!known) return unavailable(new CodetreeFailure('该环境不在本次 codetree 发现结果中，请刷新后重新选择。'), inventory.version, { feature: null });
    try {
      const current = feature(parse(await query(['info', known.dirName, '-c', configPath, '-o', 'json'])));
      if (current.dirName !== known.dirName || current.mainProject?.path !== known.mainProject?.path) {
        throw new CodetreeFailure('环境在查询期间发生变化，请重新发现后再检查。');
      }
      return { version: inventory.version, observedAt: new Date().toISOString(), status: 'ok', feature: current, error: null };
    } catch (error) { return unavailable(error, inventory.version, { feature: null }); }
  }

  return { discover, inspect };
}
