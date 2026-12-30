import { randomUUID } from 'node:crypto';
import { AppError, badRequest } from './errors.mjs';
import { createEvaluationStore } from './evaluation-store.mjs';
import { requirePermission } from './task-access.mjs';

// 维护声明不参与评测运行时指纹。异步核对宿主期间授权可能撤销，提交时按原项目复查。
export function createProjectEvaluationStore(db, reuse) {
  const records = createEvaluationStore(db);
  function managed(operation) {
    return (...args) => {
      requirePermission('workflow.manage');
      return operation.apply(records, args);
    };
  }
  return {
    ...records,
    capture: managed(records.capture),
    createRun: managed(records.createRun),
    transition: managed(records.transition),
    grade: managed(records.grade),
    maintain: managed((id, action, input) => changeCapability(db, records, reuse, id, action, input)),
  };
}

function changeCapability(db, records, reuse, id, action, input) {
  const editing = action === 'edit';
  const allowed = editing ? ['version', 'maintainer', 'notes'] : ['version'];
  if (!input || Object.keys(input).some(key => !allowed.includes(key)) || !Number.isSafeInteger(input.version) || input.version < 1)
    throw badRequest('请提供有效的能力修订号和维护字段。');
  return reuse.atomic(() => {
    const item = records.getVersion(id);
    if (item.version !== input.version) throw new AppError(409, 'version_conflict', '能力版本已变化，请重新读取。');
    if (action === 'delete') {
      if (item.status !== 'candidate' || item.enabledEvalId || db.prepare('SELECT 1 FROM evaluation_runs WHERE capability_version_id=? LIMIT 1').get(id)
        || reuse.listTemplates().some(template => template.capabilityVersionIds.includes(id)))
        throw new AppError(409, 'capability_in_use', '只允许删除未经评测、未被引用的候选。请停用已有历史的版本。');
      db.prepare('DELETE FROM capability_versions WHERE id=?').run(id);
      return { removed: { id } };
    }
    if (!editing || typeof input.maintainer !== 'string' || !input.maintainer.trim() || input.maintainer.length > 200
      || typeof input.notes !== 'string' || input.notes.length > 3000 || (input.maintainer + input.notes).includes('\0'))
      throw badRequest('请提供维护者和版本说明。');
    const createdAt = new Date().toISOString();
    item.events.push({ id: randomUUID(), type: 'capability.edited', message: '修订维护者与说明。', createdAt,
      previousMaintainer: item.maintainer, previousNotes: item.notes });
    Object.assign(item, { version: item.version + 1, updatedAt: createdAt, maintainer: input.maintainer.trim(), notes: input.notes.trim() });
    db.prepare('UPDATE capability_versions SET data=? WHERE id=?').run(JSON.stringify(item), id);
    return { capabilityVersion: item };
  });
}
