import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { snapshotBeforeMcpUpgrade } from '../server/pre-mcp-snapshot.mjs';

test('托管升级前的独立快照保留 WAL 中已提交的任务，升级后重启不覆盖快照', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'marchingon-pre-mcp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'workbench.sqlite');
  await snapshotBeforeMcpUpgrade(file);
  await assert.rejects(stat(file), { code: 'ENOENT' });
  const old = new DatabaseSync(file);
  try {
    old.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE tasks(id TEXT);');
    old.prepare('INSERT INTO tasks VALUES (?)').run('升级前的任务');
    await snapshotBeforeMcpUpgrade(file);
    old.exec('CREATE TABLE mcp_tokens(id TEXT); DELETE FROM tasks;');
    await snapshotBeforeMcpUpgrade(file);
  } finally { old.close(); }
  const snapshot = join(dir, 'upgrade-backups', 'before-personal-mcp.sqlite');
  assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
  const backup = new DatabaseSync(snapshot, { readOnly: true });
  try {
    assert.equal(backup.prepare('SELECT id FROM tasks').get().id, '升级前的任务');
    assert.equal(backup.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get('mcp_tokens'), undefined);
  } finally { backup.close(); }
});

test('无法写入升级备份时拒绝继续，不修改原库', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'marchingon-pre-mcp-failure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'workbench.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE tasks(id TEXT);');
    db.prepare('INSERT INTO tasks VALUES (?)').run('必须保留的任务');
    await writeFile(join(dir, 'upgrade-backups'), '已占用');
    await assert.rejects(snapshotBeforeMcpUpgrade(file), { code: 'EEXIST' });
    assert.equal(db.prepare('SELECT id FROM tasks').get().id, '必须保留的任务');
  } finally { db.close(); }
});
