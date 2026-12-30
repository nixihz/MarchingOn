import { parseArgs } from 'node:util';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createHarnessServer, HarnessError, scopedRequest } from '../server/mcp/harness-tools.mjs';
import { cloudOrigin, readCloudSession } from './hosted-mcp-session.mjs';

function requestTo(origin, signal, project) {
  const cloud = origin === cloudOrigin;
  return async (path, payload, method = payload === undefined ? 'GET' : 'POST') => {
    const write = payload !== undefined;
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(25000);
    let response, data;
    const route = scopedRequest(path, project);
    const headers = { Accept: 'application/json', ...route.headers };
    if (cloud) {
      try { headers.Cookie = await readCloudSession(); }
      catch (error) { throw new HarnessError('cloud_login_required', error.message); }
    }
    if (write) {
      headers['Content-Type'] = 'application/json';
      headers['X-MarchingOn-Client'] = 'workbench';
      if (cloud) headers.Origin = cloudOrigin;
    }
    try {
      response = await fetch(`${origin}${route.path}`, {
        method, headers, redirect: cloud ? 'manual' : 'error', signal: AbortSignal.any([signal, timeout]),
        ...(write ? { body: JSON.stringify(payload) } : {}),
      });
      if (cloud && (response.status === 401 || response.status === 403 || response.status >= 300 && response.status < 400))
        throw new HarnessError('cloud_access_denied', '托管平台拒绝访问，请核对权限或更新钥匙串中的会话。', { status: response.status });
      const parsed = await response.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      data = parsed;
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      if (path === '/api/work/records' && error.cause?.code === 'ECONNREFUSED')
        throw new HarnessError('workbench_unavailable', '工作台拒绝连接，本次工作记录未同步。请保留原请求，恢复连接后核对。', { requestId: payload.requestId });
      if (!write) {
        signal.throwIfAborted();
        throw new HarnessError('workbench_unavailable', cloud ? '无法读取托管平台上的工作台，请检查网络。'
          : '无法读取本机工作台。请确认 API 已启动且端口正确。');
      }
    }
    if (write && (!data || response.status >= 500 && response.status !== 503)) {
      throw new HarnessError('result_unknown', payload.requestId
        ? '写入回执未确认。请用原 requestId 和原输入核对，不要创建新请求。'
        : path.endsWith('/branches') ? '知识分支写入回执未确认。请先回读分支和主干版本，不要刷新版本后直接重试。'
        : /^\/api\/(?:capability-versions|evaluations)(?:\/|$)/.test(path) ? '能力或评测写入回执未确认。请回读版本、状态与历史，核对后再操作。'
        : method === 'PATCH' ? '任务更新回执未确认。请先回读任务并核对变更，不要刷新版本后直接重试。'
          : '成果登记回执未确认。请先回读任务成果，核对上下文和实现来源，不要刷新版本后直接重试。',
      { ...(payload.requestId ? { requestId: payload.requestId } : {}), ...(payload.version ? { version: payload.version } : {}) });
    }
    if (!response.ok) throw new HarnessError(data.error?.code || 'workbench_error',
      data.error?.message || '工作台拒绝了本次请求。', { status: response.status });
    return data;
  };
}


try {
  const { values } = parseArgs({ options: { port: { type: 'string' }, cloud: { type: 'boolean' }, mono: { type: 'boolean' } } });
  if (values.cloud && values.port) throw new Error('--cloud 和 --port 不能同时指定。');
  if (values.cloud) {
    serveStdio(() => createHarnessServer(cloudOrigin, requestTo, values.mono));
  } else {
    const port = values.port ?? process.env.MARCHINGON_PORT ?? '4140';
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)
      throw new Error('--port 或 MARCHINGON_PORT 必须是 1–65535 的本机端口。');
    serveStdio(() => createHarnessServer(`http://127.0.0.1:${Number(port)}`, requestTo, values.mono));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
