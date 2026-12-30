import { createWorkspaceSchema, linkWorkspaceSchema } from '../contracts/workspaces.ts';
import { teamCommandSchema } from '../contracts/teams.ts';
import { parseContractInput } from './contract-validation.mjs';
import { AppError, badRequest } from './errors.mjs';
import { currentActor } from './task-access.mjs';
import { initializeWorkspaceMono, workspaceMaterials } from './workspace-materials.mjs';
import { createKnowledgeManager } from './knowledge-manager.mjs';
import { createReuseManager } from './reuse-manager.mjs';
import { createEvaluationManager } from './evaluation-manager.mjs';
import { currentEvaluationProfile, workflowMethods } from './evaluation-catalog.mjs';
import { createContextAssemblyManager } from './context-assembly-manager.mjs';
import { createContextRetrieval } from './project-context.mjs';
import { createProjectSetupManager } from './project-setup-manager.mjs';

const denied = () => new AppError(403, 'project_forbidden', '当前身份没有此项目的操作权限。');
const missing = () => new AppError(404, 'project_not_found', '未找到可访问的项目，请核对项目名称或 ID。');
const ambiguous = () => new AppError(409, 'project_required', '请明确指定工作台项目名称或 ID。');

export function projectSelectors(request, url) {
  const header = request.headers?.['x-marchingon-project'];
  const values = url.searchParams.getAll('project');
  if (values.length > 1 || (header !== undefined && (typeof header !== 'string' || header.includes(','))))
    throw badRequest('请只指定一个工作台项目。');
  if (header !== undefined) values.push(header);
  const mono = url.pathname.match(/^\/api\/mono\/([^/]+)(?:\/branches)?$/)?.[1];
  if (mono && !['discover', 'workflow', 'entry'].includes(mono)) values.push(mono);
  if (values.some(value => !value.trim() || value.length > 200)) throw badRequest('项目标识无效。');
  return values;
}

// 每次分发只使用本次已核验的身份。目录不是授权缓存：写入和每次解析关联来源时都重新查权限。
export function workspaceSession(root, { issuer, subject, groupIds, groupError, teamBootstrapSubject, displayName }) {
  const directory = root.workspaces;
  const { teams } = directory;
  const identity = { issuer, subject, displayName };
  const rows = directory.list();
  const multiple = rows.length > 1;
  function canAttach(row) {
    if (row.store.access.enabled) return false;
    if (row.mode === 'private') return row.creator === currentActor() && row.issuer === issuer;
    return row.mode === 'original' && (issuer === 'local' || subject === teamBootstrapSubject);
  }
  function teamCatalog(payload) {
    if (payload !== undefined) {
      const command = parseContractInput(teamCommandSchema, payload);
      if (command.action === 'attachProject') {
        const row = rows.find(item => item.id === command.projectId);
        if (!row || !canAttach(row)) throw denied();
      }
      return directory.changeTeam(identity, command, initializeWorkspaceMono);
    }
    return teams.catalog(identity);
  }
  function check(row, permission) {
    if (teams.teamId(row.id)) {
      const summary = teams.summary(identity, row.id);
      if (!summary.permissions.includes(permission)) throw denied();
      return summary;
    }
    if (groupError) throw groupError;
    if (row.mode === 'private' && (row.creator !== currentActor() || row.issuer !== issuer)) throw denied();
    row.store.access.check(groupIds, permission);
  }
  function readable(row) {
    try { check(row, 'project.read'); return true; }
    catch (error) { if (error === groupError || error.code === 'project_forbidden') return false; throw error; }
  }
  function find(value) {
    const matches = rows.filter(row => row.id === value || row.name === value);
    if (!matches.length) throw missing();
    if (matches.length !== 1) throw ambiguous();
    check(matches[0], 'project.read');
    return matches[0];
  }
  function select(selectors, taskId) {
    if (selectors.length) {
      const [selected, ...rest] = selectors.map(find);
      if (rest.some(row => row.id !== selected.id)) throw badRequest('请求中的项目范围不一致。');
      return selected;
    }
    if (!multiple) return find(root.project.id);
    if (!taskId) throw ambiguous();
    // 兼容旧深链。只按当前身份可读的任务定位，显式指定项目时绝不跨库寻找。
    const matches = rows.filter(row => readable(row) && row.store.canReadTask(taskId));
    if (!matches.length) throw new AppError(404, 'task_not_found', '找不到这个任务。');
    if (matches.length !== 1) throw ambiguous();
    return matches[0];
  }
  function moveDraft(source, taskId, input) {
    if (!input || typeof input.targetProjectId !== 'string' || Object.keys(input).some(key => !['version','targetProjectId'].includes(key)))
      throw badRequest('请提供目标项目和当前任务版本。');
    const target = find(input.targetProjectId);
    const teamId = teams.teamId(source.id);
    if (!teamId || source.id === target.id || target.id !== input.targetProjectId || teams.teamId(target.id) !== teamId)
      throw badRequest('请选择同一工作区的其他项目。');
    check(source, 'task.create');
    check(target, 'task.create');
    return teams.taskLinks.move(source.store, target.store, taskId, input.version);
  }
  function resolveTaskLink(path) {
    const match = teams.taskLinks.resolve(path);
    const row = match && rows.find(item => item.id === match.projectId);
    if (!row || !readable(row) || !row.store.canReadTask(match.taskId))
      throw new AppError(404, 'task_not_found', '找不到这个任务或你无权访问。');
    return match;
  }
  function describe(row) {
    const teamAccess = check(row, 'project.read');
    if (teamAccess) return { ...row.store.project, access: teamAccess, teamId: teams.teamId(row.id),
      teamName: teams.teamName(row.id), canCreateProject: false };
    const access = row.store.access.enabled ? row.store.access.summary(groupIds) : undefined;
    const canCreateProject = !root.access.enabled || Boolean(access?.permissions.includes('member.manage') && access.permissions.includes('role.manage'));
    return { ...row.store.project, access, canCreateProject,
      ...(!access && { grantedOperations: ['project.read', 'task.create', 'mono.edit', 'workflow.manage'] }), ...(canAttach(row) ? { canAttach: true } : {}) };
  }
  function catalog(selectors = []) {
    const visible = selectors.length ? [select(selectors)] : rows.filter(readable);
    if (!visible.length) throw groupError ?? denied();
    const original = visible.find(row => row.mode === 'original');
    return { projects: visible.map(describe), legacyProjectId: original?.id ?? null, multiple };
  }
  function requireOwner(row) {
    const project = describe(row);
    if (!project.canCreateProject) throw denied();
    return project;
  }
  function save(source, payload, linking) {
    const owner = requireOwner(source);
    const input = parseContractInput(linking ? linkWorkspaceSchema : createWorkspaceSchema, payload);
    if (linking) {
      const target = requireOwner(find(input.targetProjectId));
      if (!target.managed || target.id === source.id) throw badRequest('请选择另一个新建的项目作为关联目标。');
    } else if (owner.access) {
      if (!owner.access.memberships.some(item => item.role === 'Owner' && item.groupId === input.ownerGroupId))
        throw new AppError(403, 'owner_required', '请选择本人在当前项目担任负责人的用户组。');
    } else if (input.ownerGroupId) throw badRequest('未启用用户组管理，不能指定负责人组。');

    function getSnapshot() {
      check(source, 'mono.edit');
      // 只接受来源库的原始上传，不能转授通过其他项目间接取得的资料。
      const imports = source.store.projectImports;
      const record = imports.list(subject).find(item => item.id === input.importId);
      if (!record?.canDisable) throw new AppError(403, 'import_forbidden', '只能关联本人上传且未停用的只读资料。');
      const snapshot = imports.snapshot(input.importId);
      if (snapshot.digest !== input.importDigest) throw new AppError(409, 'import_changed', '资料指纹不匹配，请重新核对。');
      return snapshot;
    }
    const result = directory.save({ issuer, sourceId: source.id, input, getSnapshot, initialize: initializeWorkspaceMono });
    const row = directory.list().find(item => item.id === result.id);
    return { project: describe(row), reused: result.reused };
  }
  function linkedImports(target) {
    check(target, 'project.read');
    return directory.links(target.id).flatMap(link => {
      const source = rows.find(row => row.id === link.sourceId);
      return source && readable(source) ? [{ ...link, imports: source.store.projectImports }] : [];
    });
  }
  return { multiple, select, check, moveDraft, resolveTaskLink, catalog, requireOwner, save, linkedImports, teamCatalog };
}

function createMethodCatalog(store) {
  const host = { installed: false, version: null, executionEnabled: false, message: '此项目未登记评测宿主，仅可登记人工方法。' };
  const adapter = { capabilities: async () => ({ host }) };
  const methods = new Set(workflowMethods().map(item => item.id));
  const profileReader = async id => {
    if (!methods.has(id)) throw new AppError(409, 'evaluation_unavailable', host.message);
    return currentEvaluationProfile(id, adapter);
  };
  const manager = createEvaluationManager({ store, adapter, profileReader });
  return { ...manager, async catalog() {
    const catalog = await manager.catalog();
    return { ...catalog, capabilities: catalog.capabilities.filter(item => methods.has(item.id)) };
  } };
}

// 新项目从空的工程登记开始。只装配当前库的服务，绝不透传原项目的代码目录、连接器或运行权限。
export function managedWorkspace(row, session) {
  const { store } = row;
  const { projectImports, contextSources } = workspaceMaterials(store, () => session.linkedImports(row));
  const knowledgeManager = createKnowledgeManager({ store, contextSources });
  const evaluationManager = createMethodCatalog(store);
  const reuseManager = createReuseManager({ store, contextSources, knowledgeManager, evaluationManager: null });
  const projectSetupManager = createProjectSetupManager({ store, methods: [], registry: {
    list: () => [], describe: () => { throw new AppError(404, 'registered_project_not_found', '本项目没有该工程配置。'); },
  } });
  const retrieval = createContextRetrieval({ targets: [], projectImports });
  const contextAssemblyManager = createContextAssemblyManager({ store, retrieval, contextSources, projectSetupManager, reuseManager });
  return { store, projectImports, contextSources, knowledgeManager, evaluationManager, reuseManager, projectSetupManager, contextAssemblyManager };
}
