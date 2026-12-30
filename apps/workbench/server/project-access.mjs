import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { s, text } from '../contracts/codec.ts';
import { accessChangeSchema, accessEventSchema, accessViewSchema, groupId } from '../contracts/project-access.ts';
import { parseContractInput } from './contract-validation.mjs';
import { AppError, badRequest } from './errors.mjs';

const claim = s.refine(s.string, value => value.trim() === value && value.length > 0 &&
  Buffer.byteLength(value) <= 191 && !/\p{Cc}/u.test(value), '无效的分组声明');
const configSchema = s.object({
  issuer: text(512), bootstrapOwner: s.optional(groupId),
  groups: s.array(s.object({ id: groupId, name: text(100), claim }, true), 1, 1000),
  localGroupIds: s.optional(s.array(groupId, 1, 100)),
}, true);

function configFile(path) {
  if (!isAbsolute(path)) throw new Error('项目权限配置必须使用绝对路径。');
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function loadProjectAccess(env, issuer) {
  const path = env.MARCHINGON_RBAC_FILE;
  if (path === undefined) return null;
  const config = configSchema.parse(configFile(path));
  const ids = new Set(config.groups.map(group => group.id));
  if (config.issuer !== issuer || (issuer === 'local') !== Boolean(config.localGroupIds)
    || ids.size !== config.groups.length || new Set(config.groups.map(group => group.claim)).size !== ids.size
    || (config.bootstrapOwner && !ids.has(config.bootstrapOwner))
    || config.localGroupIds?.some(id => !ids.has(id))) throw new Error('项目权限目录与身份来源不匹配，或用户组无效。');
  return config;
}

// 托管 Token 只有用户标识，不能把签发时的组永久固化在 Token 里。
export function mcpGroupResolver(path) {
  if (!path) return null;
  if (!isAbsolute(path)) throw new Error('MCP 分组文件必须使用绝对路径。');
  return async (issuer, subject) => {
    try {
      const directory = JSON.parse(await readFile(path, 'utf8'));
      const now = Date.now();
      const issued = Date.parse(directory.issuedAt);
      const expires = Date.parse(directory.expiresAt);
      if (directory.issuer === issuer && issued <= now && now < expires && expires - issued <= 60_000
        && Object.hasOwn(directory.subjects, subject))
        return s.array(claim, 0, 100).parse(directory.subjects[subject]);
    } catch { /* 不向远程客户端暴露目录位置或其他用户。 */ }
    throw new AppError(403, 'mcp_groups_unavailable', '没有有效的分组依据，请联系项目管理员。');
  };
}

export function checkProjectRoute(method, path, check) {
  check('project.read');
  if (method === 'GET' || method === 'HEAD' || path === '/api/project-access' || path.startsWith('/api/mono/')) return;
  if (/^\/api\/(?:tasks(?:\/|$)|knowledge\/[\w-]+\/report$|work\/records$|templates\/[^/]+\/instantiate$|onboarding\/[\w-]+$|signals(?:\/|$))/.test(path)) {
    check('task.create');
  } else if (/^\/api\/(?:knowledge|project-imports)(?:\/|$)/.test(path)) {
    check('mono.edit');
  } else if (/^\/api\/(?:project-setups|project-check-candidates|templates|evaluations|capability-versions|observation-sources)(?:\/|$)/.test(path)) {
    check('workflow.manage');
  } else {
    // 新入口必须明确指定权限，未知的写操作不自动交给任何角色。
    check(null);
  }
}

export async function projectAccessRoute({ request, response, url, access, groupIds, body, json }) {
  if (!access.enabled) throw new AppError(404, 'access_disabled', '本项目未启用用户组管理。');
  if (request.method === 'GET') {
    const before = url.searchParams.get('before');
    if (before !== null && (!/^[1-9]\d*$/.test(before) || !Number.isSafeInteger(Number(before)))) throw badRequest('审计页码无效。');
    return json(response, 200, accessViewSchema.parse(access.view(groupIds, before === null ? null : Number(before))));
  }
  if (request.method === 'POST') {
    const input = parseContractInput(accessChangeSchema, await body(request));
    return json(response, 200, accessEventSchema.parse(access.change(groupIds, input)));
  }
  throw new AppError(405, 'method_not_allowed', '不支持这个操作。');
}
