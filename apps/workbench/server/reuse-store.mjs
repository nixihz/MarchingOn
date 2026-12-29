import { createHash, randomUUID } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';

export const reuseDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stamp = () => new Date().toISOString();

export function createReuseStore(db, canReadTask) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reuse_templates (
      id TEXT PRIMARY KEY, template_key TEXT NOT NULL, revision INTEGER NOT NULL,
      created_at TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(template_key,revision)
    );
    CREATE TABLE IF NOT EXISTS reuse_instances (
      id TEXT PRIMARY KEY, template_id TEXT NOT NULL REFERENCES reuse_templates(id),
      task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id), request_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL, data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reuse_requests (
      request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, data TEXT NOT NULL
    );
  `);

  const rows = table => db.prepare(`SELECT data FROM ${table} ORDER BY created_at DESC,id DESC`).all().map(row => JSON.parse(row.data));
  function get(table, id, code, message) {
    const row = db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id);
    if (!row) throw new AppError(404, code, message);
    return JSON.parse(row.data);
  }
  function remember(requestId, fingerprint, result) {
    db.prepare('INSERT INTO reuse_requests(request_id,fingerprint,data) VALUES(?,?,?)').run(requestId, fingerprint, JSON.stringify(result));
  }
  function atomic(change) {
    const owned = !db.isTransaction;
    if (owned) db.exec('BEGIN IMMEDIATE');
    try {
      const result = change();
      if (result && typeof result.then === 'function') throw new Error('复用事务不能包含异步操作。');
      if (owned) db.exec('COMMIT');
      return result;
    } catch (error) {
      if (owned) db.exec('ROLLBACK');
      throw error;
    }
  }
  function assertVersion(template, version) {
    if (!Number.isSafeInteger(version) || version < 1) throw badRequest('version 必须是有效的模板修订号。');
    if (template.version !== version) throw new AppError(409, 'template_version_conflict', '模板状态已变化，请刷新后再操作。');
  }

  return {
    atomic,
    assertVersion,
    getTemplate(id) { return get('reuse_templates', id, 'template_not_found', '找不到这份项目模板。'); },
    listTemplates() { return rows('reuse_templates'); },
    getInstance(id) { return get('reuse_instances', id, 'instance_not_found', '找不到这条上手实例。'); },
    listInstances() { return rows('reuse_instances').filter(item => canReadTask(item.taskId)); },
    instanceForTask(taskId) {
      const row = db.prepare('SELECT data FROM reuse_instances WHERE task_id=?').get(taskId);
      return row ? JSON.parse(row.data) : null;
    },
    findRequest(requestId, fingerprint) {
      const row = db.prepare('SELECT fingerprint,data FROM reuse_requests WHERE request_id=?').get(requestId);
      if (!row) return null;
      if (row.fingerprint !== fingerprint) throw new AppError(409, 'request_id_conflict', '此请求标识已用于不同的模板操作。');
      return JSON.parse(row.data);
    },
    createTemplate(values, requestId, fingerprint) {
      return atomic(() => {
        const prior = this.findRequest(requestId, fingerprint);
        if (prior) return { template: this.getTemplate(prior.templateId), reused: true };
        const revision = db.prepare('SELECT COALESCE(MAX(revision),0)+1 AS next FROM reuse_templates WHERE template_key=?').get(values.key).next;
        const createdAt = stamp();
        const template = {
          id: randomUUID(), ...values, revision, version: 1, state: 'draft',
          knowledgeBindings: [], capabilityBindings: [], digest: null, createdAt, updatedAt: createdAt,
          createdRequestId: requestId,
          events: [{ id: randomUUID(), type: 'template.created', reason: '保存模板草稿；尚未通过知识和能力版本检查。', requestId, createdAt }],
        };
        db.prepare('INSERT INTO reuse_templates(id,template_key,revision,created_at,data) VALUES(?,?,?,?,?)')
          .run(template.id, template.key, revision, createdAt, JSON.stringify(template));
        remember(requestId, fingerprint, { templateId: template.id });
        return { template, reused: false };
      });
    },
    transition(id, payload, values, fingerprint) {
      return atomic(() => {
        const prior = this.findRequest(payload.requestId, fingerprint);
        if (prior) return { template: this.getTemplate(prior.templateId), reused: true };
        const template = this.getTemplate(id);
        assertVersion(template, payload.version);
        if (payload.action === 'ready' && template.state !== 'draft')
          throw new AppError(409, 'template_state_conflict', '只有草稿可以冻结为可用版本。');
        if (payload.action === 'retire' && template.state === 'retired')
          throw new AppError(409, 'template_state_conflict', '此模板版本已经停用。');
        if (payload.action === 'ready') {
          template.knowledgeBindings = values.knowledgeBindings;
          template.capabilityBindings = values.capabilityBindings;
          template.digest = reuseDigest({
            key: template.key, revision: template.revision, name: template.name, description: template.description,
            intendedRole: template.intendedRole, taskDefaults: template.taskDefaults,
            knowledgeBindings: template.knowledgeBindings, capabilityBindings: template.capabilityBindings,
          });
        }
        template.state = payload.action === 'ready' ? 'ready' : 'retired';
        template.version += 1; template.updatedAt = stamp();
        template.events.push({ id: randomUUID(), type: `template.${template.state}`, reason: payload.reason,
          actorMode: 'local-operator', requestId: payload.requestId, createdAt: template.updatedAt });
        db.prepare('UPDATE reuse_templates SET data=? WHERE id=?').run(JSON.stringify(template), id);
        remember(payload.requestId, fingerprint, { templateId: id });
        return { template, reused: false };
      });
    },
    addInstance(template, payload, task, bundle, fingerprint) {
      // 调用者将任务、上下文包和关联放进同一事务，避免留下没有入口的半成品。
      if (!db.isTransaction) throw new Error('实例关联必须在任务创建事务内写入。');
      const instance = {
        id: randomUUID(), templateId: template.id, templateRevision: template.revision, templateDigest: template.digest,
        taskId: task.id, bundleId: bundle.id, scopeVersion: task.scopeVersion,
        builderName: payload.builderName, builderRole: payload.builderRole, identityMode: 'local-declaration',
        knowledgeBindings: template.knowledgeBindings, capabilityBindings: template.capabilityBindings,
        requestId: payload.requestId, createdAt: stamp(),
      };
      db.prepare('INSERT INTO reuse_instances(id,template_id,task_id,request_id,created_at,data) VALUES(?,?,?,?,?,?)')
        .run(instance.id, template.id, task.id, payload.requestId, instance.createdAt, JSON.stringify(instance));
      remember(payload.requestId, fingerprint, { instanceId: instance.id, templateId: template.id });
      return instance;
    },
    impactCapability(versionId) {
      return {
        templates: this.listTemplates().filter(item => item.capabilityVersionIds.includes(versionId))
          .map(({ id, name, state, revision }) => ({ id, name, state, revision })),
        instances: this.listInstances().filter(item => item.capabilityBindings.some(binding => binding.id === versionId))
          .map(({ id, taskId, templateId }) => ({ id, taskId, templateId })),
      };
    },
    impactKnowledge(sourceId) {
      return {
        templates: this.listTemplates().filter(item => item.sourceIds.includes(sourceId))
          .map(({ id, name, state, revision }) => ({ id, name, state, revision })),
        instances: this.listInstances().filter(item => item.knowledgeBindings.some(binding => binding.sourceId === sourceId))
          .map(({ id, taskId, templateId }) => ({ id, taskId, templateId })),
      };
    },
    exportData() { return { templates: this.listTemplates(), instances: this.listInstances() }; },
    taskExport(taskId) {
      const instances = this.listInstances().filter(item => item.taskId === taskId);
      const ids = new Set(instances.map(item => item.templateId));
      return { templates: this.listTemplates().filter(item => ids.has(item.id)), instances };
    },
    exportForTask(taskId) { return this.taskExport(taskId); },
  };
}
