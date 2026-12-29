import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { isRecord } from '../contracts/codec.ts';
import { quiverRunSchema, quiverTargetSchema } from '../contracts/quiver-readback.ts';
import { AppError } from './errors.mjs';

const execute = promisify(execFile);
const configError = () => new Error('靶场只读登记无效。');
const readUnavailable = () => new AppError(502, 'quiver_read_unavailable',
  '未能读取指定运行。请核对运行号、靶场站点和查看权限。本次查询未保存观测，不代表运行失败。');

function origin(value) {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#]+\/?$/.test(value)) throw configError();
  const url = new URL(value);
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password
    || (url.protocol !== 'https:' && !/^(127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname))) throw configError();
  return url.origin;
}

function cliEnvironment(env, server) {
  const allowed = ['HOME', 'XDG_CONFIG_HOME', 'APPDATA', 'SystemRoot'];
  const result = Object.fromEntries(allowed.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
  if (env.QUIVER_PAT !== undefined) {
    if (origin(env.QUIVER_SERVER) !== server) throw configError();
    result.QUIVER_SERVER = server;
    result.QUIVER_PAT = env.QUIVER_PAT;
  }
  return result;
}

function projectRun(value, runId, workflowId) {
  if (!isRecord(value) || value.id !== runId || value.workflow_id !== workflowId) throw readUnavailable();
  if (value.state === 'queued' || value.state === 'running')
    throw new AppError(409, 'quiver_run_not_terminal', '这条靶场运行尚未结束。请选择一条已结束的运行，或在运行结束后再回读。');
  if (!Array.isArray(value.jobs) || value.jobs.length > 32) throw readUnavailable();
  try {
    return quiverRunSchema.parse({
      id: value.id, state: value.state, configRevision: value.config_revision,
      createdAt: value.created_at, finishedAt: value.finished_at,
      jobs: value.jobs.map(job => ({ key: job?.job_key, state: job?.state })),
    });
  } catch {
    throw readUnavailable();
  }
}

export function createQuiverAdapter({ executable, registration, env = process.env, timeoutMs = 8000 }) {
  if (typeof executable !== 'string' || !isAbsolute(executable) || !isRecord(registration)) throw configError();
  const { taskId, ...targetInput } = registration;
  if (typeof taskId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) throw configError();
  const fields = quiverTargetSchema.parse({ ...targetInput, server: origin(targetInput.server) });
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([taskId, fields.server, fields.workspaceId, fields.workflowId, fields.environment]))
    .digest('hex');
  const target = Object.freeze({ ...fields, fingerprint });
  const childEnv = cliEnvironment(env, target.server);
  return {
    targetFor(id) { return id === taskId ? target : null; },
    async inspectRun(id, runId) {
      if (id !== taskId || !Number.isSafeInteger(runId) || runId < 1) throw readUnavailable();
      let value;
      try {
        const { stdout } = await execute(executable, ['--server', target.server, 'run', 'show',
          '--workspace', String(target.workspaceId), '--workflow', String(target.workflowId), '--run', String(runId)],
        { env: childEnv, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024, windowsHide: true });
        value = JSON.parse(stdout);
      } catch {
        throw readUnavailable();
      }
      return projectRun(value, runId, target.workflowId);
    },
  };
}

export async function loadQuiverAdapter(env = process.env) {
  const path = env.MARCHINGON_QUIVER_TARGET_FILE;
  const executable = env.MARCHINGON_QUIVER_BIN;
  if (!path && !executable) return null;
  if (!path || !isAbsolute(path)) throw configError();
  const registration = JSON.parse(await readFile(path, 'utf8'));
  return createQuiverAdapter({ executable, registration, env });
}
