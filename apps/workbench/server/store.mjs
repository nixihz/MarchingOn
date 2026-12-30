import { currentActor, requireVisible, visible, requirePermission } from './task-access.mjs';
import { createProjectAccessStore } from './project-access-store.mjs';
import { canDeleteLegacyTask } from '../contracts/project-access.ts';
import { taskStatuses } from '../contracts/work-records.ts';
import { createWorkspaceDirectory } from './workspace-directory-store.mjs';
import { createWorkRecords } from './work-records.mjs';
import { createMonoStore } from './mono-store.mjs';
import { openMysqlDatabase, resolveMysqlConfig } from './mysql-db.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { AppError, badRequest } from './errors.mjs';
import { createEngineeringStore } from './engineering-store.mjs';
import { createReleaseStore } from './release-store.mjs';
import { createFeedbackStore } from './feedback-store.mjs';
import { createExecutionStore } from './execution-store.mjs';
import { createKnowledgeStore } from './knowledge-store.mjs';
import { createProjectEvaluationStore } from './capability-maintenance.mjs';
import { createReuseStore } from './reuse-store.mjs';
import { createContextAssemblyStore, contextQueryDigest } from './context-assembly-store.mjs';
import { createProjectSetupStore } from './project-setup-store.mjs';
import { createProjectImportStore } from './project-import-store.mjs';
import { createAcceptanceStore } from './acceptance-store.mjs';
import { createProjectCheckStore } from './project-check-store.mjs';
import { createAcceptanceRepairStore } from './acceptance-repair-store.mjs';
import { createManualReleaseStore } from './manual-release-store.mjs';
import { createMcpTokenStore } from './mcp-token-store.mjs';
import { createQuiverReadbackStore } from './quiver-readback-store.mjs';
import { createDeliveryOutcomeStore } from './delivery-outcome-store.mjs';

const now = () => new Date().toISOString();
const taskFields = ['title', 'goal', 'acceptance', 'owner', 'source'];
const limits = { title: 200, goal: 10000, acceptance: 10000, owner: 200, source: 2000, notes: 10000, artifactVersion: 500, question: 2000, context: 10000, answer: 10000, resolvedBy: 200 };
const statuses = new Set(taskStatuses);
const activeRunStatuses = new Set(['queued', 'running']);
const terminalRunStatuses = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function object(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('请求必须是 JSON 对象。');
  if (Object.keys(input).some(key => !allowed.includes(key))) throw badRequest('请求包含不支持的字段。');
}

function text(input, field, { required = false, fallback = '' } = {}) {
  const value = input[field];
  if (value === undefined && !required) return fallback;
  if (typeof value !== 'string') throw badRequest(`${field} 必须是文字。`);
  const clean = value.trim();
  if (required && !clean) throw badRequest(`${field} 不能为空。`);
  if (clean.length > (limits[field] ?? 2000)) throw badRequest(`${field} 内容过长。`);
  if (clean.includes('\u0000')) throw badRequest(`${field} 含有无效字符。`);
  return clean;
}

function expectedVersion(payload) {
  if (!Number.isSafeInteger(payload.version) || payload.version < 1) throw badRequest('version 必须是有效的任务修订号。');
}

function event(type, message) {
  return { id: randomUUID(), type, message, createdAt: now() };
}

function presentTask(task) {
  return {
    ...task,
    evidence: task.evidence.map(item => ({ ...item, stale: item.scopeVersion !== task.scopeVersion })),
    decisions: task.decisions.map(item => ({ ...item, stale: item.scopeVersion !== task.scopeVersion })),
  };
}

export function openStore(options) {
  return openProjectStore(options, null);
}

// 每个业务库只有一个项目。只有实例目录可以打开子库，子库没有隐含的代码目录。
function openProjectStore({ dbPath, mysqlConfig = null, projectRoot, projectName = 'MarchingOn', accessConfig = null }, managed) {
  if (!managed && !projectRoot) throw new Error('projectRoot 必须由服务配置指定。');
  const config = resolveMysqlConfig(mysqlConfig ?? dbPath);
  const targetDatabase = managed?.database ?? config.database;
  const db = openMysqlDatabase({
    config,
    database: targetDatabase,
    createDatabase: !managed || Boolean(managed.create),
    exclusiveCreate: Boolean(managed?.create),
    mustExist: Boolean(managed && !managed.create),
  });
  const schemaVersion = db.getSchemaVersion();
  if (schemaVersion > 12) {
    db.close();
    throw new Error('数据库版本高于当前应用，请使用对应版本的软件。');
  }
  const rootPath = managed ? '' : resolve(projectRoot);
  const rows = db.tableExists('projects')
    ? db.prepare('SELECT id, name, root_path AS rootPath FROM projects').all() : [];
  let [storedProject] = rows;
  if (rows.length > 1 || (schemaVersion >= 10 && !storedProject) || (managed && !managed.create && (!storedProject || schemaVersion !== 10 ||
      storedProject.id !== managed.id || storedProject.name !== managed.name))) {
    db.close();
    throw new Error('项目库与实例目录不匹配，请检查项目数据和备份。');
  }
  if (storedProject && storedProject.rootPath !== rootPath) {
    db.close();
    throw new Error('此数据库已绑定其他项目目录；请使用对应配置或独立数据库。');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id VARCHAR(191) PRIMARY KEY, name VARCHAR(255) NOT NULL, root_path VARCHAR(512) NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS tasks (
      seq_id BIGINT NOT NULL AUTO_INCREMENT,
      id VARCHAR(191) PRIMARY KEY, project_id VARCHAR(191) NOT NULL,
      version INT NOT NULL, updated_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      task_number BIGINT GENERATED ALWAYS AS (CAST(JSON_UNQUOTE(JSON_EXTRACT(data, '$.taskNumber')) AS UNSIGNED)) STORED,
      UNIQUE KEY uk_tasks_seq (seq_id),
      UNIQUE KEY task_number (task_number),
      FOREIGN KEY (project_id) REFERENCES projects(id)
    );
    CREATE TABLE IF NOT EXISTS task_creation_requests (
      request_id VARCHAR(191) PRIMARY KEY, fingerprint VARCHAR(191) NOT NULL, task_id VARCHAR(191) NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
    CREATE TABLE IF NOT EXISTS bundles (
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL,
      created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
    CREATE TABLE IF NOT EXISTS runs (
      id VARCHAR(191) PRIMARY KEY, task_id VARCHAR(191) NOT NULL,
      request_id VARCHAR(191) NOT NULL UNIQUE, status VARCHAR(64) NOT NULL,
      owner_pid BIGINT NOT NULL, created_at VARCHAR(64) NOT NULL, data LONGTEXT NOT NULL,
      active_lock TINYINT GENERATED ALWAYS AS (IF(status IN ('queued', 'running'), 1, NULL)) VIRTUAL,
      UNIQUE KEY one_active_run (active_lock),
      FOREIGN KEY (task_id) REFERENCES tasks(id)
    );
  `);
  const missingTasks = db.prepare(`SELECT id, data FROM tasks WHERE task_number IS NULL
    ORDER BY JSON_UNQUOTE(JSON_EXTRACT(data, '$.createdAt')), seq_id`).all();
  if (missingTasks.length) {
    db.exec('BEGIN IMMEDIATE');
    try {
      let nextNumber = db.prepare('SELECT COALESCE(MAX(task_number), 99) AS maxNum FROM tasks').get().maxNum;
      for (const row of missingTasks) {
        nextNumber += 1;
        const parsed = JSON.parse(row.data);
        parsed.taskNumber = nextNumber;
        db.prepare('UPDATE tasks SET data = ? WHERE id = ?').run(JSON.stringify(parsed), row.id);
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  if (!storedProject) {
    storedProject = { id: managed?.id ?? randomUUID(), name: managed?.name ?? projectName, rootPath };
    db.prepare('INSERT INTO projects(id, name, root_path) VALUES (?, ?, ?)').run(storedProject.id, storedProject.name, rootPath);
  }
  const project = { ...storedProject, ...(managed ? { managed: true } : {}) };

  const nextLocalNumber = () => db.prepare('SELECT COALESCE(MAX(task_number), 99) + 1 AS number FROM tasks').get().number;
  const links = () => managed?.taskLinks ?? store.workspaces?.teams.taskLinks;
  const belongs = id => links()?.belongs(project.id, id) ?? true;
  function present(task) {
    return { ...presentTask(task), ...links()?.address(project.id, task.id) };
  }
  function rawTask(id) {
    const row = db.prepare('SELECT data FROM tasks WHERE id = ?').get(id);
    return requireVisible(row && belongs(id) && JSON.parse(row.data));
  }

  function taskCreationInput(payload, setupId) {
    object(payload, ['projectId', 'requestId', ...taskFields]);
    if (payload.projectId !== project.id) throw badRequest('请选择已登记的本地项目。');
    const fields = Object.fromEntries(taskFields.map(field => [field, text(payload, field, { required: field === 'title' })]));
    const { requestId } = payload;
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(requestId)))
      throw badRequest('requestId 必须是 8–128 位的唯一请求标识。');
    return { fields, request: requestId === undefined ? null : {
      id: requestId, fingerprint: digest({ projectId: project.id, setupId: setupId ?? null, fields }),
    } };
  }

  function createdTask(request) {
    if (!request) return null;
    const row = db.prepare('SELECT fingerprint, task_id FROM task_creation_requests WHERE request_id = ?').get(request.id);
    if (!row) return null;
    const existing = rawTask(row.task_id);
    if (row.fingerprint !== request.fingerprint)
      throw new AppError(409, 'request_id_conflict', '这个请求标识已经用于其他任务草稿输入。');
    return present(existing);
  }

  function mutate(id, payload, change) {
    expectedVersion(payload);
    const ownsTransaction = !db.isTransaction;
    if (ownsTransaction) db.exec('BEGIN IMMEDIATE');
    try {
      requirePermission('task.create');
      const task = rawTask(id);
      if (task.version !== payload.version) throw new AppError(409, 'version_conflict', '任务已被更新，请刷新后再保存；你的修改尚未覆盖服务器记录。');
      change(task);
      task.version += 1;
      task.updatedAt = now();
      const changed = db.prepare('UPDATE tasks SET version = ?, updated_at = ?, data = ? WHERE id = ? AND version = ?')
        .run(task.version, task.updatedAt, JSON.stringify(task), id, payload.version);
      if (changed.changes !== 1) throw new AppError(409, 'version_conflict', '任务已被更新，请刷新后再保存。');
      if (ownsTransaction) db.exec('COMMIT');
      return present(task);
    } catch (error) {
      if (ownsTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function rawBundle(taskId, id) {
    const row = db.prepare('SELECT data FROM bundles WHERE id = ? AND task_id = ?').get(id, taskId);
    if (!row) throw new AppError(404, 'bundle_not_found', '找不到这个上下文包。');
    return JSON.parse(row.data);
  }

  function rawRun(id) {
    const row = db.prepare('SELECT data FROM runs WHERE id = ?').get(id);
    if (!row) throw new AppError(404, 'run_not_found', '找不到这次运行。');
    return JSON.parse(row.data);
  }

  function presentBundle(bundle) {
    const task = rawTask(bundle.taskId);
    return { ...bundle, stale: bundle.scopeVersion !== task.scopeVersion
      || Boolean(bundle.assembly && bundle.assembly.taskQueryDigest !== contextQueryDigest(task)) };
  }

  function runRequestDigest(taskId, payload) {
    return digest({ taskId, version: payload.version, bundleId: payload.bundleId, role: payload.role, parentRunId: payload.parentRunId ?? null,
      ...(payload.hostId ? { hostId: payload.hostId } : {}) });
  }

  function hasBundleResult(run, taskId, bundle, role) {
    return run.taskId === taskId && run.bundleId === bundle.id && run.bundleDigest === bundle.digest
      && run.scopeVersion === bundle.scopeVersion && run.role === role && run.status === 'succeeded' && Boolean(run.result);
  }

  function reviewParent(taskId, bundle, id) {
    if (!id) throw badRequest('请先选择一项成功的分析结果。');
    const parent = rawRun(id);
    if (!hasBundleResult(parent, taskId, bundle, 'analyst'))
      throw badRequest('独立检查必须引用同一范围、同一上下文包中成功的分析运行。');
    return parent;
  }

  function assertReviewInputCurrent(run) {
    const bundle = presentBundle(rawBundle(run.taskId, run.bundleId));
    const task = rawTask(run.taskId);
    if (task.status === 'archived') throw new AppError(409, 'task_archived', '任务已归档，不能继续试点检查。');
    if (bundle.stale || bundle.digest !== run.bundleDigest || bundle.scopeVersion !== run.scopeVersion)
      throw new AppError(409, 'bundle_stale', '任务范围或上下文已变化，本次检查不能作为当前结果。');
    return reviewParent(run.taskId, bundle, run.parentRunId).result;
  }

  function presentRun(run) {
    const { ownerPid, requestFingerprint, ...visible } = run;
    return { ...visible, stale: run.scopeVersion !== rawTask(run.taskId).scopeVersion };
  }

  function saveRun(run) {
    db.prepare('UPDATE runs SET status = ?, data = ? WHERE id = ?').run(run.status, JSON.stringify(run), run.id);
    return presentRun(run);
  }

  function adoptBinding(id, payload) {
    return mutate(id, payload, task => {
      const revision = store.projectSetups.revision(payload.revisionId);
      const nextBinding = { setupId: revision.setupId, revisionId: revision.id,
        revision: revision.number, configDigest: revision.configDigest };
      task.events.push({ ...event('project.config.adopted',
        `项目配置由版本 ${task.projectBinding.revision} 更新为 ${revision.number}：${payload.reason}`),
      previousBinding: structuredClone(task.projectBinding), nextBinding: structuredClone(nextBinding),
      reason: payload.reason, requestId: payload.requestId });
      if (digest(store.projectSetups.revision(task.projectBinding.revisionId).config.engineering.projectChecks ?? [])
        !== digest(revision.config.engineering.projectChecks ?? [])) task.scopeVersion++;
      task.projectBinding = nextBinding;
    });
  }

  const store = {
    project,
    ping() { return db.ping(); },
    close() { store.workspaces?.close(); db.close(); },
    movableDraft(id, version) {
      const task = rawTask(id);
      expectedVersion({ version });
      if (task.version !== version) throw new AppError(409, 'version_conflict', '任务已更新，请刷新后再移动。');
      // 关联记录与工程配置只属于原项目，移动普通草稿时不能遗留关联或转授读取权限。
      const tables = db.prepare(`SELECT table_name AS name FROM information_schema.columns
        WHERE table_schema = DATABASE() AND column_name = 'task_id'
        AND table_name NOT IN ('task_creation_requests', 'team_task_numbers')`).all();
      if (task.visibility !== 'private' || task.createdBy !== currentActor() || task.status !== 'draft' ||
        task.projectBinding || task.workOnly || task.events.some(e => !['task.created','task.updated','task.moved'].includes(e.type)) ||
        store.mono.listBranches().some(branch => branch.taskId === id) ||
        tables.some(({ name }) => db.prepare(`SELECT 1 FROM \`${name.replaceAll('`', '``')}\` WHERE task_id=? LIMIT 1`).get(id)))
        throw new AppError(409, 'task_not_movable', '只能移动本人尚未关联项目资料、工作记录或执行记录的个人草稿。');
      return task;
    },
    stageDraft(task) {
      const prior = db.prepare('SELECT task_number AS number FROM tasks WHERE id=?').get(task.id);
      const number = prior?.number ?? nextLocalNumber();
      const moved = { ...task, projectId: project.id, taskNumber: number, version: task.version + 1, updatedAt: now(),
        events: [...task.events, { ...event('task.moved', '在工作区内调整所属项目。'), from: task.projectId, to: project.id }] };
      db.prepare(`INSERT INTO tasks (id, project_id, version, updated_at, data) VALUES (?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE version=VALUES(version), updated_at=VALUES(updated_at), data=VALUES(data)`)
        .run(task.id, project.id, moved.version, moved.updatedAt, JSON.stringify(moved));
    },
    taskIdentities() {
      return db.prepare('SELECT id FROM tasks ORDER BY task_number').all();
    },
    canReadTask(id, { allowUnknown = false } = {}) {
      const row = db.prepare('SELECT data FROM tasks WHERE id = ?').get(id);
      if (!row) return allowUnknown;
      const parsed = JSON.parse(row.data);
      return belongs(id) && visible({ visibility: parsed.visibility, createdBy: parsed.createdBy, deletedAt: parsed.deletedAt });
    },
    listTasks() {
      return db.prepare('SELECT data FROM tasks ORDER BY updated_at DESC, id DESC').all().map(row => JSON.parse(row.data)).filter(task => visible(task) && belongs(task.id)).map(present);
    },
    getTask(id) { return present(rawTask(id)); },
    listProjectBundles() {
      return db.prepare('SELECT data FROM bundles ORDER BY created_at DESC, id DESC').all()
        .map(row => JSON.parse(row.data)).filter(record => store.canReadTask(record.taskId)).map(presentBundle);
    },
    listProjectRuns() {
      return db.prepare('SELECT data FROM runs ORDER BY created_at DESC, id DESC').all()
        .map(row => JSON.parse(row.data)).filter(record => store.canReadTask(record.taskId)).map(presentRun);
    },
    listBundleSourceReferences(sourceId) {
      return this.listProjectBundles().flatMap(bundle => bundle.sources.filter(source => source.id === sourceId)
        .map(source => ({ taskId: bundle.taskId, bundleId: bundle.id, bundleCreatedAt: bundle.createdAt,
          sourceId: source.id, savedSha256: source.sha256, path: source.path, scopeStale: bundle.stale })));
    },
    hasActiveRun() {
      return Boolean(db.prepare("SELECT id FROM runs WHERE status IN ('queued', 'running') LIMIT 1").get());
    },
    projectConfigActivity(taskId, { ownClaimsOnly = false } = {}) {
      rawTask(taskId);
      const reasons = [];
      if (db.prepare("SELECT id FROM runs WHERE task_id=? AND status IN ('queued','running') LIMIT 1").get(taskId))
        reasons.push('任务的 Agent 分析仍在排队或运行。');
      if (db.prepare("SELECT id FROM engineering_operations WHERE task_id=? AND status IN ('queued','running') LIMIT 1").get(taskId))
        reasons.push('任务的工程操作仍在排队或运行。');
      if (db.prepare("SELECT id FROM execution_attempts WHERE task_id=? AND status IN ('queued','running','unknown') LIMIT 1").get(taskId))
        reasons.push('任务的跨项目执行尚未完成或结果未知。');
      const claim = store.engineering.claims.blocking();
      if (claim && (!ownClaimsOnly || claim.taskId === taskId))
        reasons.push('仍有工程执行占用，须先取得完成或停止回执。');
      return reasons;
    },
    adoptProjectBinding(id, payload, previousBinding, preparation = null) {
      object(payload, ['version', 'revisionId', 'reason', 'requestId']);
      expectedVersion(payload);
      if (!preparation) throw new AppError(409, 'setup_commit_unverified', '任务采用配置缺少本次完成核验的一次性提交凭据。');
      const result = store.projectSetups.recordAdoption({ taskId: id, input: payload, previousBinding,
        ...preparation },
      digest({ action: 'adopt-task-config', taskId: id, ...payload }));
      return { ...store.getTask(id), reused: result.reused };
    },
    findCreatedTask(payload, setupId) {
      return payload.requestId === undefined ? null : createdTask(taskCreationInput(payload, setupId).request);
    },
    createTask(payload, { projectBinding = null, workOnly = false, inheritActive = false, expectedState = null, requestedSetupId } = {}) {
      const { fields, request } = taskCreationInput(payload, requestedSetupId);
      return store.projectSetups.atomic(() => {
        requirePermission('task.create');
        const prior = createdTask(request);
        if (prior) return prior;
        // 保留库内编号和旧索引，工作区编号由目录独立分配。
        const taskNumber = nextLocalNumber();
        const stamp = now();
        const task = {
          id: randomUUID(), taskNumber, projectId: project.id, ...fields,
          ...(workOnly ? { workOnly: true } : {}),
          ...(currentActor() ? { createdBy: currentActor(), visibility: 'private', participants: [currentActor()] } : {}),
          status: 'draft', version: 1, scopeVersion: 1, createdAt: stamp, updatedAt: stamp,
          contexts: [], evidence: [], decisions: [], inspection: null,
          events: [event('task.created', '创建任务草稿。')],
        };
        if (projectBinding) {
          store.projectSetups.assertState(projectBinding.setupId, expectedState ?? store.projectSetups.state(projectBinding.setupId));
          let revision = store.projectSetups.revision(projectBinding.revisionId);
          const setup = store.projectSetups.get(projectBinding.setupId);
          if (inheritActive && setup?.status === 'active') {
            const activeRevision = store.projectSetups.revision(setup.activeRevisionId);
            if (activeRevision.configDigest === revision.configDigest) {
              revision = activeRevision;
              projectBinding = { setupId: revision.setupId, revisionId: revision.id, revision: revision.number, configDigest: revision.configDigest };
            }
          }
          if (!setup || setup.status !== 'active' || setup.activeRevisionId !== revision.id
            || revision.setupId !== projectBinding.setupId || revision.number !== projectBinding.revision
            || revision.configDigest !== projectBinding.configDigest)
            throw new AppError(409, 'setup_version_conflict', '项目接入版本已变化，请刷新后重新创建任务。');
          const refs = revision.config.engineering.projectChecks ?? [];
          if (refs.length) store.projectChecks.assertRefs(revision.setupId, refs);
          task.projectBinding = structuredClone(projectBinding);
          task.events.push(event('project.inherited', `继承项目 ${revision.setupId} 的接入版本 ${revision.number}。`));
        }
        db.prepare('INSERT INTO tasks(id, project_id, version, updated_at, data) VALUES (?, ?, ?, ?, ?)')
          .run(task.id, project.id, task.version, stamp, JSON.stringify(task));
        if (request) db.prepare('INSERT INTO task_creation_requests(request_id, fingerprint, task_id) VALUES (?, ?, ?)')
          .run(request.id, request.fingerprint, task.id);
        links()?.allocate(project.id, task.id);
        return present(task);
      });
    },
    deleteTask(id, payload, activity = [], { groupIds = [], appOwner = false } = {}) {
      object(payload, ['version']);
      mutate(id, payload, task => {
        const legacy = task.visibility === undefined || task.visibility === 'legacy';
        const own = task.visibility === 'private' && task.createdBy === currentActor();
        const team = legacy && store.workspaces?.teams.teamId(project.id);
        const fallback = legacy && !team && !managed && !store.access.enabled && appOwner;
        if (!currentActor() || (!own && !fallback && !(legacy && (team || store.access.enabled))))
          throw new AppError(404, 'task_not_found', '找不到这个任务。');
        // 未配置组授权时常规权限检查会放行，不能据此认定管理员。
        if (team) requirePermission('role.manage');
        else if (legacy && !fallback && !canDeleteLegacyTask(store.access.summary(groupIds)))
          throw new AppError(403, 'project_forbidden', '仅项目负责人可删除原工作台历史任务。');
        const blockers = [...activity, ...store.projectConfigActivity(id, { ownClaimsOnly: true })];
        if (store.mono.listBranches().some(branch => branch.taskId === id && branch.status === 'open'))
          blockers.push('请先合并或放弃关联的知识分支。');
        if (blockers.length) throw new AppError(409, 'task_busy', `暂时无法删除任务。${blockers.join(' ')}`);
        task.deletedAt = now();
        const message = fallback ? '应用所有者删除原工作台历史任务。' : legacy ? '项目负责人删除原工作台历史任务。' : '创建人删除个人任务。';
        task.events.push({ ...event('task.deleted', message), actor: currentActor() });
      });
      return { deleted: true };
    },
    patchTask(id, payload) {
      object(payload, ['version', ...taskFields, 'status']);
      if (Object.keys(payload).length === 1) throw badRequest('没有可保存的修改。');
      const fields = Object.fromEntries(taskFields.filter(field => Object.hasOwn(payload, field))
        .map(field => [field, text(payload, field, { required: field === 'title' })]));
      if (Object.hasOwn(payload, 'status')) {
        if (!statuses.has(payload.status)) throw badRequest('不支持这个任务状态。');
        fields.status = payload.status;
      }
      return mutate(id, payload, task => {
        const scopeChanged = ['goal', 'acceptance'].some(key => Object.hasOwn(fields, key) && task[key] !== fields[key]);
        Object.assign(task, fields);
        if (scopeChanged) task.scopeVersion += 1;
        task.events.push(event('task.updated', scopeChanged ? '更新目标或验收；历史证据与决定需要重新核实。' : '更新任务信息。'));
      });
    },
    addContext(id, payload) {
      object(payload, ['version', 'title', 'source', 'notes']);
      const context = {
        id: randomUUID(), title: text(payload, 'title', { required: true }),
        source: text(payload, 'source', { required: true }), notes: text(payload, 'notes'), createdAt: now(),
      };
      return mutate(id, payload, task => {
        task.contexts.push(context);
        task.scopeVersion += 1;
        task.events.push(event('context.added', `补充上下文「${context.title}」；历史证据与决定需要重新核实。`));
      });
    },
    deleteContext(id, contextId, payload) {
      object(payload, ['version']);
      return mutate(id, payload, task => {
        const context = task.contexts.find(item => item.id === contextId);
        if (!context) throw new AppError(404, 'context_not_found', '找不到这条上下文。');
        task.contexts = task.contexts.filter(item => item.id !== contextId);
        task.scopeVersion += 1;
        task.events.push(event('context.removed', `移除上下文「${context.title}」；历史证据与决定需要重新核实。`));
      });
    },
    addEvidence(id, payload) {
      object(payload, ['version', 'title', 'source', 'artifactVersion', 'result', 'notes']);
      if (!['pass', 'fail', 'unverified'].includes(payload.result)) throw badRequest('请选择有效的证据结果。');
      const evidence = {
        id: randomUUID(), title: text(payload, 'title', { required: true }),
        source: text(payload, 'source', { required: true }), artifactVersion: text(payload, 'artifactVersion', { required: true }),
        result: payload.result, notes: text(payload, 'notes'), origin: 'manual', createdAt: now(),
      };
      return mutate(id, payload, task => {
        task.evidence.push({ ...evidence, scopeVersion: task.scopeVersion });
        task.events.push(event('evidence.added', `人工登记证据「${evidence.title}」，不代表自动验证或交付完成。`));
      });
    },
    addDecision(id, payload) {
      object(payload, ['version', 'question', 'context']);
      const decision = {
        id: randomUUID(), question: text(payload, 'question', { required: true }),
        context: text(payload, 'context'), answer: null, resolvedBy: null, resolvedAt: null, createdAt: now(),
      };
      return mutate(id, payload, task => {
        task.decisions.push({ ...decision, scopeVersion: task.scopeVersion });
        task.events.push(event('decision.added', `提出待决定事项「${decision.question}」。`));
      });
    },
    resolveDecision(id, decisionId, payload) {
      object(payload, ['version', 'answer', 'resolvedBy']);
      const answer = text(payload, 'answer', { required: true });
      const resolvedBy = text(payload, 'resolvedBy', { required: true });
      return mutate(id, payload, task => {
        const decision = task.decisions.find(item => item.id === decisionId);
        if (!decision) throw new AppError(404, 'decision_not_found', '找不到这条决定。');
        if (decision.answer !== null) throw new AppError(409, 'decision_resolved', '已有决定不能覆盖，请创建新的决定事项。');
        if (decision.scopeVersion !== task.scopeVersion) throw new AppError(409, 'decision_stale', '任务范围已经变化，请基于当前范围创建新的决定事项。');
        Object.assign(decision, { answer, resolvedBy, resolvedAt: now() });
        task.events.push(event('decision.resolved', `${resolvedBy} 记录了决定「${decision.question}」。`));
      });
    },
    recordInspection(id, payload) {
      object(payload, ['version', 'inspection']);
      return mutate(id, payload, task => {
        task.inspection = payload.inspection;
        task.events.push(event('code.inspected', payload.inspection.status === 'ok' ? '读取实际 Git 状态；代码检查不代表运行环境或 Agent 已就绪。' : '代码检查未完成，保留未知状态。'));
      });
    },
    createBundle(taskId, payload, sources, { assembly = null, warnings = [] } = {}) {
      object(payload, ['version', 'sourceIds']);
      if (!Array.isArray(payload.sourceIds) || !payload.sourceIds.length || new Set(payload.sourceIds).size !== payload.sourceIds.length) throw badRequest('请选择有效资料。');
      if (!Array.isArray(sources) || sources.length !== payload.sourceIds.length
        || sources.some(source => !payload.sourceIds.includes(source.id) || typeof source.content !== 'string' || !source.sha256)) throw badRequest('上下文快照缺少所选资料。');
      let bundle;
      const task = mutate(taskId, payload, current => {
        const taskSnapshot = { title: current.title, goal: current.goal, acceptance: current.acceptance, contexts: current.contexts };
        bundle = {
          id: randomUUID(), taskId, taskVersion: current.version, scopeVersion: current.scopeVersion,
          createdAt: now(), taskSnapshot, sources,
          digest: digest({ taskSnapshot, sources, ...(assembly ? { assembly } : {}) }),
          ...(assembly ? { assembly } : {}),
          warnings: [
            '资料内容尚需负责人核实；来源存在与指纹一致不表示知识完整或正确。',
            ...(current.contexts.length ? ['手工上下文引用只保存已登记内容，没有自动抓取引用目标。'] : ['尚未补充任务专属上下文。']),
            ...warnings,
          ],
        };
        db.prepare('INSERT INTO bundles(id, task_id, created_at, data) VALUES (?, ?, ?, ?)')
          .run(bundle.id, taskId, bundle.createdAt, JSON.stringify(bundle));
        current.events.push(event('bundle.created', `保存上下文包，包含 ${sources.length} 份资料快照。`));
      });
      return { task, bundle: presentBundle(bundle) };
    },
    getBundle(taskId, id) { return presentBundle(rawBundle(taskId, id)); },
    listBundles(taskId) {
      rawTask(taskId);
      return db.prepare('SELECT data FROM bundles WHERE task_id = ? ORDER BY created_at DESC, id DESC').all(taskId)
        .map(row => presentBundle(JSON.parse(row.data)));
    },
    findRunRequest(taskId, payload) {
      object(payload, ['version', 'bundleId', 'role', 'requestId', 'parentRunId', 'hostId']);
      if (payload.hostId !== undefined && (payload.role !== 'reviewer' || payload.hostId !== 'claude-code'))
        throw badRequest('仅独立方案检查可指定 Claude Code 试点宿主。');
      expectedVersion(payload);
      if (typeof payload.bundleId !== 'string' || !payload.bundleId.trim()) throw badRequest('请先选择上下文包。');
      if (!['analyst', 'reviewer'].includes(payload.role)) throw badRequest('请选择任务分析或独立方案检查角色。');
      if (payload.parentRunId !== undefined && typeof payload.parentRunId !== 'string') throw badRequest('关联运行标识无效。');
      if (typeof payload.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(payload.requestId)) throw badRequest('requestId 必须是 8–128 位的唯一请求标识。');
      const row = db.prepare('SELECT data FROM runs WHERE request_id = ?').get(payload.requestId);
      if (!row) return null;
      const run = JSON.parse(row.data);
      const fingerprint = runRequestDigest(taskId, payload);
      if (run.requestFingerprint !== fingerprint) throw new AppError(409, 'request_id_conflict', '这个请求标识已经用于其他输入，请为新运行使用新的标识。');
      return { task: present(rawTask(taskId)), run: presentRun(run), reused: true };
    },
    createRun(taskId, payload, { hostVersion = null, skillVersion = '1.0.0', runtimeFingerprint = null, ownerPid = process.pid } = {}) {
      const existing = this.findRunRequest(taskId, payload);
      if (existing) return existing;
      if (!['analyst', 'reviewer'].includes(payload.role)) throw badRequest('请选择任务分析或独立方案检查角色。');
      if (typeof payload.bundleId !== 'string') throw badRequest('请先选择上下文包。');
      if (payload.parentRunId !== undefined && typeof payload.parentRunId !== 'string') throw badRequest('关联运行标识无效。');
      if (payload.role === 'analyst' && payload.parentRunId) throw badRequest('分析运行不能引用其他运行作为检查对象。');
      let run;
      const task = mutate(taskId, payload, current => {
        if (!current.goal.trim() || !current.acceptance.trim()) throw badRequest('请先补充目标和验收条件。');
        if (current.status === 'archived') throw new AppError(409, 'task_archived', '请先恢复归档任务，再启动分析。');
        const bundle = rawBundle(taskId, payload.bundleId);
        if (bundle.scopeVersion !== current.scopeVersion) throw new AppError(409, 'bundle_stale', '任务范围已经变化，请重建上下文包。');
        if (!bundle.taskSnapshot.goal.trim() || !bundle.taskSnapshot.acceptance.trim()) throw badRequest('上下文包缺少目标或验收条件，请重新打包。');
        if (payload.role === 'reviewer') reviewParent(taskId, bundle, payload.parentRunId);
        if (payload.hostId === 'claude-code') {
          if (!runtimeFingerprint || !hostVersion) throw new AppError(409, 'pilot_unavailable', 'Claude Code 的执行配置尚未核实。');
          if (current.projectBinding || store.reuse.instanceForTask(taskId))
            throw new AppError(409, 'pilot_task_pinned', '此任务已继承项目或模板配置，不可切换到 Claude Code 试点。');
        }
        if (db.prepare("SELECT id FROM runs WHERE status IN ('queued', 'running') LIMIT 1").get())
          throw new AppError(409, 'run_active', '本地已有运行进行中，请等待或停止它后再开始。');
        store.evaluation.assertNoActive();
        const stamp = now();
        run = {
          id: randomUUID(), taskId, bundleId: bundle.id, bundleDigest: bundle.digest,
          scopeVersion: bundle.scopeVersion, role: payload.role, requestId: payload.requestId,
          parentRunId: payload.parentRunId ?? null, status: 'queued', createdAt: stamp,
          startedAt: null, finishedAt: null, hostId: payload.hostId ?? 'codex', hostVersion, skillVersion, hostThreadId: null,
          ...(runtimeFingerprint ? { runtimeFingerprint } : {}),
          error: null, result: null, usage: null, ownerPid,
          requestFingerprint: runRequestDigest(taskId, payload),
          events: [event('run.queued', '运行已登记，等待本机分析宿主。')],
        };
        if (current.projectBinding) run.projectBinding = structuredClone(current.projectBinding);
        db.prepare('INSERT INTO runs(id, task_id, request_id, status, owner_pid, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(run.id, taskId, run.requestId, run.status, ownerPid, stamp, JSON.stringify(run));
        current.events.push(event('run.created', payload.role === 'reviewer' ? '登记独立方案检查运行。' : '登记任务分析运行。'));
      });
      return { task, run: presentRun(run), reused: false };
    },
    getRun(taskId, runId) {
      const run = rawRun(runId);
      if (run.taskId !== taskId) throw new AppError(404, 'run_not_found', '找不到这次运行。');
      return presentRun(run);
    },
    resolveReviewedPlan(task, bundle, reviewRunId) {
      const review = this.getRun(task.id, reviewRunId);
      if (!hasBundleResult(review, task.id, bundle, 'reviewer'))
        throw new AppError(409, 'implementation_review_invalid', '请选择与本次任务范围和上下文包一致的成功独立检查。');
      const analysis = reviewParent(task.id, bundle, review.parentRunId);
      const decisions = task.decisions.filter(decision => decision.scopeVersion === bundle.scopeVersion)
        .map(({ id, question, context, answer, resolvedBy, resolvedAt }) => ({ id, question, context, answer, resolvedBy, resolvedAt }));
      if (decisions.some(decision => decision.answer === null))
        throw new AppError(409, 'implementation_decisions_pending', '当前范围还有待决定事项，请先记录答复，再继续此方案。');
      return {
        reference: {
          analysisRunId: analysis.id, analysisResultDigest: digest(analysis.result),
          reviewRunId: review.id, reviewResultDigest: digest(review.result),
          decisionIds: decisions.map(decision => decision.id), decisionsDigest: digest(decisions),
        },
        input: {
          analysis: { runId: analysis.id, result: analysis.result },
          review: { runId: review.id, result: review.result },
          decisions,
        },
      };
    },
    getRunById(runId) { return presentRun(rawRun(runId)); },
    currentPilotReviewParent(runId) { return assertReviewInputCurrent(rawRun(runId)); },
    ownsRun(runId, pid = process.pid) { return rawRun(runId).ownerPid === pid; },
    listRuns(taskId) {
      rawTask(taskId);
      return db.prepare('SELECT data FROM runs WHERE task_id = ? ORDER BY created_at DESC, id DESC').all(taskId)
        .map(row => presentRun(JSON.parse(row.data)));
    },
    updateRun(runId, patch) {
      object(patch, ['status', 'startedAt', 'finishedAt', 'hostVersion', 'hostThreadId', 'error', 'result', 'usage']);
      db.exec('BEGIN IMMEDIATE');
      try {
        const run = rawRun(runId);
        if (!activeRunStatuses.has(run.status)) throw new AppError(409, 'run_finished', '运行已经结束，结果不能覆盖。');
        if (patch.status && !['running', ...terminalRunStatuses].includes(patch.status)) throw badRequest('运行状态转换无效。');
        if (patch.status === 'succeeded') {
          if (!patch.result) throw badRequest('成功运行必须包含结果。');
          if (run.hostId === 'claude-code') assertReviewInputCurrent(run);
        }
        Object.assign(run, patch);
        if (run.status === 'running' && !run.startedAt) run.startedAt = now();
        if (terminalRunStatuses.has(run.status) && !run.finishedAt) run.finishedAt = now();
        const result = saveRun(run);
        db.exec('COMMIT');
        return result;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    appendRunEvent(runId, entry) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const run = rawRun(runId);
        if (activeRunStatuses.has(run.status)) {
          const safeType = typeof entry.type === 'string' ? entry.type.slice(0, 100) : 'run.event';
          const safeMessage = typeof entry.message === 'string' ? entry.message.slice(0, 500) : '';
          if (run.events.length < 200) run.events.push(event(safeType, safeMessage));
          saveRun(run);
        }
        db.exec('COMMIT');
        return presentRun(run);
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    recoverRuns({ isAlive = pid => {
      try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
    } } = {}) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const recovered = [];
        const rows = db.prepare("SELECT data FROM runs WHERE status IN ('queued', 'running')").all();
        for (const row of rows) {
          const run = JSON.parse(row.data);
          if (isAlive(run.ownerPid)) continue;
          run.events.push(event('run.interrupted', '此前服务已停止；运行中断，未自动重跑。'));
          run.status = 'interrupted';
          run.error = '服务中断后无法确认完整执行结果，请核对已有记录后显式重跑。';
          run.finishedAt = now();
          recovered.push(saveRun(run));
        }
        db.exec('COMMIT');
        return recovered;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  store.acceptance = createAcceptanceStore({ rawTask, mutate });
  store.acceptanceRepairs = createAcceptanceRepairStore({ db, getTask: id => store.getTask(id) });
  store.engineering = createEngineeringStore({ db, rawTask });
  store.release = createReleaseStore({ db, rawTask });
  store.manualRelease = createManualReleaseStore({ db, mutate, getTask: id => store.getTask(id) });
  store.work = createWorkRecords({ db, store, mutate });
  store.mcpTokens = createMcpTokenStore(db);
  store.quiverReadback = createQuiverReadbackStore({ db, mutate, getTask: id => store.getTask(id) });
  store.deliveryOutcomes = createDeliveryOutcomeStore({ db, mutate, getTask: id => store.getTask(id) });
  store.feedback = createFeedbackStore({ db, rawTask, canReadTask: store.canReadTask, createTask: (payload, options) => store.createTask(payload, options), getTask: id => store.getTask(id) });
  store.execution = createExecutionStore({ db, taskFor: rawTask });
  store.mono = createMonoStore(db);
  store.knowledge = createKnowledgeStore(db);
  store.reuse = createReuseStore(db, store.canReadTask);
  store.evaluation = createProjectEvaluationStore(db, store.reuse);
  store.contextAssembly = createContextAssemblyStore(db);
  store.projectChecks = createProjectCheckStore(db);
  store.projectImports = createProjectImportStore(db);
  store.projectSetups = createProjectSetupStore(db, { projectChecks: store.projectChecks,
    getTask: id => store.getTask(id), adoptBinding, activity: id => store.projectConfigActivity(id) });
  try {
    if (!managed && accessConfig && schemaVersion >= 11 && db.prepare('SELECT 1 FROM team_projects WHERE project_id=?').get(project.id))
      throw new Error('原项目已纳入工作区，不能再叠加外部用户组授权。');
    store.access = createProjectAccessStore(db, project.id, schemaVersion, accessConfig);
    if (managed) {
      if (managed.create) db.setSchemaVersion(10);
    } else {
      store.workspaces = createWorkspaceDirectory({ db, store, accessConfig, schemaVersion, openProjectStore });
    }
  }
  catch (error) { db.close(); throw error; }
  return store;
}
