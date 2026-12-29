import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workbenchRuntimePaths, assertRehearsalConduitRuntime } from '../server/rehearsal-profile.mjs';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const directory = resolve(appRoot, '.local/tool-demo');
const profile = {
  directory, dbPath: resolve(directory, 'workbench.sqlite'), artifactRoot: resolve(directory, 'artifacts'),
  implementationRoot: resolve(directory, 'implementations'), browserReportRoot: resolve(directory, 'browser-verifications'),
  conduitRuntimeFile: resolve(directory, 'conduit/runtime.json'), providerJournal: resolve(directory, 'conduit/provider.sqlite'),
  providerPort: 4147, executionArtifactRoot: resolve(directory, 'execution/artifacts'), executionCacheRoot: resolve(directory, 'execution/cache'),
};

test('演练进程忽略旧数据库覆盖，所有写入目录与提供方都独立', () => {
  const defaults = workbenchRuntimePaths({ profile: null, env: {} });
  const inherited = workbenchRuntimePaths({ profile, env: { MARCHINGON_DB: defaults.dbPath } });
  assert.equal(inherited.dbPath, profile.dbPath);
  assert.equal(inherited.providerPort, 4147);
  for (const [key, path] of Object.entries(inherited)) {
    if (key === 'providerPort') continue;
    assert.ok(path.startsWith(`${directory}/`), key);
    assert.notEqual(path, defaults[key], key);
  }
  assert.equal(defaults.providerPort, 4146);
  assert.equal(defaults.conduitRuntimeFile, resolve(appRoot, '.local/conduit-stage4/runtime.json'));
  assert.equal(workbenchRuntimePaths({ profile: null, env: { MARCHINGON_DB: '/tmp/explicit-workbench.sqlite' } }).dbPath, '/tmp/explicit-workbench.sqlite');
  assert.equal(workbenchRuntimePaths({ profile: null, env: { MARCHINGON_DB: '' } }).dbPath, defaults.dbPath);
});

test('旧 Conduit 元信息不能伪装为新 profile 连接，错误地址或密钥路径拒绝', () => {
  const record = {
    schema: 'marchingon.conduit-local-runtime/v1', profile: 'builder-tool-demo', mode: 'local-rehearsal',
    database: 'marchingon_builder_demo', baseUrl: 'http://127.0.0.1:18181', conduitUrl: 'http://127.0.0.1:18181',
    providerUrl: 'http://127.0.0.1:4147', secretFile: resolve(directory, 'conduit/provider.secret'),
    configFile: resolve(directory, 'conduit/conduit.yaml'),
  };
  assert.doesNotThrow(() => assertRehearsalConduitRuntime(profile, record));
  for (const change of [
    { database: 'marchingon_stage4' }, { profile: 'stage4' }, { baseUrl: 'http://127.0.0.1:18180' },
    { providerUrl: 'http://127.0.0.1:4146' }, { secretFile: resolve(appRoot, '.local/conduit-stage4/provider.secret') },
    { configFile: resolve(appRoot, '.local/conduit-stage4/conduit.yaml') },
  ]) assert.throws(() => assertRehearsalConduitRuntime(profile, { ...record, ...change }), /未隔离/);
  assert.doesNotThrow(() => assertRehearsalConduitRuntime(null, { legacy: true }));
});
