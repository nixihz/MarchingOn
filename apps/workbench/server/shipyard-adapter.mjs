import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { registeredShipyardTargets } from './project-registry.mjs';

const cliVersion = '3.5.1';
const pluginVersion = '0.5.0';
const inheritedKeys = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN'];

class ShipyardFailure extends Error {}
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 300) => typeof value === 'string' && value.length > 0 && value.length <= max
  // eslint-disable-next-line no-control-regex -- 外部标识不允许携带控制字符，避免日志和命令参数歧义。
  && !/[\u0000-\u001f]/.test(value);
const numberId = value => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
  || (typeof value === 'string' && /^[1-9]\d{0,14}$/.test(value));
const sameId = (left, right) => numberId(left) && numberId(right) && String(left) === String(right);
const safeText = (value, max = 300) => text(value, max) ? value : null;
const timestamp = value => {
  if (value === undefined || value === null || value === '') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
};
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function invalid() { throw new ShipyardFailure('Shipyard 返回结构或对象归属不符合已核实协议，未采用该结果。'); }
function parse(output) {
  try { return JSON.parse(output); } catch { throw new ShipyardFailure('Shipyard 返回无效 JSON，未采用不完整结果。'); }
}
export function shipYardState(nativeStatus) {
  const states = {
    SUCCESS: 'succeeded', FAILED: 'failed', CANCELED: 'cancelled',
  };
  return Object.hasOwn(states, nativeStatus) ? states[nativeStatus] : 'unknown';
}
export function defaultShipyardTargets() { return registeredShipyardTargets(); }
export function shipYardTargetFingerprint(target) {
  const { id, appName, organizationId, workflowSn, stageSn, pipelineId, environment, repo } = target;
  return digest({ id, appName, organizationId, workflowSn, stageSn, pipelineId: String(pipelineId), environment, repo });
}

function commandEnvironment(env) {
  // 禁止从桌面环境继承可改变云端地址、组织、调试日志或代理的变量。
  return Object.fromEntries(inheritedKeys.filter(key => typeof env[key] === 'string').map(key => [key, env[key]]));
}
function runCommand(executable, args, { env, timeoutMs, maxOutputBytes }) {
  return new Promise((done, fail) => {
    const child = spawn(executable, args, { env, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const output = []; let bytes = 0; let failure = null;
    const stop = message => {
      if (failure) return;
      failure = new ShipyardFailure(message);
      try { if (process.platform === 'win32') child.kill('SIGKILL'); else process.kill(-child.pid, 'SIGKILL'); } catch {}
    };
    const timer = setTimeout(() => stop('Shipyard 只读查询超时，结果保持未知；没有触发发布。'), timeoutMs);
    const receive = (chunk, capture) => {
      bytes += chunk.length;
      if (bytes > maxOutputBytes) return stop('Shipyard 输出超过上限，未采用不完整结果。');
      if (capture) output.push(chunk);
    };
    child.stdout.on('data', chunk => receive(chunk, true)); child.stderr.on('data', chunk => receive(chunk, false));
    child.on('error', () => { failure ??= new ShipyardFailure('无法启动已登记的 Shipyard 查询工具。'); });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure) fail(failure);
      else if (code !== 0) fail(new ShipyardFailure('Shipyard 只读查询未成功，未返回原始错误或凭据。'));
      // UTF-8 字符可能跨越管道分块，收齐字节后解码才能保留中文名称。
      else done(Buffer.concat(output).toString('utf8'));
    });
  });
}
function publicTarget(target) {
  return { id: target.id, name: target.name, appName: target.appName, workflowSn: target.workflowSn,
    stageSn: target.stageSn, pipelineId: target.pipelineId, environment: target.environment, historical: true, readOnly: true };
}
function commonArgs(target) {
  return ['--app-name', target.appName, '--release-workflow-sn', target.workflowSn,
    '--release-stage-sn', target.stageSn, '--organization-id', target.organizationId];
}
function checkStage(value, target) {
  if (!record(value) || value.appName !== target.appName || value.releaseWorkflowSn !== target.workflowSn
    || value.sn !== target.stageSn || !record(value.pipeline) || !sameId(value.pipeline.engineSn, target.pipelineId)) invalid();
  let settings = null;
  const raw = value.pipeline.pipeline?.pipelineConfigVo?.settings;
  if (raw !== undefined && raw !== null) {
    try { settings = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { invalid(); }
    if (!record(settings)) invalid();
  }
  return {
    name: safeText(value.name), pipelineId: String(value.pipeline.engineSn),
    pipelineYamlSha256: typeof value.pipeline.pipelineYaml === 'string'
      ? createHash('sha256').update(value.pipeline.pipelineYaml).digest('hex') : null,
    noParallel: typeof settings?.noParallel === 'boolean' ? settings.noParallel : null,
    concurrencyEnabled: typeof settings?.concurrencyConfig?.enable === 'boolean' ? settings.concurrencyConfig.enable : null,
    historical: true, readOnly: true,
  };
}
function source(value, target) {
  if (!record(value) || !record(value.data) || value.data.repo !== target.repo) invalid();
  const data = value.data;
  let commits = [];
  if (data.commit !== undefined && data.commit !== null && data.commit !== '') {
    let parsed;
    try { parsed = typeof data.commit === 'string' ? JSON.parse(data.commit) : data.commit; } catch { invalid(); }
    if (!Array.isArray(parsed) || parsed.length > 2000) invalid();
    commits = parsed.map(item => {
      if (!record(item) || typeof item.commitId !== 'string' || !/^[a-f0-9]{40}$/i.test(item.commitId)) invalid();
      return item.commitId.toLowerCase();
    });
  }
  return {
    type: safeText(value.type), sign: safeText(value.sign), repo: target.repo, branch: safeText(data.branch),
    commitId: null, commitCandidates: [...new Set(commits)],
    commitMeaning: '来源返回提交记录集合；该集合不能单独证明实际 checkout 或当前目标版本。',
    historical: true, readOnly: true,
  };
}
function stage(value) {
  if (!record(value) || !text(value.index) || !text(value.name) || !record(value.stageInfo)
    || !Array.isArray(value.stageInfo.jobs) || value.stageInfo.jobs.length > 1000) invalid();
  const info = value.stageInfo;
  const jobs = info.jobs.map(job => {
    if (!record(job) || !text(job.jobSign) || !text(job.name) || !text(job.status)) invalid();
    return { sign: job.jobSign, name: job.name, nativeStatus: job.status, state: shipYardState(job.status),
      startTime: timestamp(job.startTime), endTime: timestamp(job.endTime),
      manualGate: job.jobSign.endsWith('-manual_validate'), historical: true, readOnly: true };
  });
  return { key: value.index, name: value.name, nativeStatus: safeText(info.status), state: shipYardState(info.status),
    startTime: timestamp(info.startTime), endTime: timestamp(info.endTime), jobs, historical: true, readOnly: true };
}
function run(value, target, executionNumber) {
  if (!record(value) || !record(value.pipelineRun)) invalid();
  const current = value.pipelineRun;
  if (!sameId(current.pipelineId, target.pipelineId) || !sameId(current.pipelineRunId, executionNumber)
    || !text(current.status) || !Array.isArray(current.sources) || !current.sources.length
    || current.sources.length > 100 || !Array.isArray(current.stages) || current.stages.length > 200) invalid();
  return {
    targetId: target.id, appName: target.appName, workflowSn: target.workflowSn, stageSn: target.stageSn,
    pipelineId: String(current.pipelineId), executionNumber: String(current.pipelineRunId),
    nativeStatus: current.status, state: shipYardState(current.status), createTime: timestamp(current.createTime),
    updateTime: timestamp(current.updateTime), triggerMode: safeText(current.triggerMode),
    sources: current.sources.map(item => source(item, target)), stages: current.stages.map(stage),
    externalRef: `shipyard://${target.appName}/${target.workflowSn}/${target.stageSn}/${executionNumber}`,
    historical: true, readOnly: true,
  };
}
function changeOrder(value, target, executionNumber) {
  if (!record(value) || value.appName !== target.appName) invalid();
  if (value.source === null || value.source === undefined) return null;
  if (!record(value.source)) invalid();
  const origin = value.source;
  if (origin.type !== 'workflow' || origin.workflowSn !== target.workflowSn
    || origin.stageSn !== target.stageSn || !sameId(origin.buildId, executionNumber) || value.envName !== target.environment) return null;
  if (!text(value.sn) || !text(value.changeOrderSn) || !text(value.state)) invalid();
  const artifacts = record(value.artifacts) ? Object.entries(value.artifacts).map(([key, reference]) => {
    if (!text(key, 100) || !text(reference, 1500) || !/^[A-Za-z0-9._:/@+-]+$/.test(reference)) invalid();
    return { key, reference, digest: /@sha256:[a-f0-9]{64}$/i.test(reference) ? reference.slice(-71) : null,
      immutable: /@sha256:[a-f0-9]{64}$/i.test(reference), historical: true, readOnly: true };
  }) : [];
  return {
    id: value.sn, changeOrderSn: value.changeOrderSn, version: safeText(value.changeOrderVersion),
    environment: value.envName, nativeStatus: value.state, state: shipYardState(value.state),
    createdAt: timestamp(value.gmtCreate), artifacts, historical: true, readOnly: true,
  };
}

export function createShipyardAdapter({
  executable = '/opt/homebrew/bin/aliyun', targets = defaultShipyardTargets(), env = process.env,
  timeoutMs = 30000, maxOutputBytes = 8 * 1024 * 1024, maxPages = 50,
} = {}) {
  if (!isAbsolute(executable) || !Array.isArray(targets) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1
    || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || !Number.isSafeInteger(maxPages) || maxPages < 1) throw new TypeError('Shipyard 服务端配置无效。');
  const registered = new Map(targets.map(target => {
    if (!record(target) || !text(target.id) || !text(target.name) || !text(target.appName)
      || !/^[a-zA-Z0-9_-]+$/.test(target.appName) || !/^[a-f0-9]{24,40}$/.test(target.organizationId)
      || !/^[a-f0-9]{32}$/.test(target.workflowSn) || !/^[a-f0-9]{32}$/.test(target.stageSn)
      || !numberId(target.pipelineId) || !text(target.environment) || !text(target.repo, 2000)) throw new TypeError('Shipyard 登记目标无效。');
    return [target.id, { ...target }];
  }));
  if (registered.size !== targets.length) throw new TypeError('Shipyard 目标重复。');
  const options = { env: commandEnvironment(env), timeoutMs, maxOutputBytes };
  const query = async (command, args) => parse(await runCommand(executable, ['rdc', command, ...args], options));
  const targetFor = id => {
    const target = registered.get(id);
    if (!target) throw new ShipyardFailure('只能查询服务端登记的 Shipyard 目标。');
    return target;
  };
  async function versions() {
    const cli = (await runCommand(executable, ['version'], options)).trim();
    const plugin = (await runCommand(executable, ['rdc', 'version'], options)).trim();
    if (cli !== cliVersion || !new RegExp(`^aliyun-cli-rdc ${pluginVersion.replaceAll('.', '\\.')} \\([a-f0-9]+\\)$`).test(plugin)) {
      throw new ShipyardFailure('Shipyard CLI 或 rdc 版本尚未验证，未执行云端查询。');
    }
    return { cli: cliVersion, plugin: pluginVersion };
  }
  const unavailable = (error, fields = {}) => ({ status: 'unavailable', observedAt: new Date().toISOString(), historical: true, readOnly: true,
    ...fields, error: error instanceof ShipyardFailure ? error.message : 'Shipyard 查询未完成，状态保持未知。' });
  async function verifyStage(target) {
    return checkStage(await query('app-stack-get-release-workflow-stage', commonArgs(target)), target);
  }
  async function readRuns(target) {
    const runs = []; const seen = new Set(); const tokens = new Set(); let token = null;
    for (let page = 0; page < maxPages; page += 1) {
      const value = await query('app-stack-list-app-release-stage-runs', [
        ...commonArgs(target), '--pagination', 'keyset', '--order-by', 'id', '--sort', 'asc', '--per-page', '100',
        ...(token ? ['--next-token', token] : []),
      ]);
      if (!record(value) || !Array.isArray(value.data) || value.data.length > 100
        || !Object.hasOwn(value, 'nextToken') || (value.nextToken !== null && !text(value.nextToken, 4096))) invalid();
      for (const item of value.data) {
        if (!record(item) || !numberId(item.number) || !text(item.state) || seen.has(String(item.number))) invalid();
        seen.add(String(item.number));
        runs.push({ executionNumber: String(item.number), nativeStatus: item.state, state: shipYardState(item.state),
          startTime: timestamp(item.startTime), endTime: timestamp(item.endTime), triggerMode: safeText(item.triggerMode),
          historical: true, readOnly: true });
      }
      if (value.nextToken === null) return runs;
      if (tokens.has(value.nextToken) || !value.data.length) throw new ShipyardFailure('Shipyard 分页未完整结束，未采用部分运行清单。');
      token = value.nextToken; tokens.add(token);
    }
    throw new ShipyardFailure('Shipyard 分页超过上限，未采用部分运行清单。');
  }
  async function readChangeOrders(target, executionNumber) {
    const results = []; const seen = new Set(); let total = null; let pages = null;
    for (let page = 1; page <= maxPages; page += 1) {
      const value = await query('app-stack-list-change-orders', ['--app-name', target.appName, '--current', String(page),
        '--page-size', '30', '--organization-id', target.organizationId]);
      if (!record(value) || !Array.isArray(value.records) || value.records.length > 30
        || value.current !== page || !Number.isSafeInteger(value.pages) || value.pages < 0
        || !Number.isSafeInteger(value.total) || value.total < 0) invalid();
      total ??= value.total; pages ??= value.pages;
      if (total !== value.total || pages !== value.pages) throw new ShipyardFailure('Shipyard 部署清单在分页期间变化，未采用部分结果。');
      for (const item of value.records) {
        if (!record(item) || !text(item.sn) || seen.has(item.sn)) invalid();
        seen.add(item.sn);
        const matching = changeOrder(item, target, executionNumber);
        if (matching) results.push(matching);
      }
      if (page >= pages) {
        if (seen.size !== total) throw new ShipyardFailure('Shipyard 部署清单计数不完整，未采用部分结果。');
        return results;
      }
    }
    throw new ShipyardFailure('Shipyard 部署清单分页超过上限，未采用部分结果。');
  }
  return {
    targetFingerprint(id) {
      const target = registered.get(id);
      return target ? shipYardTargetFingerprint(target) : null;
    },
    async discover() {
      try {
        const version = await versions();
        const checked = [];
        for (const target of registered.values()) {
          const configuration = await verifyStage(target);
          checked.push({ ...publicTarget(target), configuration });
        }
        return { status: 'ok', version, observedAt: new Date().toISOString(), targets: checked, historical: true, readOnly: true, error: null };
      } catch (error) { return unavailable(error, { version: null, targets: [] }); }
    },
    async listRuns(targetId) {
      try {
        const target = targetFor(targetId); const version = await versions(); const configuration = await verifyStage(target);
        return { status: 'ok', version, target: publicTarget(target), runs: await readRuns(target),
          configuration, complete: true, observedAt: new Date().toISOString(), historical: true, readOnly: true, error: null };
      } catch (error) { return unavailable(error, { target: null, runs: [], complete: false }); }
    },
    async inspectRun(targetId, executionNumber) {
      try {
        const target = targetFor(targetId);
        if (typeof executionNumber !== 'string' || !numberId(executionNumber)) throw new ShipyardFailure('只能查询明确的 Shipyard 运行序号。');
        const version = await versions(); const configuration = await verifyStage(target);
        const current = run(await query('app-stack-get-release-stage-pipeline-run', [...commonArgs(target), '--execution-number', executionNumber]), target, executionNumber);
        const deployments = await readChangeOrders(target, executionNumber);
        const observation = { configuration, run: current, deployments };
        return { status: 'ok', version, target: publicTarget(target), ...observation, observationDigest: digest(observation),
          observedAt: new Date().toISOString(), historical: true, readOnly: true, error: null,
          limitations: ['这是历史运行只读回读，不代表本任务已发布。', '门槛运行成功不证明当前版本已由有权人员批准。',
            '提交记录集合和可变镜像 tag 均不能单独证明线上不可变版本；技术与业务验收须另行核实。'] };
      } catch (error) { return unavailable(error, { target: null, run: null, deployments: [], observationDigest: null }); }
    },
  };
}
