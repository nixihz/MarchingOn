import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodetreeAdapter } from '../server/codetree-adapter.mjs';

const environment = {
  name: 'feature/task', dirName: 'feature-task', branch: 'feature/task', base: '',
  mainProject: { name: 'workspace', path: '/opt/worktrees/feature-task', branch: 'feature/task', isDirty: false },
  modules: [{ name: 'demo-demand', path: '/opt/worktrees/feature-task/demo-demand', branch: 'feature/task', isDirty: true }],
};

async function fixture(t, spec = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-codetree-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'codetree');
  const configPath = join(directory, '.codetree.yaml');
  const logPath = join(directory, 'calls.jsonl');
  const pidPath = join(directory, 'child.pid');
  await writeFile(configPath, 'workspace: /path/to/workspace\nworktree-root: /opt/worktrees\n');
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const spec = ${JSON.stringify({ version: '0.7.1', list: [environment], info: environment, ...spec })};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({args, cwd:process.cwd(), env:{
  MY_WORKSPACE:process.env.MY_WORKSPACE, MY_WORKTREES:process.env.MY_WORKTREES,
  GIT_TERMINAL_PROMPT:process.env.GIT_TERMINAL_PROMPT, GIT_CONFIG_COUNT:process.env.GIT_CONFIG_COUNT,
  GIT_CONFIG_KEY_0:process.env.GIT_CONFIG_KEY_0, GIT_CONFIG_VALUE_0:process.env.GIT_CONFIG_VALUE_0,
  GIT_DIR:process.env.GIT_DIR, PRIVATE_TEST_VALUE:process.env.PRIVATE_TEST_VALUE
}})+'\\n');
if (args[0] === 'version') {
  process.stdout.write('codetree version '+spec.version+'\\n  commit: fixture\\n');
} else if (spec.mode === 'hang') {
  fs.writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
  setInterval(()=>{},1000);
} else if (spec.mode === 'large') {
  process.stdout.write(JSON.stringify(spec.list));
  process.stderr.write('private-raw-error'.repeat(10000));
} else if (spec.mode === 'broken') {
  process.stdout.write('{');
} else {
  process.stdout.write(JSON.stringify(args[0] === 'list' ? spec.list : spec.info));
  if (spec.mode === 'exit') {
    process.stderr.write('private-raw-error');
    process.exitCode = 7;
  }
}
`);
  await chmod(executable, 0o700);
  return {
    configPath, pidPath,
    adapter: options => createCodetreeAdapter({ executable, configPath, ...options }),
    async calls() {
      try { return (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    },
  };
}

test('codetree 发现保留真实脏状态，检查先回读目录且使用固定参数与环境', async t => {
  const source = await fixture(t);
  const adapter = source.adapter({ env: { ...process.env, MY_WORKSPACE: '/not-allowed', MY_WORKTREES: '/not-allowed',
    GIT_DIR: '/not-allowed', PRIVATE_TEST_VALUE: 'must-not-reach-child' } });
  const inventory = await adapter.discover();
  assert.equal(inventory.status, 'ok');
  assert.equal(inventory.version, '0.7.1');
  assert.equal(inventory.features[0].base, null);
  assert.equal(inventory.features[0].mainProject.isDirty, false);
  assert.equal(inventory.features[0].modules[0].isDirty, true);
  const detail = await adapter.inspect('feature-task');
  assert.equal(detail.status, 'ok');
  assert.equal(detail.feature.branch, 'feature/task');
  assert.ok(!Number.isNaN(Date.parse(detail.observedAt)));
  const calls = await source.calls();
  assert.deepEqual(calls.map(call => call.args), [
    ['version'], ['list', '-c', source.configPath, '-o', 'json'],
    ['version'], ['list', '-c', source.configPath, '-o', 'json'],
    ['info', 'feature-task', '-c', source.configPath, '-o', 'json'],
  ]);
  assert.ok(calls.every(call => call.env.MY_WORKSPACE === '/path/to/workspace' && call.env.MY_WORKTREES === '/opt/worktrees'));
  assert.ok(calls.every(call => call.env.GIT_DIR === undefined && call.env.PRIVATE_TEST_VALUE === undefined));
  assert.ok(calls.every(call => call.env.GIT_TERMINAL_PROMPT === '0'
    && call.env.GIT_CONFIG_KEY_0 === 'core.fsmonitor' && call.env.GIT_CONFIG_VALUE_0 === 'false'));
});

test('状态错误和缺失字段不能变成干净代码副本', async t => {
  const source = await fixture(t, {
    list: [{ ...environment,
      mainProject: { ...environment.mainProject, isDirty: false, error: {} },
      modules: [{ name: 'demo-demand', path: '/opt/worktrees/feature-task/demo-demand', branch: 'feature/task' }],
    }],
  });
  const result = await source.adapter().discover();
  assert.equal(result.status, 'ok');
  for (const repository of [result.features[0].mainProject, ...result.features[0].modules]) {
    assert.equal(repository.isDirty, null);
    assert.match(repository.error, /未被.*核实/);
  }
});

test('未发现或含路径、选项的环境标识不会进入 info 子进程', async t => {
  const source = await fixture(t);
  const adapter = source.adapter();
  for (const id of ['../feature-task', '..', '--config', 'feature\\task', 'feature/task', null]) {
    assert.equal((await adapter.inspect(id)).status, 'unavailable');
  }
  assert.equal((await source.calls()).length, 0);
  assert.equal((await adapter.inspect('another-feature')).status, 'unavailable');
  assert.deepEqual((await source.calls()).map(call => call.args[0]), ['version', 'list']);
});

test('已发现标识中的 shell 字符作为单个参数传递，不能执行命令', async t => {
  const value = 'feature; printf should-not-run';
  const source = await fixture(t, { list: [{ ...environment, dirName: value }], info: { ...environment, dirName: value } });
  const result = await source.adapter().inspect(value);
  assert.equal(result.status, 'ok');
  const calls = await source.calls();
  assert.equal(calls.at(-1).args[1], value);
  assert.equal(calls.at(-1).args.length, 6);
});

test('info 返回另一个目录时拒绝采用，避免把目录变更当作原现场', async t => {
  const source = await fixture(t, { info: { ...environment,
    mainProject: { ...environment.mainProject, path: '/opt/worktrees/some-other-feature' },
  } });
  const result = await source.adapter().inspect('feature-task');
  assert.equal(result.status, 'unavailable');
  assert.equal(result.feature, null);
  assert.match(result.error, /发生变化/);
});

test('未知版本、损坏 JSON、错误结构和非零退出保持明确不可用', async t => {
  const cases = [
    ['未知版本', { version: '0.8.0' }],
    ['损坏 JSON', { mode: 'broken' }],
    ['非数组', { list: {} }],
    ['重复环境', { list: [environment, environment] }],
    ['非法路径', { list: [{ ...environment, mainProject: { ...environment.mainProject, path: '../outside' } }] }],
    ['错误脏状态类型', { list: [{ ...environment, mainProject: { ...environment.mainProject, isDirty: 'false' } }] }],
    ['非零退出', { mode: 'exit' }],
  ];
  for (const [name, spec] of cases) {
    await t.test(name, async t => {
      const source = await fixture(t, spec);
      const result = await source.adapter().discover();
      assert.equal(result.status, 'unavailable');
      assert.deepEqual(result.features, []);
      assert.equal(typeof result.error, 'string');
      assert.doesNotMatch(result.error, /private-raw-error/);
      if (spec.version) assert.deepEqual((await source.calls()).map(call => call.args[0]), ['version']);
    });
  }
});

test('stderr 也计入输出上限，不将之前完整 JSON 当成成功', async t => {
  const source = await fixture(t, { mode: 'large' });
  const result = await source.adapter({ maxOutputBytes: 4096 }).discover();
  assert.equal(result.status, 'unavailable');
  assert.match(result.error, /输出超过上限/);
  assert.deepEqual(result.features, []);
});

test('超时实际结束子进程并返回未知状态', async t => {
  const source = await fixture(t, { mode: 'hang' });
  const result = await source.adapter({ timeoutMs: 600 }).discover();
  assert.equal(result.status, 'unavailable');
  assert.match(result.error, /超时/);
  const pid = Number(await readFile(source.pidPath, 'utf8'));
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
});
