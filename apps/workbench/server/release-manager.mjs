import { readdir, lstat, realpath, readFile } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { AppError } from './errors.mjs';
import { defaultEngineeringTargets, snapshotEngineeringTarget } from './engineering-targets.mjs';
import { releaseObject, releaseText } from './release-store.mjs';
import { projectConduitDetail, projectConduitDocuments } from './conduit-client.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const within = (root, target) => { const part = relative(root, target); return part === '' || (!part.startsWith('..') && !isAbsolute(part)); };
const targetId = 'local-release://demo-demand';
const limitations = [
  '仅激活已归档的 demo-demand 前端产物并做本机 HTTP 版本回读，不连接真实后端。',
  '演练确认使用本地替代身份，不代表业务负责人验收或 Shipyard 发布批准。',
  '回退仅限停止本机演练实例；云端服务、数据迁移及配置回退不在本次范围。',
];
export const realReleaseBlockers = [
  '真实业务负责人、发布权限和本次原生卡点批准尚未核实。',
  '生产阶段 noParallel=false、concurrencyConfig.enable=false，无法证明文档要求的串行发布。',
  '预发镜像 :release 为可变标签，缺少可核实的不可变制品 digest。',
  'Codeup Tag 与唯一来源 commit 的关联尚未核实；历史成功不能证明本次发布资格。',
  'Shipyard 启动、批准、回退写接口未接通；目前只读观测历史运行。',
];

async function digestArtifact(directory) {
  const root = await realpath(directory);
  if (await lstat(directory).then(info => info.isSymbolicLink())) throw new Error('artifact_boundary');
  const entries = [];
  let bytes = 0;
  async function walk(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      const info = await lstat(file);
      if (info.isSymbolicLink() || !within(root, await realpath(file))) throw new Error('artifact_boundary');
      if (info.isDirectory()) await walk(file);
      else if (info.isFile()) {
        bytes += info.size;
        if (entries.length >= 10000 || bytes > 100 * 1024 * 1024) throw new Error('artifact_limit');
        entries.push([relative(root, file), hash(await readFile(file))]);
      } else throw new Error('artifact_boundary');
    }
  }
  await walk(root);
  if (!entries.some(([path]) => path === 'index.html')) throw new Error('artifact_missing');
  return hash(JSON.stringify(entries.sort((a, b) => a[0].localeCompare(b[0]))));
}

function checklist() {
  return [
    { key: 'engineering', label: '当前版本回归、构建及制品指纹', category: 'engineering', state: 'pending', evidence: '由机器预检另存观测，不将清单文字视为通过。' },
    { key: 'business-owner', label: '真实业务负责人验收', category: 'business', state: 'pending', evidence: '未核实；本机演练身份不能代替业务负责人。' },
    { key: 'backend', label: '真实后端联调', category: 'business', state: 'pending', evidence: '当前页面使用本地 fixture，真实后端尚未验收。' },
    { key: 'cloud-release', label: 'Shipyard 本次发布资格与批准', category: 'release', state: 'pending', evidence: '仅接入历史运行只读回读，不具备本次云端发布资格。' },
    { key: 'migration', label: '数据迁移与配置变更', category: 'release', state: 'not-applicable', evidence: '本机固定前端演练不执行迁移或配置变更；业务发布须重新核实。' },
    { key: 'rollback', label: '回退范围', category: 'release', state: 'pending', evidence: '仅停止本机演练实例，未验证云端和数据回退。' },
  ];
}

export function releaseDocument(manifest) {
  const params = { manifest_id: manifest.id, manifest_digest: manifest.digest };
  return {
    title: `本地发布演练：${manifest.title}`,
    intent: {
      goal: manifest.changeSummary,
      exclusions: ['不启动 Shipyard 发布', '不批准云端卡点', '不代表业务验收'],
      done_criteria: ['固定制品通过当前预检', '本地演练身份确认激活', 'HTTP 版本与制品指纹回读一致'],
      open_questions: realReleaseBlockers,
    },
    flow: {
      version: 'conduit.flow/v2', failure_policy: 'stop_dependents',
      steps: [
        { key: 'preflight', capability: 'release.preflight', target: targetId, level: 'auto', params, needs: [] },
        { key: 'activate', capability: 'release.activate', target: targetId, level: 'confirm', params, needs: ['preflight'] },
        { key: 'verify', capability: 'release.verify', target: targetId, level: 'auto', params, needs: ['activate'] },
      ],
      delivery_plan: {
        schema: 1,
        service_items: [{
          id: 'demo-frontend', project: 'demo-demand', service: '需求工作台前端（本机演练）',
          target: targetId, version: manifest.revisionId,
          artifacts: [{ id: 'frontend-build', kind: 'static-web', reference: `marchingon:build:${manifest.buildOperationId}`,
            digest: manifest.artifactDigest, source_ref: manifest.sourceDigest }],
        }],
        preparations: [{ id: 'fixed-build', kind: 'code', title: '固定前端产物与演练确认', scope: 'included',
          service_item_ids: ['demo-frontend'], actions: [
            { id: 'check', label: '核实清单及固定产物', semantic: 'verification', step_key: 'preflight' },
            { id: 'approve', label: '本地演练身份确认', semantic: 'approval', step_key: 'activate' },
          ] }],
        artifact_checks: [{ id: 'digest', title: '归档制品指纹一致', service_item_id: 'demo-frontend', artifact_id: 'frontend-build', step_key: 'preflight' }],
        verifications: [{ id: 'http-version', service_item_id: 'demo-frontend', step_key: 'verify', criteria: ['HTTP 实例健康且版本头匹配清单及制品指纹'] }],
      },
    },
  };
}

export function createReleaseManager({ store, conduit, artifactRoot, targets = defaultEngineeringTargets(),
  snapshotTarget = snapshotEngineeringTarget, availability = null, providerReady = () => true, beforeAction = null } = {}) {
  const registered = new Map(targets.map(target => [target.id, target]));
  const pendingLinks = new Map();
  const pendingConfirms = new Set();
  const release = store.release;
  const guard = async (taskId, actionId) => {
    if (beforeAction) await beforeAction({ taskId, kind: 'release', targetId: 'local-demo', actionId });
  };
  function publicLink(link) {
    const { requestFingerprint, bindingFingerprints, ...visible } = link;
    return visible;
  }
  function sourceRecords(taskId, revisionId, buildOperationId) {
    const revision = store.engineering.getRevision(taskId, revisionId);
    const build = store.engineering.getOperation(taskId, buildOperationId);
    if (revision.targetId !== 'demo-demand' || build.targetId !== revision.targetId
      || build.revisionId !== revision.id || build.actionId !== 'build' || build.status !== 'succeeded'
      || !/^[a-f0-9]{64}$/.test(build.result?.artifactDigest ?? ''))
      throw new AppError(409, 'release_build_required', '清单必须绑定 demo-demand 当前成果及该版本成功的固定产物构建。');
    return { revision, build };
  }
  async function resolveManifest(id, expectedDigest) {
    const manifest = release.getManifestById(id);
    if (manifest.digest !== expectedDigest) throw new AppError(409, 'manifest_digest_mismatch', '发布清单指纹不匹配。');
    await guard(manifest.taskId, 'resolve-manifest');
    const task = store.getTask(manifest.taskId);
    const { revision, build } = sourceRecords(task.id, manifest.revisionId, manifest.buildOperationId);
    const data = store.engineering.list(task.id);
    const openIncidents = () => store.feedback?.list(task.id).incidents.filter(item => item.taskId === task.id && item.status === 'open') ?? [];
    const checks = [];
    const check = (key, label, pass, detail, unknown = false) => checks.push({ key, label, state: unknown ? 'unknown' : pass ? 'pass' : 'fail', detail });
    check('task.scope', '任务范围', !manifest.stale && !revision.stale && task.status !== 'archived',
      manifest.stale || revision.stale ? '任务范围已经变化，旧清单不允许发出新的激活动作。' : task.status === 'archived' ? '任务已归档。' : `任务范围版本 ${manifest.scopeVersion} 一致。`);
    try {
      const target = registered.get(revision.targetId);
      if (!target) throw new Error();
      const current = await snapshotTarget(target);
      check('source.snapshot', '当前源码指纹', current.digest === manifest.sourceDigest && revision.digest === manifest.sourceDigest,
        current.digest === manifest.sourceDigest ? '当前代码与清单所引用成果指纹一致。' : '代码已偏离清单中的成果版本。');
    } catch { check('source.snapshot', '当前源码指纹', false, '当前代码现场无法核实，未放行激活。', true); }
    check('engineering.verify', '该版本独立回归',
      data.operations.some(operation => operation.revisionId === revision.id && operation.actionId === 'verify' && operation.status === 'succeeded' && !operation.stale),
      '仅认可同一成果版本成功的已登记独立回归检查；不替代业务验收。');
    check('engineering.build', '固定版本构建', build.result.artifactDigest === manifest.artifactDigest && !build.stale,
      `构建 ${build.id} 必须属于清单成果版本且制品指纹一致。`);
    const hasFeedback = data.feedback.some(item => item.status === 'open') || openIncidents().length > 0;
    check('feedback.open', '未关闭反馈', !hasFeedback,
      hasFeedback ? '当前处理任务仍有未关闭反馈或问题，须完成返修验证后重新核实。' : '当前任务没有未关闭的工程反馈或问题。');
    const directory = resolve(artifactRoot, build.id);
    try {
      if (!within(resolve(artifactRoot), directory) || !within(await realpath(artifactRoot), await realpath(directory))) throw new Error();
      const actual = await digestArtifact(directory);
      check('artifact.digest', '固定制品指纹', actual === manifest.artifactDigest,
        actual === manifest.artifactDigest ? '归档目录的实际文件与构建制品指纹一致。' : '归档产物已经变化，旧清单不能继续。');
    } catch { check('artifact.digest', '固定制品指纹', false, '归档产物缺失、越界或无法核实。'); }
    check('target.local', '演练目标范围', manifest.targetId === 'local-demo' && revision.targetId === 'demo-demand',
      '仅限已登记 demo-demand 固定前端本机演练。');
    check('rollback.scope', '回退说明与范围', Boolean(manifest.rollbackPlan?.trim()),
      '已记录回退说明；本轮技术回退仅停止本机演练实例，不执行云端或数据回退。');
    // 文件检查跨越异步读取，结束时重新读取资格，不能沿用检查开始前的归档或反馈状态。
    const latestTask = store.getTask(task.id);
    const latestEngineering = store.engineering.list(task.id);
    if (latestTask.scopeVersion !== manifest.scopeVersion || latestTask.status === 'archived' || latestTask.version !== task.version) {
      Object.assign(checks.find(item => item.key === 'task.scope'), { state: 'fail', detail: '检查期间任务发生更新或已归档，请重新预检当前状态。' });
    }
    if (latestEngineering.feedback.some(item => item.status === 'open') || openIncidents().length)
      Object.assign(checks.find(item => item.key === 'feedback.open'), { state: 'fail', detail: '当前任务仍有未关闭反馈，不能使用检查开始前的状态放行。' });
    await guard(manifest.taskId, 'resolve-manifest');
    return { manifest, directory, checks, eligible: checks.every(item => item.state === 'pass'), limitations: [...limitations] };
  }
  async function readback(taskId, linkId, { checkCurrent = false } = {}) {
    let link = release.getLink(taskId, linkId);
    const settings = await conduit.config();
    if (link.workspaceId !== settings.workspaceId)
      return release.addObservation(taskId, linkId, { detail: null, documents: [], report: null, error: '当前 Conduit 工作区与持久关联不一致，未查询或重建交付。' });
    if (!link.deliveryId || link.error) {
      await establish(taskId, link);
      link = release.getLink(taskId, linkId);
    }
    if (!link.deliveryId) return release.addObservation(taskId, linkId, { detail: null, documents: [], report: null, error: link.error || '交付回执未确认；只可沿原请求标识核对。' });
    let detail = null; let documents = []; let report = null; const errors = [];
    try {
      const value = await conduit.detail(link.deliveryId);
      if (value.id !== link.deliveryId || value.workspace_id !== link.workspaceId) throw new Error();
      detail = projectConduitDetail(value);
    }
    catch { errors.push('Conduit 交付当前状态未能读取。'); }
    try { if (detail) documents = projectConduitDocuments(await conduit.documents(link.deliveryId)); }
    catch { errors.push('上线文档当前未能读取。'); }
    try {
      if (detail) {
        const value = await conduit.report(link.deliveryId);
        report = { markdown: typeof value.markdown === 'string' ? value.markdown.slice(0, 100000) : '', observed_at: value.observed_at ?? null };
      }
    } catch { errors.push('交付报告当前未能读取。'); }
    let currentAvailability = null;
    if (availability) {
      try { currentAvailability = await availability(link.manifestId); }
      catch { currentAvailability = { available: false, state: 'unknown', summary: '当前演练实例不可确认。' }; }
    }
    if (checkCurrent) {
      try { await guard(taskId, 'confirm-result'); }
      catch (error) {
        errors.push(`确认请求已经发出，以下仅保留原交付回读事实；当前项目配置不再放行后续操作。${error instanceof AppError ? error.message : ''}`);
      }
    }
    return release.addObservation(taskId, linkId, { detail, documents, report, currentAvailability, error: errors.length ? errors.join(' ') : null });
  }
  async function establish(taskId, link) {
    if (pendingLinks.has(link.id)) return pendingLinks.get(link.id);
    const promise = (async () => {
      try {
        const manifest = release.getManifest(taskId, link.manifestId);
        await guard(taskId, 'link');
        const settings = await conduit.config();
        if (settings.workspaceId !== link.workspaceId) throw new AppError(409, 'conduit_workspace_changed', 'Conduit 工作区配置已变化，原关联保留且不能跨工作区重建。');
        await conduit.identity();
        const doc = releaseDocument(manifest);
        await guard(taskId, 'create-delivery');
        const created = await conduit.create(doc, `marchingon-${link.requestId}`);
        const deliveryId = created?.delivery?.id;
        if (!deliveryId) throw new AppError(502, 'conduit_result_unknown', 'Conduit 创建回执无法确认。');
        // 创建已发生，先保存原交付身份；配置停用不能抹掉事实或使重试另建交付。
        release.updateLink(taskId, link.id, { deliveryId, status: 'linked', error: null });
        await guard(taskId, 'delivery-created');
        let detail = await conduit.detail(deliveryId);
        if (!detail.revision || detail.id !== deliveryId || detail.workspace_id !== link.workspaceId) throw new AppError(409, 'conduit_scope_mismatch', 'Conduit 交付标识或工作区不匹配。');
        const validation = await conduit.validate(deliveryId, doc.flow);
        const diff = await conduit.diff(deliveryId, doc.flow);
        if (!validation.valid || !Array.isArray(diff.binding_changed) || diff.binding_changed.length || !diff.scope_matches || validation.candidate_sha256 !== detail.revision.flow_sha256)
          throw new AppError(409, 'conduit_plan_mismatch', 'Conduit 当前交付计划或能力绑定与固定清单不一致。');
        for (const key of ['preflight', 'activate', 'verify']) {
          const step = detail.revision.steps.find(item => item.key === key);
          if (!step) throw new AppError(409, 'conduit_plan_mismatch', 'Conduit 缺少固定演练步骤。');
          if (!step.owners?.length) {
            await guard(taskId, 'assign-owner');
            detail = await conduit.owners(deliveryId, key, settings.actorId, detail.revision.no);
          }
          else if (!step.owners.some(owner => owner.id === settings.actorId))
            throw new AppError(409, 'conduit_owner_changed', 'Conduit 步骤负责人已另行指定，未覆盖其资格。');
        }
        await guard(taskId, 'link-result');
        release.updateLink(taskId, link.id, { revisionNo: detail.revision.no, flowSha: detail.revision.flow_sha256,
          bindingFingerprints: detail.revision.steps.map(step => ({ key: step.key, fingerprint: step.binding_fingerprint ?? null })), status: 'linked', error: null });
        await guard(taskId, 'generate-document');
        await conduit.generateDocument(deliveryId, detail.revision.no, `marchingon-doc-${link.requestId}`, {
          background: `清单 ${manifest.id}；任务 ${taskId}；来源指纹 ${manifest.sourceDigest}；制品指纹 ${manifest.artifactDigest}。`,
          risk_notes: [...limitations, ...realReleaseBlockers].join('\n'), operation_notes: manifest.rollbackPlan,
        });
        await guard(taskId, 'document-result');
      } catch (error) {
        const current = release.getLink(taskId, link.id);
        release.updateLink(taskId, link.id, {
          status: current.deliveryId ? 'linked' : error.status && error.status < 500 ? 'failed' : 'unknown',
          error: error instanceof AppError ? error.message : 'Conduit 回执不明，保留原请求标识供核对。',
        });
      }
      return publicLink(release.getLink(taskId, link.id));
    })().finally(() => pendingLinks.delete(link.id));
    pendingLinks.set(link.id, promise);
    return promise;
  }
  return {
    resolveManifest,
    async capabilities() {
      let settings = null; let identity = null; let connected = false; let error = null;
      try { settings = await conduit.config(); identity = await conduit.identity(); connected = true; }
      catch (failure) { error = failure instanceof AppError ? failure.message : '独立 Conduit 演练运行环境未就绪。'; }
      return {
        mode: 'local-rehearsal', configured: Boolean(settings), identity,
        conduit: { url: settings?.baseUrl ?? null, workspaceId: settings?.workspaceId ?? null, connected },
        provider: { connected: Boolean(providerReady()) },
        targets: [{ id: 'local-demo', label: 'demo-demand 固定前端本机发布演练', enabled: connected && providerReady(), mode: 'local-rehearsal' }],
        limitations: [...limitations], realReleaseBlockers: [...realReleaseBlockers], error,
      };
    },
    list: taskId => release.list(taskId),
    async manifest(taskId, payload) {
      releaseObject(payload, ['version', 'revisionId', 'buildOperationId', 'title', 'changeSummary', 'rollbackPlan']);
      release.assertVersion(taskId, payload.version);
      for (const field of ['revisionId', 'buildOperationId', 'title', 'changeSummary', 'rollbackPlan']) releaseText(payload, field, field === 'title' ? 200 : 10000);
      const { revision, build } = sourceRecords(taskId, payload.revisionId, payload.buildOperationId);
      if (revision.stale) throw new AppError(409, 'revision_stale', '任务范围已经变化，请先形成当前成果版本。');
      await guard(taskId, 'manifest');
      return release.createManifest(taskId, payload, { scopeVersion: revision.scopeVersion,
        sourceDigest: revision.digest, artifactDigest: build.result.artifactDigest, checklist: checklist() });
    },
    async preflight(taskId, payload) {
      releaseObject(payload, ['version', 'manifestId']);
      release.assertVersion(taskId, payload.version);
      const manifest = release.getManifest(taskId, payload.manifestId);
      const result = await resolveManifest(manifest.id, manifest.digest);
      await guard(taskId, 'preflight-result');
      return release.createPreflight(taskId, payload.version, { manifestId: manifest.id, manifestDigest: manifest.digest,
        checks: result.checks, eligible: result.eligible, limitations: result.limitations });
    },
    async link(taskId, payload) {
      releaseObject(payload, ['version', 'manifestId', 'requestId']);
      if (!providerReady()) throw new AppError(503, 'release_provider_unavailable', '本机发布演练提供方未启动，不能新建交付。');
      await guard(taskId, 'link');
      const settings = await conduit.config();
      await guard(taskId, 'reserve-link');
      const result = release.reserveLink(taskId, payload, settings.workspaceId);
      if (!result.link.deliveryId || result.link.error) await establish(taskId, result.link);
      const link = publicLink(release.getLink(taskId, result.link.id));
      return { task: store.getTask(taskId), link };
    },
    readback,
    async confirm(taskId, linkId, payload) {
      releaseObject(payload, ['version', 'expectedRevision', 'manifestDigest']);
      if (!providerReady()) throw new AppError(503, 'release_provider_unavailable', '本机发布演练提供方未启动，不能确认激活。');
      release.assertVersion(taskId, payload.version);
      if (!Number.isSafeInteger(payload.expectedRevision) || payload.expectedRevision < 1) throw new AppError(400, 'invalid_input', 'expectedRevision 必须是 Conduit 当前修订号。');
      const link = release.getLink(taskId, linkId);
      if (!link.deliveryId || !link.flowSha || !link.revisionNo) throw new AppError(409, 'release_link_unconfirmed', '先回读并确认 Conduit 当前交付关联。');
      if (release.hasConfirmationRequest(taskId, linkId)) throw new AppError(409, 'release_confirmation_already_requested', '该交付已经发出过确认请求，请只回读原结果，不重发确认。');
      if (pendingConfirms.has(link.deliveryId)) throw new AppError(409, 'release_confirmation_pending', '正在核对同一交付的确认结果，请先回读。');
      pendingConfirms.add(link.deliveryId);
      try {
        await guard(taskId, 'confirm');
        const manifest = release.getManifest(taskId, link.manifestId);
        if (payload.manifestDigest !== manifest.digest) throw new AppError(409, 'manifest_digest_mismatch', '确认所引用的清单指纹已不匹配。');
        const current = await resolveManifest(manifest.id, manifest.digest);
        if (!current.eligible) throw new AppError(409, 'release_preflight_blocked', '当前清单预检未全部通过，不能激活。');
        const settings = await conduit.config();
        if (settings.workspaceId !== link.workspaceId) throw new AppError(409, 'conduit_workspace_changed', 'Conduit 当前工作区与持久关联不一致，不能确认原交付。');
        await conduit.identity();
        const detail = await conduit.detail(link.deliveryId);
        const revision = detail.revision;
        if (detail.id !== link.deliveryId || detail.workspace_id !== link.workspaceId || revision?.no !== payload.expectedRevision
          || revision.no !== link.revisionNo || revision.flow_sha256 !== link.flowSha)
          throw new AppError(409, 'conduit_revision_changed', 'Conduit 计划修订已变化，旧清单关联不能继续确认。');
        const diff = await conduit.diff(link.deliveryId, releaseDocument(manifest).flow);
        const sameBindings = JSON.stringify(revision.steps.map(step => ({ key: step.key, fingerprint: step.binding_fingerprint ?? null }))) === JSON.stringify(link.bindingFingerprints);
        if (!Array.isArray(diff.binding_changed) || diff.binding_changed.length || !diff.scope_matches || diff.candidate_sha256 !== link.flowSha || (diff.issues?.length ?? 0) || !sameBindings)
          throw new AppError(409, 'conduit_binding_changed', '当前 Conduit 能力绑定或固定计划已变化，不能复用旧关联确认。');
        const preflight = revision.steps.find(step => step.key === 'preflight');
        const activate = revision.steps.find(step => step.key === 'activate');
        if (preflight?.effective_state !== 'succeeded' || !activate?.can_confirm
          || !activate.owners?.some(owner => owner.id === settings.actorId) || activate.attempts?.length
          || activate.action_blockers?.length || activate.execution_blockers?.length)
          throw new AppError(409, 'conduit_confirmation_blocked', 'Conduit 当前预检、步骤负责人资格或执行条件未满足，请回读阻塞信息。');
        await guard(taskId, 'confirm');
        release.recordConfirmationRequest(taskId, payload.version, linkId);
        try { await conduit.confirm(link.deliveryId, revision.no); }
        catch (error) {
          release.addObservation(taskId, linkId, { detail: null, documents: [], report: null,
            error: '确认回执未确认；保留 Conduit 原交付，只回读，不自动重发。' });
          throw error;
        }
        const observation = await readback(taskId, linkId, { checkCurrent: true });
        return { task: store.getTask(taskId), observation };
      } finally { pendingConfirms.delete(link.deliveryId); }
    },
  };
}
