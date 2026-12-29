import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotExecutionTarget } from '../server/execution-targets.mjs';

async function fixture(t, committed = false) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-target-'));
  const root = join(directory, 'repository');
  await mkdir(join(root, 'src'), { recursive: true });
  const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', '执行验证']); git(['config', 'user.email', 'execution@example.invalid']);
  await writeFile(join(root, 'src/entry.mjs'), 'export const value = 1;\n');
  await writeFile(join(root, '.gitignore'), 'src/cache/\n');
  let baseHead = null;
  if (committed) { git(['add', '.']); git(['commit', '-qm', '基线']); baseHead = git(['rev-parse', 'HEAD']); }
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, root, git, target: {
    id: 'fixture', projectKey: 'fixture', rootPath: root,
    baselineMode: committed ? 'git-ancestor' : 'content-snapshot',
    baseHead, expectedBranch: 'main', includePaths: ['src'],
  } };
}

test('未提交真实仓库保持空HEAD，内容修改改变快照，忽略的构建缓存不改变快照', async t => {
  const f = await fixture(t);
  const first = await snapshotExecutionTarget(f.target);
  assert.equal(first.head, null); assert.equal(first.files.length, 1);
  await mkdir(join(f.root, 'src/cache')); await writeFile(join(f.root, 'src/cache/generated'), '构建结果');
  assert.equal((await snapshotExecutionTarget(f.target)).digest, first.digest);
  await writeFile(join(f.root, 'src/entry.mjs'), 'export const value = 2;\n');
  const changed = await snapshotExecutionTarget(f.target);
  assert.notEqual(changed.digest, first.digest);
  assert.equal(changed.head, null);
  assert.equal(f.git(['rev-list', '--all', '--count']), '0');
});

test('Git基线保留删除及未提交事实，分支或祖先不匹配时拒绝', async t => {
  const f = await fixture(t, true);
  const first = await snapshotExecutionTarget(f.target);
  await rm(join(f.root, 'src/entry.mjs')); await writeFile(join(f.root, 'src/new.mjs'), 'export const value = 3;\n');
  const changed = await snapshotExecutionTarget(f.target);
  assert.notEqual(first.digest, changed.digest);
  assert.equal(changed.files.find(file => file.path === 'src/entry.mjs').deleted, true);
  assert.equal(changed.dirty.some(file => file.path === 'src/new.mjs'), true);
  await assert.rejects(snapshotExecutionTarget({ ...f.target, baseHead: 'a'.repeat(40) }), { code: 'execution_target_unavailable' });
  f.git(['checkout', '-qb', 'other']);
  await assert.rejects(snapshotExecutionTarget(f.target), { code: 'execution_target_unavailable' });
});

test('拒绝符号链接、自由pathspec和仓库子目录冒充登记根', async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory, 'outside'), '不应读取');
  await symlink(join(f.directory, 'outside'), join(f.root, 'src/linked'));
  await assert.rejects(snapshotExecutionTarget(f.target), { code: 'execution_source_boundary' });
  await rm(join(f.root, 'src/linked'));
  for (const includePaths of [['../outside'], [':(glob)**'], ['/tmp'], ['src\\entry.mjs']])
    await assert.rejects(snapshotExecutionTarget({ ...f.target, includePaths }), { code: 'execution_target_invalid' });
  await assert.rejects(snapshotExecutionTarget({ ...f.target, rootPath: join(f.root, 'src'), includePaths: ['entry.mjs'] }),
    { code: 'execution_target_unavailable' });
});

test('没有提交的仓库不能伪称Git祖先基线；首次真实提交后内容模式记录实际HEAD', async t => {
  const f = await fixture(t);
  await assert.rejects(snapshotExecutionTarget({ ...f.target, baselineMode: 'git-ancestor', baseHead: 'a'.repeat(40) }),
    { code: 'execution_target_unavailable' });
  const first = await snapshotExecutionTarget(f.target);
  f.git(['add', '.']); f.git(['commit', '-qm', '真实提交']);
  const committed = await snapshotExecutionTarget(f.target);
  assert.equal(committed.head, f.git(['rev-parse', 'HEAD']));
  assert.notEqual(committed.digest, first.digest);
});
