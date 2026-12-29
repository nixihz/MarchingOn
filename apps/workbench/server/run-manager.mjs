import { AppError } from './errors.mjs';
import { createCodexAdapter, RunFailure } from './codex-adapter.mjs';

const active = new Set(['queued', 'running']);

export function createRunManager({ store, adapter = createCodexAdapter(), reviewAdapter = null, beforeRun = null, runtimeBinding = null }) {
  const jobs = new Map();
  let closing = false;
  function record(runId, patch) {
    const current = store.getRunById(runId);
    if (!active.has(current.status)) return current;
    return store.updateRun(runId, patch);
  }
  function taskPinned(taskId) {
    return Boolean(store.getTask(taskId).projectBinding || store.reuse?.instanceForTask(taskId));
  }
  function assertPilotTask(taskId) {
    if (!reviewAdapter) throw new AppError(409, 'pilot_disabled', '本机未开启 Claude Code 独立方案检查试点。');
    if (taskPinned(taskId)) throw new AppError(409, 'pilot_task_pinned', '此任务已继承项目或模板配置，不可切换到 Claude Code 试点。');
  }
  return {
    async capabilities(taskId = null) {
      const base = await adapter.capabilities();
      if (!reviewAdapter || !taskId || taskPinned(taskId)) return base;
      return { ...base, reviewHost: (await reviewAdapter.capabilities()).host };
    },
    async prepare(taskId, { role, hostId }) {
      if (hostId === 'claude-code') {
        assertPilotTask(taskId);
        const profile = await reviewAdapter.profile().catch(error => {
          if (error instanceof RunFailure) throw new AppError(409, 'pilot_unavailable', error.message);
          throw error;
        });
        const skillVersion = profile.roles.find(item => item.id === role)?.skillVersion;
        if (!profile.available) throw new AppError(409, 'pilot_unavailable', profile.message);
        if (!skillVersion) throw new AppError(409, 'pilot_unavailable', 'Claude Code 缺少当前试点角色的方法版本。');
        return { hostVersion: profile.host.version, runtimeFingerprint: profile.fingerprint, skillVersion };
      }
      const capabilities = await adapter.capabilities();
      return { hostVersion: capabilities.host.version,
        skillVersion: capabilities.roles.find(item => item.id === role)?.skillVersion ?? 'unknown' };
    },
    start(runId) {
      if (closing || jobs.has(runId)) return;
      const run = store.getRunById(runId);
      if (run.status !== 'queued') return;
      const job = { controller: new AbortController(), stopStatus: 'cancelled', promise: null };
      jobs.set(runId, job);
      job.promise = (async () => {
        try {
          record(runId, { status: 'running', startedAt: new Date().toISOString() });
          const bundle = store.getBundle(run.taskId, run.bundleId);
          if (beforeRun) await beforeRun(run, bundle);
          const binding = runtimeBinding ? await runtimeBinding(run, bundle) : null;
          const pilot = run.hostId === 'claude-code';
          let runner = adapter;
          if (pilot) {
            assertPilotTask(run.taskId);
            runner = reviewAdapter;
          }
          const parentResult = pilot ? store.currentPilotReviewParent(runId)
            : run.parentRunId ? store.getRunById(run.parentRunId).result : null;
          const expectedRuntimeProfile = pilot ? { fingerprint: run.runtimeFingerprint } : binding?.runtimeProfile;
          const result = await runner.run({
            bundle, role: run.role, parentResult, expectedSkillVersion: run.skillVersion,
            expectedRuntimeProfile, signal: job.controller.signal,
            onEvent: event => store.appendRunEvent(runId, event),
          });
          if (result.skillVersion !== run.skillVersion) throw new RunFailure('skill_changed', '分析方法在本次启动后发生变化，请核对当前版本再重新运行。');
          if (expectedRuntimeProfile && (result.runtimeFingerprint !== expectedRuntimeProfile.fingerprint
            || (pilot && result.hostVersion !== run.hostVersion)))
            throw new RunFailure('runtime_changed', pilot
              ? 'Claude Code 的执行配置与本次登记不一致，结果不能作为成功依据。'
              : '实际执行配置与任务继承的项目配置不一致，结果不能作为成功依据。');
          if (beforeRun && !job.controller.signal.aborted) await beforeRun(run, bundle);
          if (runtimeBinding && !job.controller.signal.aborted) await runtimeBinding(run, bundle);
          if (job.controller.signal.aborted) {
            record(runId, { status: job.stopStatus, finishedAt: new Date().toISOString(), error: job.stopStatus === 'interrupted' ? '工作台服务停止，本次运行未自动重跑。' : '用户停止了本次分析。' });
          } else {
            record(runId, { status: 'succeeded', finishedAt: new Date().toISOString(), result: result.result, usage: result.usage,
              hostVersion: result.hostVersion, hostThreadId: result.hostThreadId, error: null });
          }
        } catch (error) {
          record(runId, { status: job.controller.signal.aborted ? job.stopStatus : 'failed', finishedAt: new Date().toISOString(),
            error: job.controller.signal.aborted
              ? job.stopStatus === 'interrupted' ? '工作台服务停止，本次运行未自动重跑。' : '用户停止了本次分析。'
              : error instanceof RunFailure || error instanceof AppError ? error.message : '分析运行未完成；已有输入和历史记录保留。' });
        } finally { jobs.delete(runId); }
      })();
      // 后台异常不能成为未处理拒绝；终态仍以持久记录为准。
      job.promise.catch(() => {});
    },
    async cancel(runId) {
      const run = store.getRunById(runId);
      if (!active.has(run.status)) return run;
      const job = jobs.get(runId);
      if (job) {
        job.stopStatus = 'cancelled';
        job.controller.abort();
        await job.promise;
        return store.getRunById(runId);
      }
      if (run.status === 'queued' && store.ownsRun(runId)) {
        return record(runId, { status: 'cancelled', finishedAt: new Date().toISOString(), error: '用户停止了尚未启动的分析。' });
      }
      throw new AppError(409, 'run_not_owned', '运行由其他进程持有，当前工作台不能终止它；请核对原服务。');
    },
    async close() {
      closing = true;
      const pending = [...jobs.values()];
      for (const job of pending) { job.stopStatus = 'interrupted'; job.controller.abort(); }
      await Promise.allSettled(pending.map(job => job.promise));
    },
    async wait(runId) { await jobs.get(runId)?.promise; return store.getRunById(runId); },
  };
}
