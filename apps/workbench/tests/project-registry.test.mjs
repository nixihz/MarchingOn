import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  describeRegisteredProject, getRegisteredProject, listRegisteredProjects, registeredProjectFingerprint,
  registeredContextTargets, registeredEngineeringTargets, registeredShipyardTargets, registeredCloudObservationTargets,
  resolveRegisteredEngineeringTools,
} from '../server/project-registry.mjs';
import { defaultContextTargets } from '../server/project-context.mjs';
import { defaultEngineeringTargets } from '../server/engineering-targets.mjs';
import { defaultShipyardTargets } from '../server/shipyard-adapter.mjs';
import { defaultCloudObservationTargets } from '../server/observability-cloud.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('登记保留历史序列化契约，仅工程分支按已核实现场校正', () => {
  // 指纹取自脱敏后的登记：公开快照替换了本机路径、项目与集群标识及平台 ID，搬迁前的指纹不再适用，改动登记时须同步更新。
  assert.equal(digest(defaultContextTargets()), '676edf7436ab8fb71f7f8ed5aa5f2859722e50f6710074d1480c63c82fd8941f');
  assert.equal(digest(defaultShipyardTargets()), 'f3e731bd3372cdd85f881eadf9d93ba78efc2aa728278ac782c3f006b8a5394b');
  assert.equal(digest(defaultCloudObservationTargets()), '379bb21f4b2b3cb8e8e56b47a79b9e1e87306481521ba2e78bb808ace4c9d0f4');
  const engineering = registeredEngineeringTargets({ env: {} });
  assert.equal(engineering.length, 1);
  assert.equal(engineering[0].expectedBranch, 'develop');
  // 分支是现场校正的唯一例外，还原该字段后仍须匹配迁移前的完整工程契约。
  engineering[0].expectedBranch = 'feature/marchingon-list-recovery';
  for (const target of engineering) for (const commands of Object.values(target.commands)) {
    for (const command of commands) {
      command.executable = path.basename(command.executable);
      command.env.PATH = '<host-path>';
    }
  }
  assert.equal(digest(engineering), 'eab1fff5707d8dec5462c379574d5d094d4e53d6b571cae103671699f846fe9f');
});

test('业务项目一次登记分别提供读取、工程与只读线上连接，读取范围不会扩充执行范围', () => {
  const project = getRegisteredProject('demo-demand');
  const context = registeredContextTargets()[0];
  const engineering = defaultEngineeringTargets()[0];
  assert.equal(project.rootPath, '/path/to/workspace/demo-demand');
  assert.equal(context.rootPath, project.rootPath);
  assert.equal(engineering.rootPath, project.rootPath);
  assert.equal(context.id, project.id);
  assert.equal(engineering.id, project.id);
  assert.ok(context.includePaths.includes('backend/internal'));
  assert.ok(!engineering.includePaths.some(scope => scope.startsWith('backend')));
  assert.ok(!Object.hasOwn(context, 'commands'));
  assert.deepEqual(Object.keys(engineering.commands), ['verify', 'build']);
  assert.ok(registeredShipyardTargets().every(target => target.repo === project.repository && target.appName === project.id));
  assert.deepEqual(project.release.shipyard.map(target => target.id), ['demo-test', 'demo-prod']);
  assert.deepEqual(project.observation.kubernetes.map(target => target.id),
    ['k8s-demo-demand-a-ns-a', 'k8s-demo-demand-b-prod']);
});

test('修改配置视图或适配器返回值不能改写后续任务继承的事实源', () => {
  const before = describeRegisteredProject('demo-demand');
  const view = listRegisteredProjects()[0];
  view.rootPath = '/tmp/unregistered';
  view.context.includePaths.push('..');
  view.engineering.actions[0].id = 'publish';
  view.engineering.commands.verify[0].args.push('--unsafe');
  view.release.shipyard[0].pipelineId = '1';
  view.observation.kubernetes[0].selector.app = 'different-project';
  const context = registeredContextTargets()[0];
  context.aliases['@/'] = '../outside';
  registeredEngineeringTargets()[0].commands.build[0].env.VITE_API_BASE_URL = 'https://unregistered.invalid';
  registeredShipyardTargets()[0].repo = 'https://unregistered.invalid';
  registeredCloudObservationTargets()[0].selector.app = 'different-project';
  assert.deepEqual(describeRegisteredProject('demo-demand'), before);
  assert.equal(registeredProjectFingerprint('demo-demand'), before.fingerprint);
  assert.deepEqual(registeredContextTargets()[0].aliases, { '@/': 'frontend/src/' });
  assert.equal(registeredEngineeringTargets()[0].commands.build[0].env.VITE_API_BASE_URL, '/api');
});

test('平台工具环境覆盖仅用于既定动作解析，不进入登记视图或改变项目权限', () => {
  const before = describeRegisteredProject('demo-demand');
  const env = {
    PATH: '/tmp/registered-tools', MARCHINGON_ENGINEERING_NODE: '/tmp/registered-node',
    MARCHINGON_ENGINEERING_PNPM: '/tmp/registered-pnpm', SECRET: 'canary-never-disclose',
  };
  const [target] = registeredEngineeringTargets({ env });
  const effective = resolveRegisteredEngineeringTools('demo-demand', { env });
  assert.deepEqual(effective, [
    { id: 'engineering-node', executable: '/tmp/registered-node', source: 'host-environment' },
    { id: 'engineering-pnpm', executable: '/tmp/registered-pnpm', source: 'host-environment' },
  ]);
  assert.ok(resolveRegisteredEngineeringTools('demo-demand', { env: {} }).every(tool => tool.source === 'platform-default'));
  assert.notEqual(digest(effective), digest(resolveRegisteredEngineeringTools('demo-demand', { env: {} })));
  assert.equal(target.commands.verify[0].executable, '/tmp/registered-node');
  assert.equal(target.commands.build[0].executable, '/tmp/registered-pnpm');
  assert.ok(target.commands.verify[0].env.PATH.endsWith(':/tmp/registered-tools'));
  assert.equal(target.commands.verify[0].env.SECRET, undefined);
  assert.deepEqual(target.commands.verify[0].args, ['frontend/scripts/verify-list-recovery.mjs']);
  assert.deepEqual(describeRegisteredProject('demo-demand'), before);
  assert.ok(!JSON.stringify(before).includes('canary-never-disclose'));
  assert.deepEqual(before.provenance.filter(item => item.source === 'platform-default').map(item => item.field),
    ['engineering.actions', 'engineering.tools']);
  for (const field of ['rootPath', 'context.targetId', 'context.includePaths', 'engineering.targetId',
    'engineering.includePaths', 'engineering.commands', 'release.local', 'release.shipyard', 'observation.kubernetes']) {
    assert.ok(before.provenance.some(item => item.field === field && item.source === 'project-registry'));
  }
});

test('未登记项目不能回退到默认项目连接', () => {
  for (const id of ['unknown', '../demo-demand', null, { id: 'demo-demand' }]) {
    assert.throws(() => getRegisteredProject(id), { status: 404, code: 'registered_project_not_found' });
    assert.throws(() => registeredProjectFingerprint(id), { status: 404, code: 'registered_project_not_found' });
  }
});
