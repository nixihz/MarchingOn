import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  describeRegisteredProject, getRegisteredProject, listRegisteredProjects, registeredProjectFingerprint,
  registeredContextTargets, registeredEngineeringTargets, registeredShipyardTargets, registeredCloudObservationTargets,
  resolveRegisteredEngineeringTools,
} from '../server/project-registry.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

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
