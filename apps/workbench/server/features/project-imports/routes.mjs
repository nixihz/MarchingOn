import { projectImportId } from '../../../contracts/project-imports.ts';
import { parseContractInput } from '../../contract-validation.mjs';
import { feature } from './feature.mjs';

export function createProjectImportRoutes({ manager, readBody, json }) {
  const handlers = new Map();
  function registerRoute(id, handler) { handlers.set(id, handler); }
  registerRoute('list', subject => manager.list(subject));
  registerRoute('create', (subject, _id, input) => manager.create(subject, input));
  registerRoute('receipt', (subject, id) => manager.receipt(subject, id));
  registerRoute('disable', (subject, id) => manager.disable(subject, id));

  return async function dispatch({ request, response, path, method, subject }) {
    for (const route of feature.routes) {
      if (route.method !== method) continue;
      const [prefix, suffix] = route.path.split(':id');
      const id = suffix === undefined ? null : path.slice(prefix.length, path.length - suffix.length);
      if (id === null ? path !== prefix : !path.startsWith(prefix) || !path.endsWith(suffix)
        || !(route.id === 'receipt' ? /^[A-Za-z0-9_-]{8,128}$/.test(id) : projectImportId.test(id))) continue;
      const input = route.requestSchema ? parseContractInput(route.requestSchema, await readBody(request, route.id)) : undefined;
      json(response, route.status, route.responseSchema.parse(handlers.get(route.id)(subject, id, input)));
      return true;
    }
    return false;
  };
}
