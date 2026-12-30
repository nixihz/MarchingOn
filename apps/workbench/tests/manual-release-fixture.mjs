import assert from 'node:assert/strict';
import { fakeSnapshotTarget } from './helpers/fake-snapshot.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';
import { createShipyardAdapter } from '../server/shipyard-adapter.mjs';
import { createAcceptanceRepairManager } from '../server/acceptance-repair-manager.mjs';
import { createBrowserVerificationManager } from '../server/browser-verification-manager.mjs';
import { createEngineeringManager } from '../server/engineering-manager.mjs';
import { createImplementationManager } from '../server/implementation-manager.mjs';
import { createProjectCheckManager } from '../server/project-check-manager.mjs';
import { createProjectSetupManager } from '../server/project-setup-manager.mjs';
import { openStore } from '../server/store.mjs';

const appTarget = {
  id: 'fixture-prod', name: '隔离生产目标', appName: 'release-fixture', environment: 'prod',
  workflowSn: 'b'.repeat(32), stageSn: 'c'.repeat(32), organizationId: 'a'.repeat(24),
  pipelineId: '417', repo: 'https://example.invalid/release.git',
};
const taskFields = { title: '交付列表修复', goal: '在错误后恢复列表', acceptance: '重试时保留筛选', owner: 'Builder' };
const artifact = '<!doctype html><title>固定归档</title><main>版本化列表</main>';

export async function manualReleaseFixture(t, { distDir, rehearsal = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-manual-release-'));
  const rootPath = join(directory, 'code');
  const artifactRoot = join(directory, 'archives');
  const cliLog = join(directory, 'shipyard.jsonl');
  const runStatePath = join(directory, 'shipyard-run-state');
  const artifactReferencePath = join(directory, 'shipyard-artifact-reference');
  const executable = join(directory, 'fixture-shipyard');
  const dbPath = join(directory, 'workbench.sqlite');
  const state = { directory, rootPath, artifactRoot, appTarget, profileHook: null, adapterTarget: appTarget };
  t.after(async () => {
    await state.close();
    await rm(directory, { recursive: true, force: true });
  });
  await mkdir(rootPath);
  await writeFile(join(rootPath, '.gitignore'), 'dist/\n');
  await writeFile(join(rootPath, 'index.html'), artifact);
  const target = { id: 'fixture-release', name: '隔离工程现场', rootPath, expectedBranch: 'fixture-release', baseHead: 'fixture-base-head',
    origin: rehearsal ? 'registered-rehearsal-copy' : 'registered-existing-checkout', includePaths: ['index.html'],
    artifactPath: 'dist', actions: [{ id: 'verify', label: '固定回归' }, { id: 'build', label: '归档构建' }],
    commands: {
      verify: [{ executable: process.execPath, cwd: '.', args: ['-e',
        "const fs=require('node:fs');if(fs.existsSync('fail-regression')||!fs.readFileSync('index.html','utf8').includes('版本化列表'))process.exit(1)"] }],
      build: [{ executable: process.execPath, cwd: '.', args: ['-e',
        "const fs=require('node:fs');fs.mkdirSync('dist',{recursive:true});fs.copyFileSync('index.html','dist/index.html')"] }],
    },
  };
  const descriptor = {
    id: target.id, name: target.name, rootPath, repository: appTarget.repo, registryVersion: 'fixture-1', fingerprint: 'fixture',
    context: { targetId: target.id, includePaths: target.includePaths },
    engineering: { ...target, targetId: target.id },
    release: { local: { targetId: 'unused', providerTargetId: 'unused' }, shipyard: [appTarget] },
    observation: { kubernetes: [] }, provenance: [],
  };
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const target = ${JSON.stringify(appTarget)};
fs.appendFileSync(${JSON.stringify(cliLog)}, JSON.stringify(args) + '\\n');
const arg = key => args[args.indexOf(key) + 1];
const print = value => process.stdout.write(JSON.stringify(value));
if (args[0] === 'version') process.stdout.write('3.5.1\\n');
else if (args[0] !== 'rdc') process.exit(2);
else if (args[1] === 'version') process.stdout.write('aliyun-cli-rdc 0.5.0 (f0)\\n');
else if (arg('--organization-id') !== target.organizationId || arg('--app-name') !== target.appName) process.exit(3);
else if (args[1] === 'app-stack-get-release-workflow-stage')
  print({appName:target.appName,releaseWorkflowSn:target.workflowSn,sn:target.stageSn,pipeline:{engineSn:target.pipelineId}});
else if (args[1] === 'app-stack-get-release-stage-pipeline-run') {
  const number = arg('--execution-number');
  const savedState = number === '14' && fs.existsSync(${JSON.stringify(runStatePath)}) ? fs.readFileSync(${JSON.stringify(runStatePath)},'utf8') : '';
  if (number === '19' || savedState === 'unavailable') process.exit(4);
  print({pipelineRun:{pipelineId:target.pipelineId,pipelineRunId:number === '15' ? '16' : number,
    status:savedState || (number === '18' ? 'NEW_NATIVE_STATE' : 'SUCCESS'),createTime:1787295256000,updateTime:1787296260000,
    creator:'private-person', sources:[{data:{repo:target.repo,branch:'release-fixture',
      commit:[{commitId:'d'.repeat(40),commitAuthor:'private-author'}]}}],
    stages:[{index:'gate',name:'历史门槛',stageInfo:{jobs:[{jobSign:'fixture-manual_validate',name:'人工门槛',status:'SUCCESS',
      params:'private-token'}]}}]}});
} else if (args[1] === 'app-stack-list-change-orders')
  print({current:1,pages:1,total:1,records:[{appName:target.appName,envName:'prod',sn:'change-row',changeOrderSn:'fixture-change',
    state:'SUCCESS',source:{type:'workflow',workflowSn:target.workflowSn,stageSn:target.stageSn,buildId:14},
    artifacts:{image:fs.existsSync(${JSON.stringify(artifactReferencePath)}) ? fs.readFileSync(${JSON.stringify(artifactReferencePath)},'utf8') : 'registry.example.invalid/service:mutable-tag'}, snapshot:'private-token'}]});
else process.exit(5);
`, { mode: 0o700 });
  state.setRunState = value => writeFile(runStatePath, value);
  state.setArtifactReference = value => writeFile(artifactReferencePath, value);
  state.calls = async () => (await readFile(cliLog, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  })).split('\n').filter(Boolean).map(line => JSON.parse(line));
  state.close = async () => {
    if (!state.server) return;
    state.server.closeAllConnections();
    await new Promise(done => state.server.close(done));
    await state.repairs.close();
    await state.checks.close();
    await state.implementation.close();
    await state.browser.close();
    await state.engineering.close();
    state.store.close();
    state.server = null;
  };
  state.open = async () => {
    const store = state.store = openStore({ dbPath, projectRoot: directory });
    const engineeringManager = state.engineering = createEngineeringManager({
      store, targets: [target], artifactRoot, snapshotTarget: fakeSnapshotTarget,
    });
    const browserVerificationManager = state.browser = await createBrowserVerificationManager({
      store, targets: [target], engineeringManager, reportRoot: join(directory, 'reports'), snapshotTarget: fakeSnapshotTarget,
    });
    const projectSetupManager = state.setup = createProjectSetupManager({
      store, methods: [], registry: { describe: () => descriptor, list: () => [descriptor], tools: () => [] },
      inspectTarget: async item => ({ root: item.rootPath, branch: item.expectedBranch, head: item.baseHead }),
      adapter: { async profile() {
        await state.profileHook?.();
        return { available: true, host: { id: 'fixture', version: '1' }, model: 'fixture',
          roles: [{ id: 'analyst', skillVersion: 'analyst-1' }, { id: 'reviewer', skillVersion: 'reviewer-1' }], fingerprint: 'fixture' };
      } },
    });
    const projectCheckManager = state.checks = createProjectCheckManager({
      store, targets: [target], engineeringManager, browserVerificationManager, projectSetupManager, snapshotTarget: fakeSnapshotTarget,
    });
    const implementationManager = state.implementation = createImplementationManager({
      store, targets: [target], recordRoot: join(directory, 'implementations'), snapshotTarget: fakeSnapshotTarget,
    });
    const acceptanceRepairManager = state.repairs = createAcceptanceRepairManager({
      store, targets: [target], engineeringManager, implementationManager, browserVerificationManager, projectCheckManager, snapshotTarget: fakeSnapshotTarget,
    });
    const shipyard = createShipyardAdapter({ executable, targets: [state.adapterTarget], env: {}, timeoutMs: 5000 });
    const server = state.server = createApp({ store, distDir: distDir ?? directory, engineeringManager,
      projectSetupManager, browserVerificationManager, projectCheckManager, implementationManager, acceptanceRepairManager, shipyard });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    state.url = `http://127.0.0.1:${server.address().port}`;
  };
  await state.open();
  state.version = () => state.store.getTask(state.taskId).version;
  state.request = async (suffix, input, options = {}) => {
    const response = await fetch(`${state.url}/api/tasks/${options.taskId ?? state.taskId}${suffix}`, {
      method: options.method ?? (input ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench', ...options.headers },
      body: input ? JSON.stringify(input) : undefined,
    });
    return { status: response.status, data: await response.json() };
  };
  const { setup } = await state.setup.get(target.id);
  state.activation = (await state.setup.activate(target.id, { expectedConfigDigest: setup.check.configDigest,
    requestId: randomUUID(), maintainer: { name: '隔离维护者' } })).revision;
  state.newTask = () => state.setup.createTask({ projectId: state.store.project.id, ...taskFields });
  state.taskId = (await state.newTask()).id;
  const confirmed = await state.request('/acceptance/checklists', { version: state.version(), requestId: randomUUID(),
    confirmedBy: 'Builder', items: [taskFields.acceptance] });
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.data));
  const bundle = state.store.createBundle(state.taskId, { version: state.version(), sourceIds: ['brief'] },
    [{ id: 'brief', title: '固定资料', content: '验收', sha256: 'fixture' }]).bundle;
  state.revision = (await state.engineering.revision(state.taskId, { version: state.version(), targetId: target.id,
    bundleId: bundle.id, implementationRef: '隔离成果' })).revision;
  state.operation = async actionId => {
    const { operation } = await state.engineering.start(state.taskId, { version: state.version(), targetId: target.id,
      revisionId: state.revision.id, actionId, requestId: randomUUID() });
    return state.engineering.wait(operation.id);
  };
  state.verify = await state.operation('verify');
  state.build = await state.operation('build');
  assert.equal(state.verify.status, 'succeeded', state.verify.error);
  assert.equal(state.build.status, 'succeeded', state.build.error);
  state.manualEvidence = state.store.addEvidence(state.taskId, { version: state.version(), title: '本机人工试用',
    source: '隔离固定场景', artifactVersion: state.revision.id, result: 'pass', notes: '已按验收条件核对' }).evidence.at(-1);
  state.accept = async () => {
    const { data } = await state.request('/acceptance');
    const saved = await state.request('/acceptance/judgments', { version: state.version(), requestId: randomUUID(),
      checklistId: data.checklist.id, itemId: data.items[0].id, revisionId: state.revision.id,
      verdict: 'pass', judgedBy: 'Builder', rationale: '在固定成果上逐项核对', evidence: [{ kind: 'manual', id: state.manualEvidence.id }] });
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    return saved.data.acceptance.items[0].judgment;
  };
  state.handoff = (view, extra) => ({ kind: 'handoff', version: view.taskVersion, requestId: randomUUID(),
    expectedBasisDigest: view.gate.basisDigest ?? '0'.repeat(64),
    preparedBy: 'Builder', releaseContact: '业务发布负责人', rollbackPlan: '按现有流程回到上一版制品', ...extra });
  state.readback = (handoffId, extra) => ({ kind: 'readback', version: state.version(), requestId: randomUUID(), handoffId,
    executionNumber: '14', recordedBy: 'Builder', declaration: { operator: '外部登记人', approvalRef: '变更单 123' }, ...extra });
  return state;
}
