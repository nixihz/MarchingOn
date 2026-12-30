import { createHash, randomUUID } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';
import { knowledgeReferences } from './mono-references.mjs';
import { knowledgeMaintainer, knowledgeReviewStatus } from './knowledge-review-status.mjs';
export { knowledgeReviewStatus } from './knowledge-review-status.mjs';
import { FILE_LIMIT } from './context-sources.mjs';

const decisions = new Set(['approved', 'needs-update', 'withdrawn']);
const proposalKinds = new Set(['missing', 'conflict', 'changed', 'experience']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const conflict = (code, message) => new AppError(409, code, message);

function object(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key)))
    throw badRequest('知识维护请求包含不支持的字段。');
}
function text(value, field, max = 4000, optional = false) {
  if (optional && (value[field] === undefined || value[field] === null)) return '';
  const entry = value[field];
  if (typeof entry !== 'string' || (!optional && !entry.trim()) || entry.length > max || entry.includes('\0'))
    throw badRequest(`${field} 无效。`);
  return entry.trim();
}
function request(payload, allowed) {
  object(payload, ['version', 'requestId', ...allowed]);
  if (!Number.isSafeInteger(payload.version) || payload.version < 1) throw badRequest('version 必须是有效的知识来源修订号。');
  const requestId = text(payload, 'requestId', 128);
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) throw badRequest('requestId 必须是 8–128 位标识。');
  return requestId;
}
function matches(observation, source) {
  return observation.sourceId === source.id && observation.path === source.path
    && (!source.documentVersion || observation.sourceVersion >= source.documentVersion)
    && observation.available === source.available && observation.sha256 === source.sha256;
}

export function createKnowledgeManager({ store, contextSources, now = () => new Date() }) {
  const knowledge = store.knowledge;
  const timestamp = () => now().toISOString();
  async function metadata(sourceId) {
    if (typeof sourceId !== 'string' || sourceId.length > 200) throw badRequest('知识来源 ID 无效。');
    const source = (await contextSources.list()).find(entry => entry.id === sourceId);
    if (!source) throw badRequest('知识来源未登记，不能传入任意文件路径。');
    return source;
  }
  function present(source) {
    const saved = knowledge.getSource(source.id);
    const latestReview = saved.reviews[0] ?? null;
    const currentObservation = saved.observations.find(entry => matches(entry, source)) ?? null;
    const reasons = [];
    if (!source.available) reasons.push('来源当前不可读取。');
    if (latestReview && (latestReview.sha256 !== source.sha256 || latestReview.path !== source.path)) reasons.push('来源与最近评审的指纹或路径不同。');
    if (latestReview?.expiresAt && Date.parse(latestReview.expiresAt) <= now().getTime()) reasons.push('最近评审已到复核时间。');
    const status = knowledgeReviewStatus(source, latestReview, now(), saved.proposals);
    if (status === 'changed' && source.documentVersion && !reasons.length) reasons.push('项目文档已有新修订，请重新评审。');
    if (status === 'conflict') reasons.push('当前内容有尚未复核的冲突建议，暂不能复用。');
    if (!latestReview) reasons.push('尚无人工评审记录。');
    if (latestReview?.decision === 'withdrawn') reasons.push('最近评审已撤回。');
    if (latestReview?.decision === 'needs-update') reasons.push('最近评审要求补充或修订。');
    return {
      ...source, ...saved, status, reasons, currentObservation, latestReview,
      maintainer: knowledgeMaintainer(saved.reviews),
      actorKind: 'local-declaration',
      limitations: ['维护者与评审人是本机登记声明，不代表组织认证或授权。', '当前评审仅适用于所绑定的来源内容，不代表知识完整或适合全部任务。'],
    };
  }
  function currentObservation(source, id) {
    const observation = knowledge.getSource(source.id).observations.find(entry => entry.id === id);
    if (!observation) throw badRequest('请选择本来源已有的指纹采集记录。');
    if (!matches(observation, source)) throw conflict('knowledge_source_changed', '来源已变化，请重新采集后评审或提出维护建议。');
    return observation;
  }
  function prior(sourceId, action, payload, normalized) {
    const fingerprint = digest({ sourceId, action, ...normalized });
    const existing = knowledge.findRequest(payload.requestId, fingerprint);
    return { fingerprint, existing };
  }
  function assertIds(sourceIds) {
    if (!Array.isArray(sourceIds) || sourceIds.length < 1 || sourceIds.length > 100
      || sourceIds.some(id => typeof id !== 'string') || new Set(sourceIds).size !== sourceIds.length)
      throw badRequest('请选择不重复的已登记知识来源。');
  }
  function binding(source) {
    if (source.status !== 'current' || !source.latestReview?.maintainer)
      throw conflict('knowledge_not_reusable', `${source.title} 尚无可用于复用的当前评审：${source.reasons.join('；') || source.status}`);
    return {
      sourceId: source.id, path: source.path, sha256: source.sha256, reviewId: source.latestReview.id,
      maintainer: source.latestReview.maintainer, expiresAt: source.latestReview.expiresAt,
    };
  }
  const bindingKeys = ['sourceId', 'path', 'sha256', 'reviewId', 'maintainer', 'expiresAt'];
  function validateBindingInput(bindings) {
    if (!Array.isArray(bindings)) throw badRequest('知识绑定必须是列表。');
    bindings.forEach(entry => {
      object(entry, bindingKeys);
      bindingKeys.forEach(key => text(entry, key, key === 'path' ? 2000 : 200));
    });
    assertIds(bindings.map(entry => entry.sourceId));
  }
  const manager = {
    async list() { return { sources: (await contextSources.list()).map(present) }; },
    async detail(sourceId, includeContent) {
      const source = present(await metadata(sourceId));
      const impact = await this.impact(sourceId);
      if (!includeContent) return { source, impact };
      const { source: document } = await contextSources.projectSource(sourceId);
      if (!document || document.sha256 !== source.sha256 || document.path !== source.path
        || source.version !== knowledge.getSource(sourceId).version)
        throw conflict('knowledge_source_changed', '当前项目来源不可读取或已变化，请刷新。');
      if (['withdrawn', 'conflict'].includes(source.status))
        throw conflict('knowledge_not_reusable', '该版本已撤回或存在冲突，请先复核。');
      return { source, impact, content: document.content };
    },
    async saveDocument(sourceId, payload) {
      const input = sourceId ? payload : { ...payload, version: 1 };
      if (!sourceId) object(payload, ['title', 'content', 'requestId']);
      request(input, ['title', 'content']);
      const title = text(input, 'title', 200);
      const content = input.content;
      if (typeof content !== 'string' || !content.trim() || content.includes('\0') || Buffer.byteLength(content) > FILE_LIMIT)
        throw badRequest('请提供非空项目文档，大小不超过 64 KiB。');
      const sha256 = createHash('sha256').update(content).digest('hex');
      const { fingerprint, existing } = prior(sourceId, 'document', input, { title, sha256, version: input.version });
      if (existing) return { observation: existing.record, reused: true };
      const id = sourceId ?? `knowledge-${randomUUID()}`;
      if (sourceId && !knowledge.documents([id]).length) throw badRequest('仅能修订本项目自建文档，外部来源请在原处修改后重新采集。');
      const result = knowledge.append(id, input.version, input.requestId, fingerprint, 'document', {
        title, content, sha256, bytes: Buffer.byteLength(content), path: `项目知识 / ${title}`,
        available: true, origin: 'project', createdAt: timestamp(),
      });
      return { observation: result.record, reused: result.reused };
    },
    removeDocument(sourceId, payload) {
      request(payload, ['reason']);
      const reason = text(payload, 'reason');
      const { fingerprint, existing } = prior(sourceId, 'removed', payload, { version: payload.version, reason });
      if (existing) return { removed: existing.record, reused: true };
      if (!knowledge.documents([sourceId]).length) throw badRequest('只能删除未使用的自建文档，固定来源请撤回评审。');
      const result = knowledge.append(sourceId, payload.version, payload.requestId, fingerprint, 'removed', { reason, createdAt: timestamp() });
      return { removed: result.record, reused: result.reused };
    },
    async capture(sourceId, payload) {
      request(payload, []);
      const source = await metadata(sourceId);
      const { fingerprint, existing } = prior(sourceId, 'capture', payload, {});
      if (existing) return { source: present(source), observation: existing.record, reused: true };
      const result = knowledge.append(sourceId, payload.version, payload.requestId, fingerprint, 'observation', {
        path: source.path, origin: source.origin, available: source.available, sha256: source.sha256,
        bytes: source.bytes, error: source.error, createdAt: timestamp(),
      });
      return { source: present(source), observation: result.record, reused: result.reused };
    },
    async propose(sourceId, payload) {
      request(payload, ['observationId', 'kind', 'summary', 'evidence']);
      const normalized = {
        observationId: text(payload, 'observationId', 200), proposalKind: text(payload, 'kind', 32),
        summary: text(payload, 'summary'), evidence: text(payload, 'evidence', 4000, true),
      };
      if (!proposalKinds.has(normalized.proposalKind)) throw badRequest('维护建议类型无效。');
      const source = await metadata(sourceId);
      const { fingerprint, existing } = prior(sourceId, 'propose', payload, normalized);
      if (existing) return { source: present(source), proposal: existing.record, reused: true };
      const observation = currentObservation(source, normalized.observationId);
      const result = knowledge.append(sourceId, payload.version, payload.requestId, fingerprint, 'proposal', {
        ...normalized, path: observation.path, sha256: observation.sha256, status: 'open',
        evidenceKind: 'local-declaration', createdAt: timestamp(),
      });
      return { source: present(source), proposal: result.record, reused: result.reused };
    },
    async report(sourceId, payload) {
      request(payload, ['summary', 'confirmed']);
      const summary = text(payload, 'summary', 1000);
      if (payload.confirmed !== true) throw badRequest('请确认说明可向当前项目成员公开。');
      const source = await metadata(sourceId);
      if (source.origin !== 'project') throw badRequest('仅能报告当前项目资料的缺口。');
      const { fingerprint, existing } = prior(sourceId, 'report', payload, { summary, version: payload.version });
      if (existing) return { source: present(source), proposal: existing.record, reused: true };
      const result = knowledge.append(sourceId, payload.version, payload.requestId, fingerprint, 'proposal', {
        proposalKind: 'missing', summary, path: source.path, sha256: source.sha256, status: 'open',
        evidenceKind: 'project-member', createdAt: timestamp(),
      });
      return { source: present(source), proposal: result.record, reused: result.reused };
    },
    async review(sourceId, payload) {
      request(payload, ['observationId', 'decision', 'reason', 'maintainer', 'reviewer', 'expiresAt']);
      const normalized = {
        observationId: text(payload, 'observationId', 200), decision: text(payload, 'decision', 32),
        reason: text(payload, 'reason'), maintainer: text(payload, 'maintainer', 200, true) || null,
        reviewer: text(payload, 'reviewer', 200), expiresAt: text(payload, 'expiresAt', 64, true) || null,
      };
      if (!decisions.has(normalized.decision)) throw badRequest('评审决定无效。');
      if (normalized.expiresAt && (!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(normalized.expiresAt)
        || !Number.isFinite(Date.parse(normalized.expiresAt)))) throw badRequest('expiresAt 必须是带时区的有效时间。');
      if (normalized.expiresAt) normalized.expiresAt = new Date(normalized.expiresAt).toISOString();
      if (normalized.decision === 'approved' && (!normalized.maintainer || !normalized.expiresAt))
        throw badRequest('评审通过必须声明维护者和复核时间。');
      const source = await metadata(sourceId);
      const { fingerprint, existing } = prior(sourceId, 'review', payload, normalized);
      if (existing) return { source: present(source), review: existing.record, reused: true };
      if (normalized.expiresAt && Date.parse(normalized.expiresAt) <= now().getTime()) throw badRequest('复核时间必须晚于当前时间。');
      const observation = currentObservation(source, normalized.observationId);
      if (!source.available) throw conflict('knowledge_source_unavailable', '来源不可读取，不能形成内容评审。');
      const result = knowledge.append(sourceId, payload.version, payload.requestId, fingerprint, 'review', {
        ...normalized, path: observation.path, sha256: observation.sha256, actorKind: 'local-declaration', createdAt: timestamp(),
      });
      return { source: present(source), review: result.record, reused: result.reused };
    },
    async impact(sourceId) {
      const source = present(await metadata(sourceId));
      const refs = store.listBundleSourceReferences ? store.listBundleSourceReferences(sourceId)
        : store.listProjectBundles().flatMap(bundle => bundle.sources.filter(item => item.id === sourceId)
          .map(item => ({ taskId: bundle.taskId, bundleId: bundle.id, bundleCreatedAt: bundle.createdAt,
            sourceId, path: item.path, savedSha256: item.sha256, scopeStale: bundle.stale })));
      const reviewGap = ['withdrawn', 'needs-update', 'expired', 'conflict', 'changed'].includes(source.status) ? source.status : null;
      return { sourceId, ...(store.mono ? knowledgeReferences(store, sourceId) : {}), ...store.reuse?.impactKnowledge?.(sourceId), references: refs.map(ref => ({
        taskId: ref.taskId, bundleId: ref.bundleId, bundleCreatedAt: ref.bundleCreatedAt,
        sourceId, savedSha256: ref.savedSha256, currentSha256: source.sha256,
        scopeStale: Boolean(ref.scopeStale),
        sourceStale: Boolean(reviewGap) || !source.available || ref.savedSha256 !== source.sha256 || ref.path !== source.path,
        sourceStatus: !source.available ? 'unavailable' : reviewGap ?? (ref.savedSha256 !== source.sha256 || ref.path !== source.path ? 'changed' : 'current'),
      })) };
    },
    async assertReusable(sourceIds) {
      assertIds(sourceIds);
      const { sources } = await this.list();
      return [...sourceIds].sort().map(id => {
        const source = sources.find(item => item.id === id);
        if (!source) throw badRequest('知识来源未登记。');
        return binding(source);
      });
    },
    assertPinnedState(bindings) {
      validateBindingInput(bindings);
      for (const saved of bindings) {
        const { reviews, proposals } = knowledge.getSource(saved.sourceId);
        const review = reviews[0];
        const document = knowledge.documents?.([saved.sourceId])[0];
        if (!review || review.id !== saved.reviewId || review.decision !== 'approved'
          || knowledgeReviewStatus(document ?? { ...saved, available: true }, review, now(), proposals) !== 'current'
          || review.path !== saved.path || review.sha256 !== saved.sha256 || review.maintainer !== saved.maintainer
          || review.expiresAt !== saved.expiresAt || Date.parse(review.expiresAt) <= now().getTime())
          throw conflict('knowledge_binding_changed', '知识评审已撤回、到期或变化，未采用旧的评审绑定。');
      }
      return bindings;
    },
    async assertPinned(bindings) {
      validateBindingInput(bindings);
      const current = await this.assertReusable(bindings.map(entry => entry.sourceId));
      for (const saved of bindings) {
        const source = current.find(entry => entry.sourceId === saved.sourceId);
        if (bindingKeys.some(key => saved[key] !== source[key]))
          throw conflict('knowledge_binding_changed', '模板绑定的知识来源或评审已变化，请核实后修订模板。');
      }
      this.assertPinnedState(bindings);
      return current;
    },
    async snapshotPinned(bindings) {
      await this.assertPinned(bindings);
      const sources = await contextSources.snapshot(bindings.map(entry => entry.sourceId));
      if (sources.some(source => !bindings.some(entry => entry.sourceId === source.id && entry.path === source.path && entry.sha256 === source.sha256)))
        throw conflict('knowledge_binding_changed', '知识在打包期间发生变化，未创建实例。');
      await this.assertPinned(bindings);
      this.assertPinnedState(bindings);
      return sources;
    },
  };
  return manager;
}
