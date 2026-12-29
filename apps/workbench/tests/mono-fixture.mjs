import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.mjs';
import { createKnowledgeManager } from '../server/knowledge-manager.mjs';
import { openStore } from '../server/store.mjs';
import { createContextSources } from '../server/context-sources.mjs';

export async function startMono() {
  const root = await mkdtemp(join(tmpdir(), 'mono-'));
  const file = join(root, 'channels.md');
  await writeFile(file, '订单列表由 orders-web 维护，渠道状态来自 channel-api。停用渠道是否展示由业务负责人决定。');
  const store = openStore({ dbPath: join(root, 'test.sqlite'), projectRoot: root, projectName: '示例应用' });
  const contextSources = createContextSources({ projectRoot: root, catalog: [
    { id: 'channels', title: '渠道规则', path: 'channels.md', root, origin: 'project' },
  ] });
  const server = createApp({ store, contextSources, knowledgeManager: createKnowledgeManager({ store, contextSources }), distDir: root });
  const writes = [];
  server.on('request', request => {
    if (request.method !== 'GET') writes.push(request.url);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const origin = 'http://127.0.0.1:' + port;
  const project = store.project.id;
  const publish = payload => post('/api/mono/' + project, payload);
  async function post(path, payload) {
    const response = await fetch(origin + path, {
      method: 'POST', body: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json', 'X-MarchingOn-Client': 'workbench' },
    });
    return { status: response.status, ...await response.json() };
  }
  return { port, project, writes, file, publish, post, origin, async close() {
    await new Promise(done => server.close(done));
    store.close();
    await rm(root, { recursive: true, force: true });
  } };
}

export const manual = [{ id: 'order', summary: '订单列表与渠道职责', scope: '订单筛选', sourceId: 'channels' }];
export const analysis = {
  id: 'impact', title: '影响分析', appliesTo: '评估影响范围', keywords: ['分析', '影响', '渠道筛选'],
  inputs: ['需求目标'], steps: [{ id: 'inspect', instruction: '核对仓库职责和业务规则', entries: ['order'],
    decisions: ['是否包含停用渠道？'], outputs: ['影响范围、来源、待确认项'] }],
  completion: '交付有依据的分析后结束',
};
