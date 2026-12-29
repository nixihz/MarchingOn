import { s, type Infer } from './codec.ts';

export const mcpTokenDays = ['1', '7', '30'] as const;
export const mcpTokenSecretPattern = /^mo_mcp_[A-Za-z0-9_-]{43}$/;
export const mcpTokenIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const nameSchema = s.refine(s.map(s.string, value => value.trim()),
  value => value.length >= 1 && value.length <= 60 && !/\p{Cc}/u.test(value), 'Token 名称必须为 1–60 个字符，且不能包含控制字符');
const timestamp = s.refine(s.string, value => Number.isFinite(Date.parse(value)), '应为有效时间');
const idSchema = s.refine(s.string, value => mcpTokenIdPattern.test(value), '应为 Token 标识');
export const mcpTokenSchema = s.object({ id: idSchema, name: nameSchema, createdAt: timestamp, expiresAt: timestamp }, true);
export const listMcpTokensSchema = s.object({ tokens: s.array(mcpTokenSchema, 0, 10) }, true);
export const createMcpTokenSchema = s.object({ name: nameSchema, days: s.enum(mcpTokenDays) }, true);
export const issuedMcpTokenSchema = s.object({ credential: mcpTokenSchema,
  token: s.refine(s.string, value => mcpTokenSecretPattern.test(value), '应为个人 MCP Token') }, true);
export const revokeMcpTokenSchema = s.object({}, true);
export const revokedMcpTokenSchema = s.object({ revoked: s.literal(true) }, true);
export type McpToken = Infer<typeof mcpTokenSchema>;
export type IssuedMcpToken = Infer<typeof issuedMcpTokenSchema>;
export type CreateMcpToken = Infer<typeof createMcpTokenSchema>;
