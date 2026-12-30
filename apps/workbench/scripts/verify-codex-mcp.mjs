import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('./harness-mcp.mjs', import.meta.url));
const tools = ['get_context', 'resume_work', 'record_progress'];
const title = '隔离演练：跟进列表重试';
const prompt = `请在「MarchingOn 隔离演练」项目接续「${title}」。先查原任务和进展，再为同一任务追加一条进展「已核对筛选条件」，最后重新接续这条任务，确认系统实际记录了什么。只操作这条演练任务。`;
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
        && mcp.default_tools_approval_mode == null && mcp.tools?.record_progress?.approval_mode === 'approve'
        && Object.keys(mcp.tools).length === 1
        && JSON.stringify(mcp.enabled_tools) === JSON.stringify(tools),
      '未确认隔离端口、MCP 工具范围或仅 record_progress 获批，拒绝启动演练。');
      const provider = config.model_providers?.marchingon_verification;
      assert.ok(config.model === model.model && config.model_provider === 'marchingon_verification'
        && provider?.base_url === model.base && provider.wire_api === 'responses'
        && provider.request_max_retries === 0 && provider.stream_max_retries === 0
        && config.approval_policy === 'never',
      'Codex 未加载指定模型通道或隔离审批策略。');
      checked = true;
      finish();
    }, stdin => send(stdin, { id: 1, method: 'initialize', params: { clientInfo: { name: 'marchingon-mcp-verification', version: '1' } } }));
  assert.ok(checked, 'Codex 未返回生效配置。');
}

function resultOf(item) {
  return item.result?.structured_content ?? item.result?.structuredContent
    ?? JSON.parse(item.result?.content?.find(content => content.type === 'text')?.text ?? '{}');
}

function observe(task, report) {
  let before;
  let recordId;
  let followed = false;
  let completed = false;
  return {
    event(event) {
      if (event.type === 'turn.failed' || event.type === 'error')
        throw new Error('Codex 模型或会话失败，已停止本次演练，不自动重试。');
      if (event.type === 'turn.completed') completed = true;
      if (event.type !== 'item.completed') return;
      const item = event.item;
      assert.notEqual(item.type, 'command_execution', '演练只允许使用 MCP。');
      if (item.type !== 'mcp_tool_call') return;
      assert.ok(item.server === 'marchingon' && tools.includes(item.tool), '出现未登记的 MCP 调用。');
      if (item.status !== 'completed' || item.result?.isError || item.result?.is_error) {
        const approval = /approval/i.test(item.error?.message ?? '');
        const code = item.result ? resultOf(item).code : undefined;
        throw new Error(`${item.tool} 失败${approval ? '：Codex 未允许此次写入' : code ? `，错误码 ${code}` : ''}。`);
      }
      if (item.tool === 'get_context') return;
      const result = resultOf(item);
      assert.equal(result.task?.id, task.id, '未接续同一条演练任务。');
      assert.equal(result.task.scopeVersion, task.scopeVersion);
      if (item.tool === 'record_progress') {
        assert.ok(before && !recordId && item.arguments.taskId === task.id && item.arguments.scopeVersion === before.task.scopeVersion
          && item.arguments.kind === 'progress' && result.recordId && !result.reused, '追加工作记录的回执不匹配。');
        recordId = result.recordId;
        report('已追加进展');
      } else if (!before) {
        assert.ok(result.status === 'found' && result.latest?.id === task.records[0].id, '初始任务进度不匹配。');
        before = result;
        report('已接续原任务');
      } else {
        assert.ok(recordId && result.latest?.id === recordId && result.latest.text.includes('已核对筛选条件')
          && result.history.some(record => record.id === before.latest.id), '未回读到同一任务的新增进展和原记录。');
        followed = true;
        report('已核对新旧记录');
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
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-codex-mcp-'));
  let store, engineering, implementation, browser, server;
  try {
    const cwd = join(directory, 'project');
    const home = join(directory, 'home');
    const codexHome = join(home, '.codex');
    await Promise.all([mkdir(cwd), mkdir(codexHome, { recursive: true })]);
    const env = { HOME: home, USERPROFILE: home, CODEX_HOME: codexHome, PATH: process.env.PATH ?? '/usr/bin:/bin',
      XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), TMPDIR: directory,
      NO_PROXY: 'localhost,127.0.0.1' };
    const options = { cwd, env };
    await exec(binary, ['--version'], { ...options, signal: bounded(signal, 3000) })
      .catch(() => { throw new Error('无法运行 Codex，请核对 MARCHINGON_CODEX_BIN。'); });

    const [{ openStore }, { createApp }, { createEngineeringManager }, { createImplementationManager }, { createBrowserVerificationManager }] =
      await Promise.all([import('../server/store.mjs'), import('../server/app.mjs'), import('../server/engineering-manager.mjs'),
        import('../server/implementation-manager.mjs'), import('../server/browser-verification-manager.mjs')]);
    store = openStore({ dbPath: join(directory, 'fixture.sqlite'), projectRoot: cwd, projectName: 'MarchingOn 隔离演练' });
    store.mono.append({ revision: 1, manualVersion: 1,
      entries: [{ id: 'retry', scope: '列表', summary: '重试规则', content: '重试后筛选条件不变。' }],
      workflows: [{ id: 'review', version: 1, title: '核对列表重试', keywords: ['重试'], appliesTo: '列表查询失败',
        inputs: ['筛选条件'], steps: [{ id: 'check', instruction: '核对筛选条件。', entries: ['retry'], outputs: ['进展'] }],
        completion: '记录核对结果。' }] });
    engineering = createEngineeringManager({ store, targets: [], artifactRoot: join(directory, 'artifacts') });
    implementation = createImplementationManager({ store, targets: [], recordRoot: join(directory, 'implementations') });
    browser = await createBrowserVerificationManager({ store, targets: [], engineeringManager: engineering, reportRoot: join(directory, 'reports') });
    server = createApp({ store, distDir: cwd, engineeringManager: engineering, implementationManager: implementation, browserVerificationManager: browser });
    const writes = [];
    server.prependListener('request', request => {
      if (!['GET', 'HEAD'].includes(request.method)) writes.push([request.method, request.url]);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal: bounded(signal, 3000) });
    const { port } = server.address();
    assert.ok(![4140, 4141, Number(channel.port)].includes(port), '隔离端口与工作台或模型通道端口冲突。');
    const seed = await fetch(`http://127.0.0.1:${port}/api/work/records`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-marchingon-client': 'workbench' }, signal: bounded(signal, 3000),
      body: JSON.stringify({ project: store.project.id, title, goal: '查询失败后允许使用原筛选条件重试。',
        requestId: 'mcp-seed', kind: 'goal', text: '重试后筛选条件不变。' }),
    });
    assert.ok(seed.ok, `隔离任务初始化失败，HTTP ${seed.status}。`);
    const { task } = await seed.json();
    writes.length = 0;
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
      'mcp_servers.marchingon.tools.record_progress.approval_mode': 'approve',
    }).flatMap(([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]);
    await checkApproval(binary, overrides, options, signal, port, channel, mcpEntry);
    report('单工具审批预检通过');
    const observation = observe(task, report);
    await spawnCodex(binary, ['exec', '--json', '--ephemeral', '--trust', '--skip-git-repo-check', '--ignore-rules',
      '--enable', 'skip_host_skill_discovery', '--disable', 'shell_tool', '--disable', 'plugins', '--disable', 'apps',
      '--strict-config', ...overrides, prompt], { ...options, env: { ...env, OPENAI_API_KEY: process.env.OPENAI_API_KEY } },
    bounded(signal, 60000), observation.event, stdin => stdin.end());
    observation.finish();
    const saved = store.getTask(task.id);
    assert.deepEqual(writes, [['POST', '/api/work/records']]);
    assert.equal(store.listTasks().length, 1);
    assert.equal(saved.status, task.status);
    assert.equal(saved.records.length, 2);
    assert.deepEqual(saved.records[0], task.records[0]);
    assert.equal(saved.records[1].kind, 'progress');
    assert.match(saved.records[1].text, /已核对筛选条件/);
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
