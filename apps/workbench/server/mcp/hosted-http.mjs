import { Readable } from 'node:stream';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { AppError } from '../errors.mjs';
import { createHarnessServer, HarnessError, scopedRequest } from './harness-tools.mjs';

export const hostedMcpPath = '/api/mcp';
const id = '[A-Za-z0-9_-]{1,128}';
const task = `/api/tasks/${id}`;
const reads = new RegExp(`^${task}(?:\\?basis=1|/(?:bundles|runs)(?:/${id})?|/(?:context-targets|engineering|incidents|browser-verifications|acceptance|delivery-outcomes)|/implementations\\?view=progress|/revisions/${id})?$`);
const writes = new RegExp(`^${task}/(?:context-assemblies(?:/${id}/apply)?|runs|revisions|operations)$`);
const taskRecord = new RegExp(`^${task}$`);
const branchPath = new RegExp(`^/api/mono/${id}/branches$`);
const branchDetail = new RegExp(`^/api/mono/${id}/branches\\?id=${id}$`);
const reuseReads = new RegExp(`^/api/(?:knowledge(?:/${id}(?:\\?content=1)?)?|capability-versions(?:/${id}(?:/impact)?)?|evaluations/${id}|templates(?:/${id}|\\?goal=[^&#]+)?|onboarding(?:/${id}|\\?archived=1)?)$`);
const reuseWrites = new RegExp(`^/api/(?:knowledge(?:/${id}/(?:capture|proposals|report|reviews|revise|delete))?|capability-versions(?:/${id}/(?:evaluations|enable|disable|edit|delete))?|evaluations/${id}/(?:grade|cancel)|templates(?:/${id}/(?:transition|instantiate|revise))?|onboarding/${id})$`);
const catalogs = new Set(['/api/tasks', '/api/projects', '/api/project-setups', '/api/context-projects', '/api/execution-targets']);

function allows(method, path) {
  if (branchPath.test(path)) return method === 'GET' || method === 'POST';
  if (method === 'GET' && branchDetail.test(path)) return true;
  if (method === 'GET') return catalogs.has(path) || reads.test(path) || reuseReads.test(path) || /^\/api\/mono\/(discover|workflow|entry)\?/.test(path);
  if (method === 'POST') return path === '/api/tasks' || path === '/api/work/records' || writes.test(path) || reuseWrites.test(path);
  return method === 'PATCH' && taskRecord.test(path);
}

function callWorkbench(dispatch, origin, tokens, grant, signal, project) {
  return async (path, payload, method = payload === undefined ? 'GET' : 'POST') => {
    signal.throwIfAborted();
    if (!tokens.isActive(grant)) throw new HarnessError('invalid_mcp_token', 'MCP Token 已失效，请重新配置。');
    if (!allows(method, path)) throw new HarnessError('mcp_operation_denied', 'MCP 不允许调用此操作。');
    // 只从已授权的工具调用进入业务分发；不经网络转发，也不伪造平台签名。
    const route = scopedRequest(path, project);
    const request = Object.assign(Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]), { method, headers: route.headers });
    let status, body;
    const response = { get headersSent() { return status !== undefined; }, writeHead(code) { status = code; }, end(value) { body = value; } };
    await dispatch(request, response, new URL(route.path, origin), grant.subject, { grant });
    const data = JSON.parse(body);
    if (status >= 400) throw new HarnessError(data.error.code, data.error.message, { status });
    return data;
  };
}

export async function serveHostedMcp({ request, response, origin, allowedOrigins = null, tokens, dispatch }) {
  const origins = request.headersDistinct.origin ?? [];
  const validOrigin = value => value === origin || Boolean(allowedOrigins?.includes(value));
  if (origins.length && (origins.length !== 1 || !validOrigin(origins[0])))
    throw new AppError(403, 'origin_not_allowed', '请求来源不在工作台范围内。');
  const auth = request.headersDistinct.authorization ?? [];
  const token = auth.length === 1 && /^Bearer ([^,\s]+)$/i.exec(auth[0]);
  const grant = token && tokens.authenticate(token[1]);
  if (!grant) {
    response.setHeader('WWW-Authenticate', 'Bearer realm="MarchingOn MCP"');
    throw new AppError(401, 'invalid_mcp_token', '需要有效的个人 MCP Token。');
  }

  const connection = new AbortController();
  const disconnect = () => connection.abort();
  response.once('close', disconnect);
  const server = createHarnessServer(origin, (_origin, signal, project) =>
    callWorkbench(dispatch, origin, tokens, grant, AbortSignal.any([signal, connection.signal]), project));
  // JSON 响应无需网关持有 SSE 连接，也不依赖可被其他请求复用的 MCP 会话。
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 262144 });
  try {
    const headers = new Headers();
    for (const name of ['accept', 'content-type', 'content-length', 'mcp-protocol-version', 'mcp-method', 'mcp-name']) {
      if (request.headers[name]) headers.set(name, request.headers[name]);
    }
    const incoming = new Request(`${origin}${hostedMcpPath}`, { method: request.method, headers, signal: connection.signal,
      ...(request.method === 'POST' ? { body: Readable.toWeb(request), duplex: 'half' } : {}) });
    await server.connect(transport);
    const result = await transport.handleRequest(incoming);
    response.writeHead(result.status, { ...Object.fromEntries(result.headers), 'Cache-Control': 'no-store' });
    response.end(result.body ? Buffer.from(await result.arrayBuffer()) : undefined);
  } finally {
    await server.close();
    response.off('close', disconnect);
  }
}
