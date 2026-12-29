import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';
import { openStore } from '../server/store.mjs';
import { createQuiverAdapter } from '../server/quiver-adapter.mjs';

export const nativeRun = {
  id: 71, workflow_id: 19, state: 'failed', trigger_source: 'manual', config_revision: 6,
  created_at: '2026-11-21T00:00:00+08:00', finished_at: '2026-11-21T00:01:00+08:00',
  jobs: [{ job_key: 'regression', state: 'failed', image_ref: 'registry.example.invalid/private:tag' }],
  lines: [{ seq: 1, body: 'test-only-sensitive-line' }], has_more: true,
};

export async function quiverReadbackFixture(t, { distDir } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'marchingon-quiver-'));
  const dbPath = join(directory, 'workbench.sqlite');
  const executable = join(directory, 'quiver-fixture');
  const log = join(directory, 'calls.jsonl');
  await writeFile(log, '');
  await writeFile(executable, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const id = Number(args.at(-1));
const run = { ...${JSON.stringify(nativeRun)}, id };
if (id === 73) {
  process.stderr.write('test-only-sensitive-stderr');
  process.exit(1);
}
if (id === 72) run.workflow_id = 20;
if (id === 74) run.state = 'running';
if (id === 75) {
  run.state = 'succeeded';
  run.jobs = [{ job_key: 'regression', state: 'succeeded' }];
}
process.stdout.write(JSON.stringify(run));
`, { mode: 0o700 });
  let store = openStore({ dbPath, projectRoot: directory });
  let server;
  let url;
  const task = store.createTask({ projectId: store.project.id, title: '靶场回读试点', owner: 'Builder',
    goal: '从原任务查看非生产运行', acceptance: '重开任务仍能看见原观测' });
  const otherTask = store.createTask({ projectId: store.project.id, title: '未登记靶场的任务' });
  const adapter = (workflowId = 19) => createQuiverAdapter({
    executable, registration: { taskId: task.id, server: 'http://127.0.0.1:8787',
      workspaceId: 7, workflowId, environment: 'non-production' }, env: {},
  });
  async function close() {
    if (server) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
      server = null;
    }
    store?.close();
    store = null;
  }
  async function start(quiver) {
    store ??= openStore({ dbPath, projectRoot: directory });
    server = createApp({ store, distDir: distDir ?? directory, quiver });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    url = `http://127.0.0.1:${server.address().port}`;
  }
  t.after(async () => {
    await close();
    await rm(directory, { force: true, recursive: true });
  });
  await start(adapter());
  return {
    get url() { return url; }, get store() { return store; }, directory, task, otherTask, adapter,
    async restart(quiver = null) { await close(); await start(quiver); },
    async calls() { return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); },
    async request(suffix = '/quiver-readback', input, taskId = task.id) {
      const response = await fetch(`${url}/api/tasks/${taskId}${suffix}`, input === undefined ? {} : {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
        body: JSON.stringify(input),
      });
      return { status: response.status, data: await response.json() };
    },
  };
}
