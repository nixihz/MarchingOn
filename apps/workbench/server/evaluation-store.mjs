import { createHash, randomUUID } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';

const active = new Set(['queued', 'running']);
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const stamp = () => new Date().toISOString();
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const event = (type, message, detail = {}) => ({ id: randomUUID(), type, message, createdAt: stamp(), ...detail });
function object(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))) throw badRequest('请求包含不支持的字段。');
}
function text(value, name, max = 2000, required = true) {
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > max || value.includes('\0')) throw badRequest(`${name} 不是有效文字。`);
  return value.trim();
}
function revision(record, expected) {
  if (!Number.isSafeInteger(expected) || expected < 1) throw badRequest('version 必须是有效修订号。');
  if (record.version !== expected) throw new AppError(409, 'version_conflict', '记录已更新，请刷新后再提交。');
}
function visibleRun(run) {
  const { ownerPid, requestFingerprint, ...value } = run;
  return value;
}
function verdict(run) {
  if (run.cases.some(item => item.status === 'failed' || item.automaticChecks.some(check => check.verdict === 'failed')
    || item.grades.some(grade => grade.verdict === 'failed'))) return 'failed';
  if (run.status !== 'succeeded' || run.cases.some(item => item.status !== 'succeeded'
    || !item.automaticChecks.length || item.automaticChecks.some(check => check.verdict !== 'passed')
    || item.criteria.some(criterion => !item.grades.some(grade => grade.criterionId === criterion.id && grade.verdict === 'passed')))) return 'unknown';
  return 'passed';
}
function quotedOutput(result) {
  const strings = [];
  function collect(value) {
    if (typeof value === 'string') strings.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  }
  collect(result);
  return [JSON.stringify(result), ...strings].join('\n');
}

export function createEvaluationStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS capability_versions (
      id VARCHAR(191) PRIMARY KEY, capability_id VARCHAR(191) NOT NULL, digest VARCHAR(191) NOT NULL,
      status VARCHAR(64) NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      enabled_capability_id VARCHAR(191) GENERATED ALWAYS AS (IF(status = 'enabled', capability_id, NULL)) VIRTUAL,
      UNIQUE KEY uk_capability_digest (capability_id, digest),
      UNIQUE KEY one_enabled_capability (enabled_capability_id)
    );
    CREATE TABLE IF NOT EXISTS evaluation_runs (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, capability_version_id VARCHAR(191) NOT NULL,
      request_id VARCHAR(191) NOT NULL UNIQUE, status VARCHAR(64) NOT NULL, owner_pid BIGINT NOT NULL,
      created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      active_lock TINYINT GENERATED ALWAYS AS (IF(status IN ('queued', 'running'), 1, NULL)) VIRTUAL,
      UNIQUE KEY uk_evaluation_runs_seq (seq_id),
      UNIQUE KEY one_active_evaluation (active_lock),
      FOREIGN KEY (capability_version_id) REFERENCES capability_versions(id)
    );
  `);
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try { const value = action(); db.exec('COMMIT'); return value; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function rawVersion(id) {
    const row = db.prepare('SELECT data FROM capability_versions WHERE id = ?').get(id);
    if (!row) throw new AppError(404, 'capability_version_not_found', '找不到这个能力版本。');
    return JSON.parse(row.data);
  }
  function rawRun(id) {
    const row = db.prepare('SELECT data FROM evaluation_runs WHERE id = ?').get(id);
    if (!row) throw new AppError(404, 'evaluation_not_found', '找不到这次评测。');
    return JSON.parse(row.data);
  }
  function saveVersion(value) {
    value.version += 1; value.updatedAt = stamp();
    db.prepare('UPDATE capability_versions SET status = ?, data = ? WHERE id = ?').run(value.status, JSON.stringify(value), value.id);
    return value;
  }
  function saveRun(value) {
    value.verdict = verdict(value); value.version += 1; value.updatedAt = stamp();
    db.prepare('UPDATE evaluation_runs SET status = ?, data = ? WHERE id = ?').run(value.status, JSON.stringify(value), value.id);
    return visibleRun(value);
  }
  const store = {
    listVersions() { return db.prepare('SELECT data FROM capability_versions ORDER BY created_at DESC, id DESC').all().map(row => JSON.parse(row.data)); },
    getVersion: rawVersion,
    listRuns(versionId) {
      if (versionId) rawVersion(versionId);
      return (versionId
        ? db.prepare('SELECT data FROM evaluation_runs WHERE capability_version_id = ? ORDER BY seq_id DESC').all(versionId)
        : db.prepare('SELECT data FROM evaluation_runs ORDER BY seq_id DESC').all()).map(row => visibleRun(JSON.parse(row.data)));
    },
    getRun(id) { return visibleRun(rawRun(id)); },
    ownsRun(id, pid = process.pid) { return rawRun(id).ownerPid === pid; },
    assertNoActive() {
      if (db.prepare("SELECT id FROM evaluation_runs WHERE status IN ('queued', 'running') LIMIT 1").get()) throw new AppError(409, 'evaluation_active', '本机已有能力评测，请等待或停止后再启动。');
    },
    capture(payload, snapshot) {
      object(payload, ['capabilityId', 'maintainer', 'notes']);
      text(payload.capabilityId, '能力', 200);
      const maintainer = text(payload.maintainer, '维护者声明', 200);
      const notes = payload.notes === undefined ? '' : text(payload.notes, '说明', 3000, false);
      return transaction(() => {
        const found = db.prepare('SELECT data FROM capability_versions WHERE capability_id = ? AND digest = ?').get(payload.capabilityId, snapshot.profile.profileDigest);
        if (found) return { capabilityVersion: JSON.parse(found.data), reused: true };
        const createdAt = stamp();
        const value = { id: randomUUID(), version: 1, capabilityId: payload.capabilityId,
          name: snapshot.capability.name, description: snapshot.capability.description, role: snapshot.capability.role,
          kind: snapshot.capability.kind, executionMode: snapshot.capability.executionMode,
          maintainer, maintainerIdentity: 'local-declaration', notes, profile: snapshot.profile,
          skill: snapshot.skill, suite: snapshot.suite, suiteDigest: snapshot.suite?.digest ?? null,
          status: 'candidate', enabledEvalId: null, createdAt, updatedAt: createdAt,
          events: [event('capability.captured', '登记不可变能力方法与评测配置；维护者是本机声明。')] };
        db.prepare('INSERT INTO capability_versions(id,capability_id,digest,status,created_at,data) VALUES (?,?,?,?,?,?)')
          .run(value.id, value.capabilityId, value.profile.profileDigest, value.status, createdAt, JSON.stringify(value));
        return { capabilityVersion: value, reused: false };
      });
    },
    findRequest(versionId, payload) {
      object(payload, ['requestId']);
      if (typeof payload.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(payload.requestId)) throw badRequest('requestId 必须是 8–128 位唯一请求标识。');
      const row = db.prepare('SELECT data FROM evaluation_runs WHERE request_id = ?').get(payload.requestId);
      if (!row) return null;
      const run = JSON.parse(row.data);
      if (run.requestFingerprint !== hash({ versionId })) throw new AppError(409, 'request_id_conflict', '请求标识已经用于其他能力版本。');
      return { evaluation: visibleRun(run), reused: true };
    },
    createRun(versionId, payload, ownerPid = process.pid) {
      const existing = this.findRequest(versionId, payload);
      if (existing) return existing;
      return transaction(() => {
        const again = this.findRequest(versionId, payload);
        if (again) return again;
        const version = rawVersion(versionId);
        if (version.executionMode !== 'analysis-only' || !version.suite) throw new AppError(409, 'capability_manual_only', '这项方法尚无自动执行评测适配，不能运行或启用。');
        this.assertNoActive();
        if (db.prepare("SELECT id FROM runs WHERE status IN ('queued','running') LIMIT 1").get()) throw new AppError(409, 'run_active', '本机已有分析运行，请等待或停止后再启动评测。');
        if (version.status === 'enabled') {
          version.status = 'disabled';
          version.events.push(event('capability.reassessment', '显式复评已开始，暂停新采用，完整通过后需重新启用。'));
          saveVersion(version);
        }
        const createdAt = stamp();
        const value = {
          id: randomUUID(), version: 1, capabilityVersionId: versionId, capabilityId: version.capabilityId,
          profile: version.profile, skill: version.skill, suite: version.suite, suiteDigest: version.suiteDigest,
          requestId: payload.requestId, requestFingerprint: hash({ versionId }), ownerPid,
          status: 'queued', verdict: 'unknown', createdAt, updatedAt: createdAt, startedAt: null, finishedAt: null,
          error: null, usage: null, cases: version.suite.cases.map(item => ({ ...structuredClone(item),
            status: 'pending', startedAt: null, finishedAt: null, result: null, usage: null, hostThreadId: null,
            hostVersion: null, skillVersion: null, automaticChecks: [], grades: [], gradeHistory: [], error: null })),
          events: [event('evaluation.queued', '固定案例已登记，尚未取得实际输出或质量结论。')],
        };
        db.prepare('INSERT INTO evaluation_runs(id,capability_version_id,request_id,status,owner_pid,created_at,data) VALUES (?,?,?,?,?,?,?)')
          .run(value.id, versionId, payload.requestId, value.status, ownerPid, createdAt, JSON.stringify(value));
        return { evaluation: visibleRun(value), reused: false };
      });
    },
    setRunning(id) {
      return transaction(() => {
        const run = rawRun(id);
        if (run.status !== 'queued') throw new AppError(409, 'evaluation_started', '评测已启动或结束。');
        run.status = 'running'; run.startedAt = stamp();
        run.events.push(event('evaluation.started', '开始运行实际分析宿主，质量评分仍需逐项记录。'));
        return saveRun(run);
      });
    },
    updateCase(id, caseId, patch) {
      object(patch, ['status', 'startedAt', 'finishedAt', 'result', 'usage', 'hostThreadId', 'hostVersion', 'skillVersion', 'automaticChecks', 'error']);
      return transaction(() => {
        const run = rawRun(id);
        if (!active.has(run.status)) throw new AppError(409, 'evaluation_finished', '评测已结束，不能覆盖执行结果。');
        const sample = run.cases.find(item => item.id === caseId);
        if (!sample || ['succeeded', 'failed'].includes(sample.status)) throw new AppError(409, 'evaluation_case_finished', '案例不存在或已经结束。');
        Object.assign(sample, patch);
        return saveRun(run);
      });
    },
    appendEvent(id, entry) {
      return transaction(() => {
        const run = rawRun(id);
        if (!active.has(run.status)) return visibleRun(run);
        if (run.events.length < 300) run.events.push(event(String(entry.type).slice(0, 100), String(entry.message ?? '').slice(0, 500)));
        return saveRun(run);
      });
    },
    finish(id, { status, error = null }) {
      if (!terminal.has(status)) throw badRequest('评测终态无效。');
      return transaction(() => {
        const run = rawRun(id);
        if (!active.has(run.status)) return visibleRun(run);
        if (status === 'succeeded' && !run.cases.every(item => item.status === 'succeeded')) throw new AppError(409, 'evaluation_incomplete', '全部案例实际完成后才能结束为成功。');
        run.status = status; run.finishedAt = stamp(); run.error = error;
        run.usage = {};
        for (const sample of run.cases) for (const [key, value] of Object.entries(sample.usage ?? {})) {
          if (Number.isSafeInteger(value) && value >= 0) run.usage[key] = (run.usage[key] ?? 0) + value;
        }
        run.events.push(event(`evaluation.${status}`, error ?? '实际案例已完成；协议成功不等于质量通过。'));
        return saveRun(run);
      });
    },
    grade(id, payload) {
      object(payload, ['version', 'grades']);
      if (!Array.isArray(payload.grades) || !payload.grades.length || payload.grades.length > 30) throw badRequest('请提交有效的逐项评分。');
      return transaction(() => {
        const run = rawRun(id); revision(run, payload.version);
        if (run.status !== 'succeeded') throw new AppError(409, 'evaluation_not_completed', '只有实际完成全部案例的评测才能进行质量评分。');
        const seen = new Set();
        for (const item of payload.grades) {
          object(item, ['caseId', 'criterionId', 'verdict', 'evidenceQuote', 'reason', 'reviewer', 'reviewMethod']);
          const sample = run.cases.find(value => value.id === item.caseId);
          const criterion = sample?.criteria.find(value => value.id === item.criterionId);
          if (!criterion) throw badRequest('评分必须引用固定案例中的判定项。');
          const key = `${item.caseId}:${item.criterionId}`;
          if (seen.has(key)) throw badRequest('同一判定项不能在一次提交中重复。');
          seen.add(key);
          if (!['passed', 'failed', 'unknown'].includes(item.verdict)) throw badRequest('评分结论无效。');
          if (!['local-operator', 'model-assisted'].includes(item.reviewMethod)) throw badRequest('请声明本机操作者或模型辅助评审。');
          const quote = text(item.evidenceQuote, '实际输出引文', 6000);
          if (quote.length < 8 || !quotedOutput(sample.result).includes(quote)) throw badRequest('评分引文须至少 8 个字符，并原样出现在本案例实际输出中。');
          const grade = { id: randomUUID(), criterionId: item.criterionId, verdict: item.verdict,
            evidenceQuote: quote, reason: text(item.reason, '判定依据', 4000),
            reviewer: text(item.reviewer, '评审者声明', 200), reviewMethod: item.reviewMethod,
            reviewerIdentity: 'local-declaration', createdAt: stamp() };
          sample.grades = [...sample.grades.filter(value => value.criterionId !== grade.criterionId), grade];
          sample.gradeHistory.push(grade);
        }
        const prior = run.verdict;
        const result = saveRun(run);
        run.events.push(event('evaluation.graded', '已记录逐项评分；评审身份仅为本机声明。', { previousVerdict: prior, verdict: result.verdict }));
        // 评分降级立即撤销采用资格，避免已启用指针继续引用失败或未知结果。
        if (result.verdict !== 'passed') {
          const version = rawVersion(run.capabilityVersionId);
          if (version.status === 'enabled' && version.enabledEvalId === run.id) {
            version.status = 'disabled';
            version.events.push(event('capability.disabled', '关联评测评分变为失败或未知，停止新采用。', { evalId: run.id }));
            saveVersion(version);
          }
        }
        db.prepare('UPDATE evaluation_runs SET data = ? WHERE id = ?').run(JSON.stringify(run), run.id);
        return visibleRun(run);
      });
    },
    transition(id, payload, action, evaluationId = null) {
      object(payload, ['version', 'reason', 'actor']);
      const reason = text(payload.reason, '变更原因', 3000);
      const actor = text(payload.actor, '操作者声明', 200);
      return transaction(() => {
        const value = rawVersion(id); revision(value, payload.version);
        if (action === 'enable') {
          if (value.executionMode !== 'analysis-only') throw new AppError(409, 'capability_manual_only', '手工方法目录不能作为已评测的自动能力启用。');
          const run = rawRun(evaluationId);
          const latest = db.prepare('SELECT id FROM evaluation_runs WHERE capability_version_id = ? ORDER BY seq_id DESC LIMIT 1').get(id);
          if (run.capabilityVersionId !== id || run.profile.profileDigest !== value.profile.profileDigest || run.verdict !== 'passed' || run.status !== 'succeeded')
            throw new AppError(409, 'evaluation_not_passed', '能力启用需要该精确版本全部案例的有效通过评测。');
          if (latest?.id !== run.id) throw new AppError(409, 'evaluation_superseded', '已存在更新评测，旧通过结果不能覆盖新评测的失败或未知状态。');
          const current = db.prepare("SELECT data FROM capability_versions WHERE capability_id = ? AND status = 'enabled' AND id <> ?").get(value.capabilityId, id);
          if (current) {
            const prior = JSON.parse(current.data); prior.status = 'disabled';
            prior.events.push(event('capability.replaced', '显式切换到另一项已通过版本，历史任务绑定保留。', { actor, actorIdentity: 'local-declaration', reason, nextVersionId: id }));
            saveVersion(prior);
          }
          value.status = 'enabled'; value.enabledEvalId = evaluationId;
        } else value.status = 'disabled';
        value.events.push(event(`capability.${action === 'enable' ? 'enabled' : 'disabled'}`, reason, { actor, actorIdentity: 'local-declaration', evalId: evaluationId ?? value.enabledEvalId }));
        return saveVersion(value);
      });
    },
    recover({ isAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } } } = {}) {
      return transaction(() => {
        const recovered = [];
        for (const row of db.prepare("SELECT data FROM evaluation_runs WHERE status IN ('queued','running')").all()) {
          const value = JSON.parse(row.data);
          if (isAlive(value.ownerPid)) continue;
          value.status = 'interrupted'; value.finishedAt = stamp(); value.error = '原服务已结束，评测中断；不会自动重跑。';
          value.events.push(event('evaluation.interrupted', value.error));
          recovered.push(saveRun(value));
        }
        return recovered;
      });
    },
  };
  return store;
}
