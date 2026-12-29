import { randomUUID } from 'node:crypto';
import { AppError } from './errors.mjs';

// 项目分库，根库为每个工作区保存一套当前路径和编号。
export function createTeamTaskLinks(db) {
  if (db.prepare('PRAGMA user_version').get().user_version < 12) db.exec(`
    CREATE TABLE IF NOT EXISTS team_paths (
      team_id TEXT PRIMARY KEY REFERENCES teams(id), slug TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS team_task_numbers (
      team_id TEXT NOT NULL, task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, number INTEGER NOT NULL,
      UNIQUE(team_id, number), FOREIGN KEY(team_id,project_id) REFERENCES team_projects(team_id,project_id)
    ) STRICT;`);
  const settings = db.prepare('SELECT slug, prefix FROM team_paths WHERE team_id=?');
  const owner = db.prepare('SELECT team_id FROM team_paths WHERE slug=? LIMIT 1');
  const managed = db.prepare('SELECT 1 FROM team_projects WHERE project_id=?');
  const location = db.prepare(`SELECT n.project_id AS projectId, n.number, p.slug, p.prefix
    FROM team_task_numbers n JOIN team_paths p ON p.team_id=n.team_id WHERE n.task_id=?`);
  const lookup = db.prepare(`SELECT n.project_id AS projectId, n.task_id AS taskId
    FROM team_paths p JOIN team_task_numbers n ON n.team_id=p.team_id
    WHERE p.slug=? AND p.prefix=? AND n.number=?`);
  const reserve = db.prepare(`INSERT INTO team_task_numbers(team_id,task_id,project_id,number)
    SELECT p.team_id, ?, p.project_id,
      (SELECT COALESCE(MAX(number),99)+1 FROM team_task_numbers WHERE team_id=p.team_id)
    FROM team_projects p WHERE p.project_id=? ON CONFLICT(task_id) DO NOTHING`);

  function configure(id, { slug, prefix }) {
    const prior = owner.get(slug);
    if (prior && prior.team_id !== id) throw new AppError(409, 'team_path_conflict', '该路径标识已被其他工作区使用，请更换。');
    db.prepare(`INSERT INTO team_paths(team_id,slug,prefix) VALUES (?,?,?)
      ON CONFLICT(team_id) DO UPDATE SET slug=excluded.slug, prefix=excluded.prefix`).run(id, slug, prefix);
  }
  function defaults(id) {
    let slug;
    do { slug = 'ws-' + randomUUID().slice(0, 8); } while (owner.get(slug));
    configure(id, { slug, prefix: 'WS' });
  }
  function backfill(project) {
    for (const { id } of project.taskIdentities()) reserve.run(id, project.project.id);
  }
  function migrate(projects) {
    const teams = db.prepare('SELECT id FROM teams').all();
    if (!teams.length || db.prepare('PRAGMA user_version').get().user_version >= 12) return;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { id } of teams) if (!settings.get(id)) defaults(id);
      for (const { store } of projects) backfill(store);
      db.exec('PRAGMA user_version = 12; COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function resolve(path) {
    const match = /^\/([a-z][a-z0-9-]{0,39})\/([A-Z][A-Z0-9]{0,11})-([1-9]\d{2,15})$/.exec(path);
    if (match && Number.isSafeInteger(Number(match[3]))) return lookup.get(match[1], match[2], Number(match[3]));
  }
  function address(projectId, id) {
    const row = location.get(id);
    if (!row || row.projectId !== projectId) return;
    const taskCode = row.prefix + '-' + row.number;
    return { taskNumber: row.number, taskCode, taskPath: '/' + row.slug + '/' + taskCode };
  }
  // 先写入目标库，再原子切换目录归属。中断时未生效的副本始终不可见，重试可以覆盖。
  function move(source, target, taskId, version) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (location.get(taskId)?.projectId !== source.project.id)
        throw new AppError(404, 'task_not_found', '找不到这个任务。');
      const task = source.movableDraft(taskId, version);
      target.stageDraft(task);
      db.prepare('UPDATE team_task_numbers SET project_id=? WHERE task_id=?').run(target.project.id, taskId);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return target.getTask(taskId);
  }
  return { move, configure, defaults, backfill, migrate, resolve, address,
    settings: id => settings.get(id), allocate: (projectId, id) => reserve.run(id, projectId),
    belongs: (projectId, id) => {
      const row = location.get(id);
      return row ? row.projectId === projectId : !managed.get(projectId);
    } };
}
