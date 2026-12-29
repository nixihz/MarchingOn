import { mcpTokenIdPattern } from '../../../contracts/mcp-token.ts';
import { parseContractInput } from '../../contract-validation.mjs';
import { feature } from './feature.mjs';

export function createMcpTokenRoutes({ tokens, readBody, json }) {
  const handlers = new Map();
  function registerRoute(id, handler) { handlers.set(id, handler); }
  registerRoute('list', subject => ({ tokens: tokens.list(subject) }));
  registerRoute('issue', (subject, _id, input) => tokens.issue(subject, input));
  registerRoute('revoke', (subject, id) => {
    tokens.revoke(subject, id);
    return { revoked: true };
  });

  return async function dispatch({ request, response, path, method, subject }) {
    for (const route of feature.routes) {
      if (route.method !== method) continue;
      const prefix = route.path.replace(/:id$/, '');
      const id = route.path === prefix ? null : path.slice(prefix.length);
      if (id === null ? path !== prefix : !path.startsWith(prefix) || !mcpTokenIdPattern.test(id)) continue;
      const input = route.requestSchema ? parseContractInput(route.requestSchema, await readBody(request)) : undefined;
      json(response, route.status, route.responseSchema.parse(handlers.get(route.id)(subject, id, input)));
      return true;
    }
    return false;
  };
}
