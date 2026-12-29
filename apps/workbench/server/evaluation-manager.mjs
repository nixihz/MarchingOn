import { createCodexAdapter, RunFailure, validateAnalysisResult } from './codex-adapter.mjs';
import { CLAUDE_REVIEW_CAPABILITY_ID, currentEvaluationProfile, evaluationDefinitions } from './evaluation-catalog.mjs';
import { AppError, badRequest } from './errors.mjs';

const active = new Set(['queued', 'running']);
const time = () => new Date().toISOString();
function safeFailure(error) {
  return error instanceof RunFailure || error instanceof AppError ? error.message : '能力评测未完成，请核对宿主连接与固定输入；没有自动重跑。';
}

export function createEvaluationManager({ store, adapter = createCodexAdapter(), reviewAdapter = null, profileReader = currentEvaluationProfile }) {
  const records = store.evaluation;
  const jobs = new Map();
  let closing = false;
  async function profile(capabilityId) { return profileReader(capabilityId, adapter, { reviewAdapter }); }
  async function assertFresh(version) {
    const current = await profile(version.capabilityId);
    if (current.profile.profileDigest !== version.profile.profileDigest)
      throw new AppError(409, 'capability_changed', 'Skill、宿主、模型、适配器或评测依据已经变化，请登记新版本并重新评测。');
    if (!current.available) throw new AppError(409, 'capability_unavailable', current.availabilityMessage);
    return current;
  }
  function begin(id) {
    if (closing || jobs.has(id)) return;
    const record = records.getRun(id);
    if (record.status !== 'queued' || !records.ownsRun(id)) return;
    const job = { controller: new AbortController(), stopStatus: 'cancelled', promise: null };
    jobs.set(id, job);
    job.promise = (async () => {
      try {
        records.setRunning(id);
        const version = records.getVersion(record.capabilityVersionId);
        await assertFresh(version);
        let anyFailed = false;
        for (const sample of record.cases) {
          if (job.controller.signal.aborted) break;
          records.updateCase(id, sample.id, { status: 'running', startedAt: time() });
          try {
            await assertFresh(version);
            const pilot = version.capabilityId === CLAUDE_REVIEW_CAPABILITY_ID;
            const runner = pilot ? reviewAdapter : adapter;
            const expectedRuntimeProfile = pilot ? { fingerprint: version.profile.hostFingerprint } : undefined;
            const output = await runner.run({
              bundle: sample.bundle, role: version.role, parentResult: sample.parentResult,
              expectedSkillVersion: version.profile.skillVersion, expectedRuntimeProfile, signal: job.controller.signal,
              onEvent: entry => records.appendEvent(id, { type: entry.type, message: `${sample.title}：${entry.message}` }),
            });
            if (job.controller.signal.aborted) break;
            await assertFresh(version);
            if (output.skillVersion !== version.profile.skillVersion || output.hostVersion !== version.profile.hostVersion
              || (pilot && output.runtimeFingerprint !== expectedRuntimeProfile.fingerprint))
              throw new AppError(409, 'evaluation_runtime_changed', '实际宿主或方法版本与登记版本不一致，结果不能作为通过依据。');
            validateAnalysisResult(output.result, new Set(['task', ...(version.role === 'reviewer' ? ['analysis'] : []), ...sample.bundle.sources.map(source => source.id)]));
            records.updateCase(id, sample.id, {
              status: 'succeeded', finishedAt: time(), result: output.result, usage: output.usage ?? null,
              hostThreadId: output.hostThreadId ?? null, hostVersion: output.hostVersion, skillVersion: output.skillVersion,
              automaticChecks: [
                { id: 'analysis-protocol', verdict: 'passed', detail: '实际输出符合原分析 schema，来源引用均属于固定输入；不代表语义质量通过。' },
                { id: 'runtime-version', verdict: 'passed', detail: '执行前后配置与实际宿主、Skill 版本一致。' },
                { id: 'restricted-process', verdict: 'passed', detail: '原分析适配器取得完整终态，未接受禁止工具工作项；不声称操作系统通用沙箱。' },
              ],
            });
          } catch (error) {
            if (job.controller.signal.aborted) break;
            anyFailed = true;
            records.updateCase(id, sample.id, { status: 'failed', finishedAt: time(), error: safeFailure(error),
              automaticChecks: [{ id: 'execution-complete', verdict: 'failed', detail: safeFailure(error) }] });
            if (['capability_changed', 'capability_unavailable', 'evaluation_runtime_changed', 'host_auth', 'host_quota'].includes(error.code)) throw error;
          }
        }
        if (job.controller.signal.aborted) records.finish(id, { status: job.stopStatus,
          error: job.stopStatus === 'interrupted' ? '工作台关闭，评测中断；不会自动重跑。' : '本次评测已停止，未完成案例保持未知。' });
        else {
          await assertFresh(version);
          records.finish(id, { status: anyFailed ? 'failed' : 'succeeded', error: anyFailed ? '部分固定案例未完成，不能启用能力版本。' : null });
        }
      } catch (error) {
        records.finish(id, { status: job.controller.signal.aborted ? job.stopStatus : 'failed',
          error: job.controller.signal.aborted ? '评测已停止或服务关闭；不会自动重跑。' : safeFailure(error) });
      } finally { jobs.delete(id); }
    })();
    job.promise.catch(() => {});
  }
  const manager = {
    async catalog() {
      const versions = records.listVersions();
      const host = (await adapter.capabilities()).host;
      const definitions = evaluationDefinitions().filter(item => !item.pilotOnly || reviewAdapter
        || versions.some(version => version.capabilityId === item.id));
      const capabilities = await Promise.all(definitions.map(async item => {
        try {
          const current = await profile(item.id);
          return { ...item, currentProfile: current.profile, available: current.available,
            availabilityMessage: current.availabilityMessage, suite: current.suite,
            registeredVersions: versions.filter(version => version.capabilityId === item.id).map(version => ({
              ...version, stale: version.profile.profileDigest !== current.profile.profileDigest,
            })) };
        } catch (error) {
          return { ...item, currentProfile: null, available: false, availabilityMessage: safeFailure(error),
            registeredVersions: versions.filter(version => version.capabilityId === item.id).map(version => ({ ...version, stale: true })) };
        }
      }));
      return { capabilities, versions: capabilities.flatMap(item => item.registeredVersions), host };
    },
    async capture(payload) {
      if (!payload || typeof payload.capabilityId !== 'string') throw badRequest('请选择固定登记的能力。');
      return records.capture(payload, await profile(payload.capabilityId));
    },
    async getVersion(id) {
      const version = records.getVersion(id);
      let stale = true; let availabilityMessage;
      try {
        const current = await profile(version.capabilityId);
        stale = current.profile.profileDigest !== version.profile.profileDigest;
        availabilityMessage = current.availabilityMessage;
      } catch (error) { availabilityMessage = safeFailure(error); }
      return { capabilityVersion: { ...version, stale, availabilityMessage }, evaluations: records.listRuns(id) };
    },
    async start(versionId, payload) {
      const existing = records.findRequest(versionId, payload);
      if (existing) return existing;
      if (closing) throw new AppError(503, 'evaluation_closing', '服务正在停止，不能开始新评测。');
      await assertFresh(records.getVersion(versionId));
      if (closing) throw new AppError(503, 'evaluation_closing', '服务正在停止，不能开始新评测。');
      const created = records.createRun(versionId, payload);
      if (!created.reused) begin(created.evaluation.id);
      return created;
    },
    get(id) { return { evaluation: records.getRun(id) }; },
    grade(id, payload) { return { evaluation: records.grade(id, payload) }; },
    async cancel(id) {
      const run = records.getRun(id);
      if (!active.has(run.status)) return { evaluation: run };
      const job = jobs.get(id);
      if (job) {
        job.stopStatus = 'cancelled'; job.controller.abort(); await job.promise;
        return { evaluation: records.getRun(id) };
      }
      if (run.status === 'queued' && records.ownsRun(id)) return { evaluation: records.finish(id, { status: 'cancelled', error: '尚未启动的评测已停止。' }) };
      throw new AppError(409, 'evaluation_not_owned', '运行由其他进程持有，当前服务不能终止；请核对原服务。');
    },
    async enable(id, payload) {
      const version = records.getVersion(id);
      if (version.capabilityId === CLAUDE_REVIEW_CAPABILITY_ID)
        throw new AppError(409, 'pilot_evaluation_only', 'Claude Code 试点可评测，但未开放为可启用的模板能力。');
      await assertFresh(version);
      const latest = records.listRuns(id)[0];
      if (!latest || latest.status !== 'succeeded' || latest.verdict !== 'passed')
        throw new AppError(409, 'evaluation_not_passed', '最新完整评测必须逐项通过，失败或未知结果不能启用。');
      return { capabilityVersion: records.transition(id, payload, 'enable', latest.id) };
    },
    disable(id, payload) { return { capabilityVersion: records.transition(id, payload, 'disable') }; },
    async assertReusable(ids) {
      if (!Array.isArray(ids) || !ids.length || ids.length > 20 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string')) throw badRequest('请绑定非空且不重复的能力版本。');
      const bindings = [];
      for (const id of ids) {
        const version = records.getVersion(id);
        await assertFresh(version);
        if (version.status !== 'enabled' || !version.enabledEvalId)
          throw new AppError(409, 'capability_disabled', '绑定的能力未启用或已停止新采用。');
        const evaluation = records.getRun(version.enabledEvalId);
        if (evaluation.capabilityVersionId !== version.id || evaluation.status !== 'succeeded' || evaluation.verdict !== 'passed'
          || evaluation.profile.profileDigest !== version.profile.profileDigest)
          throw new AppError(409, 'evaluation_not_passed', '绑定能力缺少当前精确版本的有效通过评测。');
        // 异步读取期间可能发生停用，返回绑定前再核对持久记录。
        const current = records.getVersion(id);
        if (current.status !== 'enabled' || current.enabledEvalId !== version.enabledEvalId)
          throw new AppError(409, 'capability_disabled', '核对期间能力状态已变化，请刷新。');
        bindings.push({ id, capabilityVersionId: id, capabilityId: version.capabilityId, role: version.role,
          skillVersion: version.profile.skillVersion, hostVersion: version.profile.hostVersion, model: version.profile.model,
          profileDigest: version.profile.profileDigest, evalId: version.enabledEvalId, status: 'enabled' });
      }
      return bindings;
    },
    impact(id) {
      const capabilityVersion = records.getVersion(id);
      const references = store.reuse?.impactCapability(id) ?? { templates: [], instances: [] };
      const taskIds = new Set(references.instances.map(item => item.taskId));
      const affectedRuns = (store.listProjectRuns?.() ?? []).filter(run => taskIds.has(run.taskId)).map(run => ({
        id: run.id, taskId: run.taskId, role: run.role, status: run.status, skillVersion: run.skillVersion,
      }));
      return { capabilityVersion, ...references, affectedRuns };
    },
    exportData() { return { capabilityVersions: records.listVersions(), evaluations: records.listRuns() }; },
    recover(options) { return records.recover(options); },
    async close() {
      closing = true;
      const pending = [...jobs.values()];
      for (const job of pending) { job.stopStatus = 'interrupted'; job.controller.abort(); }
      await Promise.allSettled(pending.map(job => job.promise));
    },
    async wait(id) { await jobs.get(id)?.promise; return records.getRun(id); },
  };
  return manager;
}
