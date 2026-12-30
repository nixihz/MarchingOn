import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { initializeMono } from './mono.mjs';
import { openStore } from './store.mjs';
import { createApp } from './app.mjs';
import { createHostedIdentity } from './hosted-identity.mjs';
import { loadProjectAccess, mcpGroupResolver } from './project-access.mjs';
import { snapshotBeforeAccessUpgrade, snapshotBeforeBranchesUpgrade, snapshotBeforeMcpUpgrade, snapshotBeforeProjectImportsUpgrade, snapshotBeforeTaskNumbers, snapshotBeforeTaskLinks, snapshotBeforeTeamsUpgrade, snapshotBeforeWorkUpgrade, snapshotBeforeWorkspacesUpgrade } from './pre-mcp-snapshot.mjs';
import { createRunManager } from './run-manager.mjs';
import { createEngineeringManager } from './engineering-manager.mjs';
import { createConduitClient } from './conduit-client.mjs';
import { createReleaseManager } from './release-manager.mjs';
import { createReleaseProvider } from './release-provider.mjs';
import { createShipyardAdapter } from './shipyard-adapter.mjs';
import { loadQuiverAdapter } from './quiver-adapter.mjs';
import { createTelemetryAdapter } from './telemetry-adapter.mjs';
import { createCloudObservabilityAdapter } from './observability-cloud.mjs';
import { createFeedbackManager } from './feedback-manager.mjs';
import { createExecutionManager } from './execution-manager.mjs';
import { createContextSources } from './context-sources.mjs';
import { createCodexAdapter } from './codex-adapter.mjs';
import { createClaudeReviewAdapter } from './claude-review-adapter.mjs';
import { createKnowledgeManager } from './knowledge-manager.mjs';
import { createEvaluationManager } from './evaluation-manager.mjs';
import { createReuseManager } from './reuse-manager.mjs';
import { createContextRetrieval } from './project-context.mjs';
import { createContextAssemblyManager } from './context-assembly-manager.mjs';
import { createProjectSetupManager } from './project-setup-manager.mjs';
import { defaultEngineeringTargets } from './engineering-targets.mjs';
import { createProjectCheckManager } from './project-check-manager.mjs';
import { createAcceptanceRepairManager } from './acceptance-repair-manager.mjs';
import { createImplementationManager } from './implementation-manager.mjs';
import { createBrowserVerificationManager } from './browser-verification-manager.mjs';
import { rehearsalProfile, workbenchRuntimePaths, assertRehearsalConduitRuntime } from './rehearsal-profile.mjs';

const appRoot = fileURLToPath(new URL('..', import.meta.url));
const projectRoot = resolve(appRoot, '../..');
const rehearsal = rehearsalProfile();
const runtimePaths = workbenchRuntimePaths({ profile: rehearsal });
const hosted = process.env.MARCHINGON_HOSTED === '1';
const selfHosted = !hosted && process.env.MARCHINGON_SELF_HOSTED === '1';
const hostedIdentity = hosted ? createHostedIdentity() : null;
const accessConfig = loadProjectAccess(process.env, hostedIdentity?.issuer ?? 'local');
const port = Number((hosted || selfHosted) ? (process.env.PORT || process.env.MARCHINGON_PORT || '4140') : (process.env.MARCHINGON_PORT ?? rehearsal?.port ?? '4140'));
const listenHost = process.env.MARCHINGON_HOST || ((hosted || selfHosted) ? '0.0.0.0' : '127.0.0.1');
const allowedOrigins = (process.env.MARCHINGON_ALLOWED_ORIGINS || '').split(',').map(item => item.trim()).filter(Boolean);
const artifactRoot = runtimePaths.artifactRoot;
const targets = defaultEngineeringTargets();
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MARCHINGON_PORT 必须是有效端口。');

let quiver = null;
{
  const env = { ...process.env };
  delete process.env.QUIVER_PAT;
  if (!rehearsal) {
    try { quiver = await loadQuiverAdapter(env); }
    catch { console.warn('靶场只读配置无效；不开放绑定，旧运行记录仍可查看。'); }
  }
}

if (hosted) {
  await snapshotBeforeMcpUpgrade(runtimePaths.dbPath);
  await snapshotBeforeProjectImportsUpgrade(runtimePaths.dbPath);
  await snapshotBeforeWorkUpgrade(runtimePaths.dbPath);
  await snapshotBeforeBranchesUpgrade(runtimePaths.dbPath);
  await snapshotBeforeTaskNumbers(runtimePaths.dbPath);
}
await snapshotBeforeAccessUpgrade(runtimePaths.dbPath);
await snapshotBeforeWorkspacesUpgrade(runtimePaths.dbPath);
await snapshotBeforeTeamsUpgrade(runtimePaths.dbPath);
await snapshotBeforeTaskLinks(runtimePaths.dbPath);
const store = openStore({
  dbPath: runtimePaths.dbPath, accessConfig,
  projectRoot,
});
store.recoverRuns();
store.engineering.recoverOperations();
const contextSources = createContextSources({ projectRoot, knowledge: store.knowledge });
if (!rehearsal && store.project.name === 'MarchingOn') {
  try { await initializeMono(store, contextSources); }
  catch (error) {
    if (error.code !== 'invalid_input' && error.code !== 'mono_changed') throw error;
    console.warn('项目手册等待初始化：' + error.message);
  }
}
const adapter = createCodexAdapter();
const reviewAdapter = process.env.MARCHINGON_CLAUDE_REVIEW_PILOT === '1' ? createClaudeReviewAdapter() : null;
const projectSetupManager = createProjectSetupManager({ store, adapter,
  projectChecks: () => projectCheckManager,
  activity: taskId => [...implementationManager.activity(taskId), ...browserVerificationManager.activity(taskId), ...acceptanceRepairManager.activity(taskId), ...projectCheckManager.activity(taskId)],
});
const knowledgeManager = createKnowledgeManager({ store, contextSources });
const evaluationManager = createEvaluationManager({ store, adapter, reviewAdapter });
evaluationManager.recover();
const reuseManager = createReuseManager({ store, contextSources, knowledgeManager, evaluationManager });
const contextAssemblyManager = createContextAssemblyManager({ store, contextSources, reuseManager, projectSetupManager,
  retrieval: createContextRetrieval({ projectImports: store.projectImports }) });
const runManager = createRunManager({ store, adapter, reviewAdapter, beforeRun: async (run, bundle) => {
  await contextAssemblyManager.assertBundleFresh(bundle);
  await reuseManager.assertTaskRunnable(run.taskId, { bundle, role: run.role });
}, runtimeBinding: async run => {
  const config = await projectSetupManager.assertTaskCurrent(run.taskId, { kind: 'analysis', role: run.role });
  return config ? { runtimeProfile: config.runtime } : null;
} });
const engineeringManager = createEngineeringManager({ store, targets, artifactRoot,
  beforeAction: ({ taskId, ...operation }) => projectSetupManager.assertTaskCurrent(taskId, operation),
  resolveTarget: (taskId, targetId) => projectSetupManager.engineeringTarget(taskId, targetId) });
const toolGuard = ({ taskId, targetId }) =>
  projectSetupManager.assertTaskCurrent(taskId, { kind: 'engineering', targetId });
const implementationManager = createImplementationManager({
  store, targets, recordRoot: runtimePaths.implementationRoot,
  beforeAction: toolGuard,
  beforePropose: bundle => contextAssemblyManager.assertBundleFresh(bundle),
});
const browserVerificationManager = await createBrowserVerificationManager({
  store, targets, engineeringManager,
  reportRoot: runtimePaths.browserReportRoot,
  beforeAction: toolGuard,
});
const projectCheckManager = createProjectCheckManager({ store, targets, engineeringManager, browserVerificationManager, projectSetupManager, beforeAction: toolGuard });
const acceptanceRepairManager = createAcceptanceRepairManager({ store, targets, projectCheckManager, implementationManager, engineeringManager, browserVerificationManager, beforeAction: toolGuard });
const runtimeFile = runtimePaths.conduitRuntimeFile;
let rehearsalConduitRuntime;
if (rehearsal) {
  rehearsalConduitRuntime = JSON.parse(await readFile(runtimeFile, 'utf8'));
  assertRehearsalConduitRuntime(rehearsal, rehearsalConduitRuntime);
}
const conduit = createConduitClient({ runtimeFile, config: rehearsalConduitRuntime });
const shipyard = createShipyardAdapter();
let releaseProvider = null;
const releaseManager = createReleaseManager({
  store, conduit, targets, artifactRoot,
  beforeAction: ({ taskId, ...operation }) => projectSetupManager.assertTaskCurrent(taskId, operation),
  availability: id => releaseProvider ? releaseProvider.availability(id)
    : { mode: 'local-rehearsal', business_release: false, manifestId: id, available: false, observedAt: new Date().toISOString() },
  providerReady: () => Boolean(releaseProvider),
});
try {
  const runtime = rehearsalConduitRuntime ?? JSON.parse(await readFile(runtimeFile, 'utf8'));
  const settings = await conduit.config();
  const secret = (await readFile(runtime.secretFile, 'utf8')).trim();
  releaseProvider = createReleaseProvider({
    store, artifactRoot, secret, shipyard,
    resolveManifest: releaseManager.resolveManifest, expectedWorkspaceId: settings.workspaceId,
    journalPath: runtimePaths.providerJournal,
  });
  await releaseProvider.listen(runtimePaths.providerPort);
} catch {
  if (releaseProvider) await releaseProvider.close();
  releaseProvider = null;
  console.log('本机发布演练提供方未启动；任务、分析和工程模块仍可使用。');
}
const telemetry = createTelemetryAdapter({ store, conduit, getReleaseProvider: () => releaseProvider, engineeringManager,
  workbenchBaseUrl: `http://127.0.0.1:${port}` });
const cloud = createCloudObservabilityAdapter();
const feedbackManager = createFeedbackManager({ store, telemetry, cloud, artifactRoot, targets, browserVerificationManager,
  beforeAction: ({ taskId, ...operation }) => projectSetupManager.assertTaskCurrent(taskId, operation) });
const executionManager = createExecutionManager({ store, conduit,
  artifactRoot: runtimePaths.executionArtifactRoot, cacheRoot: runtimePaths.executionCacheRoot });
const server = createApp({ store, distDir: resolve(appRoot, 'dist'), runManager, engineeringManager, releaseManager, shipyard,
  feedbackManager, executionManager, contextSources, knowledgeManager, evaluationManager, reuseManager, contextAssemblyManager, projectSetupManager,
  implementationManager, browserVerificationManager, acceptanceRepairManager, projectCheckManager, quiver,
  mcpGroups: mcpGroupResolver(process.env.MARCHINGON_MCP_GROUPS_FILE),
  teamBootstrapSubject: process.env.MARCHINGON_TEAM_BOOTSTRAP_SUBJECT,
  legacyOwnerActor: process.env.MARCHINGON_LEGACY_OWNER_ACTOR,
  hostedOrigin: hosted ? 'https://marching-on.example.com' : null, hostedIdentity,
  selfHosted, allowedOrigins });
server.listen(port, listenHost, () => {
  if (hosted) return console.log('MarchingOn 托管工作台已启动，数据保存在 MySQL。');
  if (selfHosted) return console.log(`MarchingOn 自托管工作台已启动：http://${listenHost}:${port}，数据保存在 MySQL。`);
  console.log(`MarchingOn 工作台：http://${listenHost}:${port}`);
  console.log('本机单用户模式；数据保存在 MySQL；Conduit 仅提供固定前端本地发布演练，Shipyard 仅可只读查询历史运行。');
});

let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  acceptanceRepairManager.beginClose();
  projectCheckManager.beginClose();
  const stopped = new Promise(done => server.close(done));
  const timeout = setTimeout(() => process.exit(1), 10000);
  timeout.unref();
  await runManager.close();
  await evaluationManager.close();
  await executionManager.close();
  await acceptanceRepairManager.close();
  await projectCheckManager.close();
  await implementationManager.close();
  await browserVerificationManager.close();
  await engineeringManager.close();
  await releaseProvider?.close();
  server.closeAllConnections();
  await stopped;
  store.close();
  clearTimeout(timeout);
  process.exit(0);
}
process.on('SIGINT', close);
process.on('SIGTERM', close);
server.on('error', async error => {
  acceptanceRepairManager.beginClose();
  projectCheckManager.beginClose();
  console.error(error.code === 'EADDRINUSE' ? '工作台端口已被占用，请换用 MARCHINGON_PORT。' : '工作台服务启动失败。');
  await runManager.close();
  await evaluationManager.close();
  await executionManager.close();
  await acceptanceRepairManager.close();
  await projectCheckManager.close();
  await implementationManager.close();
  await browserVerificationManager.close();
  await engineeringManager.close();
  await releaseProvider?.close();
  store.close();
  process.exit(1);
});
