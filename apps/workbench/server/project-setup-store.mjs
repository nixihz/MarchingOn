import { randomUUID, createHash } from 'node:crypto';
import { AppError } from './errors.mjs';
import { assertProjectSetupCommit } from './project-setup-commit.mjs';

export const setupDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const setupState = setup => ({ activeRevisionId: setup?.activeRevisionId ?? null,
  status: setup?.status ?? 'unconfigured', stateVersion: setup?.stateVersion ?? 0 });

export function createProjectSetupStore(db, { projectChecks, getTask, adoptBinding, activity = () => [] } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_setups (
      id VARCHAR(191) PRIMARY KEY, status VARCHAR(64) NOT NULL, active_revision_id VARCHAR(191), data LONGTEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_setup_revisions (
      id VARCHAR(191) PRIMARY KEY, setup_id VARCHAR(191) NOT NULL,
      number INT NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      UNIQUE KEY uk_setup_rev_number (setup_id, number),
      FOREIGN KEY (setup_id) REFERENCES project_setups(id)
    );
    CREATE TABLE IF NOT EXISTS project_setup_requests (
      request_id VARCHAR(191) PRIMARY KEY, fingerprint VARCHAR(191) NOT NULL, data LONGTEXT NOT NULL
    );
  `);
  function atomic(change) {
    const owned = !db.isTransaction;
    if (owned) db.exec('BEGIN IMMEDIATE');
    try {
      const result = change();
      if (result && typeof result.then === 'function') throw new Error('接入事务不能包含异步操作。');
      if (owned) db.exec('COMMIT');
      return result;
    } catch (error) {
      if (owned) db.exec('ROLLBACK');
      throw error;
    }
  }
  function get(id) {
    const row = db.prepare('SELECT data FROM project_setups WHERE id=?').get(id);
    if (!row) return null;
    const setup = JSON.parse(row.data);
    return { ...setup, stateVersion: setup.stateVersion ?? 0 };
  }
  function remember(requestId, fingerprint, value) {
    db.prepare('INSERT INTO project_setup_requests(request_id,fingerprint,data) VALUES(?,?,?)')
      .run(requestId, fingerprint, JSON.stringify(value));
  }
  function assertState(id, expected) {
    if (!expected || setupDigest(setupState(get(id))) !== setupDigest(setupState(expected)))
      throw new AppError(409, 'setup_version_conflict', '项目接入状态已变化，请重新核对后再提交。');
  }
  function assertChecks(id, oldRevision, values, review) {
    const inherited = oldRevision?.config.engineering.projectChecks ?? [];
    const refs = values.config.engineering.projectChecks ?? [];
    if (review) {
      if (review.setupId !== id || review.baseRevisionId !== (oldRevision?.id ?? null))
        throw new AppError(409, 'check_review_changed', '证明或生效配置已变化，请重新审阅。');
      if (review.missingReplacements?.length)
        throw new AppError(409, 'check_replacement_required', '部分已启用检查缺少新实现的双向证明，请先补齐整组续证。');
      projectChecks.assertAdoption(review);
      if (setupDigest(refs) !== setupDigest(review.checkRefs))
        throw new AppError(409, 'check_review_changed', '提交的检查与审阅清单不一致。');
      const reviewed = review.reviews ?? [review];
      for (const ref of refs) if (!inherited.some(old => setupDigest(old) === setupDigest(ref))
        && !reviewed.some(item => setupDigest(item.checkRef) === setupDigest(ref)))
        throw new AppError(409, 'check_review_changed', '提交的检查缺少审阅依据。');
      for (const old of inherited) if (!refs.some(ref => ref.checkVersionId === old.checkVersionId)) {
        const origin = projectChecks.get(old.candidateId);
        const replacement = refs.some(ref => {
          const next = projectChecks.get(ref.candidateId);
          return next.source.repairId === origin.source.repairId && next.definition.scenarioId === origin.definition.scenarioId
            && next.definition.fixtureId === origin.definition.fixtureId;
        });
        if (!replacement) throw new AppError(409, 'check_replacement_required', '已启用检查缺少同一来源的新实现证明。');
      }
    } else if (setupDigest(refs) !== setupDigest(inherited)) {
      throw new AppError(409, 'check_review_changed', '项目检查变化需要完整审阅依据。');
    }
    if (refs.length) projectChecks.assertRefs(id, refs);
  }
  const records = {
    atomic,
    get,
    state(id) { return setupState(get(id)); },
    assertState,
    list() { return db.prepare('SELECT id FROM project_setups ORDER BY id').all().map(row => get(row.id)); },
    revision(id) {
      const row = db.prepare('SELECT data FROM project_setup_revisions WHERE id=?').get(id);
      if (!row) throw new AppError(404, 'setup_revision_not_found', '找不到这个项目接入版本。');
      return JSON.parse(row.data);
    },
    revisions(setupId) {
      return db.prepare('SELECT data FROM project_setup_revisions WHERE setup_id=? ORDER BY number DESC')
        .all(setupId).map(row => JSON.parse(row.data));
    },
    findRequest(requestId, fingerprint) {
      const row = db.prepare('SELECT fingerprint,data FROM project_setup_requests WHERE request_id=?').get(requestId);
      if (!row) return null;
      if (row.fingerprint !== fingerprint) throw new AppError(409, 'request_id_conflict', '此请求标识已用于其他项目接入输入。');
      return JSON.parse(row.data);
    },
    recordAdoption({ taskId, input, previousBinding, expectedState, current, blockedReasons = [], commit = null }, fingerprint) {
      return atomic(() => {
        const prior = records.findRequest(input.requestId, fingerprint);
        if (prior) return { ...prior, reused: true };
        assertProjectSetupCommit(commit, { action: 'adopt-task-config', taskId, input, previousBinding,
          expectedState, current, blockedReasons, fingerprint });
        const task = getTask(taskId);
        if (task.version !== input.version)
          throw new AppError(409, 'version_conflict', '核对期间任务已变化，请刷新后再更新配置。');
        if (!task.projectBinding || setupDigest(task.projectBinding) !== setupDigest(previousBinding))
          throw new AppError(409, 'setup_binding_changed', '任务继承配置已变化，请刷新后再更新。');
        assertState(previousBinding.setupId, expectedState);
        const setup = get(previousBinding.setupId);
        const revision = records.revision(input.revisionId);
        if (revision.setupId !== previousBinding.setupId || setup?.activeRevisionId !== revision.id
          || revision.number <= previousBinding.revision)
          throw new AppError(409, 'setup_version_conflict', '只能更新为同一项目当前已启用的新版本。');
        const reasons = [...blockedReasons, ...activity(taskId)];
        if (setup.status !== 'active') reasons.push('项目接入已停用。');
        if (task.status === 'archived') reasons.push('归档任务不能更新项目配置。');
        if (!current?.ready || current.configDigest !== revision.configDigest) reasons.push('项目当前检查与已启用版本不一致。');
        if (reasons.length) throw new AppError(409, 'setup_adoption_blocked', reasons.join(' '));
        const refs = revision.config.engineering.projectChecks ?? [];
        if (refs.length) projectChecks.assertRefs(revision.setupId, refs);
        const adopted = adoptBinding(taskId, input);
        const result = { taskId, previousBinding, nextBinding: adopted.projectBinding,
          reason: input.reason, adoptedTaskVersion: adopted.version };
        remember(input.requestId, fingerprint, result);
        return { ...result, reused: false };
      });
    },
    activate(id, values, requestId, fingerprint, { expectedState = setupState(null), expectedActiveRevisionId = expectedState.activeRevisionId, review = null, commit = null } = {}) {
      return atomic(() => {
        const previous = records.findRequest(requestId, fingerprint);
        if (previous) return { ...previous, reused: true };
        assertProjectSetupCommit(commit, { id, values, requestId, fingerprint, expectedState, expectedActiveRevisionId, review });
        assertState(id, expectedState);
        const current = get(id);
        if ((current?.activeRevisionId ?? null) !== expectedActiveRevisionId)
          throw new AppError(409, 'setup_version_conflict', '生效配置已变化，请重新审阅，避免覆盖其他检查。');
        const oldRevision = current?.activeRevisionId ? records.revision(current.activeRevisionId) : null;
        assertChecks(id, oldRevision, values, review);
        if (current?.status === 'active' && oldRevision.configDigest === values.configDigest
          && setupDigest(oldRevision.maintainer ?? null) === setupDigest(values.maintainer ?? null)) {
          const result = { setupId: id, revisionId: oldRevision.id };
          remember(requestId, fingerprint, result);
          return { ...result, reused: true };
        }
        const createdAt = new Date().toISOString();
        const revision = { ...values, id: randomUUID(), setupId: id, number: (records.revisions(id)[0]?.number ?? 0) + 1, createdAt };
        const setup = { id, stateVersion: (current?.stateVersion ?? 0) + 1, status: 'active', activeRevisionId: revision.id, updatedAt: createdAt, disabledReason: null };
        db.prepare(`INSERT INTO project_setups(id,status,active_revision_id,data) VALUES(?,?,?,?)
          ON DUPLICATE KEY UPDATE status=VALUES(status),active_revision_id=VALUES(active_revision_id),data=VALUES(data)`)
          .run(id, setup.status, revision.id, JSON.stringify(setup));
        db.prepare('INSERT INTO project_setup_revisions(id,setup_id,number,created_at,data) VALUES(?,?,?,?,?)')
          .run(revision.id, id, revision.number, createdAt, JSON.stringify(revision));
        const result = { setupId: id, revisionId: revision.id };
        remember(requestId, fingerprint, result);
        return { ...result, reused: false };
      });
    },
    disable(id, { expectedRevisionId, reason }, requestId, fingerprint, expectedState = records.state(id)) {
      return atomic(() => {
        const previous = records.findRequest(requestId, fingerprint);
        if (previous) return { ...previous, reused: true };
        assertState(id, expectedState);
        const current = get(id);
        if (!current || current.activeRevisionId !== expectedRevisionId)
          throw new AppError(409, 'setup_version_conflict', '项目接入版本已变化，请刷新后再停用。');
        const updated = { ...current, stateVersion: current.stateVersion + 1, status: 'disabled', disabledReason: reason, updatedAt: new Date().toISOString() };
        db.prepare('UPDATE project_setups SET status=?,data=? WHERE id=?').run(updated.status, JSON.stringify(updated), id);
        const result = { setupId: id, revisionId: current.activeRevisionId };
        remember(requestId, fingerprint, result);
        return { ...result, reused: false };
      });
    },
    exportData() {
      return { setups: records.list(), revisions: db.prepare('SELECT data FROM project_setup_revisions ORDER BY setup_id,number')
        .all().map(row => JSON.parse(row.data)) };
    },
  };
  return records;
}
