import { randomUUID, createHash } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';

const stamp = () => new Date().toISOString();
export const releaseDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function releaseObject(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key)))
    throw badRequest('发布请求包含不支持的字段。');
}
export function releaseText(value, field, max = 2000) {
  if (typeof value[field] !== 'string' || !value[field].trim() || value[field].length > max || value[field].includes('\0'))
    throw badRequest(`${field} 无效。`);
  return value[field].trim();
}

export function createReleaseStore({ db, rawTask }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS release_manifests (
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
    CREATE TABLE IF NOT EXISTS release_links (
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, request_id VARCHAR(191) NOT NULL UNIQUE,
      created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
    CREATE TABLE IF NOT EXISTS release_preflights (
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
    CREATE TABLE IF NOT EXISTS release_observations (
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
  `);
  const presentTask = task => ({
    ...task,
    evidence: task.evidence.map(item => ({ ...item, stale: item.scopeVersion !== task.scopeVersion })),
    decisions: task.decisions.map(item => ({ ...item, stale: item.scopeVersion !== task.scopeVersion })),
  });
  function get(table, id, code, message) {
    const row = db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id);
    if (!row) throw new AppError(404, code, message);
    return JSON.parse(row.data);
  }
  function insert(table, item, createdAt = item.createdAt ?? item.observedAt) {
    db.prepare(`INSERT INTO ${table}(id,task_id,created_at,data) VALUES (?,?,?,?)`)
      .run(item.id, item.taskId, createdAt, JSON.stringify(item));
    return item;
  }
  function assertVersion(taskId, expected) {
    if (!Number.isSafeInteger(expected) || expected < 1) throw badRequest('version 必须是有效的任务修订号。');
    const task = rawTask(taskId);
    if (task.version !== expected) throw new AppError(409, 'version_conflict', '任务已经更新，请刷新后再操作发布。');
    if (task.status === 'archived') throw new AppError(409, 'task_archived', '归档任务不能新增发布操作。');
    return presentTask(task);
  }
  function mutateTask(taskId, expected, type, message, change) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const task = assertVersion(taskId, expected);
      change?.(task);
      task.version += 1;
      task.updatedAt = stamp();
      task.events.push({ id: randomUUID(), type, message, createdAt: task.updatedAt });
      // 只保存领域字段，stale 是读取时的投影。
      task.evidence = task.evidence.map(({ stale, ...item }) => item);
      task.decisions = task.decisions.map(({ stale, ...item }) => item);
      const changed = db.prepare('UPDATE tasks SET version=?,updated_at=?,data=? WHERE id=? AND version=?')
        .run(task.version, task.updatedAt, JSON.stringify(task), taskId, expected);
      if (changed.changes !== 1) throw new AppError(409, 'version_conflict', '任务已经更新，请刷新后再操作发布。');
      db.exec('COMMIT');
      return presentTask(task);
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  const presentManifest = manifest => ({ ...manifest, stale: manifest.scopeVersion !== rawTask(manifest.taskId).scopeVersion });
  return {
    assertVersion,
    list(taskId) {
      rawTask(taskId);
      const rows = table => db.prepare(`SELECT data FROM ${table} WHERE task_id=? ORDER BY created_at DESC,id DESC`)
        .all(taskId).map(row => JSON.parse(row.data));
      return {
        manifests: rows('release_manifests').map(presentManifest),
        links: rows('release_links').map(({ requestFingerprint, bindingFingerprints, ...link }) => link),
        preflights: rows('release_preflights'),
        observations: rows('release_observations'),
      };
    },
    getManifest(taskId, id) {
      const manifest = this.getManifestById(id);
      if (manifest.taskId !== taskId) throw new AppError(404, 'manifest_not_found', '找不到这份发布清单。');
      return manifest;
    },
    getManifestById(id) { return presentManifest(get('release_manifests', id, 'manifest_not_found', '找不到这份发布清单。')); },
    createManifest(taskId, payload, values) {
      releaseObject(payload, ['version', 'revisionId', 'buildOperationId', 'title', 'changeSummary', 'rollbackPlan']);
      const manifest = {
        id: randomUUID(), taskId, scopeVersion: values.scopeVersion,
        revisionId: payload.revisionId, buildOperationId: payload.buildOperationId, targetId: 'local-demo',
        title: releaseText(payload, 'title', 200), changeSummary: releaseText(payload, 'changeSummary', 10000),
        rollbackPlan: releaseText(payload, 'rollbackPlan', 10000),
        checklist: values.checklist, sourceDigest: values.sourceDigest, artifactDigest: values.artifactDigest,
        createdAt: stamp(),
      };
      manifest.digest = releaseDigest(manifest);
      const task = mutateTask(taskId, payload.version, 'release.manifest.created', '保存不可覆写的本地演练发布清单。', () => {
        if (rawTask(taskId).scopeVersion !== manifest.scopeVersion) throw new AppError(409, 'manifest_stale', '任务范围已经变化，请重新核实清单。');
        insert('release_manifests', manifest);
      });
      return { task, manifest: presentManifest(manifest) };
    },
    createPreflight(taskId, version, values) {
      const preflight = { id: randomUUID(), taskId, ...values, observedAt: stamp() };
      const task = mutateTask(taskId, version, 'release.preflight.observed', '保存本地演练预检观测；业务发布资格另行核实。',
        () => insert('release_preflights', preflight));
      return { task, preflight };
    },
    reserveLink(taskId, payload, workspaceId) {
      releaseObject(payload, ['version', 'manifestId', 'requestId']);
      const requestId = releaseText(payload, 'requestId', 128);
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestId)) throw badRequest('requestId 必须是 8–128 位标识。');
      this.getManifest(taskId, payload.manifestId);
      const requestFingerprint = releaseDigest({ taskId, manifestId: payload.manifestId });
      const row = db.prepare('SELECT data FROM release_links WHERE request_id=?').get(requestId);
      if (row) {
        const existing = JSON.parse(row.data);
        if (existing.requestFingerprint !== requestFingerprint) throw new AppError(409, 'request_id_conflict', '请求标识已经用于另一份发布清单。');
        return { task: presentTask(rawTask(taskId)), link: existing, reused: true };
      }
      const link = {
        id: randomUUID(), taskId, manifestId: payload.manifestId, requestId, requestFingerprint,
        mode: 'local-rehearsal', deliveryId: null, workspaceId, revisionNo: null, flowSha: null,
        bindingFingerprints: [], createdAt: stamp(), status: 'creating', error: null,
      };
      const task = mutateTask(taskId, payload.version, 'release.link.requested', '登记 Conduit 交付关联请求；回执不明时沿用原请求标识。', () => {
        db.prepare('INSERT INTO release_links(id,task_id,request_id,created_at,data) VALUES (?,?,?,?,?)')
          .run(link.id, taskId, requestId, link.createdAt, JSON.stringify(link));
      });
      return { task, link, reused: false };
    },
    getLink(taskId, id) {
      const link = get('release_links', id, 'release_link_not_found', '找不到这次 Conduit 关联。');
      if (link.taskId !== taskId) throw new AppError(404, 'release_link_not_found', '找不到这次 Conduit 关联。');
      return link;
    },
    updateLink(taskId, id, patch) {
      releaseObject(patch, ['deliveryId', 'revisionNo', 'flowSha', 'bindingFingerprints', 'status', 'error']);
      const link = this.getLink(taskId, id);
      if (patch.deliveryId && link.deliveryId && link.deliveryId !== patch.deliveryId) throw new AppError(409, 'release_link_conflict', '交付关联不能改指向另一份交付。');
      Object.assign(link, patch);
      db.prepare('UPDATE release_links SET data=? WHERE id=?').run(JSON.stringify(link), id);
      return link;
    },
    addObservation(taskId, linkId, values) {
      this.getLink(taskId, linkId);
      const observation = { id: randomUUID(), taskId, linkId, observedAt: stamp(), ...values };
      insert('release_observations', observation);
      return observation;
    },
    hasConfirmationRequest(taskId, linkId) {
      this.getLink(taskId, linkId);
      return Boolean(db.prepare("SELECT id FROM release_observations WHERE task_id=? AND JSON_UNQUOTE(JSON_EXTRACT(data,'$.linkId'))=? AND JSON_EXTRACT(data,'$.confirmationRequested')=true LIMIT 1").get(taskId, linkId));
    },
    recordConfirmationRequest(taskId, version, linkId) {
      this.getLink(taskId, linkId);
      return mutateTask(taskId, version, 'release.confirmation.requested',
        '请求本地演练身份确认固定版本激活；结果以 Conduit 回读为准。', () => {
          if (this.hasConfirmationRequest(taskId, linkId))
            throw new AppError(409, 'release_confirmation_already_requested', '原交付已经登记确认请求，请只回读原结果。');
          insert('release_observations', { id: randomUUID(), taskId, linkId, observedAt: stamp(),
            detail: null, documents: [], report: null, error: null, confirmationRequested: true });
        });
    },
  };
}
