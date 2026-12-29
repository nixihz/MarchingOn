import test from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildChildEnvironment, createCodexAdapter, executeJsonlProcess } from '../server/codex-adapter.mjs';
import { openStore } from '../server/store.mjs';
import { createRunManager } from '../server/run-manager.mjs';

const report = {
  summary: '已有明确目标，但需要核实验收样例。',
  findings: [{ severity: 'warning', detail: '资料未说明空结果的界面行为。', sourceIds: ['brief'] }],
  nextSteps: ['补充空结果场景的可观察验收。'],
  limitations: ['未检查实际代码或运行环境。'],
};
const finalItem = value => ({ type: 'item.completed', item: { id: 'answer', type: 'agent_message', text: JSON.stringify(value) } });
const completed = { type: 'turn.completed', usage: { input_tokens: 123, output_tokens: 45 } };

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'marchingon-runner-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function childScript(events, trailing = '') {
  return `const events = ${JSON.stringify(events)};
    for (const event of events) process.stdout.write(JSON.stringify(event) + '\\n');
    ${trailing}`;
}

function execute(cwd, script, options = {}) {
  return executeJsonlProcess({
    executable: process.execPath,
    args: ['-e', script],
    cwd,
    input: '冻结的任务输入',
    timeoutMs: 3000,
    sourceIds: new Set(['brief']),
    ...options,
  });
}

const rejectsWith = code => error => {
  assert.equal(error.code, code);
  assert.equal(typeof error.message, 'string');
  assert.ok(error.message.length > 0);
  return true;
};

async function readPid(path) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { return Number(await readFile(path, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await delay(10);
    }
  }
  throw new Error('测试子进程没有写出 PID。');
}

function assertStopped(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
}

test('JSONL 子进程返回结构化结果、会话引用与可用用量，不传出推理或 stderr', async t => {
  const cwd = await directory(t);
  const events = [];
  const script = childScript([
    { type: 'thread.started', thread_id: 'thread-test-42' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'reasoning', text: '内部推理测试标记' } },
    finalItem(report),
    { type: 'turn.completed', usage: { input_tokens: 123, output_tokens: 45, cached_input_tokens: 20, reasoning_output_tokens: -1, private_detail: '不应保留的用量字段' } },
  ], "process.stderr.write('不应保留的诊断正文');");
  const outcome = await execute(cwd, script, { onEvent: event => events.push(event) });
  assert.deepEqual(outcome.result, report);
  assert.equal(outcome.hostThreadId, 'thread-test-42');
  assert.deepEqual(outcome.usage, { input_tokens: 123, cached_input_tokens: 20, output_tokens: 45 });
  assert.ok(events.some(event => event.type === 'host.started'));
  assert.ok(events.some(event => event.type === 'analysis.completed'));
  assert.ok(events.every(event => !Number.isNaN(Date.parse(event.createdAt))));
  assert.doesNotMatch(JSON.stringify({ outcome, events }), /内部推理测试标记|诊断正文|private_detail|不应保留的用量字段/);
});

test('退出码为零也必须有合法结果和完成事件，引用不能超出上下文', async t => {
  const cwd = await directory(t);
  const cases = [
    ['没有结果', [completed]],
    ['没有完成事件', [finalItem(report)]],
    ['结果不是 JSON', [{ type: 'item.completed', item: { type: 'agent_message', text: '任务已经完成' } }, completed]],
    ['引用未知来源', [finalItem({ ...report, findings: [{ severity: 'info', detail: '引用了不存在的资料', sourceIds: ['not-in-bundle'] }] }), completed]],
  ];
  for (const [name, events] of cases) {
    await t.test(name, () => assert.rejects(execute(cwd, childScript(events)), rejectsWith('invalid_result')));
  }
});

test('先前合法结果不能掩盖后续损坏或未知的 JSONL 尾部', async t => {
  const cwd = await directory(t);
  const prefix = [finalItem(report), completed];
  const cases = [
    ['带换行的损坏事件', "process.stdout.write('broken-json\\n');"],
    ['没有换行的损坏尾部', "process.stdout.write('{broken-tail');"],
    ['没有换行的未知尾部', "process.stdout.write(JSON.stringify({type:'unrecognized.event'}));"],
    ['格式不完整的事件', "process.stdout.write(JSON.stringify({item:{}})+'\\n');"],
  ];
  for (const [name, tail] of cases) {
    await t.test(name, () => assert.rejects(execute(cwd, childScript(prefix, tail)), rejectsWith('invalid_protocol')));
  }
});

test('宿主工具工作项与未经核实的配置错误不能进入成功结果', async t => {
  const cwd = await directory(t);
  await t.test('出现命令执行工作项', () => assert.rejects(execute(cwd, childScript([
    { type: 'item.started', item: { type: 'command_execution', command: 'echo denied' } },
    finalItem(report), completed,
  ])), rejectsWith('unexpected_tool')));
  await t.test('出现 MCP 调用工作项', () => assert.rejects(execute(cwd, childScript([
    { type: 'item.completed', item: { type: 'mcp_tool_call', server: 'not-allowed', tool: 'write' } },
    finalItem(report), completed,
  ])), rejectsWith('unexpected_tool')));
  await t.test('出现未知 item.error', () => assert.rejects(execute(cwd, childScript([
    { type: 'item.completed', item: { type: 'error', message: 'Unrecognized runtime policy warning' } },
    finalItem(report), completed,
  ])), rejectsWith('host_configuration')));
});

test('两项已核实配置提示只记录提示事实，不替代分析结果', async t => {
  const cwd = await directory(t);
  const events = [];
  const notices = [
    { type: 'item.completed', item: { type: 'error', message: 'Under-development features enabled: skip_host_skill_discovery.' } },
    { type: 'item.completed', item: { type: 'error', message: 'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed;' } },
  ];
  const outcome = await execute(cwd, childScript([...notices, finalItem(report), completed]), { onEvent: event => events.push(event) });
  assert.deepEqual(outcome.result, report);
  assert.equal(events.filter(event => event.type === 'host.notice').length, 2);
  await assert.rejects(execute(cwd, childScript([...notices, completed])), rejectsWith('invalid_result'));
});

test('宿主失败事件或非零退出码不能因已输出结果而变为成功', async t => {
  const cwd = await directory(t);
  await t.test('宿主明确失败', () => assert.rejects(execute(cwd, childScript([
    finalItem(report), completed, { type: 'turn.failed', error: { message: '诊断详情不应回传' } },
  ])), error => {
    assert.equal(error.code, 'host_failed');
    assert.doesNotMatch(error.message, /诊断详情/);
    return true;
  }));
  await t.test('非零退出', () => assert.rejects(execute(cwd, childScript([finalItem(report), completed], 'process.exitCode = 7;')), rejectsWith('host_exit')));
});

test('超时会结束实际子进程并返回明确失败', async t => {
  const cwd = await directory(t);
  const pidPath = join(cwd, 'timeout-pid.txt');
  const script = `require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const promise = execute(cwd, script, { timeoutMs: 500 });
  const checked = assert.rejects(promise, rejectsWith('timeout'));
  const pid = await readPid(pidPath);
  await checked;
  assertStopped(pid);
});

test('取消会结束本次实际子进程，取消前不会误报完成', async t => {
  const cwd = await directory(t);
  const pidPath = join(cwd, 'cancel-pid.txt');
  const controller = new AbortController();
  const script = `require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const promise = execute(cwd, script, { signal: controller.signal });
  const checked = assert.rejects(promise, rejectsWith('cancelled'));
  const pid = await readPid(pidPath);
  controller.abort();
  await checked;
  assertStopped(pid);
});

test('已取消的请求不启动子进程', async t => {
  const cwd = await directory(t);
  const controller = new AbortController();
  controller.abort();
  const pidPath = join(cwd, 'should-not-exist.txt');
  await assert.rejects(execute(cwd, `require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));`, { signal: controller.signal }), rejectsWith('cancelled'));
  await assert.rejects(readFile(pidPath), error => error.code === 'ENOENT');
});

test('stdout 或 stderr 超过总输出上限均停止运行', async t => {
  const cwd = await directory(t);
  for (const stream of ['stdout', 'stderr']) {
    await t.test(stream, () => assert.rejects(execute(cwd, `process.${stream}.write('x'.repeat(8192)); setInterval(() => {}, 1000);`, { outputLimit: 1024 }), rejectsWith('output_limit')));
  }
});

test('独立分析环境保留必要系统项但隔离桌面 IPC、线程与权限注入', () => {
  const input = {
    PATH: '/test/bin',
    HOME: '/test/user',
    LANG: 'zh_CN.UTF-8',
    CODEX_HOME: '/test/codex',
    CODEX_THREAD_ID: 'unrelated-thread',
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'desktop',
    CODEX_DESKTOP_HOST_AUTH_TOKEN: 'synthetic-test-marker',
    CODEX_MCP_SERVER_COMMAND: 'unrelated-host',
    CODEX_SANDBOX_MODE: 'danger-full-access',
    SANDBOX_MODE: 'danger-full-access',
    AGENT_BROWSER_AUTO_CONNECT: '1',
    NODE_OPTIONS: '--require /unrelated/injection.cjs',
    DYLD_INSERT_LIBRARIES: '/unrelated/injection.dylib',
    BASH_ENV: '/unrelated/injection.sh',
  };
  const filtered = buildChildEnvironment(input);
  assert.deepEqual(filtered, { PATH: '/test/bin', HOME: '/test/user', LANG: 'zh_CN.UTF-8', CODEX_HOME: '/test/codex' });
  assert.equal(input.CODEX_THREAD_ID, 'unrelated-thread');
});

test('复用已有 API 路由时只在子环境映射 exec 凭据，原环境和明确凭据不被改写', () => {
  const source = { OPENAI_BASE_URL: 'https://example.test/v1', OPENAI_API_KEY: 'synthetic-existing-value', https_proxy: 'http://127.0.0.1:7890' };
  const child = buildChildEnvironment(source);
  assert.equal(child.CODEX_API_KEY, 'synthetic-existing-value');
  assert.equal(child.https_proxy, source.https_proxy);
  assert.equal(source.CODEX_API_KEY, undefined);
  assert.equal(buildChildEnvironment({ ...source, CODEX_API_KEY: 'synthetic-explicit-value' }).CODEX_API_KEY, 'synthetic-explicit-value');
  assert.equal(buildChildEnvironment({ OPENAI_API_KEY: 'synthetic-without-route' }).CODEX_API_KEY, undefined);
});

function managedFixture(t) {
  const store = openStore({ dbPath: ':memory:', projectRoot: '/tmp/marchingon-manager-project' });
  const created = store.createTask({
    projectId: store.project.id, title: '分析当前任务', goal: '找出验收缺口', acceptance: '每条结论可追溯',
  });
  const { task, bundle } = store.createBundle(created.id, { version: created.version, sourceIds: ['brief'] }, [
    { id: 'brief', title: '需求', path: 'brief.md', origin: 'project', sha256: 'fixed-snapshot', bytes: 6, content: '输入快照' },
  ]);
  const makeRun = () => store.createRun(task.id, {
    version: store.getTask(task.id).version, bundleId: bundle.id, role: 'analyst', requestId: `request-${Math.random().toString(36).slice(2)}`,
  }, { skillVersion: 'skill-test-v1' }).run;
  t.after(() => store.close());
  return { store, task, bundle, makeRun };
}

test('管理器把固定输入交给一次执行，范围变化后收回的结果仍绑定原包并标过期', async t => {
  const state = managedFixture(t);
  const cwd = await directory(t);
  let captured;
  let calls = 0;
  const adapter = {
    async capabilities() { return { host: {}, roles: [] }; },
    async run(input) {
      calls += 1;
      captured = input;
      const outcome = await execute(cwd, childScript([finalItem(report), completed]), { signal: input.signal, onEvent: input.onEvent });
      return { ...outcome, hostVersion: 'fixture', skillVersion: 'skill-test-v1' };
    },
  };
  const manager = createRunManager({ store: state.store, adapter });
  const run = state.makeRun();
  manager.start(run.id);
  manager.start(run.id);
  const current = state.store.getTask(state.task.id);
  state.store.patchTask(current.id, { version: current.version, goal: '改变后的范围' });
  const outcome = await manager.wait(run.id);
  assert.equal(calls, 1);
  assert.equal(captured.bundle.taskSnapshot.goal, '找出验收缺口');
  assert.equal(captured.expectedSkillVersion, 'skill-test-v1');
  assert.equal(outcome.status, 'succeeded');
  assert.equal(outcome.stale, true);
  assert.equal(outcome.bundleDigest, state.bundle.digest);
  assert.deepEqual(outcome.result, report);
  assert.equal(state.store.getTask(state.task.id).evidence.length, 0);
  await manager.close();
});

test('停止与关闭管理器分别保存 cancelled 和 interrupted，终态不会被后续结果覆盖', async t => {
  for (const action of ['cancel', 'close']) {
    await t.test(action, async t => {
      const state = managedFixture(t);
      const cwd = await directory(t);
      const pidFile = join(cwd, 'manager-child.pid');
      const adapter = {
        async capabilities() { return { host: {}, roles: [] }; },
        async run(input) {
          const script = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
          return execute(cwd, script, { signal: input.signal, onEvent: input.onEvent });
        },
      };
      const manager = createRunManager({ store: state.store, adapter });
      const run = state.makeRun();
      manager.start(run.id);
      const pid = await readPid(pidFile);
      if (action === 'cancel') await manager.cancel(run.id);
      else await manager.close();
      assertStopped(pid);
      const finished = state.store.getRunById(run.id);
      assert.equal(finished.status, action === 'cancel' ? 'cancelled' : 'interrupted');
      assert.equal(finished.result, null);
      assert.ok(finished.finishedAt);
      assert.deepEqual(await manager.cancel(run.id), finished);
      await manager.close();
    });
  }
});

test('方法版本与登记版本不同不能收为成功结果', async t => {
  const state = managedFixture(t);
  const adapter = {
    async capabilities() { return { host: {}, roles: [] }; },
    async run() { return { result: report, usage: null, hostVersion: 'fixture', skillVersion: 'changed-skill', hostThreadId: null }; },
  };
  const manager = createRunManager({ store: state.store, adapter });
  const run = state.makeRun();
  manager.start(run.id);
  const finished = await manager.wait(run.id);
  assert.equal(finished.status, 'failed');
  assert.equal(finished.result, null);
  assert.match(finished.error, /方法.*变化/);
  await manager.close();
});

async function withEnvironment(values, action) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await action();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function adapterExecutable(cwd, exitCode = 0) {
  const executable = join(cwd, 'codex-fixture');
  const observedPath = join(cwd, 'observed.json');
  const script = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('codex-cli 0.167.1\\n');
} else {
  const schemaPath = args[args.indexOf('--output-schema') + 1];
  fs.writeFileSync(${JSON.stringify(observedPath)}, JSON.stringify({
    args,
    home: process.env.HOME,
    codexHome: process.env.CODEX_HOME,
    cwd: process.cwd(),
    homeExists: fs.statSync(process.env.HOME).isDirectory(),
    codexHomeExists: fs.statSync(process.env.CODEX_HOME).isDirectory(),
    cwdExists: fs.statSync(process.cwd()).isDirectory(),
    schemaExists: fs.statSync(schemaPath).isFile()
  }));
  ${childScript([finalItem(report), completed])}
  process.exitCode = ${exitCode};
}
`;
  await writeFile(executable, script, { mode: 0o700 });
  await chmod(executable, 0o700);
  return { executable, observedPath };
}

const adapterBundle = {
  id: 'bundle-fixture',
  digest: 'fixture-digest',
  taskSnapshot: { title: '验证分析输入', goal: '找出验收缺口', acceptance: '列出可核实的缺口', contexts: [] },
  sources: [{ id: 'brief', title: '需求说明', sha256: 'fixture-sha', content: '需要验证空结果行为。' }],
  warnings: [],
};

test('适配器使用独立 HOME、CODEX_HOME 与工作目录，成功或失败后均清理', async t => {
  await withEnvironment({ CODEX_API_KEY: 'synthetic', MARCHINGON_CODEX_MODEL: 'gpt-test' }, async () => {
    for (const exitCode of [0, 7]) {
      await t.test(exitCode === 0 ? '成功后清理' : '失败后清理', async t => {
        const cwd = await directory(t);
        const { executable, observedPath } = await adapterExecutable(cwd, exitCode);
        const originalHome = process.env.HOME;
        const originalCodexHome = process.env.CODEX_HOME;
        const adapter = createCodexAdapter({ executable, timeoutMs: 3000 });
        if (exitCode === 0) {
          const outcome = await adapter.run({ bundle: adapterBundle, role: 'analyst' });
          assert.deepEqual(outcome.result, report);
        } else {
          await assert.rejects(adapter.run({ bundle: adapterBundle, role: 'analyst' }), rejectsWith('host_exit'));
        }
        const observed = JSON.parse(await readFile(observedPath, 'utf8'));
        assert.equal(observed.homeExists, true);
        assert.equal(observed.codexHomeExists, true);
        assert.equal(observed.cwdExists, true);
        assert.equal(observed.schemaExists, true);
        assert.notEqual(observed.home, originalHome);
        assert.notEqual(observed.codexHome, originalCodexHome);
        const codexRelative = relative(observed.home, observed.codexHome);
        assert.ok(codexRelative && !codexRelative.startsWith('..') && !isAbsolute(codexRelative));
        assert.notEqual(observed.cwd, cwd);
        await assert.rejects(access(observed.home), error => error.code === 'ENOENT');
        await assert.rejects(access(observed.codexHome), error => error.code === 'ENOENT');
        await assert.rejects(access(observed.cwd), error => error.code === 'ENOENT');
      });
    }
  });
});

test('没有已有 API 凭据时不开放分析执行，发现宿主不等于可执行', async t => {
  const cwd = await directory(t);
  const { executable, observedPath } = await adapterExecutable(cwd);
  await withEnvironment({ CODEX_API_KEY: undefined, OPENAI_API_KEY: undefined }, async () => {
    const capabilities = await createCodexAdapter({ executable }).capabilities();
    assert.equal(capabilities.host.installed, true);
    assert.equal(capabilities.host.version, '0.167.1');
    assert.equal(capabilities.host.executionEnabled, false);
    assert.match(capabilities.host.message, /API/);
    await assert.rejects(access(observedPath), error => error.code === 'ENOENT');
  });
});

test('项目冻结执行配置驱动实际模型参数，公开配置不包含路由和凭据正文', async t => {
  const cwd = await directory(t);
  const { executable, observedPath } = await adapterExecutable(cwd);
  await withEnvironment({
    CODEX_API_KEY: 'synthetic-private-credential',
    MARCHINGON_CODEX_MODEL: 'project-bound-model',
    OPENAI_BASE_URL: 'https://fixture-route.example.test/v1',
  }, async () => {
    const adapter = createCodexAdapter({ executable, timeoutMs: 3000 });
    const profile = await adapter.profile();
    assert.equal(profile.available, true);
    assert.equal(profile.model, 'project-bound-model');
    assert.deepEqual(profile.sources, {
      model: 'env:MARCHINGON_CODEX_MODEL', executable: 'registered-adapter:executable', provider: 'env:OPENAI_BASE_URL',
    });
    assert.doesNotMatch(JSON.stringify(profile), /synthetic-private-credential|fixture-route\.example/);
    const role = profile.roles.find(item => item.id === 'analyst');
    const outcome = await adapter.run({
      bundle: adapterBundle, role: 'analyst', expectedSkillVersion: role.skillVersion,
      expectedRuntimeProfile: profile,
    });
    const observed = JSON.parse(await readFile(observedPath, 'utf8'));
    assert.equal(observed.args[observed.args.indexOf('--model') + 1], 'project-bound-model');
    assert.equal(outcome.runtimeFingerprint, profile.fingerprint);
    process.env.MARCHINGON_CODEX_MODEL = 'changed-model';
    await rm(observedPath);
    await assert.rejects(adapter.run({ bundle: adapterBundle, role: 'analyst', expectedRuntimeProfile: profile }), rejectsWith('runtime_changed'));
    await assert.rejects(access(observedPath), error => error.code === 'ENOENT');
  });
});

test('同版本宿主文件被替换也会阻断绑定任务，运行期间模型变化不收为成功', async t => {
  await withEnvironment({ CODEX_API_KEY: 'synthetic', MARCHINGON_CODEX_MODEL: 'stable-model' }, async () => {
    const cwd = await directory(t);
    const { executable, observedPath } = await adapterExecutable(cwd);
    const adapter = createCodexAdapter({ executable, timeoutMs: 3000 });
    const profile = await adapter.profile();
    const content = await readFile(executable, 'utf8');
    await writeFile(executable, `${content}\n// 让同版本宿主替换可被检测。\n`);
    await assert.rejects(adapter.run({ bundle: adapterBundle, role: 'analyst', expectedRuntimeProfile: profile }), rejectsWith('runtime_changed'));
    await assert.rejects(access(observedPath), error => error.code === 'ENOENT');
    await writeFile(executable, content);
    await assert.rejects(adapter.run({
      bundle: adapterBundle, role: 'analyst', expectedRuntimeProfile: profile,
      onEvent: event => {
        if (event.type === 'analysis.completed') process.env.MARCHINGON_CODEX_MODEL = 'changed-mid-run';
      },
    }), rejectsWith('runtime_changed'));
    assert.ok(JSON.parse(await readFile(observedPath, 'utf8')).args.includes('stable-model'));
  });
});

test('生效模型来源区分环境覆盖和宿主配置，同值来源变化不伪造执行身份变化', async t => {
  const cwd = await directory(t);
  const { executable } = await adapterExecutable(cwd);
  await writeFile(join(cwd, 'config.toml'), 'model = "same-effective-model"\n');
  await withEnvironment({ CODEX_HOME: cwd, CODEX_API_KEY: 'synthetic',
    MARCHINGON_CODEX_MODEL: 'same-effective-model', OPENAI_BASE_URL: undefined }, async () => {
    const adapter = createCodexAdapter({ executable });
    const environment = await adapter.profile();
    delete process.env.MARCHINGON_CODEX_MODEL;
    const host = await adapter.profile();
    assert.equal(environment.sources.model, 'env:MARCHINGON_CODEX_MODEL');
    assert.equal(host.sources.model, 'host-config:model');
    assert.equal(host.sources.provider, 'platform-default:openai-route');
    assert.equal(host.model, 'same-effective-model');
    assert.equal(environment.fingerprint, host.fingerprint);
  });
});

test('运行管理器必须核对实际绑定回执，并在执行后重新检查项目状态', async t => {
  for (const scenario of ['wrong-runtime', 'disabled-during-run']) {
    await t.test(scenario, async t => {
      const state = managedFixture(t);
      let checks = 0;
      let expected;
      const manager = createRunManager({
        store: state.store,
        runtimeBinding: async () => {
          checks += 1;
          if (scenario === 'disabled-during-run' && checks > 1)
            throw new (await import('../server/errors.mjs')).AppError(409, 'project_disabled', '项目已停用');
          return { runtimeProfile: { fingerprint: 'bound-runtime' } };
        },
        adapter: {
          async run(input) {
            expected = input.expectedRuntimeProfile;
            return { result: report, skillVersion: 'skill-test-v1',
              runtimeFingerprint: scenario === 'wrong-runtime' ? 'different-runtime' : 'bound-runtime' };
          },
        },
      });
      const run = state.makeRun();
      manager.start(run.id);
      const finished = await manager.wait(run.id);
      assert.equal(expected.fingerprint, 'bound-runtime');
      assert.equal(finished.status, 'failed');
      assert.equal(finished.result, null);
      assert.match(finished.error, scenario === 'wrong-runtime' ? /执行配置.*不一致/ : /项目已停用/);
      assert.equal(checks, scenario === 'wrong-runtime' ? 1 : 2);
      await manager.close();
    });
  }
});
