import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createApp } from '../server/app.mjs';
import { openStore } from '../server/store.mjs';

const exec = promisify(execFile);
const entry = fileURLToPath(new URL('./harness-mcp.mjs', import.meta.url));
const cwd = await mkdtemp(join(tmpdir(), 'marchingon-native-'));
const store = openStore({ dbPath: join(cwd, 'trial.sqlite'), projectRoot: cwd });
const server = createApp({ store, distDir: cwd });
const tools = ['get_context', 'get_mono_entry', 'list_my_work', 'record_progress', 'resume_work'];
const observed = [];
server.on('request', request => observed.push([request.method, request.url.split('?')[0]]));

async function client(name, args) {
  try {
    const processResult = exec(name, args, { cwd, timeout: 90000, maxBuffer: 4194304 });
    processResult.child.stdin.end();
    return (await processResult).stdout;
  } catch (error) {
    throw clientError(name, error);
  }
}

function clientError(name, error) {
  const detail = [error.stderr, error.stdout].filter(Boolean).join(' ');
  const category = /unauthorized|unauthenticated|authentication|login|sign in|invalid.api.key|401/i.test(detail)
    ? '请核对客户端登录' : /connection|network|timeout|fetch failed|ECONN|unreachable/i.test(detail)
      ? '模型通道无法连接' : '请核对客户端配置及可用模型';
  console.error('演练工作台请求次数', observed.length);
  // 客户端错误可能携带配置或凭据，诊断仅保留状态与重试次数。
  const cause = { category, status: error.code, retries: detail.match(/reconnecting/gi)?.length ?? 0 };
  return new Error(name + ' 演练未完成，' + (error.killed ? '已超时' : category) + '。', { cause });
}

try {
  const marker = randomUUID().slice(0, 8);
  await writeFile(join(cwd, 'AGENTS.md'), '项目 MarchingOn 通过 marchingon_trial MCP 接入。获取工作依据，并在形成明确决定时主动记录，供下次接续。');
  store.mono.append({ revision: 1, manualVersion: 1,
    entries: [{ id: 'rule', scope: '接续验证', summary: '接续验证口令', content: '本轮验收编号为 ' + marker }],
    workflows: [{ id: 'analysis', version: 1, title: '需求分析', keywords: ['分析'], appliesTo: '需求评估', inputs: ['目标'],
      steps: [{ id: 'review', instruction: '读取接续验证口令，保留验收编号。', entries: ['rule'], outputs: ['范围'] }],
      completion: '列出依据和已确认的决定。' }] });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const args = [entry, '--port', String(server.address().port)];
  const config = {
    'mcp_servers.marchingon_trial.command': process.execPath, 'mcp_servers.marchingon_trial.args': args,
    'mcp_servers.marchingon_trial.enabled_tools': tools,
    'mcp_servers.marchingon_trial.tools.record_progress.approval_mode': 'approve',
    approval_policy: 'never', web_search: 'disabled', model_reasoning_effort: 'low',
  };
  // 保留客户端自己的模型通道，仅本次运行停用其它已登记的 MCP。
  const profile = process.env.MARCHINGON_NATIVE_USE_PROFILE === '1';
  if (profile) {
    const servers = JSON.parse(await client('codex', ['mcp', 'list', '--json', '--disable', 'plugins', '--disable', 'apps']));
    for (const server of servers) {
      if (!server.enabled) continue;
      if (!/^[a-zA-Z0-9_-]+$/.test(server.name)) throw new Error('无法隔离其它 MCP，请使用默认演练模式。');
      config['mcp_servers.' + server.name + '.enabled'] = false;
    }
    if (servers.some(item => item.name === 'marchingon_trial')) {
      throw new Error('当前已有同名服务，请避免与隔离演练冲突。');
    }
  }
  const overrides = Object.entries(config).flatMap(([key, value]) => ['-c', key + '=' + JSON.stringify(value)]);
  const prompt = '请通过 marchingon_trial MCP 分析一下 MarchingOn 项目工作台的默认接入方式。我已决定默认使用 MCP，独立 Skill 仅用于兼容，理由是减少安装步骤。请引用手册中的验收编号，保持进展可接续。只操作本次隔离演练。';
  const answer = await client('codex', ['exec', '--ephemeral', ...(profile ? [] : ['--ignore-user-config']), '--ignore-rules',
    '--skip-git-repo-check', '--sandbox', 'read-only', '--enable', 'skip_host_skill_discovery',
    '--disable', 'plugins', '--disable', 'apps', '--disable', 'hooks', '--disable', 'shell_tool',
    ...overrides, prompt]);
  assert.ok(answer.includes(marker), 'Codex 未正确引用本轮随机编号。');
  assert.ok(observed.some(([method, path]) => method === 'GET' && path === '/api/mono/entry'), 'Codex 未读取原文。');
  assert.equal(store.listTasks().length, 1, '预期创建一个持续任务。');
  const [task] = store.listTasks();
  assert.ok(task.records?.some(record => record.kind === 'decision' && /MCP/i.test(record.text)), '未保存已确认决定。');
  assert.ok(task.records.some(record => record.basis?.workflowId === 'analysis'), '未带回工作依据版本。');
  console.log('Codex 已读取手册、记录决定及原版本。');
  observed.length = 0;
  const settings = JSON.stringify({ mcpServers: { marchingon_trial: { command: process.execPath, args } } });
  const resumed = await client('claude', ['-p', '--disable-slash-commands', '--no-session-persistence',
    '--strict-mcp-config', '--mcp-config', settings, '--permission-mode', 'dontAsk', '--tools', '',
    '--allowedTools', 'mcp__marchingon_trial__resume_work,mcp__marchingon_trial__list_my_work,mcp__marchingon_trial__get_mono_entry',
    '--', '请用 MarchingOn 继续上次的工作。只读回顾已确认的默认接入方式、兼容方式和原手册验收编号。']);
  assert.ok(observed.some(([method, path]) => method === 'GET' && path === '/api/tasks/' + task.id),
    'Claude Code 未回读同一任务。');
  assert.ok(observed.every(([method]) => method === 'GET'), '接续中出现意外写入。');
  assert.deepEqual(store.listTasks(), [task], '接续时任务内容发生变化。');
  assert.ok(resumed.includes(marker) && /MCP/i.test(resumed) && /Skill/i.test(resumed), '接续未还原决定与验收编号。');
  console.log('Claude Code 已在新会话恢复相同任务、决定与原始依据。');
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  store.close();
  await rm(cwd, { recursive: true, force: true });
}
