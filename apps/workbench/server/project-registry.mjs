import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from './errors.mjs';
import { applyRehearsalRegistration } from './rehearsal-profile.mjs';

const registryVersion = 'registered-projects-v1';
const platformDefaults = {
  id: 'marchingon-local-v1',
  engineering: {
    actions: [
      { id: 'verify', label: '运行回归检查' }, { id: 'build', label: '构建成果' },
      { id: 'preview', label: '启动预览' }, { id: 'preview.stop', label: '停止预览' },
    ],
    toolchainPath: '../.local/toolchains/demo/node_modules/.bin/',
    tools: {
      'engineering-node': { binary: 'node', environmentKey: 'MARCHINGON_ENGINEERING_NODE' },
      'engineering-pnpm': { binary: 'pnpm', environmentKey: 'MARCHINGON_ENGINEERING_PNPM' },
    },
  },
};
const engineeringToolchain = fileURLToPath(new URL(platformDefaults.engineering.toolchainPath, import.meta.url));

// 项目身份只登记一次，读取、工程执行与线上只读连接分别保留各自边界。
const registrations = applyRehearsalRegistration([{
  id: 'demo-demand', name: 'demo-demand', rootPath: '/path/to/workspace/demo-demand',
  repository: 'https://codeup.example.com/acme/org/demo/demo-demand.git',
  context: {
    includePaths: ['AGENTS.md', 'DESIGN.md', 'README.md', 'Taskfile.yml', 'package.json',
      'frontend/AGENTS.md', 'frontend/Taskfile.yml', 'frontend/package.json', 'frontend/src', 'frontend/scripts',
      'backend/AGENTS.md', 'backend/Taskfile.yml', 'backend/api', 'backend/internal', 'backend/deploy/README.md',
      'deploy/shipyard/test-pipeline.yaml'],
    aliases: { '@/': 'frontend/src/' },
  },
  engineering: {
    name: 'demo-demand 列表恢复试点',
    expectedBranch: 'develop', baseHead: '483a5edc160ff146364dac865b9626a8fb201d43',
    origin: 'registered-existing-checkout',
    includePaths: ['frontend', 'packages', 'patches', 'DESIGN.md', 'Taskfile.yml', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'vite.config.ts', '.npmrc'],
    commands: {
      verify: [{ executableRef: 'engineering-node', args: ['frontend/scripts/verify-list-recovery.mjs'], cwd: '.' }],
      build: [{ executableRef: 'engineering-pnpm', args: ['--dir', 'frontend', 'build'], cwd: '.', env: { VITE_ASSET_BASE_URL: '/', VITE_API_BASE_URL: '/api' } }],
    },
    artifactPath: 'frontend/dist', timeoutMs: 300000,
  },
  release: {
    local: { targetId: 'local-demo', providerTargetId: 'local-release://demo-demand' },
    shipyard: {
      organizationId: '6ebb90c2a93c8ee9896af5d3', workflowSn: '1f4dc0cd693891a8d73c5b795d55af52',
      stages: [
        { id: 'demo-test', name: 'demo-demand 测试阶段', stageSn: '40696323a83060f8b35a0e00e5d8f5f6', pipelineId: '9000001', environment: 'test-1' },
        { id: 'demo-prod', name: 'demo-demand 生产阶段', stageSn: '0e2ea588afbed56f8cd571ec5452703c', pipelineId: '9000002', environment: 'prod' },
      ],
    },
  },
  observation: {
    kubernetes: {
      deployment: 'demo-demand-http', container: 'demo-demand-http',
      selector: { app: 'demo-demand-http' }, imageRepository: 'registry.example.com/org/demo-demand',
      environment: 'production',
      targets: [
        {
          id: 'k8s-demo-demand-a-ns-a', name: 'Demand · demo-a / ns-a',
          context: 'prod-demo-a', namespace: 'ns-a', clusterUid: 'e4a99ef7-7976-54cc-a70b-f9471db853aa',
          deploymentUid: '78d15022-4330-5b48-88a4-0d3a02a40ebb',
        },
        {
          id: 'k8s-demo-demand-b-prod', name: 'Demand · demo-b / prod',
          context: 'prod-demo-b', namespace: 'prod', clusterUid: 'e56515c7-9529-5439-8acb-2dc9d343e0be',
          deploymentUid: '9ce8029c-e54f-54ea-9353-59618feb8bd6',
        },
      ],
    },
  },
}]);

function registrationFor(id) {
  const project = registrations.find(item => item.id === id);
  if (!project) throw new AppError(404, 'registered_project_not_found', '项目尚未登记，不能继承连接或执行范围。');
  return project;
}

function shipyardTargets(project) {
  const source = project.release.shipyard;
  return source.stages.map(item => ({
    ...item, organizationId: source.organizationId, appName: project.name,
    workflowSn: source.workflowSn, repo: project.repository,
  }));
}

function observationTargets(project) {
  const source = project.observation.kubernetes;
  return source.targets.map(item => ({
    ...item, deployment: source.deployment, container: source.container,
    selector: { ...source.selector }, imageRepository: source.imageRepository,
    environment: source.environment,
  }));
}

function provenance(project) {
  const projectSource = field => ({
    field, source: 'project-registry', reference: `project-registry:${project.id}:${field}`,
    description: '项目维护者登记；任务继承该绑定，不允许覆盖路径、命令或凭据。',
  });
  return [
    ...['id', 'name', 'rootPath', 'repository', 'context.targetId', 'context.includePaths', 'context.aliases',
      'engineering.targetId', 'engineering.expectedBranch', 'engineering.baseHead', 'engineering.includePaths',
      'engineering.commands', 'engineering.artifactPath', 'engineering.timeoutMs',
      'release.local', 'release.shipyard', 'observation.kubernetes'].map(projectSource),
    {
      field: 'engineering.actions', source: 'platform-default',
      reference: `platform-default:${platformDefaults.id}:engineering.actions`,
      description: '项目绑定平台固定动作；显示入口不等于已授权执行。',
    },
    {
      field: 'engineering.tools', source: 'platform-default',
      reference: `platform-default:${platformDefaults.id}:engineering.tools`,
      description: '使用平台登记的 Node 与 pnpm；宿主环境覆盖只影响工具解析，不接受任务传入。',
    },
  ];
}

export function registeredProjectFingerprint(id) {
  const project = registrationFor(id);
  return createHash('sha256').update(JSON.stringify({ registryVersion, platformDefaults, project })).digest('hex');
}

export function describeRegisteredProject(id) {
  const project = registrationFor(id);
  return structuredClone({
    id: project.id, name: project.name, rootPath: project.rootPath, repository: project.repository,
    registryVersion, fingerprint: registeredProjectFingerprint(id),
    context: { targetId: project.id, ...project.context },
    engineering: {
      targetId: project.id, ...project.engineering, actions: platformDefaults.engineering.actions,
      tools: platformDefaults.engineering.tools,
    },
    release: { local: project.release.local, shipyard: shipyardTargets(project) },
    observation: { kubernetes: observationTargets(project) },
    provenance: provenance(project),
  });
}

export function getRegisteredProject(id) { return describeRegisteredProject(id); }
export function listRegisteredProjects() { return registrations.map(project => describeRegisteredProject(project.id)); }

// 保持适配器既有投影的字段顺序，避免登记搬迁让历史上下文指纹无故失效。
export function registeredContextTargets() {
  return registrations.map(project => structuredClone({
    id: project.id, name: project.name, rootPath: project.rootPath,
    includePaths: project.context.includePaths, aliases: project.context.aliases,
  }));
}

export function resolveRegisteredEngineeringTools(id, { env = process.env } = {}) {
  const project = registrationFor(id);
  const references = new Set(Object.values(project.engineering.commands).flatMap(commands => commands.map(command => command.executableRef)));
  return [...references].map(id => {
    const tool = platformDefaults.engineering.tools[id];
    const override = env[tool.environmentKey];
    return {
      id, executable: override || resolve(engineeringToolchain, tool.binary),
      source: override ? 'host-environment' : 'platform-default',
    };
  });
}

export function registeredEngineeringTargets({ env = process.env } = {}) {
  return registrations.map(project => {
    const source = project.engineering;
    const tools = new Map(resolveRegisteredEngineeringTools(project.id, { env }).map(tool => [tool.id, tool]));
    const commands = Object.fromEntries(Object.entries(source.commands).map(([action, values]) => [
      action, values.map(command => {
        return {
          executable: tools.get(command.executableRef).executable,
          args: [...command.args], cwd: command.cwd,
          env: { PATH: `${engineeringToolchain}:${env.PATH}`, ...command.env },
        };
      }),
    ]));
    return structuredClone({
      id: project.id, name: source.name, rootPath: project.rootPath,
      expectedBranch: source.expectedBranch, baseHead: source.baseHead, origin: source.origin,
      actions: platformDefaults.engineering.actions, includePaths: source.includePaths, commands,
      artifactPath: source.artifactPath, timeoutMs: source.timeoutMs,
      ...(source.implementation ? { implementation: source.implementation } : {}),
    });
  });
}

export function registeredShipyardTargets() { return registrations.flatMap(project => shipyardTargets(project)); }
export function registeredCloudObservationTargets() { return registrations.flatMap(project => observationTargets(project)); }
