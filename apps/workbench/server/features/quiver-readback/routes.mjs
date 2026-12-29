import { requestIdSchema } from '../../../contracts/codec.ts';
import { matchQuiverReadbackRecord } from '../../../contracts/quiver-readback.ts';
import { parseContractInput } from '../../contract-validation.mjs';
import { AppError } from '../../errors.mjs';
import { feature } from './feature.mjs';

export function createQuiverReadbackRoutes({ manager, readBody, json }) {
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
      let output;
      try {
        output = route.responseSchema.parse(payload);
        const { record } = output;
        if ((output.task?.id ?? output.taskId) !== params.taskId
          || (record && (record.taskId !== params.taskId || (params.requestId && record.requestId !== params.requestId))))
          throw new Error('靶场回读响应身份不一致。');
        if (input) matchQuiverReadbackRecord(params.taskId, input, record);
      } catch {
        throw new AppError(500, 'invalid_response', '靶场回读服务返回的数据与契约或请求不符，请核对同一次请求。');
      }
      json(response, route.status, output);
      return true;
    }
    return false;
  };
}
