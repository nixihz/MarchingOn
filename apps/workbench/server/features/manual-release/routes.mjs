import { requestIdSchema } from '../../../contracts/codec.ts';
import { AppError } from '../../errors.mjs';
import { parseContractInput } from '../../contract-validation.mjs';
import { feature } from './feature.mjs';

export function createManualReleaseRoutes({ manager, readBody, json }) {
  const handlers = new Map();
  function registerRoute(id, handler) { handlers.set(id, handler); }
  registerRoute('view', ({ taskId }) => manager.view(taskId));
  registerRoute('receipt', ({ taskId, requestId }) => manager.receipt(taskId, parseContractInput(requestIdSchema, requestId)));
  registerRoute('submit', ({ taskId }, input) => manager.submit(taskId, input));

  const routes = feature.routes.map(route => ({ ...route, segments: route.path.split('/') }));
  return async function dispatch({ request, response, path, method }) {
    const segments = path.split('/');
    for (const route of routes) {
      if (route.method !== method || route.segments.length !== segments.length) continue;
      const params = {};
      if (!route.segments.every((segment, index) => {
        if (!segment.startsWith(':')) return segment === segments[index];
        if (!segments[index]) return false;
        params[segment.slice(1)] = segments[index];
        return true;
      })) continue;
      const input = route.requestSchema ? parseContractInput(route.requestSchema, await readBody(request)) : undefined;
      const payload = await handlers.get(route.id)(params, input);
      try { route.responseSchema.parse(payload); }
      catch { throw new AppError(500, 'invalid_response', '交接服务返回的数据不符合契约，请核对同一次请求。'); }
      json(response, route.status, payload);
      return true;
    }
    return false;
  };
}
