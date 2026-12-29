import {
  createMcpTokenSchema, issuedMcpTokenSchema, listMcpTokensSchema, revokeMcpTokenSchema, revokedMcpTokenSchema,
} from '../../../contracts/mcp-token.ts';

export const feature = { id: 'mcp-tokens', routes: [
  { id: 'list', method: 'GET', path: '/api/mcp-tokens', status: 200, requestSchema: null, responseSchema: listMcpTokensSchema },
  { id: 'issue', method: 'POST', path: '/api/mcp-tokens', status: 201, requestSchema: createMcpTokenSchema, responseSchema: issuedMcpTokenSchema },
  { id: 'revoke', method: 'DELETE', path: '/api/mcp-tokens/:id', status: 200, requestSchema: revokeMcpTokenSchema, responseSchema: revokedMcpTokenSchema },
] };
