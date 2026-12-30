import { workflowMethods } from './workflow-methods.mjs';
import { compareBasis } from './mono-references.mjs';
import { summarizeWork } from '../contracts/work-records.ts';
import { createServer } from 'node:http';
import { readFile, stat, realpath } from 'node:fs/promises';
import { extname, resolve, relative, isAbsolute } from 'node:path';
import { AppError, badRequest } from './errors.mjs';
import { inspectRepository } from './inspect.mjs';
import { currentActor, withActor, requirePermission } from './task-access.mjs';
import { checkProjectRoute, projectAccessRoute } from './project-access.mjs';
import { managedWorkspace, projectSelectors, workspaceSession } from './workspaces.mjs';
import { monoRequest } from './mono.mjs';
import { createContextSources } from './context-sources.mjs';
import { createAcceptanceManager, createAcceptanceRoutes } from './features/acceptance/index.mjs';
import { createManualReleaseManager, createManualReleaseRoutes } from './features/manual-release/index.mjs';
import { createDeliveryOutcomeManager, createDeliveryOutcomeRoutes } from './features/delivery-outcome/index.mjs';
import { createQuiverReadbackManager, createQuiverReadbackRoutes } from './features/quiver-readback/index.mjs';
import { currentUserProfile, hostedIdentityUnavailable } from './hosted-identity.mjs';
import { createMcpTokenRoutes } from './features/mcp-tokens/index.mjs';
import { hostedMcpPath, serveHostedMcp } from './mcp/hosted-http.mjs';
import { createProjectImportManager, createProjectImportRoutes } from './features/project-imports/index.mjs';
import { importLimits } from '../contracts/project-imports.ts';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.gz': 'application/gzip', '.sha256': 'text/plain; charset=utf-8',
};
const writeMethods = new Set(['POST', 'PATCH', 'DELETE']);
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

function json(response, status, payload, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  response.end(JSON.stringify(payload));
}

function sendError(response, error) {
  if (response.headersSent) return response.end();
  const known = error instanceof AppError;
  json(response, known ? error.status : 500, { error: {
    code: known ? error.code : 'internal_error',
    message: known ? error.message : '操作未完成，请稍后重试；已有记录不会被覆盖。',
  } });
}

// 旧客户端在任务创建、工作记录和成员操作的 JSON 中指定项目。路由预读后仍须在业务权限下复查。
const routedBodies = new WeakMap();
async function body(request, limit = 262144) {
  if (routedBodies.has(request)) {
    requirePermission();
    return routedBodies.get(request);
  }
  const buffers = [];
  let size = 0;
  // 继续读取超限请求但不保存内容，才能返回明确错误而非中断连接。
  await new Promise((done, fail) => {
    request.on('data', chunk => {
      size += chunk.length;
      if (size <= limit) buffers.push(chunk);
    });
    request.on('end', done);
    request.on('error', fail);
  });
  requirePermission();
  if (size > limit) throw new AppError(413, 'body_too_large', '请求内容过大。');
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers)));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw badRequest('请求必须包含有效的 JSON 对象。');
  }
}

function within(root, target) {
  const path = relative(root, target);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

function authorizeRequest(request, port, hostedOrigin, { selfHosted = false, allowedOrigins = null } = {}) {
  const host = request.headers.host;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!hostedOrigin && !selfHosted && !hosts.has(host)) throw new AppError(403, 'host_not_allowed', '只允许通过本机地址访问。');
  if (selfHosted && (typeof host !== 'string' || !/^[A-Za-z0-9._:[\]-]+$/.test(host)))
    throw new AppError(403, 'host_not_allowed', '请求主机头无效。');
  const origin = request.headers.origin;
  const validOrigins = new Set([...hosts].map(item => `http://${item}`));
  validOrigins.add('http://127.0.0.1:5173');
  validOrigins.add('http://localhost:5173');
  if (selfHosted && host) {
    validOrigins.add(`http://${host}`);
    validOrigins.add(`https://${host}`);
  }
  if (allowedOrigins) for (const item of allowedOrigins) validOrigins.add(item);
  if (hostedOrigin ? ((origin || writeMethods.has(request.method)) && origin !== hostedOrigin) : origin && !validOrigins.has(origin))
    throw new AppError(403, 'origin_not_allowed', '请求来源不在工作台范围内。');
  if (writeMethods.has(request.method)) {
    if (request.headers['sec-fetch-site'] === 'cross-site') throw new AppError(403, 'origin_not_allowed', '不接受跨站修改请求。');
    if (request.headers['x-marchingon-client'] !== 'workbench') throw new AppError(403, 'client_header_required', '缺少工作台请求标识。');
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) throw new AppError(415, 'json_required', '写入请求必须使用 JSON。');
  }
}

async function staticFile(pathname, distDir, response) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { throw badRequest('页面地址无效。'); }
  if (decoded.includes('\0') || decoded.includes('\\')) throw badRequest('页面地址无效。');
  const root = resolve(distDir);
  let target = resolve(root, `.${decoded === '/' ? '/index.html' : decoded}`);
  if (!within(root, target)) throw new AppError(404, 'not_found', '找不到这个页面。');
  try {
    let info = await stat(target);
    if (info.isDirectory()) {
      target = resolve(target, 'index.html');
      info = await stat(target);
    }
    if (!info.isFile()) throw new Error();
  } catch {
    if (extname(decoded)) throw new AppError(404, 'not_found', '找不到这个文件。');
    target = resolve(root, 'index.html');
  }
  try {
    if (!within(await realpath(root), await realpath(target))) throw new AppError(404, 'not_found', '找不到这个文件。');
    const content = await readFile(target);
    response.writeHead(200, { 'Content-Type': MIME[extname(target)] ?? 'application/octet-stream', 'Cache-Control': extname(target) === '.html' ? 'no-store' : 'public, max-age=3600' });
    response.end(content);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(404, 'frontend_not_built', '工作台页面尚未构建，请先执行 pnpm build。');
  }
}

function projectHandler({ store, distDir, inspectProject = inspectRepository,
  contextSources = createContextSources({ projectRoot: store.project.rootPath, knowledge: store.knowledge }), runManager = null, engineeringManager = null,
  releaseManager = null, shipyard = null, feedbackManager = null, executionManager = null,
  knowledgeManager = null, evaluationManager = null, reuseManager = null, contextAssemblyManager = null, projectSetupManager = null,
  implementationManager = null, browserVerificationManager = null, acceptanceManager = null, acceptanceRepairManager = null, projectCheckManager = null,
  quiver = null, projectImports = store.projectImports }) {
  acceptanceManager ??= createAcceptanceManager({ store, engineeringManager, browserVerificationManager, projectCheckManager });
  async function withChecklist(task) {
    const checklist = task.acceptanceRecords?.checklists.at(-1);
    if (task.workOnly || !checklist) return task;
    if (checklist.scopeVersion === task.scopeVersion && !task.acceptanceRecords.judgments.some(item => item.checklistId === checklist.id))
      return { ...task, checklistPending: checklist.items.map(item => item.text) };
    // 工程验收取决于当前成果和证据有效性，不能直接统计历史通过票。
    try {
      const view = await acceptanceManager.view(task.id);
      if (view.taskVersion === task.version && !view.checklistStale)
        return { ...task, checklistPending: view.items.filter(item => item.status !== 'pass').map(item => item.text) };
    } catch (error) {
      // 验收投影暂时不可读时仍返回任务，避免把已保存的编辑误报为失败。
      if (error.status && error.status < 500 && error.status !== 409) throw error;
    }
    return { ...task, checklistPending: ['范围或证据有变化，请重新核对验收清单。'] };
  }
  const dispatchAcceptance = createAcceptanceRoutes({ manager: acceptanceManager, readBody: body, json });
  const manualRelease = createManualReleaseManager({ store, acceptanceManager, projectSetupManager, shipyard });
  const dispatchManualRelease = createManualReleaseRoutes({ manager: manualRelease, readBody: body, json });
  const deliveryOutcome = createDeliveryOutcomeManager({ store, manualReleaseManager: manualRelease });
  const dispatchDeliveryOutcome = createDeliveryOutcomeRoutes({ manager: deliveryOutcome, readBody: body, json });
  const quiverReadback = createQuiverReadbackManager({ store, quiver });
  const dispatchQuiverReadback = createQuiverReadbackRoutes({ manager: quiverReadback, readBody: body, json });
  const dispatchProjectImports = contextAssemblyManager?.supportsImports ? createProjectImportRoutes({
    manager: createProjectImportManager(projectImports), json,
    readBody: (request, routeId) => routeId === 'create' ? body(request, importLimits.bodyBytes) : body(request),
  }) : null;
  async function governanceData(taskId = null) {
    const knowledge = store.knowledge.exportData();
    const evaluation = evaluationManager ? await evaluationManager.exportData() : {
      capabilityVersions: store.evaluation.listVersions(), evaluations: store.evaluation.listRuns(),
    };
    const reuse = taskId ? store.reuse.exportForTask(taskId) : store.reuse.exportData();
    if (!taskId) return { knowledge, evaluation, reuse };
    const sourceIds = new Set(store.listBundles(taskId).flatMap(bundle => bundle.sources.map(source => source.id)));
    for (const instance of reuse.instances) for (const binding of instance.knowledgeBindings) sourceIds.add(binding.sourceId);
    const versionIds = new Set(reuse.instances.flatMap(instance => instance.capabilityBindings.map(binding => binding.id)));
    return {
      knowledge: { sources: knowledge.sources.filter(source => sourceIds.has(source.sourceId)),
        records: knowledge.records.filter(record => sourceIds.has(record.sourceId)) },
      evaluation: { capabilityVersions: evaluation.capabilityVersions.filter(version => versionIds.has(version.id)),
        evaluations: evaluation.evaluations.filter(run => versionIds.has(run.capabilityVersionId)) },
      reuse,
    };
  }
  return async function routeWorkbench(request, response, url, subject, deletionAccess) {
    const { pathname: path } = url;
    const { method } = request;
    try {
      if (dispatchProjectImports && await dispatchProjectImports({ request, response, path, method, subject })) return;
      const taskKey = path === '/api/capabilities' ? url.searchParams.get('taskId') : path.match(/^\/api\/tasks\/([^/]+)/)?.[1];
      if (taskKey) {
        const task = store.getTask(taskKey);
        // 个人记录不能通过未绑定任务的旧执行入口绕过工程接入核验。
        if (task.workOnly && method === 'POST' && path.startsWith('/api/tasks/'))
          throw new AppError(409, 'work_only', '此任务仅记录个人工作。需要工程执行时，请选择对应业务配置创建工程任务。');
      }
      const repairRoute = path.match(/^\/api\/tasks\/([^/]+)\/acceptance\/(repair-options|repair-requests|repairs)(?:\/([^/]+)(?:\/(stop))?)?$/);
      if (repairRoute) {
        if (!acceptanceRepairManager) throw new AppError(503, 'repair_unavailable', '限次返修工具尚未启动。');
        const [, taskId, action, id, command] = repairRoute;
        if (method === 'GET' && action === 'repair-options' && !id) return json(response, 200, await acceptanceRepairManager.options(taskId));
        if (method === 'GET' && action === 'repair-requests' && id) return json(response, 200, acceptanceRepairManager.receipt(taskId, decodeURIComponent(id)));
        if (action === 'repairs') {
          if (method === 'GET' && !command) return json(response, 200, id ? acceptanceRepairManager.get(taskId, id) : acceptanceRepairManager.list(taskId));
          if (method === 'POST' && !id) return json(response, 202, await acceptanceRepairManager.start(taskId, await body(request)));
          if (method === 'POST' && id && command === 'stop') return json(response, 202, await acceptanceRepairManager.stop(taskId, id, await body(request)));
        }
      }
      if (!['GET', 'HEAD'].includes(method) && /^\/api\/tasks\/[^/]+(?:\/|$)/.test(path)) acceptanceRepairManager?.assertManualAllowed();
      const checkRequest = path.match(/^\/api\/project-check-requests\/([^/]+)$/);
      const checkList = path.match(/^\/api\/project-setups\/([^/]+)\/(checks|check-adoptions)(?:\/([^/]+))?$/);
      const checkCandidate = path.match(/^\/api\/tasks\/([^/]+)\/project-check-candidates$/);
      const checkProof = path.match(/^\/api\/project-check-candidates\/([^/]+)\/(proofs|reject)(?:\/([^/]+)\/(stop))?$/);
      const checkRuns = path.match(/^\/api\/tasks\/([^/]+)\/project-check-runs(?:\/([^/]+)\/(stop))?$/);
      if (checkRequest || checkList || checkCandidate || checkProof || checkRuns) {
        if (!projectCheckManager) throw new AppError(503, 'project_checks_unavailable', '项目检查模块尚未配置。');
        if (method === 'GET' && checkRequest) return json(response, 200, projectCheckManager.receipt(decodeURIComponent(checkRequest[1])));
        if (method === 'GET' && checkList) return json(response, 200, checkList[2] === 'checks'
          ? await projectCheckManager.list(checkList[1]) : await projectSetupManager.checkAdoption(checkList[1], checkList[3]));
        if (method === 'POST' && checkCandidate) return json(response, 201, await projectCheckManager.propose(checkCandidate[1], await body(request)));
        if (method === 'POST' && checkProof) {
          const [, candidateId, action, proofId] = checkProof; const payload = await body(request);
          return json(response, 202, action === 'reject' ? await projectCheckManager.reject(candidateId, payload)
            : proofId ? await projectCheckManager.stopProof(candidateId, proofId, payload) : await projectCheckManager.prove(candidateId, payload));
        }
        if (checkRuns) {
          const [, taskId, runId] = checkRuns;
          if (method === 'GET' && !runId) return json(response, 200, await projectCheckManager.taskView(taskId));
          if (method === 'POST') return json(response, 202, runId ? await projectCheckManager.stopTaskRun(taskId, runId, await body(request))
            : await projectCheckManager.runTaskChecks(taskId, await body(request)));
        }
      }
      if (await dispatchAcceptance({ request, response, path, method })) return;
      if (await dispatchManualRelease({ request, response, path, method })) return;
      if (await dispatchDeliveryOutcome({ request, response, path, method })) return;
      if (await dispatchQuiverReadback({ request, response, path, method })) return;
      if (method === 'GET' && path === '/api/implementation-targets') {
        if (!implementationManager) throw new AppError(503, 'implementation_unavailable', '代码实现工具尚未启动。');
        return json(response, 200, await implementationManager.targets());
      }
      const implementationRoute = path.match(/^\/api\/tasks\/([^/]+)\/implementations(?:\/([^/]+)(?:\/(apply))?)?$/);
      if (implementationRoute) {
        if (!implementationManager) throw new AppError(503, 'implementation_unavailable', '代码实现工具尚未启动。');
        const [, taskId, id, action] = implementationRoute;
        if (method === 'GET' && !id) return json(response, 200, implementationManager.list(taskId, { progress: url.searchParams.get('view') === 'progress' }));
        if (method === 'GET' && id && !action) return json(response, 200, implementationManager.get(taskId, id));
        if (method === 'POST' && !id) return json(response, 202, await implementationManager.start(taskId, await body(request)));
        if (method === 'POST' && action === 'apply') return json(response, 200, await implementationManager.apply(taskId, id, await body(request)));
      }
      const browserRoute = path.match(/^\/api\/tasks\/([^/]+)\/browser-verifications(?:\/([^/]+)(?:\/artifacts\/([^/]+))?)?$/);
      if (browserRoute) {
        if (!browserVerificationManager) throw new AppError(503, 'browser_verification_unavailable', '浏览器验证工具尚未启动。');
        const [, taskId, id, fileName] = browserRoute;
        if (method === 'GET' && fileName) {
          const artifact = await browserVerificationManager.artifact(taskId, id, decodeURIComponent(fileName));
          response.writeHead(200, { 'Content-Type': artifact.contentType, 'Cache-Control': 'no-store' });
          return response.end(artifact.bytes);
        }
        if (method === 'GET') return json(response, 200, id ? browserVerificationManager.get(taskId, id) : browserVerificationManager.list(taskId));
        if (method === 'POST' && !id) return json(response, 202, await browserVerificationManager.start(taskId, await body(request)));
      }
      if (method === 'GET' && path === '/api/governance/export') {
        const projectChecks = projectCheckManager?.exportData() ?? null;
        const governance = await governanceData();
        if (JSON.stringify(projectChecks) !== JSON.stringify(projectCheckManager?.exportData() ?? null)) throw new AppError(409, 'export_changed', '导出期间项目检查记录已变化。');
        return json(response, 200, {
        schemaVersion: 8, exportedAt: new Date().toISOString(), project: store.project, ...governance, projectChecks,
        projectSetups: store.projectSetups.exportData(),
      }, { 'Content-Disposition': 'attachment; filename="marchingon-governance.json"' });
      }
      const setupRoute = path.match(/^\/api\/project-setups(?:\/([^/]+)(?:\/(check|activate|disable))?)?$/);
      if (setupRoute) {
        if (!projectSetupManager) throw new AppError(503, 'project_setup_unavailable', '统一项目接入尚未配置。');
        const [, id, action] = setupRoute;
        if (method === 'GET' && !action) return json(response, 200,
          id ? await projectSetupManager.get(id) : await projectSetupManager.list());
        if (method === 'POST' && id && action)
          return json(response, 200, await projectSetupManager[action](id, await body(request)));
      }
      const effectiveRoute = path.match(/^\/api\/tasks\/([^/]+)\/effective-config(?:\/(adopt))?$/);
      if (effectiveRoute) {
        if (!projectSetupManager) throw new AppError(503, 'project_setup_unavailable', '统一项目接入尚未配置。');
        if (method === 'GET' && !effectiveRoute[2])
          return json(response, 200, await projectSetupManager.effective(effectiveRoute[1]));
        if (method === 'POST' && effectiveRoute[2] === 'adopt')
          return json(response, 200, await projectSetupManager.adopt(effectiveRoute[1], await body(request)));
      }
      const knowledgeRoute = path.match(/^\/api\/knowledge(?:\/([\w-]+)(?:\/(capture|proposals|report|reviews|impact|revise|delete))?)?$/);
      if (knowledgeRoute) {
        if (!knowledgeManager) throw new AppError(503, 'knowledge_unavailable', '知识维护模块尚未配置。');
        const [, sourceId, action] = knowledgeRoute;
        if (method === 'GET' && !sourceId) return json(response, 200, await knowledgeManager.list());
        if (method === 'GET' && !action) return json(response, 200, await knowledgeManager.detail(sourceId, url.searchParams.get('content') === '1'));
        if (method === 'POST' && action === 'report')
          return json(response, 201, await knowledgeManager.report(sourceId, await body(request)));
        if (method === 'GET' && action === 'impact') return json(response, 200, await knowledgeManager.impact(sourceId));
        if (method === 'POST' && (!sourceId || action === 'revise'))
          return json(response, 201, await knowledgeManager.saveDocument(sourceId, await body(request)));
        if (method === 'POST' && action === 'delete')
          return json(response, 200, knowledgeManager.removeDocument(sourceId, await body(request)));
        if (method === 'POST' && ['capture', 'proposals', 'reviews'].includes(action)) {
          const command = { capture: 'capture', proposals: 'propose', reviews: 'review' }[action];
          return json(response, 201, await knowledgeManager[command](sourceId, await body(request)));
        }
      }
      const capabilityRoute = path.match(/^\/api\/capability-versions(?:\/([\w-]+)(?:\/(evaluations|enable|disable|impact|edit|delete))?)?$/);
      if (capabilityRoute) {
        if (!evaluationManager) throw new AppError(503, 'evaluation_unavailable', '能力评测模块尚未配置。');
        const [, versionId, action] = capabilityRoute;
        if (method === 'GET' && !versionId) return json(response, 200, await evaluationManager.catalog());
        if (method === 'POST' && !versionId) return json(response, 201, await evaluationManager.capture(await body(request)));
        if (method === 'GET' && versionId && !action) return json(response, 200, await evaluationManager.getVersion(versionId));
        if (method === 'GET' && action === 'impact') return json(response, 200, await evaluationManager.impact(versionId));
        if (method === 'POST' && action) {
          const payload = await body(request);
          if (['edit', 'delete'].includes(action)) return json(response, 200, store.evaluation.maintain(versionId, action, payload));
          if (action === 'evaluations') return json(response, 202, await evaluationManager.start(versionId, payload));
          if (['enable', 'disable'].includes(action)) return json(response, 200, await evaluationManager[action](versionId, payload));
        }
      }
      const evaluationRoute = path.match(/^\/api\/evaluations\/([^/]+)(?:\/(grade|cancel))?$/);
      if (evaluationRoute) {
        if (!evaluationManager) throw new AppError(503, 'evaluation_unavailable', '能力评测模块尚未配置。');
        const [, id, action] = evaluationRoute;
        if (method === 'GET' && !action) return json(response, 200, await evaluationManager.get(id));
        if (method === 'POST' && action) {
          const payload = await body(request);
          if (action === 'grade') return json(response, 200, await evaluationManager.grade(id, payload));
          if (Object.keys(payload).length) throw badRequest('停止评测不接受额外参数。');
          return json(response, 200, await evaluationManager.cancel(id));
        }
      }
      const templateRoute = path.match(/^\/api\/templates(?:\/([\w-]+)(?:\/(transition|instantiate|revise))?)?$/);
      if (templateRoute) {
        if (!reuseManager) throw new AppError(503, 'reuse_unavailable', '项目复用模块尚未配置。');
        const [, id, action] = templateRoute;
        if (method === 'GET' && !id && url.searchParams.has('goal'))
          return json(response, 200, await reuseManager.relatedTemplates(url.searchParams.get('goal')));
        if (method === 'GET' && !id) return json(response, 200, await reuseManager.listTemplates());
        if (method === 'GET' && !action) return json(response, 200, await reuseManager.getTemplate(id));
        if (method === 'POST' && !id) return json(response, 201, await reuseManager.createTemplate(await body(request)));
        if (method === 'POST' && action === 'revise') return json(response, 201, await reuseManager.createTemplate(await body(request), id));
        if (method === 'POST' && action) return json(response, action === 'instantiate' ? 201 : 200,
          await reuseManager[action === 'instantiate' ? 'instantiate' : 'transitionTemplate'](id, await body(request)));
      }
      const onboardingRoute = path.match(/^\/api\/onboarding(?:\/([\w-]+))?$/);
      if (onboardingRoute && (method === 'GET' || (method === 'POST' && onboardingRoute[1]))) {
        if (!reuseManager) throw new AppError(503, 'reuse_unavailable', '项目复用模块尚未配置。');
        if (method === 'POST') return json(response, 200, reuseManager.updateOnboarding(onboardingRoute[1], await body(request)));
        return json(response, 200, onboardingRoute[1] ? await reuseManager.getOnboarding(onboardingRoute[1])
          : await reuseManager.listOnboarding(url.searchParams.get('archived') === '1'));
      }
      if (method === 'GET' && ['/api/execution-projects', '/api/executors', '/api/resources', '/api/plan-recipes'].includes(path)) {
        if (!executionManager) throw new AppError(503, 'execution_unavailable', '跨项目执行连接器尚未配置。');
        const command = { '/api/execution-projects': 'projects', '/api/executors': 'executors', '/api/resources': 'resources', '/api/plan-recipes': 'recipes' }[path];
        return json(response, 200, await executionManager[command]());
      }
      if (path === '/api/observation-sources' && method === 'GET') {
        if (!feedbackManager) throw new AppError(503, 'feedback_unavailable', '反馈观测连接器尚未配置。');
        return json(response, 200, feedbackManager.sources());
      }
      if (path === '/api/signals') {
        if (method === 'GET') return json(response, 200, store.feedback.listSignals());
        if (method === 'POST') {
          if (!feedbackManager) throw new AppError(503, 'feedback_unavailable', '反馈观测连接器尚未配置。');
          return json(response, 201, await feedbackManager.signal(await body(request)));
        }
      }
      const signalRoute = path.match(/^\/api\/(signals|observation-sources)\/([^/]+)\/(route|collect)$/);
      if (signalRoute && method === 'POST') {
        if (!feedbackManager) throw new AppError(503, 'feedback_unavailable', '反馈观测连接器尚未配置。');
        const [, resource, id, action] = signalRoute;
        if (resource === 'signals' && action === 'route') {
          const payload = await body(request);
          const association = store.feedback.getAssociation(id);
          if (projectSetupManager && association.taskId)
            await projectSetupManager.assertTaskCurrent(association.taskId, { kind: 'feedback' });
          return json(response, 201, await feedbackManager.route(id, payload));
        }
        if (resource === 'observation-sources' && action === 'collect') return json(response, 201, await feedbackManager.collect(id, await body(request)));
      }
      const incidentRoute = path.match(/^\/api\/tasks\/([^/]+)\/incidents(?:\/([^/]+)(?:\/(investigations|browser-reports|resolve|reverify))?)?$/);
      if (incidentRoute) {
        const [, taskId, incidentId, action] = incidentRoute;
        if (method === 'GET' && !incidentId) return json(response, 200, store.feedback.list(taskId));
        if (method === 'GET' && incidentId && !action)
          return json(response, 200, { incident: store.feedback.getIncident(taskId, incidentId), ...store.feedback.list(taskId) });
        if (method === 'POST' && incidentId && action) {
          if (!feedbackManager) throw new AppError(503, 'feedback_unavailable', '反馈观测连接器尚未配置。');
          if (projectSetupManager && action !== 'reverify')
            await projectSetupManager.assertTaskCurrent(taskId, { kind: 'feedback' });
          const handler = { investigations: 'investigate', 'browser-reports': 'importBrowserReport',
            resolve: 'resolve', reverify: 'reverify' }[action];
          return json(response, action === 'resolve' ? 200 : 201,
            await feedbackManager[handler](taskId, incidentId, await body(request)));
        }
      }
      const planRoute = path.match(/^\/api\/tasks\/([^/]+)\/execution-plans(?:\/([^/]+)(?:\/(run|recover|cancel))?)?$/);
      if (planRoute) {
        const [, taskId, planId, action] = planRoute;
        if (!executionManager) throw new AppError(503, 'execution_unavailable', '跨项目执行连接器尚未配置。');
        if (method === 'GET') return json(response, 200, planId ? await executionManager.get(taskId, planId) : await executionManager.list(taskId));
        if (method === 'POST' && action !== 'cancel' && store.getTask(taskId).projectBinding) {
          if (projectSetupManager) await projectSetupManager.assertTaskCurrent(taskId);
          throw new AppError(409, 'project_execution_unbound', '此跨项目配方尚未纳入业务项目接入；当前绑定任务不能用它绕过项目配置。');
        }
        if (method === 'POST' && !planId) return json(response, 201, await executionManager.create(taskId, await body(request)));
        if (method === 'POST' && action) return json(response, action === 'cancel' ? 200 : 202,
          await executionManager[action](taskId, planId, await body(request)));
      }
      if (method === 'GET' && path === '/api/release-capabilities') {
        if (!releaseManager) throw new AppError(503, 'release_unavailable', 'Conduit 发布演练桥接尚未配置。');
        return json(response, 200, await releaseManager.capabilities());
      }
      const cloud = path.match(/^\/api\/shipyard\/targets(?:\/([^/]+)\/runs(?:\/([^/]+))?)?$/);
      if (method === 'GET' && cloud) {
        if (!shipyard) throw new AppError(503, 'shipyard_unavailable', 'Shipyard 只读连接器尚未配置。');
        return json(response, 200, !cloud[1] ? await shipyard.discover()
          : cloud[2] ? await shipyard.inspectRun(cloud[1], cloud[2]) : await shipyard.listRuns(cloud[1]));
      }
      const releaseRoute = path.match(/^\/api\/tasks\/([^/]+)\/(releases|release-manifests|release-preflights|release-links)(?:\/([^/]+)\/(readback|confirm))?$/);
      if (releaseRoute) {
        const [, taskId, action, linkId, command] = releaseRoute;
        store.getTask(taskId);
        if (method === 'GET' && action === 'releases' && !linkId)
          return json(response, 200, releaseManager ? releaseManager.list(taskId) : store.release.list(taskId));
        if (method === 'POST') {
          if (!releaseManager) throw new AppError(503, 'release_unavailable', 'Conduit 发布演练桥接尚未配置。');
          const payload = await body(request);
          if (projectSetupManager && command !== 'readback')
            await projectSetupManager.assertTaskCurrent(taskId, { kind: 'release', targetId: 'local-demo' });
          if (action === 'release-manifests' && !linkId) return json(response, 201, await releaseManager.manifest(taskId, payload));
          if (action === 'release-preflights' && !linkId) return json(response, 201, await releaseManager.preflight(taskId, payload));
          if (action === 'release-links' && !linkId) return json(response, 201, await releaseManager.link(taskId, payload));
          if (action === 'release-links' && command === 'readback') {
            if (Object.keys(payload).length) throw badRequest('交付回读不接受额外参数。');
            return json(response, 200, { observation: await releaseManager.readback(taskId, linkId) });
          }
          if (action === 'release-links' && command === 'confirm')
            return json(response, 200, await releaseManager.confirm(taskId, linkId, payload));
        }
      }
      if (method === 'GET' && path === '/api/codetree') {
        if (!engineeringManager) throw new AppError(503, 'engineering_unavailable', '工程连接器尚未配置。');
        return json(response, 200, await engineeringManager.codetree());
      }
      if (method === 'GET' && path === '/api/execution-targets') {
        if (!engineeringManager) throw new AppError(503, 'engineering_unavailable', '工程连接器尚未配置。');
        return json(response, 200, await engineeringManager.targets());
      }
      if (method === 'GET' && path === '/api/context-projects') {
        if (!contextAssemblyManager) throw new AppError(503, 'assembly_unavailable', '项目上下文装配尚未配置。');
        return json(response, 200, await contextAssemblyManager.targets());
      }
      const contextTargetsRoute = path.match(/^\/api\/tasks\/([^/]+)\/context-targets$/);
      if (method === 'GET' && contextTargetsRoute) {
        const [, taskId] = contextTargetsRoute;
        if (contextAssemblyManager) return json(response, 200, await contextAssemblyManager.options(taskId));
        const task = store.getTask(taskId);
        return json(response, 200, { taskId, taskVersion: task.version, targets: [], readiness: {
          kind: 'blocked', code: 'assembly_unavailable', message: '当前实例尚未配置项目上下文装配。请联系维护者核对。',
        } });
      }
      const assemblyRoute = path.match(/^\/api\/tasks\/([^/]+)\/context-assemblies(?:\/([^/]+)(?:\/(apply))?)?$/);
      if (assemblyRoute) {
        if (!contextAssemblyManager) throw new AppError(503, 'assembly_unavailable', '项目上下文装配尚未配置。');
        const [, taskId, assemblyId, action] = assemblyRoute;
        if (method === 'GET' && !action) return json(response, 200, assemblyId
          ? await contextAssemblyManager.get(taskId, assemblyId) : await contextAssemblyManager.list(taskId));
        if (method === 'POST' && (!assemblyId || action === 'apply')) {
          const payload = await body(request);
          return json(response, 201, assemblyId ? await contextAssemblyManager.apply(taskId, assemblyId, payload)
            : await contextAssemblyManager.create(taskId, payload));
        }
      }
      if (path.startsWith('/api/mono/')) {
        const result = await monoRequest({ store, sources: contextSources, method, url, readBody: () => body(request) });
        if (method === 'GET' && path === '/api/mono/workflow' && url.searchParams.has('methods'))
          return json(response, 200, { ...result, methods: await workflowMethods(result, { reuseManager, evaluationManager }) });
        return json(response, method === 'POST' ? 201 : 200, result);
      }
      if (method === 'GET' && path === '/api/context-sources') return json(response, 200, { sources: await contextSources.list() });
      if (method === 'GET' && path === '/api/capabilities') return json(response, 200, runManager ? await runManager.capabilities(url.searchParams.get('taskId')) : {
        host: { id: 'codex', installed: false, version: null, mode: 'analysis-only', message: '分析宿主尚未配置。' }, roles: [],
      });
      if (method === 'POST' && path === '/api/work/records') {
        const result = await store.work.record(await body(request), projectSetupManager, contextSources);
        return json(response, 200, result);
      }
      if (path === '/api/tasks') {
        if (method === 'GET') return json(response, 200, { tasks: await Promise.all(store.listTasks().map(withChecklist)), asOf: new Date().toISOString() });
        if (method === 'POST') {
          const payload = await body(request);
          return json(response, 201, { task: projectSetupManager ? await projectSetupManager.createTask(payload) : store.createTask(payload) });
        }
      }
      const match = path.match(/^\/api\/tasks\/([^/]+)(?:\/(basis|contexts|evidence|decisions|inspect|export|bundles|runs|engineering|revisions|operations|feedback)(?:\/([^/]+)(?:\/(resolve|cancel))?)?)?$/);
      if (match) {
        const [, id, action, recordId, command] = match;
        if (action === 'basis' && method === 'GET' && !recordId) {
          const task = store.getTask(id);
          const { basis } = summarizeWork(task);
          const { changes } = await compareBasis(store, contextSources, task, basis);
          return json(response, 200, { changes });
        }
        if (!action && method === 'GET') {
          const task = await withChecklist(store.getTask(id));
          const instance = store.reuse.instanceForTask(id);
          const changes = url.searchParams.has('basis') ? (await compareBasis(store, contextSources, task, summarizeWork(task).basis)).changes : null;
          return json(response, 200, { task, ...(changes && { changes }), ...(instance ? { reuse: {
            instanceId: instance.id, templateId: instance.templateId, revision: instance.templateRevision,
            bundleId: instance.bundleId, archived: Boolean(instance.archived),
          } } : {}) });
        }
        if (!action && method === 'DELETE') {
          const input = await body(request);
          const managers = [implementationManager, browserVerificationManager, acceptanceRepairManager, projectCheckManager];
          const activity = managers.flatMap(manager => manager?.activity(id) ?? []);
          return json(response, 200, store.deleteTask(id, input, activity, deletionAccess));
        }
        if (!action && method === 'PATCH') return json(response, 200, { task: await withChecklist(store.patchTask(id, await body(request))) });
        if (action === 'bundles' && method === 'GET' && !command) {
          const present = bundle => contextAssemblyManager ? contextAssemblyManager.presentBundle(bundle) : bundle;
          return json(response, 200, recordId ? { bundle: await present(store.getBundle(id, recordId)) }
            : { bundles: await Promise.all(store.listBundles(id).map(present)) });
        }
        if (action === 'runs' && method === 'GET' && !command) {
          const present = run => contextAssemblyManager ? contextAssemblyManager.presentRun(run) : run;
          return json(response, 200, recordId ? { run: await present(store.getRun(id, recordId)) }
            : { runs: await Promise.all(store.listRuns(id).map(present)) });
        }
        if (action === 'engineering' && method === 'GET' && !recordId) return json(response, 200, engineeringManager ? engineeringManager.list(id) : store.engineering.list(id));
        if (action === 'revisions' && method === 'GET' && recordId && !command) return json(response, 200, { revision: store.engineering.getRevision(id, recordId) });
        if (action === 'export' && !recordId && method === 'GET') {
          const execution = store.execution.exportData();
          const repairs = store.acceptanceRepairs.list(id);
          const projectChecks = projectCheckManager?.exportData(id) ?? null;
          const implementations = implementationManager?.exportData(id) ?? [];
          const projectChecksToken = JSON.stringify(projectChecks);
          const implementationToken = JSON.stringify(implementations);
          const repairToken = JSON.stringify(repairs.map(item => [item.id, item.runVersion]));
          const exported = { schemaVersion: 8, exportedAt: new Date().toISOString(), project: store.project,
            task: store.getTask(id),
            acceptance: await acceptanceManager.view(id),
            acceptanceRepairs: repairs, projectChecks, implementations,
            effectiveConfig: projectSetupManager ? await projectSetupManager.effective(id) : null,
            bundles: await Promise.all(store.listBundles(id).map(bundle => contextAssemblyManager ? contextAssemblyManager.presentBundle(bundle) : bundle)),
            runs: await Promise.all(store.listRuns(id).map(run => contextAssemblyManager ? contextAssemblyManager.presentRun(run) : run)),
            contextAssemblies: store.contextAssembly.list(id),
            ...(engineeringManager ? engineeringManager.list(id) : store.engineering.list(id)),
            release: store.release.list(id),
            plans: execution.plans.filter(item => item.taskId === id),
            attempts: execution.attempts.filter(item => item.taskId === id || execution.plans.some(plan => plan.taskId === id && plan.id === item.planId)),
            claims: execution.claims.filter(item => item.taskId === id),
            stage6: await governanceData(id),
            deliveryOutcomes: store.deliveryOutcomes.list(id) };
          if (JSON.stringify(projectCheckManager?.exportData(id) ?? null) !== projectChecksToken
            || JSON.stringify(implementationManager?.exportData(id) ?? []) !== implementationToken
            || exported.task.version !== store.getTask(id).version
            || exported.acceptance.taskVersion !== exported.task.version
            || repairToken !== JSON.stringify(store.acceptanceRepairs.list(id).map(item => [item.id, item.runVersion])))
            throw new AppError(409, 'export_changed', '导出期间任务已更新，请重新导出，避免混合不同修订的记录。');
          return json(response, 200, { ...exported, manualRelease: store.manualRelease.list(id),
            quiverReadback: store.quiverReadback.get(id), ...store.feedback.list(id) }, {
            'Content-Disposition': `attachment; filename="marchingon-task-${encodeURIComponent(id)}.json"`,
          });
        }
        if (method === 'POST' && !recordId) {
          const payload = await body(request);
          if (action === 'contexts') return json(response, 201, { task: store.addContext(id, payload) });
          if (action === 'evidence') return json(response, 201, { task: store.addEvidence(id, payload) });
          if (action === 'decisions') return json(response, 201, { task: store.addDecision(id, payload) });
          if (['revisions', 'operations', 'feedback'].includes(action)) {
            if (!engineeringManager) throw new AppError(503, 'engineering_unavailable', '工程连接器尚未配置。');
            if (action === 'revisions') return json(response, 201, await engineeringManager.revision(id, payload));
            if (action === 'operations') return json(response, 202, await engineeringManager.start(id, payload));
            if (action === 'feedback') {
              if (projectSetupManager) await projectSetupManager.assertTaskCurrent(id, { kind: 'engineering' });
              return json(response, 201, store.engineering.addFeedback(id, payload));
            }
          }
          if (action === 'bundles') {
            if (Object.keys(payload).some(key => !['version', 'sourceIds'].includes(key))) throw badRequest('上下文包只接受任务修订和已登记来源。');
            const snapshots = await contextSources.snapshot(payload.sourceIds);
            if (projectSetupManager) await projectSetupManager.assertTaskCurrent(id, { kind: 'context' });
            return json(response, 201, store.createBundle(id, payload, snapshots));
          }
          if (action === 'runs') {
            if (!runManager) throw new AppError(503, 'runner_unavailable', '分析宿主尚未配置。');
            const existing = store.findRunRequest(id, payload);
            if (existing) return json(response, 202, { task: existing.task,
              run: contextAssemblyManager ? await contextAssemblyManager.presentRun(existing.run) : existing.run });
            if (projectSetupManager) await projectSetupManager.assertTaskCurrent(id, { kind: 'analysis', role: payload.role });
            const bundle = store.getBundle(id, payload.bundleId);
            if (bundle.stale) throw new AppError(409, 'bundle_stale', '任务范围已经变化，请重建上下文包。');
            if (contextAssemblyManager) await contextAssemblyManager.assertBundleFresh(bundle);
            else await contextSources.assertFresh(bundle);
            if (reuseManager) await reuseManager.assertTaskRunnable(id, { bundle, role: payload.role });
            const runtime = await runManager.prepare(id, payload);
            const result = store.createRun(id, payload, runtime);
            if (!result.reused) runManager.start(result.run.id);
            return json(response, 202, { task: result.task, run: result.run });
          }
          if (action === 'inspect') {
            if (store.project.managed) throw new AppError(409, 'project_setup_required', '当前项目没有登记代码目录，不能检查本机仓库。');
            if (Object.keys(payload).some(key => key !== 'version') || !Number.isSafeInteger(payload.version) || payload.version < 1) throw badRequest('代码检查只接受有效的任务修订号。');
            if (store.getTask(id).version !== payload.version) throw new AppError(409, 'version_conflict', '任务已更新，请刷新后再检查。');
            const config = projectSetupManager ? await projectSetupManager.assertTaskCurrent(id, { kind: 'context' }) : null;
            const inspection = await inspectProject(config?.project.rootPath ?? store.project.rootPath);
            if (projectSetupManager) await projectSetupManager.assertTaskCurrent(id, { kind: 'context' });
            return json(response, 200, { task: store.recordInspection(id, { version: payload.version, inspection }) });
          }
        }
        if (action === 'contexts' && recordId && !command && method === 'DELETE') return json(response, 200, { task: store.deleteContext(id, recordId, await body(request)) });
        if (action === 'decisions' && recordId && command === 'resolve' && method === 'POST') return json(response, 200, { task: store.resolveDecision(id, recordId, await body(request)) });
        if (action === 'feedback' && recordId && command === 'resolve' && method === 'POST') {
          if (!engineeringManager) throw new AppError(503, 'engineering_unavailable', '工程连接器尚未配置。');
          return json(response, 200, await engineeringManager.resolveFeedback(id, recordId, await body(request)));
        }
        if (action === 'operations' && recordId && command === 'cancel' && method === 'POST') {
          const payload = await body(request);
          if (Object.keys(payload).length) throw badRequest('停止操作不接受额外参数。');
          if (!engineeringManager) throw new AppError(503, 'engineering_unavailable', '工程连接器尚未配置。');
          return json(response, 200, await engineeringManager.cancel(id, recordId));
        }
        if (action === 'runs' && recordId && command === 'cancel' && method === 'POST') {
          const payload = await body(request);
          if (Object.keys(payload).length) throw badRequest('停止运行不接受额外参数。');
          store.getRun(id, recordId);
          if (!runManager) throw new AppError(503, 'runner_unavailable', '分析宿主尚未配置。');
          return json(response, 200, { run: await runManager.cancel(recordId) });
        }
      }
      if (path === '/api' || path.startsWith('/api/')) throw new AppError(404, 'route_not_found', '找不到这个接口。');
      if (method !== 'GET') throw new AppError(405, 'method_not_allowed', '这个地址不支持此操作。');
      await staticFile(path, distDir, response);
    } catch (error) {
      sendError(response, error);
    }
  };
}

export function createApp(options) {
  const { store, hostedOrigin = null, hostedIdentity = null, mcpGroups = null, selfHosted = false, allowedOrigins = null } = options;
  const issuer = hostedOrigin ? hostedIdentity?.issuer : 'local';
  if (store.access.enabled && store.access.issuer !== issuer) throw new Error('项目已绑定其他身份来源。');
  const original = projectHandler(options);
  const dispatchMcpTokens = createMcpTokenRoutes({ tokens: store.mcpTokens, readBody: body, json });

  async function dispatchWorkbench(request, response, url, subject, { identity, grant } = {}) {
    const { pathname: path } = url;
    if (!path.startsWith('/api/')) return original(request, response, url, subject);
    const { method } = request;
    try {
      let groupIds, groupError;
      try {
        const claims = identity ? identity.groups : hostedOrigin && store.access.enabled ? await mcpGroups?.(issuer, subject) : null;
        groupIds = store.access.resolveGroups(claims);
      } catch (error) {
        // 外部组目录不可用时只允许独立工作区按内部名单鉴权，不能放行旧项目。
        if (!grant || error.status !== 403) throw error;
        groupError = error;
      }
      const verifyGrant = () => {
        if (grant && !store.mcpTokens.isActive(grant))
          throw new AppError(401, 'invalid_mcp_token', 'MCP Token 已失效，请重新配置。');
      };
      return await withActor(subject, async () => {
        verifyGrant();
        const session = workspaceSession(store, { issuer, subject, groupIds, groupError, displayName: identity?.display_name,
          teamBootstrapSubject: options.teamBootstrapSubject });
        const selectors = projectSelectors(request, url);
        if (method === 'GET' && path === '/api/task-link') {
          if (selectors.length || url.searchParams.getAll('path').length !== 1) throw badRequest('请仅提供任务短链接路径。');
          return json(response, 200, session.resolveTaskLink(url.searchParams.get('path')));
        }
        if (path === '/api/teams') {
          if (grant || selectors.length) throw badRequest('请从工作区管理入口操作，不要指定项目。');
          if (method === 'GET') return json(response, 200, session.teamCatalog());
          if (method === 'POST') return json(response, 200, session.teamCatalog(await body(request)));
          throw new AppError(405, 'method_not_allowed', '不支持这个操作。');
        }
        // 工作区接管后不再使用旧应用所有者的回退权限。
        const isLegacyOwner = projectId => Boolean(hostedOrigin && identity && !grant && !store.access.enabled &&
          projectId === store.project.id && !store.workspaces.teams.teamId(projectId) && currentActor() && currentActor() === options.legacyOwnerActor);
        if (method === 'GET' && path === '/api/projects') {
          const catalog = session.catalog(selectors);
          for (const project of catalog.projects) if (isLegacyOwner(project.id)) project.canDeleteLegacy = true;
          return json(response, 200, catalog);
        }
        const manage = method === 'POST' && (path === '/api/projects' || path === '/api/project-links');
        // 即使首次创建也固定来源；否则创建第二个项目后，原请求将失去可重放的范围。
        if (manage && !selectors.length) throw new AppError(409, 'project_required', '请明确指定来源项目。');
        if (session.multiple && !selectors.length && method === 'POST' && ['/api/tasks', '/api/project-access', '/api/work/records'].includes(path)) {
          const input = await body(request);
          routedBodies.set(request, input);
          const value = path === '/api/work/records' ? input.project : input.projectId;
          if (value !== undefined) selectors.push(value);
        }
        const taskId = path === '/api/capabilities' ? url.searchParams.get('taskId') : path.match(/^\/api\/tasks\/([^/]+)/)?.[1];
        const row = session.select(selectors, taskId);
        const check = permission => session.check(row, permission);
        const authorize = permission => {
          // 分组查询、请求体读取和任务准备都可能跨过撤销时刻。只复核本次选择的项目。
          verifyGrant();
          if (permission) check(permission);
          else if (manage) session.requireOwner(row);
          else checkProjectRoute(method, path, check);
        };
        return withActor(subject, async () => {
          authorize();
          if (manage) {
            const input = await body(request);
            const result = session.save(row, input, path === '/api/project-links');
            return json(response, result.reused ? 200 : 201, { ...result, requestId: input.requestId, sourceProjectId: row.id });
          }
          if (method === 'POST' && taskId && path === `/api/tasks/${taskId}/move`) {
            const input = await body(request);
            authorize();
            return json(response, 200, { task: session.moveDraft(row, taskId, input) });
          }
          if (path === '/api/project-access')
            return projectAccessRoute({ request, response, url, access: row.store.access, groupIds, body, json });
          const dispatch = row.store === store ? original : projectHandler(managedWorkspace(row, session));
          return dispatch(request, response, url, subject, { groupIds, appOwner: isLegacyOwner(row.id) });
        }, authorize);
      }, verifyGrant);
    } catch (error) { sendError(response, error); }
  }

  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', hostedIdentity?.issuer.startsWith('https://')
      ? CSP.replace("img-src 'self' data:", `img-src 'self' data: ${hostedIdentity.issuer}`) : CSP);
    try {
      if ((hostedOrigin || selfHosted) && request.url === hostedMcpPath) {
        const host = request.headers.host;
        if (selfHosted && (typeof host !== 'string' || !/^[A-Za-z0-9._:[\]-]+$/.test(host)))
          throw new AppError(403, 'host_not_allowed', '请求主机头无效。');
        const forwardedProto = String(request.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
        const proto = forwardedProto === 'https' ? 'https' : 'http';
        const mcpOrigin = hostedOrigin || `${proto}://${host}`;
        return await serveHostedMcp({ request, response, origin: mcpOrigin, allowedOrigins, tokens: store.mcpTokens, dispatch: dispatchWorkbench });
      }
      authorizeRequest(request, server.address().port, hostedOrigin, { selfHosted, allowedOrigins });
      let url;
      try { url = new URL(request.url, `http://${request.headers.host}`); } catch { throw badRequest('请求地址无效。'); }
      const { pathname: path } = url;
      const { method } = request;
      if (method === 'GET' && path === '/api/health') {
        if (hostedOrigin) {
          if (!hostedIdentity) throw hostedIdentityUnavailable();
          await hostedIdentity.ensureReady();
        }
        try {
          store.ping?.();
        } catch {
          throw new AppError(503, 'database_unavailable', 'MySQL 数据库连接不可用。');
        }
        return json(response, 200, {
          status: 'ok',
          mode: hostedOrigin ? 'hosted' : (selfHosted ? 'self-hosted' : 'local'),
          database: 'mysql',
          version: '0.8.0',
        });
      }
      let subject = 'local-operator';
      if (hostedOrigin && (path === '/api' || path.startsWith('/api/'))) {
        if (!hostedIdentity) throw hostedIdentityUnavailable();
        const identity = await hostedIdentity.verify(request);
        if (method === 'GET' && path === '/api/me') return json(response, 200, currentUserProfile(identity, hostedIdentity.issuer));
        subject = identity.sub;
        if (method === 'POST' && path === '/api/mcp-tokens') {
          const groupIds = store.access.resolveGroups(identity.groups);
          const checkIssue = () => workspaceSession(store, { issuer, subject, groupIds }).catalog(projectSelectors(request, url));
          return await withActor(subject, () => {
            checkIssue();
            return dispatchMcpTokens({ request, response, path, method, subject });
          }, checkIssue);
        }
        if (await dispatchMcpTokens({ request, response, path, method, subject })) return;
        return await dispatchWorkbench(request, response, url, subject, { identity });
      }
      if (selfHosted && (path === '/api/mcp-tokens' || path.startsWith('/api/mcp-tokens/'))) {
        return await withActor(subject, () => dispatchMcpTokens({ request, response, path, method, subject }));
      }
      await dispatchWorkbench(request, response, url, subject);
    } catch (error) {
      sendError(response, error);
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  return server;
}
