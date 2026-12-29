import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShipyardAdapter, defaultShipyardTargets } from '../server/shipyard-adapter.mjs';

const target = defaultShipyardTargets()[1];
const sha = 'a'.repeat(40);
const stageDefinition = {
  appName: target.appName, releaseWorkflowSn: target.workflowSn, sn: target.stageSn, name: '生产阶段',
  pipeline: { engineSn: target.pipelineId, pipelineYaml: '固定的示例流水线',
    pipeline: { pipelineConfigVo: { settings: JSON.stringify({ noParallel: false, concurrencyConfig: { enable: false }, password: 'must-not-leak' }) } } },
};
const runDetail = { pipelineRun: {
  pipelineId: Number(target.pipelineId), pipelineRunId: 14, status: 'SUCCESS', createTime: 1787295256000, updateTime: 1787296260000,
  creator: 'private-person',
  sources: [{ type: 'codeup', sign: 'demo_demand', data: { branch: 'v0.0.5', repo: target.repo,
    commit: JSON.stringify([{ commitId: sha, commitAuthor: 'private-author', commitMsg: 'private-message' }]) } }],
  stages: [{ index: 'release_gate', name: '研发卡点', stageInfo: { status: 'SUCCESS', jobs: [{
    jobSign: 'release_gate-manual_validate', name: '研发卡点', status: 'SUCCESS',
    params: '{"TOKEN":"must-not-leak"}', result: '{"password":"must-not-leak"}',
  }] } }],
} };
const change = {
  appName: target.appName, sn: 'change-row', changeOrderSn: 'change-order', envName: 'prod', state: 'SUCCESS',
  changeOrderVersion: '20260821152831-760', gmtCreate: '2026-08-21T07:28:31Z',
  source: { type: 'workflow', workflowSn: target.workflowSn, stageSn: target.stageSn, buildId: 14 },
  artifacts: { 'image.default': 'registry.example/demo-demand:v0.0.5-aaaaaaa' },
  snapshot: { password: 'must-not-leak' },
};

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-shipyard-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, 'aliyun');
  const logPath = join(directory, 'calls.jsonl'); const pidPath = join(directory, 'child.pid');
  const spec = {
    cliVersion: '3.5.1', pluginVersion: '0.5.0', stage: stageDefinition, run: runDetail,
    runPages: [{ data: [{ number: '14', state: 'SUCCESS', startTime: '2026-08-21T07:28:31Z' }], nextToken: null }],
    changePages: [{ current: 1, pages: 1, total: 1, records: [change] }], ...overrides,
  };
  await writeFile(executable, `#!${process.execPath}
const fs=require('node:fs');
const spec=${JSON.stringify(spec)};
const args=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)},JSON.stringify({args,env:{
 token:process.env.ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN,
 endpoint:process.env.ALIBABA_CLOUD_YUNXIAO_API_BASE_URL,
 organization:process.env.ALIBABA_CLOUD_YUNXIAO_ORGANIZATION_ID,
 private:process.env.PRIVATE_TEST_VALUE,proxy:process.env.HTTPS_PROXY
}})+'\\n');
const get = key => args[args.indexOf(key)+1];
if(args[0]==='version') process.stdout.write(spec.cliVersion+'\\n');
else if(args[1]==='version') process.stdout.write('aliyun-cli-rdc '+spec.pluginVersion+' (63c22d6045)\\n');
else if(spec.mode==='hang'){
 fs.writeFileSync(${JSON.stringify(pidPath)},String(process.pid));
 setInterval(()=>{},1000);
}else if(spec.mode==='large'){
 process.stdout.write(JSON.stringify(spec.stage));
 process.stderr.write('private-token-must-not-leak'.repeat(100000));
}else if(spec.mode==='broken')process.stdout.write('{');
else{
 const command=args[1];
 let result=spec.stage;
 if(command==='app-stack-get-release-stage-pipeline-run')result=spec.run;
 if(command==='app-stack-list-app-release-stage-runs'){
  const index=args.includes('--next-token')?Number(get('--next-token')):0;
  result=spec.runPages[index]||spec.runPages.at(-1);
 }
 if(command==='app-stack-list-change-orders')result=spec.changePages[Number(get('--current'))-1]||spec.changePages.at(-1);
 const output=Buffer.from(JSON.stringify(result));
 if(spec.mode==='split-unicode'){
  const boundary=output.findIndex(byte=>byte>127)+1;
  process.stdout.write(output.subarray(0,boundary));
  setTimeout(()=>process.stdout.write(output.subarray(boundary)),30);
 }else process.stdout.write(output);
 if(spec.mode==='exit'){process.stderr.write('private-token-must-not-leak');process.exitCode=1;}
}
`);
  await chmod(executable, 0o700);
  return {
    pidPath, adapter: options => createShipyardAdapter({ executable, targets: [target], ...options }),
    async calls() { try { return (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } },
  };
}

test('真实子进程只执行固定只读命令，核实归属并丢弃人员和变量正文', async t => {
  const f = await fixture(t);
  const a = f.adapter({ env: { ...process.env, ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN: 'existing-test-token',
    ALIBABA_CLOUD_YUNXIAO_API_BASE_URL: 'https://untrusted.example',
    ALIBABA_CLOUD_YUNXIAO_ORGANIZATION_ID: 'other-org', PRIVATE_TEST_VALUE: 'private', HTTPS_PROXY: 'private' } });
  const result = await a.inspectRun('demo-prod', '14');
  assert.equal(result.status, 'ok');
  assert.equal(result.run.state, 'succeeded');
  assert.equal(result.run.pipelineId, target.pipelineId);
  assert.equal(result.run.executionNumber, '14');
  assert.equal(result.run.sources[0].commitId, null);
  assert.deepEqual(result.run.sources[0].commitCandidates, [sha]);
  assert.equal(result.run.stages[0].jobs[0].manualGate, true);
  assert.equal(result.deployments[0].artifacts[0].immutable, false);
  assert.equal(result.deployments[0].artifacts[0].digest, null);
  assert.equal(result.configuration.noParallel, false);
  assert.equal(result.configuration.concurrencyEnabled, false);
  assert.match(result.observationDigest, /^[a-f0-9]{64}$/);
  assert.equal(result.historical, true); assert.equal(result.readOnly, true);
  assert.doesNotMatch(JSON.stringify(result), /must-not-leak|private-person|private-author|private-message|existing-test-token/);
  const calls = await f.calls();
  assert.deepEqual(calls.map(x => x.args.slice(0, 2)), [
    ['version'], ['rdc', 'version'], ['rdc', 'app-stack-get-release-workflow-stage'],
    ['rdc', 'app-stack-get-release-stage-pipeline-run'], ['rdc', 'app-stack-list-change-orders'],
  ]);
  assert.ok(calls.every(x => x.env.token === 'existing-test-token' && x.env.endpoint === undefined
    && x.env.organization === undefined && x.env.private === undefined && x.env.proxy === undefined));
  assert.ok(calls.filter(x => x.args[1]?.startsWith('app-stack-')).every(x => x.args.includes(target.organizationId)));
});

test('CLI 在中文 UTF-8 字符中间分块时保留完整阶段名称', async t => {
  const f = await fixture(t, { mode: 'split-unicode' });
  const result = await f.adapter().inspectRun('demo-prod', '14');
  assert.equal(result.status, 'ok');
  assert.equal(result.configuration.name, '生产阶段');
  assert.equal(result.run.stages[0].name, '研发卡点');
  assert.equal(result.run.stages[0].jobs[0].name, '研发卡点');
});

test('非法目标或运行序号不进入子进程，无法注入命令或目标参数', async t => {
  const f = await fixture(t);
  for (const id of ['--api-base-url', '../prod', 'demo-prod; touch /tmp/unsafe', null]) {
    assert.equal((await f.adapter().inspectRun(id, '14')).status, 'unavailable');
  }
  for (const id of ['0', '-1', '14;echo unsafe', '--help', 14, '1e2']) {
    assert.equal((await f.adapter().inspectRun('demo-prod', id)).status, 'unavailable');
  }
  assert.deepEqual(await f.calls(), []);
});

test('阶段、流水线、运行和源码归属不匹配均拒绝，不因请求参数正确而采信', async t => {
  const cases = [
    { stage: { ...stageDefinition, appName: 'other' } },
    { stage: { ...stageDefinition, releaseWorkflowSn: 'f'.repeat(32) } },
    { stage: { ...stageDefinition, pipeline: { engineSn: '9999' } } },
    { run: { pipelineRun: { ...runDetail.pipelineRun, pipelineId: 9999 } } },
    { run: { pipelineRun: { ...runDetail.pipelineRun, pipelineRunId: 15 } } },
    { run: { pipelineRun: { ...runDetail.pipelineRun, sources: [{ data: { repo: 'https://other/repo.git' } }] } } },
  ];
  for (const spec of cases) {
    const f = await fixture(t, spec);
    const result = await f.adapter().inspectRun('demo-prod', '14');
    assert.equal(result.status, 'unavailable'); assert.equal(result.run, null);
    assert.deepEqual(result.deployments, []);
  }
});

test('键集分页完整结束才返回运行清单，未知原生状态保持unknown', async t => {
  const f = await fixture(t, { runPages: [
    { data: [{ number: '1', state: 'FAILED' }], nextToken: '1' },
    { data: [{ number: '2', state: 'NEW_VENDOR_STATUS' }], nextToken: null },
  ] });
  const result = await f.adapter().listRuns('demo-prod');
  assert.equal(result.status, 'ok'); assert.equal(result.complete, true);
  assert.deepEqual(result.runs.map(x => [x.executionNumber, x.state]), [['1', 'failed'], ['2', 'unknown']]);
  const queries = (await f.calls()).filter(x => x.args[1] === 'app-stack-list-app-release-stage-runs');
  assert.equal(queries.length, 2);
  assert.ok(queries.every(x => x.args.includes('keyset') && x.args.includes('asc')));
  assert.deepEqual(queries[1].args.slice(-2), ['--next-token', '1']);
});

test('重复分页token、重复运行、缺失终止标识和页数上限均不返回部分清单', async t => {
  const cases = [
    { runPages: [{ data: [{ number: '1', state: 'SUCCESS' }], nextToken: '1' },
      { data: [{ number: '2', state: 'SUCCESS' }], nextToken: '1' }] },
    { runPages: [{ data: [{ number: '1', state: 'SUCCESS' }], nextToken: '1' },
      { data: [{ number: '1', state: 'SUCCESS' }], nextToken: null }] },
    { runPages: [{ data: [], total: 0 }] },
    { runPages: [{ data: [{ number: '1', state: 'SUCCESS' }], nextToken: '1' }], maxPages: 1 },
  ];
  for (const { maxPages, ...spec } of cases) {
    const f = await fixture(t, spec); const result = await f.adapter({ maxPages: maxPages || 50 }).listRuns('demo-prod');
    assert.equal(result.status, 'unavailable'); assert.equal(result.complete, false); assert.deepEqual(result.runs, []);
  }
});

test('部署单跨页按确定运行与环境关联，无来源和其他运行不得冒充本次结果', async t => {
  const f = await fixture(t, { changePages: [
    { current: 1, pages: 2, total: 3, records: [{ ...change, sn: 'manual', source: null },
      { ...change, sn: 'other-run', source: { ...change.source, buildId: 15 } }] },
    { current: 2, pages: 2, total: 3, records: [change] },
  ] });
  const result = await f.adapter().inspectRun('demo-prod', '14');
  assert.equal(result.status, 'ok'); assert.deepEqual(result.deployments.map(x => x.id), ['change-row']);
  assert.equal((await f.calls()).filter(x => x.args[1] === 'app-stack-list-change-orders').length, 2);
});

test('部署单分页计数漂移或重复记录不能产生完整发布观测', async t => {
  const cases = [
    [{ current: 1, pages: 2, total: 2, records: [change] }, { current: 2, pages: 2, total: 3, records: [] }],
    [{ current: 1, pages: 1, total: 2, records: [change] }],
    [{ current: 1, pages: 1, total: 2, records: [change, change] }],
  ];
  for (const changePages of cases) {
    const f = await fixture(t, { changePages }); const result = await f.adapter().inspectRun('demo-prod', '14');
    assert.equal(result.status, 'unavailable'); assert.equal(result.run, null); assert.deepEqual(result.deployments, []);
  }
});

test('未知CLI版本、无效JSON或非零退出只返回脱敏错误', async t => {
  for (const spec of [{ cliVersion: '3.5.2' }, { pluginVersion: '0.6.0' }, { mode: 'broken' }, { mode: 'exit' }]) {
    const f = await fixture(t, spec); const result = await f.adapter().discover();
    assert.equal(result.status, 'unavailable'); assert.deepEqual(result.targets, []);
    assert.doesNotMatch(JSON.stringify(result), /private-token/);
    if (spec.cliVersion || spec.pluginVersion) assert.equal((await f.calls()).length, 2);
  }
});

test('stderr计入输出上限，合法stdout不能掩盖超量尾部', async t => {
  const f = await fixture(t, { mode: 'large' }); const result = await f.adapter({ maxOutputBytes: 4096 }).discover();
  assert.equal(result.status, 'unavailable'); assert.match(result.error, /输出超过上限/);
});

test('只读查询超时实际结束自有子进程且不报告云端失败', async t => {
  const f = await fixture(t, { mode: 'hang' }); const result = await f.adapter({ timeoutMs: 1500 }).discover();
  assert.equal(result.status, 'unavailable'); assert.match(result.error, /超时.*未知/);
  const pid = Number(await readFile(f.pidPath, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('供应商状态与对象原型同名时仍保留原生值并返回unknown', async t => {
  const statuses = ['constructor', '__proto__', 'PAUSED', 'RUNNING', 'WAITING', 'INIT', 'PENDING', 'CANCELLED'];
  const f = await fixture(t, { runPages: [{ data: statuses.map((state, index) => ({ number: index + 1, state })), nextToken: null }] });
  const result = await f.adapter().listRuns('demo-prod');
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.runs.map(item => item.nativeStatus), statuses);
  assert.ok(result.runs.every(item => item.state === 'unknown'));
});
