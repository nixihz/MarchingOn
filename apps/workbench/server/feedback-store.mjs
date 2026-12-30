import { randomUUID, createHash } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';

export const feedbackDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stamp = () => new Date().toISOString();
export function feedbackObject(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key)))
    throw badRequest('反馈请求包含不支持的字段。');
}
export function feedbackText(value, field, max = 5000, optional = false) {
  const text = value[field];
  if (optional && text === undefined) return '';
  if (typeof text !== 'string' || (!optional && !text.trim()) || text.length > max || text.includes('\0'))
    throw badRequest(`${field} 无效。`);
  return text.trim();
}
export function feedbackRequest(value) {
  const id = feedbackText(value, 'requestId', 128);
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) throw badRequest('requestId 必须是 8–128 位标识。');
  return id;
}

export function createFeedbackStore({ db, createTask, getTask, rawTask, canReadTask }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS feedback_signals (
      id VARCHAR(191) PRIMARY KEY, source_id VARCHAR(191) NOT NULL, source_event_id VARCHAR(191) NOT NULL,
      request_id VARCHAR(191) NOT NULL UNIQUE, fingerprint VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      UNIQUE KEY uk_feedback_signal_source (source_id, source_event_id)
    );
    CREATE TABLE IF NOT EXISTS feedback_associations (id VARCHAR(191) PRIMARY KEY, signal_id VARCHAR(191) NOT NULL UNIQUE, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS feedback_signal_requests (
      request_id VARCHAR(191) PRIMARY KEY, signal_id VARCHAR(191) NOT NULL, fingerprint VARCHAR(191) NOT NULL
    );
    CREATE TABLE IF NOT EXISTS feedback_incidents (
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, signal_id VARCHAR(191) NOT NULL UNIQUE,
      request_id VARCHAR(191) NOT NULL UNIQUE, fingerprint VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
    CREATE TABLE IF NOT EXISTS feedback_investigations (
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, incident_id VARCHAR(191) NOT NULL,
      request_id VARCHAR(191) NOT NULL UNIQUE, fingerprint VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
    CREATE TABLE IF NOT EXISTS feedback_reverifications (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, incident_id VARCHAR(191) NOT NULL,
      request_id VARCHAR(191) NOT NULL UNIQUE, fingerprint VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      UNIQUE KEY uk_feedback_reverifications_seq (seq_id),
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
  `);
  db.exec(`INSERT IGNORE INTO feedback_signal_requests(request_id,signal_id,fingerprint)
    SELECT request_id,id,fingerprint FROM feedback_signals;`);
  function raw(table, id, code, message) {
    const row = db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id);
    if (!row) throw new AppError(404, code, message);
    return JSON.parse(row.data);
  }
  const rows = table => db.prepare(`SELECT data FROM ${table} ORDER BY created_at DESC,id DESC`).all().map(row => JSON.parse(row.data));
  const reverificationRows = () => db.prepare('SELECT data FROM feedback_reverifications ORDER BY seq_id DESC').all()
    .map(row => JSON.parse(row.data));
  // 外部报告可能仅提供尚未登记的任务线索，仍需保留供后续核对。
  function visibleHint(signal) {
    return !signal.versionHint?.taskId || canReadTask(signal.versionHint.taskId, { allowUnknown: true });
  }
  function presentIncident(incident) {
    const latest = db.prepare(`SELECT data FROM feedback_reverifications
      WHERE incident_id=? ORDER BY seq_id DESC LIMIT 1`).get(incident.id);
    const currentScopeVersion = latest ? JSON.parse(latest.data).scopeVersion : incident.scopeVersion;
    return { ...incident, originScopeVersion: incident.originScopeVersion ?? incident.scopeVersion,
      scopeVersion: currentScopeVersion, stale: currentScopeVersion !== getTask(incident.taskId).scopeVersion };
  }
  function assertVersion(taskId, expected) {
    if (!Number.isSafeInteger(expected) || expected < 1) throw badRequest('version 必须是有效的任务修订号。');
    // 反馈写回项目库，不能把工作区展示编号覆盖到本地唯一索引。
    const task = rawTask(taskId);
    if (task.version !== expected) throw new AppError(409, 'version_conflict', '任务已更新，请刷新后处理反馈。');
    if (task.status === 'archived') throw new AppError(409, 'task_archived', '归档任务不能处理新的反馈。');
    return task;
  }
  function mutate(taskId, expected, type, message, change) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const task = assertVersion(taskId, expected);
      change(task);
      task.version += 1; task.updatedAt = stamp();
      task.events.push({ id: randomUUID(), type, message, createdAt: task.updatedAt });
      task.evidence = task.evidence.map(({ stale, ...entry }) => entry);
      task.decisions = task.decisions.map(({ stale, ...entry }) => entry);
      const result = db.prepare('UPDATE tasks SET version=?,updated_at=?,data=? WHERE id=? AND version=?')
        .run(task.version, task.updatedAt, JSON.stringify(task), taskId, expected);
      if (result.changes !== 1) throw new AppError(409, 'version_conflict', '任务已更新，请刷新后处理反馈。');
      db.exec('COMMIT'); return getTask(taskId);
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function requestRecord(table, requestId, fingerprint) {
    const row = db.prepare(`SELECT data,fingerprint FROM ${table} WHERE request_id=?`).get(requestId);
    if (!row) return null;
    if (row.fingerprint !== fingerprint) throw new AppError(409, 'request_id_conflict', '此请求标识已经用于不同的反馈内容。');
    return JSON.parse(row.data);
  }
  return {
    assertVersion,
    getSignal(id) {
      const signal = raw('feedback_signals', id, 'signal_not_found', '找不到这条观测。');
      if (!visibleHint(signal)) throw new AppError(404, 'signal_not_found', '找不到这条观测。');
      return signal;
    },
    getAssociation(signalId) {
      const row = db.prepare('SELECT data FROM feedback_associations WHERE signal_id=?').get(signalId);
      if (!row) throw new AppError(404, 'association_not_found', '观测尚未形成版本关联。');
      this.getSignal(signalId);
      const association = JSON.parse(row.data);
      if (association.taskId) getTask(association.taskId);
      return association;
    },
    listSignals() {
      const signals = rows('feedback_signals').filter(visibleHint);
      const visibleIds = new Set(signals.map(item => item.id));
      const associations = rows('feedback_associations').filter(item => visibleIds.has(item.signalId)
        && (!item.taskId || canReadTask(item.taskId)));
      const ids = new Set(associations.map(item => item.signalId));
      return { signals: signals.filter(item => ids.has(item.id)), associations };
    },
    findSignalRequest(requestId, fingerprint) {
      const row = db.prepare('SELECT signal_id,fingerprint FROM feedback_signal_requests WHERE request_id=?').get(requestId);
      if (row && row.fingerprint !== fingerprint) throw new AppError(409, 'request_id_conflict', '此请求标识已经用于不同的反馈内容。');
      const signal = row ? this.getSignal(row.signal_id) : null;
      return signal ? { signal, association: this.getAssociation(signal.id), reused: true } : null;
    },
    addSignal(values, associationValues, fingerprint) {
      if (!visibleHint(values)) throw new AppError(404, 'task_not_found', '找不到这个任务。');
      const prior = this.findSignalRequest(values.requestId, fingerprint);
      if (prior) return prior;
      const event = db.prepare('SELECT data,fingerprint FROM feedback_signals WHERE source_id=? AND source_event_id=?')
        .get(values.sourceId, values.sourceEventId);
      if (event) {
        if (event.fingerprint !== fingerprint) throw new AppError(409, 'source_event_conflict', '同一来源事件已保存不同内容，不能覆盖原观测。');
        const signal = JSON.parse(event.data);
        db.prepare('INSERT INTO feedback_signal_requests(request_id,signal_id,fingerprint) VALUES(?,?,?)')
          .run(values.requestId, signal.id, fingerprint);
        return { signal, association: this.getAssociation(signal.id), reused: true };
      }
      const signal = { id: randomUUID(), ...values, observedAt: values.observedAt || stamp() };
      signal.digest = feedbackDigest(signal);
      const association = { id: randomUUID(), signalId: signal.id, createdAt: stamp(), ...associationValues };
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT INTO feedback_signals(id,source_id,source_event_id,request_id,fingerprint,created_at,data) VALUES(?,?,?,?,?,?,?)')
          .run(signal.id, signal.sourceId, signal.sourceEventId, signal.requestId, fingerprint, signal.observedAt, JSON.stringify(signal));
        db.prepare('INSERT INTO feedback_associations(id,signal_id,created_at,data) VALUES(?,?,?,?)')
          .run(association.id, signal.id, association.createdAt, JSON.stringify(association));
        db.prepare('INSERT INTO feedback_signal_requests(request_id,signal_id,fingerprint) VALUES(?,?,?)')
          .run(values.requestId, signal.id, fingerprint);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return { signal, association, reused: false };
    },
    getIncident(taskId, id) {
      const incident = raw('feedback_incidents', id, 'incident_not_found', '找不到这项问题。');
      if (incident.taskId !== taskId) throw new AppError(404, 'incident_not_found', '找不到此任务中的问题。');
      return presentIncident(incident);
    },
    list(taskId) {
      getTask(taskId);
      const incidents = rows('feedback_incidents').filter(item => (item.taskId === taskId || item.originTaskId === taskId)
        && canReadTask(item.taskId) && canReadTask(item.originTaskId)).map(presentIncident);
      const signalIds = new Set(incidents.map(item => item.signalId));
      return {
        incidents,
        signals: rows('feedback_signals').filter(item => signalIds.has(item.id)),
        associations: rows('feedback_associations').filter(item => signalIds.has(item.signalId)),
        investigations: rows('feedback_investigations').filter(item => incidents.some(incident => incident.id === item.incidentId)),
        reverifications: reverificationRows().filter(item => incidents.some(incident => incident.id === item.incidentId)),
      };
    },
    findRouteRequest(signalId, payload) {
      const fingerprint = feedbackDigest({ signalId, ...payload, version: undefined, requestId: undefined });
      const prior = requestRecord('feedback_incidents', feedbackRequest(payload), fingerprint);
      return prior ? { task: getTask(prior.taskId), incident: presentIncident(prior), reused: true } : null;
    },
    route(signalId, payload, values) {
      const requestId = feedbackRequest(payload);
      const fingerprint = feedbackDigest({ signalId, ...payload, version: undefined, requestId: undefined });
      const prior = this.findRouteRequest(signalId, payload);
      if (prior) return prior;
      if (db.prepare('SELECT id FROM feedback_incidents WHERE signal_id=?').get(signalId))
        throw new AppError(409, 'signal_already_routed', '此观测已有处理任务，请继续原问题。');
      let incident; let task;
      db.exec('BEGIN IMMEDIATE');
      try {
        const origin = assertVersion(payload.taskId, payload.version);
        if (payload.route === 'new-task') task = rawTask(createTask(payload.newTask, { projectBinding: origin.projectBinding ?? null, inheritActive: true }).id);
        else task = origin;
        incident = { id: randomUUID(), signalId, requestId, createdAt: stamp(), associationId: values.associationId,
          originTaskId: origin.id, originRevisionId: values.originRevisionId, originManifestId: values.originManifestId,
          taskId: task.id, originScopeVersion: task.scopeVersion, scopeVersion: task.scopeVersion, route: payload.route,
          title: values.title, expected: values.expected, actual: values.actual, scenario: values.scenario,
          status: 'open', resolutionRevisionId: null, verificationId: null, repairValidationId: null, resolvedAt: null };
        db.prepare('INSERT INTO feedback_incidents(id,task_id,signal_id,request_id,fingerprint,created_at,data) VALUES(?,?,?,?,?,?,?)')
          .run(incident.id, task.id, signalId, requestId, fingerprint, incident.createdAt, JSON.stringify(incident));
        // 新任务与关联在同一事务创建；原任务仅增加路由事件，不改变目标和历史成果。
        for (const current of task.id === origin.id ? [origin] : [origin, task]) {
          current.version += 1; current.updatedAt = stamp();
          current.events.push({ id: randomUUID(), type: 'feedback.routed', message: `观测 ${signalId.slice(0, 8)} 已关联处理任务 ${task.id.slice(0, 8)}。`, createdAt: current.updatedAt });
          current.evidence = current.evidence.map(({ stale, ...entry }) => entry);
          current.decisions = current.decisions.map(({ stale, ...entry }) => entry);
          db.prepare('UPDATE tasks SET version=?,updated_at=?,data=? WHERE id=?')
            .run(current.version, current.updatedAt, JSON.stringify(current), current.id);
        }
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return { task: getTask(task.id), incident: presentIncident(incident), reused: false };
    },
    findInvestigationRequest(taskId, payload) {
      const fingerprint = feedbackDigest({ taskId, ...payload, version: undefined, requestId: undefined });
      const prior = requestRecord('feedback_investigations', feedbackRequest(payload), fingerprint);
      return prior ? { task: getTask(taskId), investigation: prior, reused: true } : null;
    },
    findReverificationRequest(taskId, incidentId, payload) {
      const fingerprint = feedbackDigest({
        taskId, incidentId, actor: payload.actor, reason: payload.reason,
      });
      const prior = requestRecord('feedback_reverifications', feedbackRequest(payload), fingerprint);
      return prior ? { task: getTask(taskId), incident: this.getIncident(taskId, incidentId), reverification: prior, reused: true } : null;
    },
    addInvestigation(taskId, incidentId, payload, values) {
      const prior = this.findInvestigationRequest(taskId, payload);
      if (prior) {
        if (prior.investigation.incidentId !== incidentId) throw new AppError(409, 'request_id_conflict', '调查请求已用于另一项问题。');
        return prior;
      }
      let investigation;
      const fingerprint = feedbackDigest({ taskId, ...payload, version: undefined, requestId: undefined });
      const task = mutate(taskId, payload.version, 'feedback.investigated', '追加版本绑定的调查依据，保留其真实执行来源。', current => {
        const incident = this.getIncident(taskId, incidentId);
        if (incident.stale || (incident.status !== 'open' && payload.kind !== 'effect-readback'))
          throw new AppError(409, 'incident_not_current', '问题已关闭或任务范围已变化，不能追加处理依据。');
        investigation = { id: randomUUID(), incidentId, taskId, scopeVersion: current.scopeVersion, requestId: payload.requestId, createdAt: stamp(), ...values };
        db.prepare('INSERT INTO feedback_investigations(id,task_id,incident_id,request_id,fingerprint,created_at,data) VALUES(?,?,?,?,?,?,?)')
          .run(investigation.id, taskId, incidentId, investigation.requestId, fingerprint, investigation.createdAt, JSON.stringify(investigation));
      });
      return { task, investigation, reused: false };
    },
    reverify(taskId, incidentId, payload) {
      const fingerprint = feedbackDigest({
        taskId, incidentId, actor: payload.actor, reason: payload.reason,
      });
      const prior = requestRecord('feedback_reverifications', feedbackRequest(payload), fingerprint);
      if (prior) {
        return { task: getTask(taskId), incident: this.getIncident(taskId, incidentId), reverification: prior, reused: true };
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const repeated = requestRecord('feedback_reverifications', feedbackRequest(payload), fingerprint);
        if (repeated) {
          db.exec('COMMIT');
          return { task: getTask(taskId), incident: this.getIncident(taskId, incidentId), reverification: repeated, reused: true };
        }
        const task = assertVersion(taskId, payload.version);
        const incident = raw('feedback_incidents', incidentId, 'incident_not_found', '找不到这项问题。');
        if (incident.taskId !== taskId) throw new AppError(404, 'incident_not_found', '找不到此任务中的问题。');
        const currentIncident = presentIncident(incident);
        if (incident.status !== 'open') throw new AppError(409, 'incident_not_current', '已关闭的问题不能重新核实。');
        if (currentIncident.scopeVersion === task.scopeVersion) {
          throw new AppError(409, 'incident_not_stale', '问题已经属于当前范围，无需重新核实。');
        }
        const reverification = {
          id: randomUUID(), taskId, incidentId, requestId: feedbackRequest(payload),
          createdAt: stamp(), actor: payload.actor, reason: payload.reason,
          previousScopeVersion: currentIncident.scopeVersion, scopeVersion: task.scopeVersion,
        };
        db.prepare('INSERT INTO feedback_reverifications(id,task_id,incident_id,request_id,fingerprint,created_at,data) VALUES(?,?,?,?,?,?,?)')
          .run(reverification.id, taskId, incidentId, reverification.requestId, fingerprint, reverification.createdAt, JSON.stringify(reverification));
        task.version += 1;
        task.updatedAt = stamp();
        task.events.push({ id: randomUUID(), type: 'feedback.reverified',
          message: `问题 ${incidentId.slice(0, 8)} 已按范围 ${task.scopeVersion} 重新核实，旧依据保留。`, createdAt: task.updatedAt });
        task.evidence = task.evidence.map(({ stale, ...entry }) => entry);
        task.decisions = task.decisions.map(({ stale, ...entry }) => entry);
        const result = db.prepare('UPDATE tasks SET version=?,updated_at=?,data=? WHERE id=? AND version=?')
          .run(task.version, task.updatedAt, JSON.stringify(task), taskId, payload.version);
        if (result.changes !== 1) throw new AppError(409, 'version_conflict', '任务已更新，请刷新后重新核实问题。');
        db.exec('COMMIT');
        return { task: getTask(taskId), incident: presentIncident(incident), reverification, reused: false };
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    getInvestigation(taskId, incidentId, id) {
      const value = raw('feedback_investigations', id, 'investigation_not_found', '找不到这份调查依据。');
      if (value.taskId !== taskId || value.incidentId !== incidentId) throw new AppError(404, 'investigation_not_found', '调查依据不属于此任务和问题。');
      return value;
    },
    resolve(taskId, incidentId, payload) {
      let incident;
      const task = mutate(taskId, payload.version, 'feedback.resolved', '问题已关联新成果及同场景复验；业务验收与正式发布另行核实。', () => {
        const current = this.getIncident(taskId, incidentId);
        if (current.stale || current.status !== 'open') throw new AppError(409, 'incident_not_current', '问题已关闭或任务范围已变化。');
        incident = raw('feedback_incidents', incidentId, 'incident_not_found', '找不到这项问题。');
        Object.assign(incident, { status: 'resolved', resolutionRevisionId: payload.resolutionRevisionId,
          verificationId: payload.verificationId, repairValidationId: payload.repairValidationId, resolvedAt: stamp() });
        db.prepare('UPDATE feedback_incidents SET data=? WHERE id=?').run(JSON.stringify(incident), incident.id);
      });
      return { task, incident: presentIncident(incident) };
    },
    exportData() {
      return {
        ...this.listSignals(), incidents: rows('feedback_incidents').filter(item => canReadTask(item.taskId)).map(presentIncident),
        investigations: rows('feedback_investigations').filter(item => canReadTask(item.taskId)),
        reverifications: reverificationRows().filter(item => canReadTask(item.taskId)),
      };
    },
  };
}
