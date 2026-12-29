import { AppError } from '../../errors.mjs';
import { feature } from './feature.mjs';
import { parseContractInput } from '../../contract-validation.mjs';

function matchPath(template, path) {
  const expected = template.split('/');
  const actual = path.split('/');
  if (expected.length !== actual.length) return null;
  const params = {};
  for (let index = 0; index < expected.length; index++) {
    const segment = expected[index];
    if (segment.startsWith(':') && actual[index]) params[segment.slice(1)] = actual[index];
    else if (segment !== actual[index]) return null;
  }
  return params;
}

export function createAcceptanceRoutes({ manager, readBody, json }) {
  const handlers = new Map();
  function registerRoute(id, handler) {
    if (!feature.routes.some(route => route.id === id) || handlers.has(id))
      throw new Error(`验收路由未登记或重复登记：${id}`);
    handlers.set(id, handler);
  }
  registerRoute('view', ({ params }) => manager.view(params.taskId));
  registerRoute('receipt', ({ params }) => manager.receipt(params.taskId, decodeURIComponent(params.requestId)));
  registerRoute('confirm', ({ params, input }) => manager.confirm(params.taskId, input));
  registerRoute('judge', ({ params, input }) => manager.judge(params.taskId, input));
  if (handlers.size !== feature.routes.length) throw new Error('验收路由登记不完整。');

  return async function dispatchAcceptance({ request, response, path, method }) {
    for (const route of feature.routes) {
      if (route.method !== method) continue;
      const params = matchPath(route.path, path);
      if (!params) continue;
      const input = route.requestSchema ? parseContractInput(route.requestSchema, await readBody(request)) : undefined;
      const payload = await handlers.get(route.id)({ params, input });
      try { route.responseSchema.parse(payload); }
      catch { throw new AppError(500, 'invalid_response', '验收服务返回的数据不符合契约。'); }
      json(response, route.status, payload);
      return true;
    }
    return false;
  };
}
