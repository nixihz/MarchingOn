import { chmod, lstat, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

async function snapshotBeforeTableUpgrade(dbPath, table, filename, type = 'table') {
  try { await stat(dbPath); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const source = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (source.prepare('SELECT 1 FROM sqlite_schema WHERE type=? AND name=?').get(type, table)) return;
    const dir = join(dirname(dbPath), 'upgrade-backups');
    await mkdir(dir, { mode: 0o700, recursive: true });
    const temp = await mkdtemp(join(dir, '.in-progress-'));
    try {
      const copy = join(temp, 'copy.sqlite');
      // 在线快照包含已提交的 WAL；校验成功后才替换固定备份，再允许打开业务库升级。
      await backup(source, copy);
      await chmod(copy, 0o600);
      const db = new DatabaseSync(copy, { readOnly: true });
      try {
        if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('升级前的数据库备份未通过完整性检查。');
      } finally { db.close(); }
      await rename(copy, join(dir, filename));
    } finally { await rm(temp, { recursive: true, force: true }); }
  } finally { source.close(); }
}

export const snapshotBeforeAccessUpgrade = dbPath => snapshotBeforeTableUpgrade(dbPath, 'project_access_audit', 'before-project-access.sqlite');
export const snapshotBeforeWorkspacesUpgrade = dbPath => snapshotBeforeTableUpgrade(dbPath, 'workspace_catalog', 'before-workspaces.sqlite');
export const snapshotBeforeTaskLinks = dbPath => snapshotBeforeTableUpgrade(dbPath, 'team_task_numbers', 'before-task-links.sqlite');
export const snapshotBeforeTeamsUpgrade = dbPath => snapshotBeforeTableUpgrade(dbPath, 'teams', 'before-teams.sqlite');
export const snapshotBeforeMcpUpgrade = dbPath => snapshotBeforeTableUpgrade(dbPath, 'mcp_tokens', 'before-personal-mcp.sqlite');
export const snapshotBeforeProjectImportsUpgrade = dbPath => snapshotBeforeTableUpgrade(dbPath, 'project_imports', 'before-project-imports.sqlite');
export const snapshotBeforeWorkUpgrade = dbPath => snapshotBeforeTableUpgrade(dbPath, 'work_receipts', 'before-work-records.sqlite');

export const snapshotBeforeBranchesUpgrade = dbPath => snapshotProjects(dbPath, 'mono_branches', 'before-knowledge-branches', 'table');
export const snapshotBeforeTaskNumbers = dbPath => snapshotProjects(dbPath, 'task_number', 'before-task-numbers', 'index');

// 只处理目录已登记的项目，逐库保留首次升级前的副本。
async function snapshotProjects(dbPath, object, prefix, type) {
  await snapshotBeforeTableUpgrade(dbPath, object, `${prefix}.sqlite`, type);
  try { await stat(dbPath); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='workspace_catalog'").get()) return;
    const directory = `${dbPath}.workspaces`;
    for (const { id } of db.prepare("SELECT id FROM workspace_catalog WHERE mode <> 'original'").all()) {
      if (!/^[a-f0-9-]{36}$/.test(id) || !(await lstat(directory)).isDirectory()) throw new Error('项目库目录无效。');
      const file = join(directory, `${id}.sqlite`);
      if (!(await lstat(file)).isFile()) throw new Error('项目库文件无效。');
      await snapshotBeforeTableUpgrade(file, object, `${prefix}-${id}.sqlite`, type);
    }
  } finally { db.close(); }
}
