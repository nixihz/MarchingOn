import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCloudObservabilityAdapter, defaultCloudObservationTargets } from '../server/observability-cloud.mjs';

const target = defaultCloudObservationTargets()[0];
const replicaUid = '168045aa-76b8-570d-9f43-eb1cad4fa124';
const podUid = 'b9310e27-bec9-52d9-831a-929743d30fb5';
const deployment = {
  kind: 'Deployment', metadata: { name: target.deployment, namespace: target.namespace, uid: target.deploymentUid, generation: 4 },
  spec: { selector: { matchLabels: target.selector }, template: { spec: { containers: [
    { name: target.container, image: `${target.imageRepository}:v1-12345678`, env: [{ name: 'SECRET', value: 'must-not-leak' }] },
  ] } } }, status: { replicas: 1, readyReplicas: 1, observedGeneration: 4 },
};
const replica = {
  kind: 'ReplicaSet', metadata: { name: 'demo-demand-http-abc', namespace: target.namespace, uid: replicaUid,
    ownerReferences: [{ kind: 'Deployment', uid: target.deploymentUid, controller: true }] },
};
const pod = {
  kind: 'Pod', metadata: { name: 'demo-demand-http-abc-one', namespace: target.namespace, uid: podUid, labels: target.selector,
    ownerReferences: [{ kind: 'ReplicaSet', uid: replicaUid, controller: true }] },
  spec: { containers: [{ name: target.container, image: `${target.imageRepository}:v1-12345678` }] },
  status: { phase: 'Running', containerStatuses: [{ name: target.container, image: `${target.imageRepository}:release`,
    imageID: `${target.imageRepository}@sha256:${'a'.repeat(64)}`, containerID: `containerd://${'b'.repeat(64)}`, ready: true, restartCount: 0 }] },
};
const listed = items => ({ metadata: {}, items });

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'marchingon-cloud-observation-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const executable = join(root, 'kubectl');
  const calls = join(root, 'calls.jsonl'); const marker = join(root, 'pods-count'); const childPid = join(root, 'child.pid');
  const spec = { version: 'v1.33.9', deployment, replicas: listed([replica]), pods: listed([pod]), lines: 1, ...overrides };
  await writeFile(executable, `#!${process.execPath}
const fs=require('node:fs');
const args=process.argv.slice(2),spec=${JSON.stringify(spec)};
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
if(spec.mode==='hang'){fs.writeFileSync(${JSON.stringify(childPid)},String(process.pid));setInterval(()=>{},1000);}
else if(spec.mode==='forbidden'){process.stderr.write('Forbidden token=must-not-leak user=private@example.invalid');process.exitCode=1;}
else if(spec.mode==='overflow'){process.stdout.write('{}');process.stderr.write('must-not-leak'.repeat(100000));}
else if(spec.mode==='invalid'){process.stdout.write('not json password=must-not-leak');}
else if(args[0]==='version')process.stdout.write(JSON.stringify({clientVersion:{gitVersion:spec.version}}));
else if(args.includes('logs')){
 const count=spec.lines;
 for(let i=0;i<count;i++)process.stdout.write((spec.oldTime?'2000-01-01T00:00:00Z':new Date().toISOString())+' '+JSON.stringify({
  level:i%2?'error':'info','X-Request-Id':'secret-request-id',msg:'password=must-not-leak',
  path:'/private/person/123',body:'phone 13900000000',Authorization:'Bearer hidden',version:'untrusted-version'
 })+'\\n');
}else{
 const kind=args[args.indexOf('get')+1];let result=spec[kind==='deployment'?'deployment':kind==='replicasets'?'replicas':'pods'];
 if(kind==='pods'&&spec.changePod){
  const marker=${JSON.stringify(marker)};const n=fs.existsSync(marker)?Number(fs.readFileSync(marker))+1:1;
  fs.writeFileSync(marker,String(n));if(n>1)result.items[0].metadata.uid='c1644ba1-fac2-5882-9274-487e796f1276';
 }
 if(kind==='pods'&&spec.changeContainer){
  const marker=${JSON.stringify(marker)};const n=fs.existsSync(marker)?Number(fs.readFileSync(marker))+1:1;
  fs.writeFileSync(marker,String(n));if(n>1)result.items[0].status.containerStatuses[0].restartCount++;
 }
 process.stdout.write(JSON.stringify(result));
}
`);
  await chmod(executable, 0o700);
  return {
    childPid, adapter: options => createCloudObservabilityAdapter({ executable, targets: [target], ...options }),
    calls: async () => { try { return (await readFile(calls, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } },
  };
}

test('固定子进程核实运行身份，只输出有界日志摘要且不认定任务版本', async t => {
  const f = await fixture(t);
  const observed = await f.adapter().collect(target.id, { manifestId: 'caller-cannot-assert-version' });
  assert.equal(observed.state, 'ok');
  assert.deepEqual(observed.versionHint, {});
  assert.equal(observed.facts.runtimeIdentity.deploymentUid, target.deploymentUid);
  assert.equal(observed.facts.runtimeIdentity.pods[0].uid, podUid);
  assert.equal(observed.facts.runtimeIdentity.pods[0].imageDigest, `sha256:${'a'.repeat(64)}`);
  assert.equal(observed.facts.runtimeIdentity.pods[0].reportedImage.endsWith(':release'), true);
  assert.equal(observed.facts.logs.lineCount, 1);
  assert.equal(observed.facts.logs.completeWindow, null);
  assert.equal(observed.facts.logs.totalErrorsInWindow, null);
  assert.equal(observed.facts.logs.samples[0].levelCounts.info, 1);
  assert.match(observed.facts.logs.samples[0].requestIdHashes[0], /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(observed), /must-not-leak|secret-request-id|13900000000|untrusted-version|private\/person|caller-cannot-assert-version|Authorization|Bearer/);
  assert.match(observed.evidence[0].sha256, /^[a-f0-9]{64}$/);
  const calls = await f.calls();
  assert.equal(calls.filter(args => args.includes('logs')).length, 1);
  assert.ok(calls.every(args => args[0] === 'version' || args.includes('get') || args.includes('logs')));
  const logArgs = calls.find(args => args.includes('logs'));
  assert.ok(logArgs.includes('--since=5m') && logArgs.includes('--tail=5') && logArgs.includes('--limit-bytes=16384'));
  assert.ok(logArgs.includes('demo-demand-http-abc-one'));
});

test('未知来源、参数覆盖和请求URL在创建子进程前拒绝', async t => {
  const f = await fixture(t); const adapter = f.adapter();
  for (const [id, params] of [['other', {}], [target.id, { namespace: 'other' }], [target.id, { url: 'https://external.invalid' }]]) {
    const result = await adapter.collect(id, params);
    assert.equal(result.state, 'unavailable');
  }
  assert.equal((await f.calls()).length, 0);
});

test('Deployment、namespace、selector、owner和镜像归属错误不得读取日志', async t => {
  const variants = [
    { deployment: { ...deployment, metadata: { ...deployment.metadata, uid: replicaUid } } },
    { deployment: { ...deployment, spec: { ...deployment.spec, selector: { matchLabels: { app: 'foreign' } } } } },
    { pods: listed([{ ...pod, metadata: { ...pod.metadata, namespace: 'foreign' } }]) },
    { pods: listed([{ ...pod, metadata: { ...pod.metadata, ownerReferences: [{ kind: 'ReplicaSet', uid: target.deploymentUid, controller: true }] } }]) },
    { pods: listed([{ ...pod, status: { ...pod.status, containerStatuses: [{ ...pod.status.containerStatuses[0], imageID: `foreign/image@sha256:${'a'.repeat(64)}` }] } }]) },
  ];
  for (const variant of variants) {
    const f = await fixture(t, variant);
    assert.equal((await f.adapter().collect(target.id)).state, 'unavailable');
    assert.equal((await f.calls()).filter(args => args.includes('logs')).length, 0);
  }
});

test('观测代次拒绝非整数结构，副本缺口区分目标数量和当前数量', async t => {
  const malformed = await fixture(t, {
    deployment: { ...deployment, status: { ...deployment.status, observedGeneration: { private: 'PRIVATE_FIELD_SENTINEL' } } },
  });
  const rejected = await malformed.adapter().collect(target.id);
  assert.equal(rejected.state, 'unavailable');
  assert.equal(rejected.facts.reason, 'invalid_structure');
  assert.doesNotMatch(JSON.stringify(rejected), /PRIVATE_FIELD_SENTINEL|private/);
  assert.equal((await malformed.calls()).filter(args => args.includes('logs')).length, 0);

  const shortage = await fixture(t, {
    deployment: { ...deployment, spec: { ...deployment.spec, replicas: 3 }, status: { ...deployment.status, replicas: 1, readyReplicas: 1 } },
  });
  const observed = await shortage.adapter().collect(target.id);
  assert.equal(observed.facts.workload.desiredReplicas, 3);
  assert.equal(observed.facts.workload.currentReplicas, 1);
  assert.equal(observed.facts.workload.readyReplicas, 1);
  assert.equal(observed.facts.workload.businessHealthVerified, false);
});

test('分页未结束、重复Pod和过多Pod不当作完整目标', async t => {
  const variants = [
    { pods: { metadata: { continue: 'more' }, items: [pod] } },
    { pods: listed([pod, pod]) },
    { pods: listed(Array.from({ length: 6 }, (_, i) => ({ ...pod, metadata: { ...pod.metadata, uid: `00000000-0000-4000-8000-00000000000${i}` } }))) },
  ];
  for (const variant of variants) {
    const f = await fixture(t, variant);
    const observed = await f.adapter().collect(target.id);
    assert.notEqual(observed.state, 'ok');
    assert.equal((await f.calls()).filter(args => args.includes('logs')).length, 0);
  }
});

test('日志期间Pod替换或容器重启时丢弃混合证据', async t => {
  for (const mutation of ['changePod', 'changeContainer']) {
    const f = await fixture(t, { [mutation]: true });
    const observed = await f.adapter().collect(target.id);
    assert.equal(observed.state, 'unknown');
    assert.equal(observed.facts.reason, 'runtime_changed_during_query');
    assert.equal(observed.facts.runtimeIdentity, undefined);
    assert.equal(observed.facts.logs, undefined);
  }
});

test('日志达上限保持unknown，超行数或超出时间窗不采用正文', async t => {
  for (const [options, reason] of [[{ lines: 5 }, 'log_sample_may_be_truncated'], [{ lines: 6 }, 'log_output_limit'], [{ oldTime: true }, 'log_time_mismatch']]) {
    const f = await fixture(t, options);
    const observed = await f.adapter().collect(target.id);
    assert.notEqual(observed.state, 'ok');
    assert.equal(observed.facts.reason, reason);
    assert.doesNotMatch(JSON.stringify(observed), /must-not-leak|secret-request-id|13900000000/);
  }
  const f = await fixture(t, { lines: 0 });
  const empty = await f.adapter().collect(target.id);
  assert.equal(empty.state, 'ok');
  assert.equal(empty.facts.logs.totalErrorsInWindow, null);
  assert.equal(empty.facts.workload.businessHealthVerified, false);
});

test('版本、权限、JSON和输出失败不泄露原始错误或误报业务故障', async t => {
  for (const [options, reason] of [[{ version: 'v2-unverified' }, 'cli_version_unverified'], [{ mode: 'forbidden' }, 'permission_denied'], [{ mode: 'invalid' }, 'invalid_json'], [{ mode: 'overflow' }, 'output_limit']]) {
    const f = await fixture(t, options);
    const observed = await f.adapter({ maxOutputBytes: 1024 }).collect(target.id);
    assert.equal(observed.facts.reason, reason);
    assert.equal(observed.severity, 'unknown');
    assert.doesNotMatch(JSON.stringify(observed), /must-not-leak|private@example/);
  }
});

test('查询超时会终止自有进程并保留unknown', async t => {
  const f = await fixture(t, { mode: 'hang' });
  const observed = await f.adapter({ timeoutMs: 1200 }).collect(target.id);
  assert.equal(observed.state, 'unknown');
  assert.equal(observed.facts.reason, 'query_timeout');
  const pid = Number(await readFile(f.childPid, 'utf8'));
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
});
