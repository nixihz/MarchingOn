import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

const metadata = 'marchingon-backup.json';
const sqliteId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function contained(parent, target) {
  const path = relative(parent, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
}
async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function inventory(root, mode) {
  const files = [];
  async function visit(directory) {
    for (const name of (await readdir(join(root, directory))).sort()) {
      const path = join(directory, name);
      if (path === metadata && mode === 'backup') continue;
      if (path === metadata) throw new Error('源目录含备份清单，请提供独立的工作台数据目录。');
      const absolute = join(root, path);
      const stat = await lstat(absolute);
      if (stat.isDirectory()) { await visit(path); continue; }
      if (!stat.isFile()) throw new Error(`备份只接受普通文件和目录：${path}`);
      if (/\.sqlite-(?:wal|shm|journal)$/.test(path)) throw new Error(`SQLite 仍有运行文件：${path}。请停写并关闭服务，确认数据库正常关闭后再备份。`);
      files.push({ path, bytes: stat.size, sha256: await digest(absolute) });
    }
  }
  await visit('');
  return files;
}
async function validateDatabases(directory, database) {
  if (typeof database !== 'string' || !/^[\w-]+\.sqlite$/.test(database)) throw new Error('请提供卷根目录下的 SQLite 文件名。');
  const scratch = await mkdtemp(join(tmpdir(), 'marchingon-backup-check-'));
  async function read(sqlite, inspect) {
    const origin = join(directory, sqlite);
    const stat = await lstat(origin).catch(error => { if (error.code === 'ENOENT') throw new Error(`缺少数据库：${sqlite}`); throw error; });
    if (!stat.isFile()) throw new Error(`数据库路径无效：${sqlite}`);
    const path = join(scratch, 'verify.sqlite');
    await copyFile(origin, path);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      if (!db.prepare('PRAGMA quick_check').all().every(row => row.quick_check === 'ok')) throw new Error(`SQLite 校验失败：${sqlite}`);
      return inspect(db);
    } finally {
      db.close();
      for (const suffix of ['', '-wal', '-shm']) await rm(path + suffix, { force: true });
    }
  }
  const project = db => db.prepare('SELECT id, name FROM projects').all();
  try {
    const { root, catalog } = await read(database, db => ({ root: project(db), catalog: db.prepare('SELECT id, name, mode FROM workspace_catalog ORDER BY id').all() }));
    if (root.length !== 1 || catalog.filter(item => item.mode === 'original').length !== 1 || !catalog.some(item =>
      item.mode === 'original' && item.id === root[0].id && item.name === root[0].name)) throw new Error('根库和项目目录不一致。');
    const children = catalog.filter(item => item.mode !== 'original');
    for (const item of children) {
      if (!sqliteId.test(item.id)) throw new Error('项目目录包含无效标识。');
      const path = join(database + '.workspaces', item.id + '.sqlite');
      const rows = await read(path, project);
      if (rows.length !== 1 || rows[0].id !== item.id || rows[0].name !== item.name) throw new Error(`项目库与目录不匹配：${path}`);
    }
    return { projects: catalog.length, children: children.length };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export async function verifyWorkspaceBackup(folder) {
  const directory = await realpath(folder);
  if (!(await lstat(join(directory, metadata))).isFile()) throw new Error('备份清单无效。');
  const manifest = JSON.parse(await readFile(join(directory, metadata), 'utf8'));
  if (manifest.format !== 1 || !Array.isArray(manifest.files)) throw new Error('不支持的备份清单。');
  const files = await inventory(directory, 'backup');
  if (!isDeepStrictEqual(files, manifest.files)) {
    const byPath = new Map(manifest.files.map(file => [file.path, file]));
    const affected = [...files.filter(file => !isDeepStrictEqual(file, byPath.get(file.path))).map(file => file.path),
      ...manifest.files.filter(file => !files.some(current => current.path === file.path)).map(file => file.path)];
    throw new Error(`备份文件缺失或指纹不符：${affected.join('、')}`);
  }
  return { manifest, ...await validateDatabases(directory, manifest.database) };
}

async function stageCopy(source, destination, operation) {
  const root = await realpath(source);
  const parent = await realpath(dirname(resolve(destination)));
  const target = join(parent, basename(resolve(destination)));
  if (contained(root, target) || contained(target, root)) throw new Error('来源和目标目录不能重叠。');
  if (await lstat(target).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; }))
    throw new Error('目标已存在，请使用新的目录。');
  const stage = await mkdtemp(join(parent, '.marchingon-recovery-'));
  try {
    const result = await operation(root, stage);
    // 目标由当前进程独占，已有文件不会被覆盖。
    await mkdir(target, { mode: 0o700 });
    try { await rename(stage, target); }
    catch (error) { await rm(target).catch(() => {}); throw error; }
    return result;
  } finally { await rm(stage, { recursive: true, force: true }); }
}
async function copyFiles(root, stage, files) {
  for (const { path, sha256 } of files) {
    const target = join(stage, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(join(root, path), target);
    await chmod(target, 0o600);
    if (await digest(target) !== sha256) throw new Error(`复制期间文件已变化：${path}`);
  }
}

export async function backupWorkspace(source, destination, database = 'workbench.sqlite') {
  return stageCopy(source, destination, async (root, stage) => {
    const files = await inventory(root);
    await copyFiles(root, stage, files);
    if (!isDeepStrictEqual(files, await inventory(root))) throw new Error('备份期间数据卷已变化。请保持服务停止并重试。');
    const summary = await validateDatabases(stage, database);
    await writeFile(join(stage, metadata), JSON.stringify({ format: 1, createdAt: new Date().toISOString(), database, files }, null, 2) + '\n', { mode: 0o600 });
    return { ...summary, files: files.length };
  });
}

export async function restoreWorkspace(source, destination) {
  return stageCopy(source, destination, async (root, stage) => {
    const { manifest, projects, children } = await verifyWorkspaceBackup(root);
    await copyFiles(root, stage, manifest.files);
    await validateDatabases(stage, manifest.database);
    return { projects, children, files: manifest.files.length };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [action, source, target, database, ...extra] = process.argv.slice(2);
    if (extra.length || !source || (action !== 'verify' && !target) || (action === 'verify' && target) || (action === 'restore' && database))
      throw new Error('用法：recover-workspace.mjs backup 源卷 新备份目录 [根库文件名] | verify 备份目录 | restore 备份目录 新恢复目录');
    const result = action === 'backup' ? await backupWorkspace(source, target, database)
      : action === 'restore' ? await restoreWorkspace(source, target)
      : action === 'verify' ? await verifyWorkspaceBackup(source).then(({ manifest, ...summary }) => ({ ...summary, files: manifest.files.length, createdAt: manifest.createdAt })) : null;
    if (!result) throw new Error('请选择 backup、verify 或 restore。');
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
