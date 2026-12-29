import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('./harness-mcp.mjs', import.meta.url));
const skill = fileURLToPath(new URL('../../../.agents/skills/marchingon', import.meta.url));
const tools = ['list_tasks', 'get_task_progress', 'update_task', 'wait_task_progress'];
const title = '隔离演练：跟进列表重试';
const prompt = `请在 MarchingOn 找到「${title}」。先查它目前是什么状态、建议下一步是什么；再把同一条任务改为「进行中」；最后以改动前看到的进度为起点跟进一次，确认系统实际记录到了什么。只操作这条演练任务，不启动分析、验证或发布。`;
const bounded = (signal, milliseconds) => AbortSignal.any([signal, AbortSignal.timeout(milliseconds)]);
const elapsed = start => `${((performance.now() - start) / 1000).toFixed(2)} 秒`;

async function modelChannel(signal) {
  assert.ok(process.env.OPENAI_API_KEY?.trim(), '缺少 OPENAI_API_KEY，请在已接入模型通道的环境运行。');
  let gateway;
  try { gateway = new URL(process.env.OPENAI_BASE_URL); } catch { throw new Error('缺少有效的 OPENAI_BASE_URL。'); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(gateway.hostname);
  assert.ok((gateway.protocol === 'https:' || local && gateway.protocol === 'http:')
    && !gateway.username && !gateway.password && !gateway.search && !gateway.hash
    && !['4140', '4141'].includes(gateway.port), '模型通道必须是 HTTPS 或本机 HTTP，且不能指向工作台端口或在 URL 中携带凭据。');
  const base = gateway.href.replace(/\/+$/, '');
  const model = process.env.MARCHINGON_CODEX_MODEL?.trim() || 'group/gpt-6.2-astra';
  let response;
  let catalog;
  try {
    response = await fetch(`${base}/models`, { redirect: 'error', signal: bounded(signal, 4000),
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` } });
    if (response.ok) catalog = await response.json();
    else await response.body?.cancel();
  } catch {
    signal.throwIfAborted();
    throw new Error('模型通道的 /models 请求超时、不可达或返回无效内容。');
  }
  assert.ok(response.ok, `模型通道的 /models 返回 HTTP ${response.status}。`);
  assert.ok(Array.isArray(catalog?.data) && catalog.data.some(item => item?.id === model),
    '模型通道未列出指定模型，请核对 MARCHINGON_CODEX_MODEL。');
  return { base, model, port: gateway.port };
}

function spawnCodex(binary, args, options, signal, onLine, onStart = () => {}) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { ...options, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let failure;
    let escalation;
    const kill = name => {
      if (!child.pid) return;
      try { process.kill(-child.pid, name); } catch (error) { if (error.code !== 'ESRCH') failure ??= error; }
    };
    const stop = (error, graceful = false) => {
      if (failure || escalation) return;
      failure = error;
      child.stdin.end();
      if (!graceful) kill('SIGTERM');
      escalation = setTimeout(() => kill('SIGKILL'), 1000);
    };
    const abort = () => stop(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    child.stdin.on('error', () => {});
    child.on('error', error => { failure ??= error; });
    createInterface({ input: child.stdout }).on('line', line => {
      if (!failure && !escalation) {
        let event;
        try { event = JSON.parse(line); } catch { stop(new Error('Codex 未返回有效的 JSON 事件。')); return; }
        try { onLine(event, child.stdin, () => stop(null, true)); }
        catch (error) { stop(error); }
      }
    });
    child.on('close', status => {
      signal.removeEventListener('abort', abort);
      clearTimeout(escalation);
      if (failure || status !== 0) {
        kill('SIGKILL');
        reject(failure ?? new Error(`Codex 退出，状态码 ${status ?? '未知'}。`));
      } else resolve();
    });
    onStart(child.stdin);
  });
}

async function checkApproval(binary, overrides, options, signal, port, model, mcpEntry) {
  const send = (stdin, payload) => stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  let checked = false;
  await spawnCodex(binary, ['app-server', '--stdio', '--strict-config', ...overrides], options, bounded(signal, 5000),
    (event, stdin, finish) => {
      if (event.id === 1) {
        assert.ok(event.result, 'Codex 配置预检初始化失败。');
        send(stdin, { method: 'initialized' });
        send(stdin, { id: 2, method: 'config/read', params: { includeLayers: false } });
      }
      if (event.id !== 2) return;
      const config = event.result?.config;
      const mcp = config?.mcp_servers?.marchingon;
      assert.ok(mcp?.enabled && Object.keys(config.mcp_servers).length === 1
        && mcp.command === process.execPath && mcp.args.join('\0') === [mcpEntry, '--port', String(port)].join('\0')
        && mcp.default_tools_approval_mode == null && mcp.tools?.update_task?.approval_mode === 'approve'
        && Object.keys(mcp.tools).length === 1
        && JSON.stringify(mcp.enabled_tools) === JSON.stringify(tools),
      '未确认隔离端口、MCP 工具范围或仅 update_task 获批，拒绝启动演练。');
      const provider = config.model_providers?.marchingon_verification;
      assert.ok(config.model === model.model && config.model_provider === 'marchingon_verification'
        && provider?.base_url === model.base && provider.wire_api === 'responses'
        && provider.request_max_retries === 0 && provider.stream_max_retries === 0
        && config.approval_policy === 'never',
      'Codex 未加载指定模型通道或隔离审批策略。');
      checked = true;
      finish();
    }, stdin => send(stdin, { id: 1, method: 'initialize', params: { clientInfo: { name: 'marchingon-skill-verification', version: '1' } } }));
  assert.ok(checked, 'Codex 未返回生效配置。');
}

function resultOf(item) {
  return item.result?.structured_content ?? item.result?.structuredContent
    ?? JSON.parse(item.result?.content?.find(content => content.type === 'text')?.text ?? '{}');
}

function observe(taskId, report) {
  let loaded = false;
  let taskGuideLoaded = false;
  let before;
  let updated = false;
  let followed = false;
  let completed = false;
  return {
    event(event) {
      if (event.type === 'turn.failed' || event.type === 'error')
        throw new Error('Codex 模型或会话失败，已停止本次演练，不自动重试。');
      if (event.type === 'turn.completed') completed = true;
      if (event.type !== 'item.completed') return;
      const item = event.item;
      if (item.type === 'command_execution' && item.exit_code === 0) {
        if (/\bSKILL\.md\b/.test(item.command) && /# MarchingOn 工作指南/.test(item.aggregated_output ?? '') && !loaded) {
          loaded = true;
          report('自动读取 MarchingOn Skill');
        }
        if (/\breferences\/task\.md\b/.test(item.command) && /# 在对话里推进 MarchingOn 任务/.test(item.aggregated_output ?? '')
          && !taskGuideLoaded) {
          taskGuideLoaded = true;
          report('按场景读取任务说明');
        }
      }
      if (item.type !== 'mcp_tool_call') return;
      assert.ok(item.server === 'marchingon' && tools.includes(item.tool), '出现未登记的 MCP 调用。');
      if (item.status !== 'completed' || item.result?.isError || item.result?.is_error) {
        const approval = /approval/i.test(item.error?.message ?? '');
        throw new Error(`${item.tool} 失败${approval ? '：Codex 未允许此次写入' : ''}。`);
      }
      if (item.tool === 'list_tasks') return;
      assert.ok(loaded && taskGuideLoaded && item.arguments?.taskId === taskId, '未先读取 Skill 和任务说明，或调用不是同一条演练任务。');
      const result = resultOf(item);
      if (item.tool === 'get_task_progress') {
        assert.ok(!before && result.task?.id === taskId && result.task.status === 'draft' && result.task.version === 1
          && result.nextStep?.id === 'context' && result.nextStep.state === 'blocked' && /^[a-f0-9]{64}$/.test(result.observation)
          && Array.isArray(result.readErrors) && result.readErrors.length === 0, '初始任务进度不匹配。');
        before = result;
        report('查进度：草稿，修订 1');
      } else if (item.tool === 'update_task') {
        assert.ok(before && !updated && item.arguments.version === before.task.version && item.arguments.status === 'active'
          && result.task?.id === taskId && result.task.status === 'active' && result.task.version === 2
          && result.task.scopeVersion === before.task.scopeVersion, '状态更新回执不匹配。');
        updated = true;
        report('更新状态：进行中，修订 2');
      } else {
        assert.ok(updated && !followed && item.arguments.since === before.observation && result.status === 'changed'
          && result.progress?.task?.id === taskId && result.progress.task.status === 'active' && result.progress.task.version === 2
          && result.progress.nextStep?.id === before.nextStep.id && result.progress.observation !== before.observation,
        '跟进未从原观测标识回读到同一任务的状态变化。');
        followed = true;
        report(`跟进变化：已观测，下一步「${result.progress.nextStep.action}」`);
      }
    },
    finish() {
      assert.ok(completed && followed, 'Codex 未完成自然语言验收链路。');
    },
  };
}

async function run(signal, report, installDir) {
  const binary = process.env.MARCHINGON_CODEX_BIN || process.env.CODEX_APP_RUNTIME_CLI_PATH || 'codex';
  const mcpEntry = installDir ? join(installDir, 'marchingon-mcp.cjs') : entry;
  const channel = await modelChannel(signal);
  report('模型通道预检通过');
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-codex-skill-'));
  let store, engineering, implementation, browser, server;
  try {
    const cwd = join(directory, 'project');
    const home = join(directory, 'home');
    const codexHome = join(home, '.codex');
    const skillsDirectory = join(home, '.agents', 'skills');
    await Promise.all([mkdir(cwd), mkdir(codexHome, { recursive: true }), mkdir(skillsDirectory, { recursive: true })]);
    const env = { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, PATH: process.env.PATH ?? '/usr/bin:/bin',
      XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), TMPDIR: directory,
      NO_PROXY: 'localhost,127.0.0.1' };
    if (installDir) {
      await exec('npx', ['--yes', 'skills@1.9.0', 'add', join(installDir, 'marchingon'), '--skill', 'marchingon',
        '-a', 'codex', '-g', '-y'], { cwd, env: { ...env, DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' }, signal: bounded(signal, 25000) })
        .catch(() => { throw new Error('无法从解压目录用 npx skills 安装到临时 HOME。'); });
      report('下载包 Skill 安装通过');
    } else {
      await cp(skill, join(skillsDirectory, 'marchingon'), { recursive: true });
    }
    const options = { cwd, env };
    await exec(binary, ['--version'], { ...options, signal: bounded(signal, 3000) })
      .catch(() => { throw new Error('无法运行 Codex，请核对 MARCHINGON_CODEX_BIN。'); });

    const [{ openStore }, { createApp }, { createEngineeringManager }, { createImplementationManager }, { createBrowserVerificationManager }] =
      await Promise.all([import('../server/store.mjs'), import('../server/app.mjs'), import('../server/engineering-manager.mjs'),
        import('../server/implementation-manager.mjs'), import('../server/browser-verification-manager.mjs')]);
    store = openStore({ dbPath: join(directory, 'fixture.sqlite'), projectRoot: cwd, projectName: 'MarchingOn 隔离演练' });
    engineering = createEngineeringManager({ store, targets: [], artifactRoot: join(directory, 'artifacts') });
    implementation = createImplementationManager({ store, targets: [], recordRoot: join(directory, 'implementations') });
    browser = await createBrowserVerificationManager({ store, targets: [], engineeringManager: engineering, reportRoot: join(directory, 'reports') });
    const task = store.createTask({ projectId: store.project.id, title, goal: '查询失败后允许使用原筛选条件重试。', acceptance: '重试后筛选条件不变。' });
    server = createApp({ store, distDir: cwd, engineeringManager: engineering, implementationManager: implementation, browserVerificationManager: browser });
    const writes = [];
    server.prependListener('request', request => {
      if (!['GET', 'HEAD'].includes(request.method)) writes.push([request.method, request.url]);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal: bounded(signal, 3000) });
    const { port } = server.address();
    assert.ok(![4140, 4141, Number(channel.port)].includes(port), '隔离端口与工作台或模型通道端口冲突。');
    report('隔离实例就绪');
    if (installDir) {
      await exec(binary, ['mcp', 'add', 'marchingon', '--', process.execPath, mcpEntry, '--port', String(port)],
        { ...options, signal: bounded(signal, 5000) })
        .catch(() => { throw new Error('无法用 codex mcp add 在临时配置登记下载包。'); });
      report('下载包 MCP 登记通过');
    }
    const overrides = Object.entries({
      approval_policy: 'never', sandbox_mode: 'read-only', web_search: 'disabled',
      'shell_environment_policy.inherit': 'none', 'shell_environment_policy.set.PATH': '/usr/bin:/bin',
      model: channel.model, model_provider: 'marchingon_verification',
      'model_providers.marchingon_verification.name': 'MarchingOn verification',
      'model_providers.marchingon_verification.base_url': channel.base,
      'model_providers.marchingon_verification.env_key': 'OPENAI_API_KEY',
      'model_providers.marchingon_verification.wire_api': 'responses',
      'model_providers.marchingon_verification.request_max_retries': 0,
      'model_providers.marchingon_verification.stream_max_retries': 0,
      'model_providers.marchingon_verification.stream_idle_timeout_ms': 20000,
      ...(!installDir && {
        'mcp_servers.marchingon.command': process.execPath,
        'mcp_servers.marchingon.args': [mcpEntry, '--port', String(port)],
      }),
      'mcp_servers.marchingon.enabled_tools': tools,
      'mcp_servers.marchingon.tools.update_task.approval_mode': 'approve',
    }).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]);
    await checkApproval(binary, overrides, options, signal, port, channel, mcpEntry);
    report('单工具审批预检通过');
    const observation = observe(task.id, report);
    await spawnCodex(binary, ['exec', '--json', '--ephemeral', '--trust', '--skip-git-repo-check', '--ignore-rules',
      '--strict-config', ...overrides, prompt], { ...options, env: { ...env, OPENAI_API_KEY: process.env.OPENAI_API_KEY } },
    bounded(signal, 60000), observation.event, stdin => stdin.end());
    observation.finish();
    const saved = store.getTask(task.id);
    assert.ok(saved.status === 'active' && saved.version === 2 && store.listTasks().length === 1
      && JSON.stringify(writes) === JSON.stringify([['PATCH', `/api/tasks/${task.id}`]]), '临时数据库状态或写入次数不匹配。');
    report('核对 Codex 完成与一次落库');
  } finally {
    try {
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
      try { await Promise.all([browser?.close(), implementation?.close(), engineering?.close()]); }
      finally { store?.close(); }
    } finally {
      await rm(directory, { recursive: true, force: true });
      report('隔离实例和临时配置已清理');
    }
  }
}

const controller = new AbortController();
const interrupt = name => controller.abort(new Error(`收到 ${name}，停止本次演练。`));
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
const started = performance.now();
let stageStart = started;
try {
  const { values } = parseArgs({ options: { 'install-dir': { type: 'string' } } });
  await run(controller.signal, label => {
    console.log(`${label}：${elapsed(stageStart)}（累计 ${elapsed(started)}）`);
    stageStart = performance.now();
  }, values['install-dir'] === undefined ? undefined : resolve(values['install-dir']));
  console.log(`自然语言演练通过，总耗时 ${elapsed(started)}。`);
} catch (error) {
  const message = error.name === 'TimeoutError' ? '当前阶段已超时，未重试。' : error.message;
  console.error(`自然语言演练失败（${elapsed(started)}）：${message}`);
  process.exitCode = 1;
} finally {
  process.off('SIGINT', interrupt);
  process.off('SIGTERM', interrupt);
}
