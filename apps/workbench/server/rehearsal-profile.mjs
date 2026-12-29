import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
export const rehearsalEnabled = process.env.MARCHINGON_REHEARSAL === 'builder-tool-demo';
const directory = resolve(appRoot, '.local/tool-demo');

export function rehearsalProfile() {
  if (!rehearsalEnabled) return null;
  const config = JSON.parse(readFileSync(resolve(directory, 'profile.json'), 'utf8'));
  if (typeof config.rootPath !== 'string' || !config.rootPath.startsWith('/')
    || config.expectedBranch !== 'codex/builder-tool-demo'
    || !/^[a-f0-9]{40}$/.test(config.baseHead)
    || resolve(config.rootPath) === '/path/to/workspace/demo-demand'
    || realpathSync(config.rootPath) === realpathSync('/path/to/workspace/demo-demand')) {
    throw new Error('实操配置必须引用独立演练 worktree。');
  }
  return {
    ...config, directory, port: 4141,
    dbPath: resolve(directory, 'workbench.sqlite'),
    artifactRoot: resolve(directory, 'artifacts'),
    implementationRoot: resolve(directory, 'implementations'),
    browserReportRoot: resolve(directory, 'browser-verifications'),
    providerJournal: resolve(directory, 'conduit/provider.sqlite'),
    conduitRuntimeFile: resolve(directory, 'conduit/runtime.json'),
    providerPort: 4147,
    executionArtifactRoot: resolve(directory, 'execution/artifacts'),
    executionCacheRoot: resolve(directory, 'execution/cache'),
  };
}

export function assertRehearsalConduitRuntime(profile, record) {
  if (!profile) return;
  const conduitRoot = resolve(profile.directory, 'conduit');
  if (record.schema !== 'marchingon.conduit-local-runtime/v1' || record.profile !== 'builder-tool-demo'
    || record.mode !== 'local-rehearsal' || record.database !== 'marchingon_builder_demo'
    || record.baseUrl !== 'http://127.0.0.1:18181' || record.conduitUrl !== record.baseUrl
    || record.providerUrl !== 'http://127.0.0.1:4147'
    || record.secretFile !== resolve(conduitRoot, 'provider.secret')
    || record.configFile !== resolve(conduitRoot, 'conduit.yaml')) {
    throw new Error('Builder 实操 Conduit 配置未隔离，不能复用原工作台的身份、数据库或提供方。');
  }
}

export function workbenchRuntimePaths({ profile = rehearsalProfile(), env = process.env } = {}) {
  return {
    // 演练进程不能继承普通工作台的数据库覆盖，否则新工具会污染原任务记录。
    dbPath: profile?.dbPath ?? (env.MARCHINGON_DB || resolve(appRoot, '.local/workbench.sqlite')),
    artifactRoot: profile?.artifactRoot ?? resolve(appRoot, '.local/artifacts'),
    implementationRoot: profile?.implementationRoot ?? resolve(appRoot, '.local/implementations'),
    browserReportRoot: profile?.browserReportRoot ?? resolve(appRoot, '.local/browser-verifications'),
    conduitRuntimeFile: profile?.conduitRuntimeFile ?? resolve(appRoot, '.local/conduit-stage4/runtime.json'),
    providerJournal: profile?.providerJournal ?? resolve(appRoot, '.local/conduit-stage4/provider.sqlite'),
    providerPort: profile?.providerPort ?? 4146,
    executionArtifactRoot: profile?.executionArtifactRoot ?? resolve(appRoot, '.local/execution/artifacts'),
    executionCacheRoot: profile?.executionCacheRoot ?? resolve(appRoot, '.local/execution/cache'),
  };
}

export function applyRehearsalRegistration(projects) {
  const profile = rehearsalProfile();
  if (!profile) return projects;
  // 单独的进程和数据库沿用协议中的项目 ID，避免演练结果进入真实项目记录。
  return projects.map(project => ({
    ...project, rootPath: profile.rootPath,
    engineering: {
      ...project.engineering, expectedBranch: profile.expectedBranch, baseHead: profile.baseHead,
      name: 'demo-demand 独立实操现场', origin: 'registered-rehearsal-copy',
      implementation: {
        enabled: true, rehearsalOnly: true,
        files: ['frontend/src/composables/use-table-list.ts'],
        readFiles: ['frontend/src/composables/use-table-list.test.ts', 'frontend/scripts/verify-list-recovery.mjs'],
      },
    },
  }));
}
