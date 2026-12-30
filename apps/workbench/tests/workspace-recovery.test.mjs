import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { backupWorkspace, restoreWorkspace, verifyWorkspaceBackup } from '../scripts/recover-workspace.mjs';
import { headersFor, hostedOrigin, start } from './hosted-identity-fixture.mjs';

const bob = 'hosted-user:e359019c-f108-5628-baa3-fa883bfe4b72';
function web(f, sub) {
  return async (path, data, expected = 200) => {
    const method = data ? 'POST' : 'GET';
    const response = await fetch(f.url(path), { method, headers: { ...headersFor(f.signed(path, { htm: method, ...(sub && { sub }) })),
      'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench', Origin: hostedOrigin }, body: JSON.stringify(data) });
    const output = await response.json();
    assert.equal(response.status, expected, `${method} ${path} ${JSON.stringify(output.error)}`);
    return output;
  };
}
async function sample(count, concurrency, task) {
  const times = [];
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < count) {
      const index = next++;
      const start = performance.now();
      await task(index);
      times.push(performance.now() - start);
    }
  }));
  times.sort((a, b) => a - b);
  const at = p => Number(times[Math.ceil(p * times.length) - 1].toFixed(1));
  return { count, concurrency, p50Ms: at(.5), p95Ms: at(.95), errors: 0 };
}

test('隔离数据卷恢复项目、授权、依据、短链接与导出工件，损坏备份不落地', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mo-rollout-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const volume = join(root, 'source'), backup = join(root, 'backup'), restored = join(root, 'restored');
  await mkdir(volume);
  const f = await start(t, { volume, projectRoot: root });
  const owner = web(f), peer = web(f, bob);
  let { teams: [team] } = await owner('/api/teams', { action: 'create', name: '隔离恢复', requestId: randomUUID() });
  async function change(command) {
    const result = await owner('/api/teams', { ...command, teamId: team.id, version: team.version, requestId: randomUUID() });
    team = result.teams[0];
  }
  await change({ action: 'addMember', subject: bob, name: '乙' });
  await change({ action: 'createProject', name: '共享试点项目' });
  await change({ action: 'createProject', name: '仅负责人项目' });
  const [a, b] = team.projects;
  await change({ action: 'grant', projectId: a.id, kind: 'member', target: bob, role: 'Member' });
  await owner(`/api/mono/${a.id}?project=${a.id}`, { base: 1, manual: [{ id: 'overview', summary: '恢复手册', scope: '隔离试点', content: '保留历史渠道。' }] }, 201);
  const workflow = await peer(`/api/mono/workflow?project=${a.id}&id=develop&version=1`);
  assert.equal(workflow.id, 'develop');
  await peer(`/api/tasks?project=${b.id}`, undefined, 403);
  const record = { project: a.id, title: '恢复用工作记录', goal: '核对恢复手册', kind: 'progress', text: '已核对渠道职责',
    basis: { manualVersion: 2, workflowId: 'develop', workflowVersion: 1 }, requestId: randomUUID() };
  const { task, recordId } = await owner('/api/work/records', record);
  const { token } = await owner('/api/mcp-tokens', { name: '恢复检查', days: '1' }, 201);
  const exportPath = `/api/tasks/${task.id}/export?project=${a.id}`;
  const example = await owner(exportPath);
  assert.ok(JSON.stringify(example).includes(recordId));
  await peer(exportPath, undefined, 404);
  await mkdir(join(volume, 'artifacts'));
  const artifact = join('artifacts', 'issue.json');
  const exported = JSON.stringify(example);
  await writeFile(join(volume, artifact), exported);
  const configuration = { mode: 'isolated', root: 'workbench.sqlite' };
  await writeFile(join(volume, 'deployment-notes.json'), JSON.stringify(configuration));
  await assert.rejects(backupWorkspace(volume, join(root, 'invalid-live-backup')), /SQLite 仍有运行文件/);
  await f.stop();
  const backupAt = performance.now();
  assert.deepEqual(await backupWorkspace(volume, backup).then(({ projects, children }) => [projects, children]), [3, 2]);
  const backupMs = performance.now() - backupAt;
  const { manifest } = await verifyWorkspaceBackup(backup);
  assert.ok(manifest.files.some(file => file.path === artifact));
  const damagedArtifact = join(root, 'broken-asset'), damagedDb = join(root, 'broken-db');
  await cp(backup, damagedArtifact, { recursive: true });
  await writeFile(join(damagedArtifact, artifact), '不一致');
  await assert.rejects(restoreWorkspace(damagedArtifact, join(root, 'invalid-artifact-restore')), /artifacts[/\\]issue.json/);
  await cp(volume, damagedDb, { recursive: true });
  await rm(join(damagedDb, 'workbench.sqlite.workspaces', `${b.id}.sqlite`));
  await assert.rejects(backupWorkspace(damagedDb, join(root, 'invalid-backup')), /缺少数据库/);
  assert.equal((await readdir(root)).some(path => path.startsWith('invalid-')), false);
  const recoveryAt = performance.now();
  await restoreWorkspace(backup, restored);
  await assert.rejects(restoreWorkspace(backup, restored), /目标已存在/);
  const restoredApp = await start(t, { volume: restored, projectRoot: root });
  const recoveredOwner = web(restoredApp), recoveredPeer = web(restoredApp, bob);
  assert.deepEqual((await recoveredOwner('/api/teams')).teams[0].members, team.members);
  assert.deepEqual((await recoveredPeer('/api/teams')).teams[0].projects.map(item => item.id), [a.id]);
  assert.equal(await readFile(join(restored, artifact), 'utf8'), exported);
  assert.deepEqual(JSON.parse(await readFile(join(restored, 'deployment-notes.json'), 'utf8')), configuration);
  const short = '/api/task-link?path=' + encodeURIComponent(task.taskPath);
  assert.deepEqual(await recoveredOwner(short), { projectId: a.id, taskId: task.id });
  await recoveredPeer(short, undefined, 404);
  assert.equal((await recoveredOwner(`/api/mono/entry?project=${a.id}&id=overview&version=2`)).content, '保留历史渠道。');
  await recoveredPeer(`/api/mono/${b.id}?project=${b.id}`, undefined, 403);
  assert.equal((await recoveredOwner('/api/work/records', record)).recordId, recordId);
  const client = new Client({ name: 'recovery-fixture', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(restoredApp.url('/api/mcp')), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  async function resume(historyOffset = 0) {
    const result = await client.callTool({ name: 'resume_work', arguments: { project: a.id, query: record.title, historyOffset } });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.history[0].id, recordId);
  }
  await resume();
  const recoveryMs = performance.now() - recoveryAt;
  const baseline = {};
  baseline.read = await sample(24, 4, i => (i % 2 ? recoveredPeer : recoveredOwner)(`/api/tasks?project=${a.id}`));
  baseline.search = await sample(24, 4, () => resume());
  baseline.append = await sample(24, 4, i => recoveredOwner('/api/work/records', { project: a.id, taskId: task.id,
    scopeVersion: task.scopeVersion, kind: 'progress', text: `恢复环境基线 ${i}`, requestId: randomUUID() }));
  const { teams: [recoveredTeam] } = await recoveredOwner('/api/teams');
  await recoveredOwner('/api/teams', { action: 'grant', teamId: recoveredTeam.id, version: recoveredTeam.version, projectId: a.id,
    kind: 'member', target: bob, role: null, requestId: randomUUID() });
  await recoveredPeer(`/api/tasks?project=${a.id}`, undefined, 403);
  await resume(24);
  t.diagnostic(JSON.stringify({ projects: 3, teamProjects: 2, identities: 2, files: manifest.files.length,
    bytes: manifest.files.reduce((total, item) => total + item.bytes, 0), backupMs: Math.round(backupMs), recoveryMs: Math.round(recoveryMs), baseline }));
});
