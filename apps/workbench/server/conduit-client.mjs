import { readFile } from 'node:fs/promises';
import { AppError } from './errors.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const segment = value => encodeURIComponent(value);
const limitedText = (value, max = 2000) => typeof value === 'string' ? value.slice(0, max) : null;
const pick = (value, fields) => Object.fromEntries(fields.filter(field => value?.[field] !== undefined).map(field => [field, value[field]]));
const objects = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];

export function projectConduitDetail(detail) {
  const projected = pick(detail, ['id', 'workspace_id', 'title', 'status', 'orchestration_state', 'created_by', 'created_at',
    'can_close', 'close_blockers', 'can_control', 'is_participant']);
  projected.revision = detail?.revision ? {
    ...pick(detail.revision, ['id', 'no', 'flow_sha256']),
    steps: objects(detail.revision.steps).map(step => ({
      ...pick(step, ['key', 'capability', 'target', 'level', 'needs', 'flow_version', 'effective_state',
        'confirmed_by_human', 'can_confirm', 'can_record_manual', 'can_assign_owners',
        'binding_status', 'binding_fingerprint', 'target_conflict', 'action_blockers', 'execution_blockers']),
      owners: objects(step.owners).map(owner => pick(owner, ['id', 'name'])),
      attempts: objects(step.attempts).map(attempt => pick(attempt, ['id', 'attempt_no', 'state', 'external_ref',
        'idempotency_key', 'accepted_at', 'created_at'])),
      confirmations: objects(step.confirmations).map(item => pick(item, ['id', 'attempt_id', 'confirmed_by',
        'confirmed_by_name', 'conclusion', 'external_ref', 'evidence_ref', 'created_at'])),
      events: objects(step.events).map(item => pick(item, ['id', 'type', 'subject_kind', 'revision_id',
        'attempt_id', 'source', 'state', 'occurred_at', 'observed_at'])),
    })),
  } : null;
  return projected;
}

export function projectConduitDocuments(value) {
  return objects(value?.documents ?? value).slice(0, 50).map(document => ({
    ...pick(document, ['id', 'delivery_id', 'revision_id', 'revision_no', 'previous_document_id', 'source_sha',
      'generated_by', 'generated_at', 'observed_at', 'source_changed', 'source_revision_changed', 'notes_changed']),
    markdown: limitedText(document.markdown, 100000) ?? '',
    reviews: objects(document.reviews).map(item => pick(item, ['id', 'reviewed_by', 'reviewed_at', 'source_sha'])),
  }));
}

export function createConduitClient({ runtimeFile, config: suppliedConfig, fetchImpl = fetch, timeoutMs = 12000 } = {}) {
  let loaded;
  async function config() {
    if (!loaded) {
      let value = suppliedConfig;
      if (!value) {
        try { value = JSON.parse(await readFile(runtimeFile, 'utf8')); }
        catch { throw new AppError(503, 'conduit_unconfigured', '独立 Conduit 演练运行配置尚未就绪。'); }
      }
      let url;
      try { url = new URL(value.baseUrl ?? value.conduitUrl); } catch {}
      if (value.mode !== 'local-rehearsal' || !url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1'
        || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash
        || !uuid.test(value.actorId ?? value.userId ?? '') || !uuid.test(value.workspaceId ?? ''))
        throw new AppError(503, 'conduit_config_invalid', 'Conduit 演练配置的模式、身份或本机地址无效。');
      loaded = {
        baseUrl: url.origin, actorId: value.actorId ?? value.userId, workspaceId: value.workspaceId,
        userLabel: value.userLabel || '本地演练替代身份（非业务审批人）', mode: 'local-rehearsal',
      };
    }
    return loaded;
  }
  async function request(method, path, payload) {
    const settings = await config();
    let response;
    try {
      response = await fetchImpl(`${settings.baseUrl}${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'x-conduit-user': settings.actorId, 'x-conduit-workspace': settings.workspaceId,
          'x-marchingon-service': 'conduit-local-bridge/v1',
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
    } catch { throw new AppError(502, 'conduit_result_unknown', 'Conduit 回执未确认，请回读原交付，不要新建或重发激活。'); }
    let value;
    try {
      const reader = response.body?.getReader();
      if (!reader) throw new Error();
      const parts = [];
      let bytes = 0;
      try {
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          bytes += chunk.byteLength;
          // 上游输出必须在缓存前按字节限量，不能等完整正文进入内存后才拒绝。
          if (bytes > 2 * 1024 * 1024) throw new Error();
          parts.push(Buffer.from(chunk));
        }
        value = JSON.parse(Buffer.concat(parts).toString('utf8'));
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally { reader.releaseLock(); }
    } catch { throw new AppError(502, 'conduit_result_unknown', 'Conduit 返回内容无法确认，请回读原交付。'); }
    if (!response.ok) {
      const code = typeof value?.error === 'string' ? value.error : 'request_failed';
      // 不转发 provider 错误正文，避免上游任意输出进入工作台。
      throw new AppError(response.status >= 500 ? 502 : response.status, `conduit_${code}`,
        response.status >= 500 ? 'Conduit 未能确认操作结果，请回读原交付。' : 'Conduit 拒绝了本次操作，请刷新交付及阻塞信息。');
    }
    return value;
  }
  return {
    config,
    async identity() {
      const settings = await config();
      const value = await request('GET', '/api/me');
      if (value?.user?.id !== settings.actorId || value?.user?.provider !== 'local'
        || !objects(value.workspaces).some(workspace => workspace.id === settings.workspaceId && workspace.status === 'active'))
        throw new AppError(503, 'conduit_identity_mismatch', 'Conduit 当前身份或工作区与本地演练配置不一致。');
      return { id: settings.actorId, label: settings.userLabel, mode: 'local-surrogate' };
    },
    capabilities: () => request('GET', '/api/capabilities'),
    create: (doc, requestKey) => request('POST', '/api/deliveries', { doc, request_key: requestKey }),
    detail: id => request('GET', `/api/deliveries/${segment(id)}`),
    validate: (id, flow) => request('POST', `/api/deliveries/${segment(id)}/plan/validate`, { flow }),
    diff: (id, flow) => request('POST', `/api/deliveries/${segment(id)}/plan/diff`, { flow }),
    owners: (id, key, actorId, revision) => request('PUT', `/api/deliveries/${segment(id)}/steps/${segment(key)}/owners`,
      { user_ids: [actorId], expected_revision: revision }),
    confirm: (id, revision) => request('POST', '/api/confirmations',
      { delivery_id: id, step_key: 'activate', expected_revision: revision, conclusion: 'confirm' }),
    generateDocument: (id, revision, requestKey, notes) => request('POST', `/api/deliveries/${segment(id)}/documents`,
      { expected_revision: revision, base_document_id: null, request_key: requestKey, notes }),
    documents: id => request('GET', `/api/deliveries/${segment(id)}/documents`),
    report: id => request('GET', `/api/deliveries/${segment(id)}/report`),
  };
}
